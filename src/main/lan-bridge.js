const http = require('http');
const dgram = require('dgram');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { WebSocketServer, WebSocket } = require('ws');
const { getLocalIPv4Addresses, getPlatformLabel } = require('./os-adapter');

const DISCOVERY_PORT = 3848;
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB LAN AirDrop limit
const MAX_JSON_BYTES = 64 * 1024;
const AUTH_TIMEOUT_MS = 5000;
const PIN_MAX_FAILS = 5;
const PIN_LOCK_MS = 60 * 1000;

function isLoopback(addr = '') {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return ba.length === bb.length && ba.length > 0 && crypto.timingSafeEqual(ba, bb);
}

function splitHostPort(address, defaultPort = 3847) {
  const str = String(address || '').trim();
  const v6 = str.match(/^\[([^\]]+)\](?::(\d+))?$/);
  if (v6) return { host: v6[1], port: Number(v6[2]) || defaultPort };
  const idx = str.lastIndexOf(':');
  if (idx > 0 && str.indexOf(':') === idx) {
    return { host: str.slice(0, idx), port: Number(str.slice(idx + 1)) || defaultPort };
  }
  return { host: str, port: defaultPort };
}

function uniquePath(dir, name) {
  const ext = path.extname(name);
  const base = path.basename(name, ext);
  let candidate = path.join(dir, name);
  for (let i = 1; fs.existsSync(candidate); i++) {
    candidate = path.join(dir, `${base} (${i})${ext}`);
  }
  return candidate;
}

class LanBridge extends EventEmitter {
  constructor(store) {
    super();
    this.store = store;
    this.httpServer = null;
    this.wss = null;
    this.udpSocket = null;
    this.discoveryTimer = null;
    this.peers = new Map(); // address -> { ws, info, status }
    this.discovered = new Map(); // address -> { deviceId, deviceName, platform, address, port, lastSeen }
    this.pendingPermissions = new Map(); // id -> { req, resolve, timer }
    this.issuedTokens = new Map(); // drop token we gave a peer -> ws
    this.pinFails = new Map(); // ip -> { count, until }
    this.hookToken = crypto.randomBytes(24).toString('hex');
  }

  getHookToken() {
    return this.hookToken;
  }

  issueTokenFor(ws) {
    const token = crypto.randomBytes(24).toString('hex');
    this.issuedTokens.set(token, ws);
    return token;
  }

  revokeTokensFor(ws) {
    for (const [token, owner] of this.issuedTokens.entries()) {
      if (owner === ws) this.issuedTokens.delete(token);
    }
  }

  isPinLocked(ip) {
    const entry = this.pinFails.get(ip);
    return Boolean(entry && entry.until > Date.now());
  }

  registerPinFail(ip) {
    const entry = this.pinFails.get(ip) || { count: 0, until: 0 };
    entry.count += 1;
    if (entry.count >= PIN_MAX_FAILS) {
      entry.until = Date.now() + PIN_LOCK_MS;
      entry.count = 0;
    }
    this.pinFails.set(ip, entry);
  }

  getSelfInfo() {
    const st = this.store.getAll();
    const ips = getLocalIPv4Addresses();
    return {
      deviceId: st.deviceId,
      deviceName: st.deviceName,
      platform: getPlatformLabel(),
      osPlatform: process.platform,
      port: st.port || 3847,
      ips: ips.map((x) => x.address)
    };
  }

