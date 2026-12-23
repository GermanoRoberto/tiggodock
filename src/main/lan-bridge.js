const http = require('http');
const dgram = require('dgram');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { WebSocketServer, WebSocket } = require('ws');
const { getLocalIPv4Addresses, getPlatformLabel } = require('./os-adapter');
const { connect, accept, newCode, cleanCode, codeKey } = require('./secure-channel');

const HOOK_PORT = 3847; // agents on this computer only
const DISCOVERY_PORT = 3848;
const LAN_PORT = 3849; // the other computer, encrypted; closed until the person turns it on
const MAGIC = 'TIGGO_ISLAND_V2';
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB LAN AirDrop limit
const MAX_JSON_BYTES = 64 * 1024;
const FILE_CHUNK = 256 * 1024;
const FILE_REPLY_MS = 60 * 1000;
const CODE_MS = 10 * 60 * 1000;
const MAX_HANDSHAKES = 20;
const MAX_DISCOVERED = 50;

const text = (v, max) => (typeof v === 'string' || typeof v === 'number' ? String(v).slice(0, max) : '');

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return ba.length === bb.length && ba.length > 0 && crypto.timingSafeEqual(ba, bb);
}

/** "192.168.0.10", "192.168.0.10:3849" or "[::1]:3849" -> { host, port } */
function splitHostPort(address, defaultPort = LAN_PORT) {
  const str = String(address || '').trim().replace(/^(?:https?|wss?):\/\//, '').replace(/\/.*$/, '');
  const v6 = str.match(/^\[([^\]]+)\](?::(\d+))?$/);
  if (v6) return { host: v6[1], port: Number(v6[2]) || defaultPort };
  const m = str.match(/^([^:]+):(\d+)$/);
  return m ? { host: m[1], port: Number(m[2]) } : { host: str, port: defaultPort };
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

function safeFileName(raw) {
  return path.basename(text(raw, 400).replace(/\\/g, '/')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/^\.+/, '_').slice(0, 180) || `arquivo_${Date.now()}`;
}

class LanBridge extends EventEmitter {
  constructor(store) {
    super();
    this.store = store;
    this.hookServer = null;
    this.wss = null;
    this.udpSocket = null;
    this.discoveryTimer = null;
    this.peers = new Map(); // deviceId -> { id, address, channel, info, incoming, pendingFiles, sending }
    this.discovered = new Map(); // deviceId -> { deviceId, deviceName, platform, address, lastSeen }
    this.pendingPermissions = new Map(); // id -> { req, resolve, timer }
    this.pairing = null; // { code, salt, secret, until } while a code is on screen
    this.handshakes = 0;
    this.lanError = null;
    this.hookToken = crypto.randomBytes(24).toString('hex');
  }

  getHookToken() {
    return this.hookToken;
  }

  get lanPort() {
    return this.store.getAll().lanPort || LAN_PORT;
  }

  getSelfInfo() {
    const st = this.store.getAll();
    return {
      deviceId: st.deviceId,
      deviceName: st.deviceName,
      platform: getPlatformLabel(),
      osPlatform: process.platform,
      port: this.lanPort,
      ips: getLocalIPv4Addresses().map((x) => x.address)
    };
  }

  /** The agents' door always opens, only for this computer; the network one only when the person wants it. */
  async start() {
    if (this.store.getAll().lanEnabled) await this.startLan();
    const port = this.store.getAll().port || HOOK_PORT;
    this.hookServer = http.createServer((req, res) => {
      try {
        this.handleHook(req, res);
      } catch {
        res.writeHead(400).end();
      }
    });
    await new Promise((resolve, reject) => {
      this.hookServer.once('error', reject);
      this.hookServer.listen(port, '127.0.0.1', resolve);
    });
    this.hookServer.on('error', () => {});
    return { port, self: this.getSelfInfo() };
  }

  stop() {
    this.stopLan();
    if (this.hookServer) {
      try { this.hookServer.close(); } catch {}
    }
  }

  async setLanEnabled(enabled) {
    this.store.update({ lanEnabled: Boolean(enabled) });
    if (enabled) await this.startLan();
    else this.stopLan();
    this.emitPeerSnapshot();
    return this.getPeerSnapshot();
  }

  async startLan() {
    if (this.wss) return;
    this.lanError = null;
    const wss = new WebSocketServer({
      port: this.lanPort,
      host: '0.0.0.0',
      maxPayload: 1024 * 1024,
      perMessageDeflate: false,
      // Browsers always send Origin; Tiggo never does
      verifyClient: ({ req }) => !req.headers.origin && this.handshakes < MAX_HANDSHAKES
    });
    this.wss = wss;
    wss.on('connection', (ws, req) => this.acceptPeer(ws, (req.socket.remoteAddress || '').replace(/^::ffff:/, '')));
    await new Promise((resolve) => {
      wss.once('listening', resolve);
      wss.on('error', (err) => {
        this.lanError = err.code === 'EADDRINUSE' ? `A porta ${this.lanPort} já está em uso por outro programa.` : err.message;
        if (this.wss === wss) this.wss = null;
        resolve();
      });
    });
    if (this.wss === wss) this.startUdpDiscovery();
  }

  stopLan() {
    this.pairing = null;
    if (this.discoveryTimer) clearInterval(this.discoveryTimer);
    this.discoveryTimer = null;
    if (this.udpSocket) {
      try { this.udpSocket.close(); } catch {}
    }
    this.udpSocket = null;
    this.discovered.clear();
    for (const peer of this.peers.values()) peer.channel.close();
    if (this.wss) {
      this.wss.clients.forEach((ws) => ws.terminate());
      try { this.wss.close(); } catch {}
    }
    this.wss = null;
  }

  // ------------------------------------------------------------ pairing
  /** A new one-time code to type on the other computer. Works once, for ten minutes. */
  async createPairCode() {
    if (!this.wss) return this.getPeerSnapshot();
    const code = newCode();
    const salt = crypto.randomBytes(16).toString('base64');
    const secret = await codeKey(code, salt);
    const pairing = { code, salt, secret, until: Date.now() + CODE_MS };
    this.pairing = pairing;
    setTimeout(() => {
      if (this.pairing !== pairing) return;
      this.pairing = null;
      this.emitPeerSnapshot();
    }, CODE_MS).unref();
    this.emitPeerSnapshot();
    return this.getPeerSnapshot();
  }

  async acceptPeer(ws, remoteIp) {
    ws.on('error', () => {});
    this.handshakes += 1;
    let link;
    try {
      link = await accept(ws, {
        id: this.store.getAll().deviceId,
        secretFor: (mode, clientId) => {
          if (mode === 'pair') return this.pairing && this.pairing.until > Date.now() ? this.pairing : null;
          const key = this.store.getPairKey(clientId);
          return key ? { secret: key, salt: 'known' } : null;
        }
      });
    } catch {
      return;
    } finally {
      this.handshakes -= 1;
    }
    let key = null;
    if (link.mode === 'pair') {
      // Someone else may have used this same code a moment ago
      if (!this.pairing || this.pairing.secret !== link.secret) return link.channel.close();
      this.pairing = null;
      key = crypto.randomBytes(32);
      this.store.savePaired({ id: link.id, key, name: link.id });
    }
    const host = remoteIp.includes(':') ? `[${remoteIp}]` : remoteIp;
    const peer = this.addPeer(link.id, link.channel, host);
    this.sendTo(peer, { type: 'hello', info: this.getSelfInfo(), key: key ? key.toString('base64') : undefined });
  }

  async connectToPeer(address, code = '') {
    if (!this.store.getAll().lanEnabled) return { ok: false, error: 'Ligue a conexão com outro computador primeiro.' };
    const { host, port } = splitHostPort(address);
    if (!host) return { ok: false, error: 'Digite o IP do outro computador.' };
    const typed = cleanCode(code);
    if (typed && typed.length !== 10) return { ok: false, error: 'O código tem 10 letras e números.' };
    const full = `${host.includes(':') ? `[${host}]` : host}:${port}`;

    let ws;
    try {
      ws = await new Promise((resolve, reject) => {
        const sock = new WebSocket(`ws://${full}`, { handshakeTimeout: 5000, perMessageDeflate: false, maxPayload: 1024 * 1024 });
        sock.once('open', () => resolve(sock));
        sock.on('error', reject);
      });
    } catch {
      return { ok: false, error: `Não encontrei o Tiggo em ${full}. Nos dois computadores, confira se o Tiggo está atualizado e com a conexão ligada.` };
    }

    let link;
    try {
      link = await connect(ws, {
        id: this.store.getAll().deviceId,
        mode: typed ? 'pair' : 'known',
        secretFor: async (serverId, salt) => (typed ? codeKey(typed, salt) : this.store.getPairKey(serverId))
      });
    } catch (err) {
      const errors = {
        secret: 'O código não confere ou já venceu. Gere outro no outro computador.',
        unknown: 'Estes computadores ainda não estão pareados. Clique em "Mostrar código" no outro e digite aqui.'
      };
      return { ok: false, error: errors[err.code] || err.message };
    }

    return new Promise((resolve) => {
      const peer = this.addPeer(link.id, link.channel, full);
      const timer = setTimeout(() => finish({ ok: false, error: 'O outro computador não respondeu.' }), 5000);
      const finish = (result) => {
        clearTimeout(timer);
        peer.onHello = null;
        if (!result.ok) link.channel.close();
        resolve(result);
      };
      peer.onHello = (msg) => {
        const key = typeof msg.key === 'string' ? Buffer.from(msg.key, 'base64') : null;
        if (typed) {
          if (!key || key.length !== 32) return finish({ ok: false, error: 'O pareamento não terminou. Gere outro código.' });
          this.store.savePaired({ id: link.id, key, name: peer.info.deviceName, address: full });
        }
        finish({ ok: true, address: full, id: link.id, name: peer.info.deviceName });
      };
      ws.once('close', () => peer.onHello && finish({ ok: false, error: 'Conexão encerrada pelo outro computador.' }));
      this.sendTo(peer, { type: 'hello', info: this.getSelfInfo() });
    });
  }

  addPeer(id, channel, address) {
    const old = this.peers.get(id);
    const peer = { id, address, channel, info: { deviceName: address, platform: '' }, incoming: null, pendingFiles: new Map(), sending: Promise.resolve() };
    this.peers.set(id, peer);
    if (old) old.channel.close();
    channel.ws.on('close', () => {
      this.dropIncoming(peer);
      for (const done of peer.pendingFiles.values()) done({ ok: false, error: 'Conexão encerrada.' });
      if (this.peers.get(id) === peer) this.peers.delete(id);
      this.emitPeerSnapshot();
    });
    channel.listen((msg) => this.handlePeerMessage(peer, msg), (buf) => this.receiveChunk(peer, buf));
    return peer;
  }

  disconnectPeer(id) {
    const peer = this.peers.get(id);
    if (peer) {
      this.peers.delete(id);
      peer.channel.close();
      this.emitPeerSnapshot();
    }
    return { ok: true };
  }

  /** Undo the pairing: the other computer needs a new code to come back. */
  forgetPeer(id) {
    this.store.forgetPaired(id);
    this.disconnectPeer(id);
    this.emitPeerSnapshot();
    return this.getPeerSnapshot();
  }

  // ------------------------------------------------------------ discovery
  startUdpDiscovery() {
    try {
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      this.udpSocket = sock;
      sock.on('error', () => {});
      sock.on('message', (buf, rinfo) => {
        try {
          const data = JSON.parse(buf.toString('utf8'));
          const deviceId = text(data.deviceId, 64);
          if (data.magic !== MAGIC || !deviceId || deviceId === this.store.getAll().deviceId) return;
          if (!this.discovered.has(deviceId) && this.discovered.size >= MAX_DISCOVERED) return;
          const port = Number(data.port);
          this.discovered.set(deviceId, {
            deviceId,
            deviceName: text(data.deviceName, 64) || rinfo.address,
            platform: text(data.platform, 40),
            address: `${rinfo.address}:${port > 0 && port < 65536 ? port : LAN_PORT}`,
            lastSeen: Date.now()
          });
          this.emitPeerSnapshot();
        } catch {}
      });
      sock.bind(DISCOVERY_PORT, () => {
        try { sock.setBroadcast(true); } catch {}
        const broadcast = () => {
          const { deviceId, deviceName, platform, port } = this.getSelfInfo();
          const payload = Buffer.from(JSON.stringify({ magic: MAGIC, deviceId, deviceName, platform, port }));
          try {
            sock.send(payload, 0, payload.length, DISCOVERY_PORT, '255.255.255.255');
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

  // ------------------------------------------------------------ messages
  sendTo(peer, obj) {
    return peer.channel.send(obj).catch(() => {});
  }

  broadcastToPeers(obj) {
    for (const peer of this.peers.values()) this.sendTo(peer, obj);
  }

  /** Everything here came from a paired computer, but types and sizes are still checked. */
  handlePeerMessage(peer, msg) {
    if (!msg || typeof msg !== 'object') return;
    const from = peer.info.deviceName;
    switch (msg.type) {
      case 'hello': {
        const info = msg.info || {};
        peer.info = { deviceName: text(info.deviceName, 64) || peer.address, platform: text(info.platform, 40) || 'Remoto' };
        this.store.renamePaired(peer.id, peer.info.deviceName);
        if (peer.onHello) peer.onHello(msg);
        this.emitPeerSnapshot();
        return;
      }
      case 'agent_permission_request': {
        const p = msg.payload || {};
        if (!/^[a-f0-9]{12}$/.test(p.id) || this.pendingPermissions.has(p.id)) return;
        this.emit('agent-permission', {
          id: p.id,
          agent: text(p.agent, 60) || 'Agente',
          project: text(p.project, 80),
          command: text(p.command, MAX_JSON_BYTES),
          detail: text(p.detail, 300),
          originDevice: from,
          createdAt: Date.now(),
          remote: true
        });
        return;
      }
      case 'agent_permission_decision':
        if (['allow', 'deny', 'timeout'].includes(msg.decision)) this.resolvePermission(text(msg.id, 64), msg.decision, true);
        return;
      case 'clipboard_sync':
        if (typeof msg.text === 'string') this.emit('remote-clipboard', { text: msg.text, from });
        return;
      case 'ping_wave':
        this.emit('remote-wave', { from, platform: peer.info.platform });
        return;
      case 'notification_mirror': {
        const n = msg.notif || {};
        this.emit('remote-notification', {
          notif: {
            id: `${peer.id}:${text(n.id, 40)}`,
            app: text(n.app, 60) || 'Aviso',
            category: text(n.category, 20),
            title: text(n.title, 120),
            body: text(n.body, 240),
            arrivalTime: Date.now(),
            fromDevice: from,
            remote: true
          }
        });
        return;
      }
      case 'file_start':
        this.receiveFile(peer, msg);
        return;
      case 'file_end':
        this.finishFile(peer, msg);
        return;
      case 'file_result': {
        const done = peer.pendingFiles.get(msg.id);
        if (done) done({ ok: msg.ok === true, error: text(msg.error, 200) || 'O outro computador recusou o arquivo.' });
        return;
      }
      default:
    }
  }

  emitPeerSnapshot() {
    this.emit('peers-updated', this.getPeerSnapshot());
  }

  getPeerSnapshot() {
    const paired = this.store.listPaired();
    return {
      enabled: Boolean(this.store.getAll().lanEnabled),
      error: this.lanError,
      self: this.getSelfInfo(),
      pairing: this.pairing ? { code: this.pairing.code, until: this.pairing.until } : null,
      connected: Array.from(this.peers.values()).map((p) => ({ id: p.id, address: p.address, ...p.info })),
      discovered: Array.from(this.discovered.values())
        .filter((d) => !this.peers.has(d.deviceId))
        .map((d) => ({ ...d, paired: paired.some((p) => p.id === d.deviceId) })),
      paired: paired.filter((p) => !this.peers.has(p.id))
    };
  }

  createPermissionRequest(payload) {
    const id = crypto.randomBytes(6).toString('hex');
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
    // Sync to connected Mac/Windows peers so you can approve from either machine!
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

  sendClipboardToPeers(content) {
    this.broadcastToPeers({ type: 'clipboard_sync', text: String(content || '').slice(0, 200000) });
    return { ok: true, count: this.peers.size };
  }

  sendWaveToPeers() {
    this.broadcastToPeers({ type: 'ping_wave' });
    return { ok: true, count: this.peers.size };
  }

  sendNotificationToPeers(notif) {
    this.broadcastToPeers({ type: 'notification_mirror', notif });
    return { ok: true, count: this.peers.size };
  }

  // ------------------------------------------------------------ files
  sendFileToPeer(id, filePath) {
    const peer = this.peers.get(id);
    if (!peer) return Promise.reject(new Error('Só é possível enviar para um dispositivo conectado.'));
    // One at a time: the pieces on the wire always belong to the file announced last
    const job = peer.sending.then(() => this.sendFileNow(peer, filePath));
    peer.sending = job.catch(() => {});
    return job;
  }

  async sendFileNow(peer, filePath) {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) throw new Error('Selecione um arquivo.');
    if (stat.size > MAX_UPLOAD_BYTES) throw new Error('Arquivo maior que 50 MB (limite LAN Drop).');
    const id = crypto.randomBytes(6).toString('hex');
    let timer;
    let refused = false;
    const reply = new Promise((resolve) => peer.pendingFiles.set(id, (r) => { refused = !r.ok; resolve(r); }));
    try {
      await peer.channel.send({ type: 'file_start', id, name: path.basename(filePath), size: stat.size });
      for await (const chunk of fs.createReadStream(filePath, { highWaterMark: FILE_CHUNK })) {
        if (refused) break;
        await peer.channel.sendData(chunk);
      }
      if (!refused) await peer.channel.send({ type: 'file_end', id });
      const late = new Promise((resolve) => { timer = setTimeout(() => resolve({ ok: false, error: 'Tempo esgotado enviando arquivo.' }), FILE_REPLY_MS); });
      const result = await Promise.race([reply, late]);
      if (!result.ok) throw new Error(result.error);
      return { ok: true, bytes: stat.size };
    } finally {
      clearTimeout(timer);
      peer.pendingFiles.delete(id);
    }
  }

  receiveFile(peer, msg) {
    this.dropIncoming(peer);
    const id = text(msg.id, 20);
    const size = Number(msg.size);
    if (!(size >= 0 && size <= MAX_UPLOAD_BYTES)) {
      this.sendTo(peer, { type: 'file_result', id, ok: false, error: 'Arquivo excede 50 MB' });
      return;
    }
    const dir = this.dropDir || path.join(os.homedir(), 'Downloads', 'TiggoDrop');
    try {
      fs.mkdirSync(dir, { recursive: true });
      const target = uniquePath(dir, safeFileName(msg.name));
      const incoming = { id, size, total: 0, target, tmp: `${target}.part`, out: null };
      incoming.out = fs.createWriteStream(incoming.tmp);
      incoming.out.on('error', (err) => this.failFile(peer, incoming, err.message));
      peer.incoming = incoming;
    } catch (err) {
      this.sendTo(peer, { type: 'file_result', id, ok: false, error: err.message });
    }
  }

  receiveChunk(peer, buf) {
    const f = peer.incoming;
    if (!f) return;
    f.total += buf.length;
    if (f.total > f.size) return this.failFile(peer, f, 'O arquivo mudou durante o envio');
    f.out.write(buf);
  }

  finishFile(peer, msg) {
    const f = peer.incoming;
    if (!f || f.id !== msg.id) return;
    if (f.total !== f.size) return this.failFile(peer, f, 'O arquivo chegou incompleto');
    peer.incoming = null;
    f.out.end(() => {
      try {
        if (fs.existsSync(f.target)) f.target = uniquePath(path.dirname(f.target), path.basename(f.target));
        fs.renameSync(f.tmp, f.target);
      } catch (err) {
        fs.rm(f.tmp, { force: true }, () => {});
        this.sendTo(peer, { type: 'file_result', id: f.id, ok: false, error: err.message });
        return;
      }
      this.emit('file-received', { fileName: path.basename(f.target), filePath: f.target, bytes: f.total, from: peer.info.deviceName });
      this.sendTo(peer, { type: 'file_result', id: f.id, ok: true });
    });
  }

  failFile(peer, f, error) {
    if (peer.incoming !== f) return;
    this.dropIncoming(peer);
    this.sendTo(peer, { type: 'file_result', id: f.id, ok: false, error });
  }

  dropIncoming(peer) {
    const f = peer.incoming;
    if (!f) return;
    peer.incoming = null;
    f.out.destroy();
    f.out.once('close', () => fs.rm(f.tmp, { force: true }, () => {}));
  }

  // ------------------------------------------------------------ agents on this computer
  /** Hook endpoint for Claude Code / Antigravity / Codex / Gemini CLI. */
  handleHook(req, res) {
    const answer = (code, body) => {
      if (res.headersSent || res.destroyed) return;
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const [pathname, query = ''] = String(req.url).split('?');
    if (req.method !== 'POST' || pathname !== '/api/agent/permission') return answer(404, { ok: false, error: 'Not found' });
    // Only agents of this person, who can read the token file
    if (!safeEqual(req.headers['x-tiggo-token'], this.hookToken)) return answer(401, { ok: false, error: 'Token inválido' });
    if (!String(req.headers['content-type'] || '').includes('application/json')) return answer(415, { ok: false, error: 'Use application/json' });

    const chunks = [];
    let size = 0;
    req.on('error', () => {});
    req.on('data', (c) => {
      size += c.length;
      if (size <= MAX_JSON_BYTES) chunks.push(c);
    });
    req.on('end', async () => {
      // Too long to be read on the island: the agent asks in its own window
      if (size > MAX_JSON_BYTES) return answer(413, { ok: false, error: 'Pedido grande demais' });
      try {
        const raw = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        const { id, decisionPromise } = this.createPermissionRequest({
          agent: String(raw.agent || 'Claude Code').slice(0, 60),
          project: String(raw.project || 'workspace').slice(0, 80),
          command: String(raw.command || raw.tool || 'Comando solicitado'), // never cut: the person approves all of it
          detail: String(raw.detail || '').slice(0, 300)
        });
        if (new URLSearchParams(query).get('async') === '1') return answer(200, { ok: true, id, status: 'pending' });
        answer(200, { ok: true, id, decision: await decisionPromise });
      } catch (err) {
        answer(400, { ok: false, error: err.message });
      }
    });
  }
}

module.exports = { LanBridge, splitHostPort };