  start() {
    const st = this.store.getAll();
    const port = st.port || 3847;

    this.httpServer = http.createServer((req, res) => this.handleHttp(req, res));

    this.wss = new WebSocketServer({ server: this.httpServer, maxPayload: 1024 * 1024 });
    // ws re-emits server errors (e.g. port in use); without a listener they crash the app
    this.wss.on('error', () => {});

    this.wss.on('connection', (ws, req) => {
      const remoteIp = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
      // Incoming peers must prove they know our pairing PIN before anything else.
      ws.tiggoAuthed = false;
      const authTimer = setTimeout(() => {
        if (!ws.tiggoAuthed) {
          try { ws.close(4001, 'auth timeout'); } catch {}
        }
      }, AUTH_TIMEOUT_MS);

      ws.on('message', (raw) => {
        let msg;
        try {
          msg = JSON.parse(raw.toString('utf8'));
        } catch {
          return;
        }
        if (!ws.tiggoAuthed) {
          if (msg.type !== 'hello' || !msg.info) return;
          if (this.isPinLocked(remoteIp)) {
            try { ws.close(4003, 'locked'); } catch {}
            return;
          }
          if (!safeEqual(msg.pin, this.store.getAll().pairPin)) {
            this.registerPinFail(remoteIp);
            try { ws.close(4003, 'bad pin'); } catch {}
            return;
          }
          this.pinFails.delete(remoteIp);
          ws.tiggoAuthed = true;
          clearTimeout(authTimer);
          // Reply with our hello + a token the peer must use for /api/drop
          this.safeSend(ws, { type: 'hello', info: this.getSelfInfo(), token: this.issueTokenFor(ws) });
        }
        this.handlePeerMessage(ws, remoteIp, msg);
      });
      ws.on('close', () => {
        clearTimeout(authTimer);
        this.revokeTokensFor(ws);
        for (const [key, peer] of this.peers.entries()) {
          if (peer.ws === ws) {
            this.peers.delete(key);
            this.emitPeerSnapshot();
          }
        }
      });
    });

    return new Promise((resolve, reject) => {
      this.httpServer.once('error', reject);
      this.httpServer.listen(port, '0.0.0.0', () => {
        this.startUdpDiscovery();
        resolve({ port, self: this.getSelfInfo() });
      });
    });
  }

  stop() {
    if (this.discoveryTimer) clearInterval(this.discoveryTimer);
    if (this.udpSocket) {
      try { this.udpSocket.close(); } catch {}
    }
    for (const peer of this.peers.values()) {
      try { peer.ws.close(); } catch {}
    }
    this.peers.clear();
    if (this.wss) {
      try { this.wss.close(); } catch {}
    }
    if (this.httpServer) {
      try { this.httpServer.close(); } catch {}
    }
  }

  startUdpDiscovery() {
    try {
      this.udpSocket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      this.udpSocket.on('error', () => {});
      this.udpSocket.on('message', (buf, rinfo) => {
        try {
          const data = JSON.parse(buf.toString('utf8'));
          const self = this.getSelfInfo();
          if (data.magic !== 'TIGGO_ISLAND_V1' || data.deviceId === self.deviceId) return;
          const address = `${rinfo.address}:${Number(data.port) || 3847}`;
          this.discovered.set(address, {
            deviceId: data.deviceId,
            deviceName: String(data.deviceName || rinfo.address).slice(0, 64),
            platform: String(data.platform || '').slice(0, 40),
            address,
            ip: rinfo.address,
            port: data.port,
            lastSeen: Date.now()
          });
          this.emitPeerSnapshot();
        } catch {}
      });
      this.udpSocket.bind(DISCOVERY_PORT, () => {
        try { this.udpSocket.setBroadcast(true); } catch {}
        const broadcast = () => {
          const self = this.getSelfInfo();
          const payload = Buffer.from(
            JSON.stringify({
              magic: 'TIGGO_ISLAND_V1',
              deviceId: self.deviceId,
              deviceName: self.deviceName,
              platform: self.platform,
              port: self.port
            })
          );
          try {
            this.udpSocket.send(payload, 0, payload.length, DISCOVERY_PORT, '255.255.255.255');
          } catch {}
          // Prune stale discovered devices (> 20s)
          const now = Date.now();
          let changed = false;
          for (const [k, d] of this.discovered.entries()) {
            if (now - d.lastSeen > 20000) {
              this.discovered.delete(k);
              changed = true;
            }
          }
          if (changed) this.emitPeerSnapshot();
        };
        broadcast();
        this.discoveryTimer = setInterval(broadcast, 5000);
      });
    } catch {
      // Discovery is best-effort; manual IP always works
    }
  }

  safeSend(ws, obj) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(obj));
    }
  }

  broadcastToPeers(obj) {
    for (const peer of this.peers.values()) {
      this.safeSend(peer.ws, obj);
    }
  }

  connectToPeer(address, pin = '') {
    const cleanAddr = String(address || '').trim().replace(/^https?:\/\//, '').replace(/^ws:\/\//, '');
    const { host, port } = splitHostPort(cleanAddr);
    const hostPart = host.includes(':') ? `[${host}]` : host;
    const fullAddr = `${hostPart}:${port}`;
    if (!pin) {
      const saved = (this.store.getAll().savedPeers || []).find((p) => p.address === fullAddr);
      if (saved && saved.pin) pin = saved.pin;
    }

    if (this.peers.has(fullAddr)) {
      const existing = this.peers.get(fullAddr);
      if (existing.ws.readyState === WebSocket.OPEN) {
        return Promise.resolve({ ok: true, address: fullAddr, alreadyConnected: true });
      }
      this.peers.delete(fullAddr);
    }

    return new Promise((resolve) => {
      const ws = new WebSocket(`ws://${fullAddr}`);
      let settled = false;

      const finish = (result) => {
        if (!settled) {
          settled = true;
          resolve(result);
        }
      };

      const timeout = setTimeout(() => {
        try { ws.terminate(); } catch {}
        finish({ ok: false, error: 'Tempo esgotado ao conectar em ' + fullAddr });
      }, 5000);

      // We dialed this peer ourselves, so we trust it; it must accept our PIN.
      ws.tiggoAuthed = true;

      ws.on('open', () => {
        this.safeSend(ws, {
          type: 'hello',
          info: this.getSelfInfo(),
          pin,
          token: this.issueTokenFor(ws)
        });
      });

      ws.on('message', (raw) => {
        let msg;
        try {
          msg = JSON.parse(raw.toString('utf8'));
        } catch {
          return;
        }
        if (msg.type === 'hello' && !settled) {
          clearTimeout(timeout);
          this.handlePeerMessage(ws, host, msg, fullAddr);
          this.store.savePeer({ address: fullAddr, pin });
          finish({ ok: true, address: fullAddr });
          return;
        }
        this.handlePeerMessage(ws, host, msg, fullAddr);
      });

      ws.on('error', (err) => {
        clearTimeout(timeout);
        this.peers.delete(fullAddr);
        this.emitPeerSnapshot();
        finish({ ok: false, error: err.message });
      });

      ws.on('close', (code) => {
        clearTimeout(timeout);
        this.revokeTokensFor(ws);
        if (this.peers.get(fullAddr)?.ws === ws) this.peers.delete(fullAddr);
        this.emitPeerSnapshot();
        const reason = code === 4003 ? 'PIN incorreto (ou muitas tentativas, aguarde 1 min).' : 'Conexão encerrada pelo outro dispositivo.';
        finish({ ok: false, error: reason });
      });
    });
  }

  disconnectPeer(address) {
    const peer = this.peers.get(address);
    if (peer) {
      try { peer.ws.close(); } catch {}
      this.peers.delete(address);
      this.emitPeerSnapshot();
    }
    return { ok: true };
  }

  handlePeerMessage(ws, remoteIp, msg, knownAddress = null) {
    if (!ws.tiggoAuthed || !msg || typeof msg !== 'object') return;

    if (msg.type === 'hello' && msg.info) {
      const host = remoteIp.includes(':') ? `[${remoteIp}]` : remoteIp;
      const key = knownAddress || `${host}:${Number(msg.info.port) || 3847}`;
      const info = {
        deviceName: String(msg.info.deviceName || key).slice(0, 64),
        platform: String(msg.info.platform || 'Remoto').slice(0, 40),
        port: Number(msg.info.port) || 3847
      };
      this.peers.set(key, {
        ws,
        address: key,
        info,
        dropToken: typeof msg.token === 'string' ? msg.token : null,
        status: 'connected'
      });
      this.emitPeerSnapshot();
      return;
    }

    if (msg.type === 'agent_permission_request') {
      this.emit('agent-permission', { ...msg.payload, remote: true });
      return;
    }

    if (msg.type === 'agent_permission_decision') {
      this.resolvePermission(msg.id, msg.decision, true);
      return;
    }

    if (msg.type === 'clipboard_sync') {
      this.emit('remote-clipboard', msg);
      return;
    }

    if (msg.type === 'focus_sync') {
      this.emit('remote-focus', msg);
      return;
    }

    if (msg.type === 'ping_wave') {
      this.emit('remote-wave', msg);
      return;
    }

    if (msg.type === 'notification_mirror') {
      this.emit('remote-notification', msg);
      return;
    }
  }

  emitPeerSnapshot() {
    this.emit('peers-updated', this.getPeerSnapshot());
  }

  getPeerSnapshot() {
    const connected = Array.from(this.peers.values()).map((p) => ({
      address: p.address,
      deviceName: p.info?.deviceName || p.address,
      platform: p.info?.platform || 'Remoto',
      status: p.status
    }));
    const discovered = Array.from(this.discovered.values()).filter(
      (d) => !this.peers.has(d.address)
    );
    return {
      self: this.getSelfInfo(),
      pairPin: this.store.getAll().pairPin,
      connected,
      discovered
    };
  }

  createPermissionRequest(payload) {
    const id = payload.id || crypto.randomBytes(6).toString('hex');
    const reqObj = {
      id,
      agent: payload.agent || 'Claude Code',
      project: payload.project || 'workspace',
      command: payload.command || payload.tool || 'Comando solicitado',
      detail: payload.detail || '',
      originDevice: payload.originDevice || this.getSelfInfo().deviceName,
      createdAt: Date.now()
    };

    const decisionPromise = new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingPermissions.delete(id);
        this.emit('agent-permission-resolved', { id, decision: 'timeout' });
        resolve('timeout');
      }, 120000);
      this.pendingPermissions.set(id, { req: reqObj, resolve, timer });
    });

    this.emit('agent-permission', reqObj);
    // Sync to connected Hackintosh/Windows peers so you can approve from either machine!
    this.broadcastToPeers({ type: 'agent_permission_request', payload: reqObj });

    return { id, reqObj, decisionPromise };
  }

  resolvePermission(id, decision, fromRemote = false) {
    const entry = this.pendingPermissions.get(id);
    if (entry) {
      clearTimeout(entry.timer);
      this.pendingPermissions.delete(id);
      entry.resolve(decision);
    }
    this.emit('agent-permission-resolved', { id, decision });
    if (!fromRemote) {
      this.broadcastToPeers({ type: 'agent_permission_decision', id, decision });
    }
    return { ok: true, id, decision };
  }

  sendClipboardToPeers(text) {
    const self = this.getSelfInfo();
    this.broadcastToPeers({
      type: 'clipboard_sync',
      text,
      from: self.deviceName,
      timestamp: Date.now()
    });
    return { ok: true, count: this.peers.size };
  }

  sendWaveToPeers() {
    const self = this.getSelfInfo();
    this.broadcastToPeers({
      type: 'ping_wave',
      from: self.deviceName,
      platform: self.platform,
      timestamp: Date.now()
    });
    return { ok: true, count: this.peers.size };
  }

  sendNotificationToPeers(notif) {
    const self = this.getSelfInfo();
    this.broadcastToPeers({
      type: 'notification_mirror',
      notif: {
        ...notif,
        fromDevice: self.deviceName,
        remote: true
      }
    });
    return { ok: true, count: this.peers.size };
  }

  async sendFileToPeer(address, filePath) {
    const peer = this.peers.get(address);
    if (!peer || !peer.dropToken) {
      throw new Error('Só é possível enviar para um dispositivo conectado.');
    }
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) throw new Error('Selecione um arquivo.');
    if (stat.size > MAX_UPLOAD_BYTES) {
      throw new Error('Arquivo maior que 50 MB (limite LAN Drop).');
    }
    const fileName = path.basename(filePath);
    const self = this.getSelfInfo();

    return new Promise((resolve, reject) => {
      const { host, port } = splitHostPort(address);
      const req = http.request(
        {
          hostname: host,
          port,
          path: `/api/drop?filename=${encodeURIComponent(fileName)}&from=${encodeURIComponent(self.deviceName)}`,
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Length': stat.size,
            'X-Tiggo-Token': peer.dropToken
          },
          timeout: 15000
        },
        (res) => {
          let body = '';
          res.on('data', (c) => (body += c));
          res.on('end', () => {
            if (res.statusCode >= 200 && res.statusCode < 300) {
              try {
                resolve(JSON.parse(body));
              } catch {
                resolve({ ok: true });
              }
            } else {
              reject(new Error(`Erro HTTP ${res.statusCode}: ${body}`));
            }
          });
        }
      );
      req.on('error', reject);
      req.on('timeout', () => {
        req.destroy(new Error('Tempo esgotado enviando arquivo.'));
      });
      fs.createReadStream(filePath).on('error', reject).pipe(req);
    });
  }

  handleHttp(req, res) {
    const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

    const remote = req.socket.remoteAddress || '';
    const deny = (code, error) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error }));
    };

    if (req.method === 'GET' && urlObj.pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, self: this.getSelfInfo() }));
      return;
    }

    // Hook endpoint for Claude Code / Antigravity / Codex / Gemini CLI
    if (req.method === 'POST' && urlObj.pathname === '/api/agent/permission') {
      // Only local agents (same machine) holding the hook token may ask.
      if (!isLoopback(remote)) return deny(403, 'Somente local');
      if (!safeEqual(req.headers['x-tiggo-token'], this.hookToken)) return deny(401, 'Token inválido');
      if (!String(req.headers['content-type'] || '').includes('application/json')) {
        return deny(415, 'Use application/json');
      }
      let body = '';
      let tooBig = false;
      req.on('data', (c) => {
        body += c;
        if (body.length > MAX_JSON_BYTES) {
          tooBig = true;
          req.destroy();
        }
      });
      req.on('end', async () => {
        if (tooBig) return;
        try {
          const raw = body ? JSON.parse(body) : {};
          const payload = {
            agent: String(raw.agent || 'Claude Code').slice(0, 60),
            project: String(raw.project || 'workspace').slice(0, 80),
            command: String(raw.command || raw.tool || 'Comando solicitado').slice(0, 2000),
            detail: String(raw.detail || '').slice(0, 300)
          };
          const { id, decisionPromise } = this.createPermissionRequest(payload);
          const wait = urlObj.searchParams.get('async') !== '1';
          if (!wait) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, id, status: 'pending' }));
            return;
          }
          const decision = await decisionPromise;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, id, decision }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: err.message }));
        }
      });
      return;
    }

    // LAN AirDrop file receiver
    if (req.method === 'POST' && urlObj.pathname === '/api/drop') {
      const token = req.headers['x-tiggo-token'];
      if (typeof token !== 'string' || !this.issuedTokens.has(token)) {
        return deny(401, 'Dispositivo não pareado');
      }
      if (Number(req.headers['content-length']) > MAX_UPLOAD_BYTES) {
        return deny(413, 'Arquivo excede 50 MB');
      }
      const rawName = urlObj.searchParams.get('filename') || `arquivo_${Date.now()}`;
      const safeName =
        path.basename(rawName).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/^\.+/, '_').slice(0, 180) ||
        `arquivo_${Date.now()}`;
      const from = String(urlObj.searchParams.get('from') || 'Dispositivo LAN').slice(0, 64);
      const dropDir = this.dropDir || path.join(os.homedir(), 'Downloads', 'TiggoDrop');
      if (!fs.existsSync(dropDir)) fs.mkdirSync(dropDir, { recursive: true });
      const targetPath = uniquePath(dropDir, safeName);
      const tmpPath = `${targetPath}.part`;
      const out = fs.createWriteStream(tmpPath);

      let total = 0;
      let failed = false;
      const fail = (code, error) => {
        if (failed) return;
        failed = true;
        out.destroy();
        fs.rm(tmpPath, { force: true }, () => {});
        if (!res.headersSent) deny(code, error);
        req.destroy();
      };
      req.on('data', (chunk) => {
        total += chunk.length;
        if (total > MAX_UPLOAD_BYTES) fail(413, 'Arquivo excede 50 MB');
      });
      req.on('aborted', () => fail(400, 'Envio interrompido'));
      out.on('error', (err) => fail(500, err.message));
      out.on('finish', () => {
        if (failed) return;
        fs.rename(tmpPath, targetPath, (err) => {
          if (err) return fail(500, err.message);
          this.emit('file-received', { fileName: path.basename(targetPath), filePath: targetPath, bytes: total, from });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, bytes: total }));
        });
      });
      req.pipe(out);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Not found' }));
  }
}

module.exports = { LanBridge };
