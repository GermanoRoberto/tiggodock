// Encrypted link between two Tiggos on the local network, over a WebSocket.
//
// Handshake (JSON text frames), then AES-256-GCM binary frames, one key per direction:
//   client -> hs1 { v, mode, id, eph }          mode: "pair" (code on screen) | "known" (paired before)
//   server -> hs2 { id, eph, salt, mac }
//   client -> hs3 { mac }
// Both sides mix an ephemeral X25519 exchange with a secret they already share: the one-time code
// (through scrypt) or the random key saved when they were paired. Each proves it knows that secret
// before anything else is accepted, and recorded traffic can't be opened later.
const crypto = require('crypto');
const { promisify } = require('util');

const scrypt = promisify(crypto.scrypt);
const VERSION = 2;
const HANDSHAKE_MS = 8000;
const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'; // 32 symbols, no 0/O/1/I
const JSON_FRAME = 0;
const DATA_FRAME = 1;

class LinkError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code; // 'timeout' | 'secret' | 'unknown' | 'closed' | 'protocol'
  }
}
const CLOSE = { timeout: 4001, secret: 4003, unknown: 4004, protocol: 4005 };

/** Ten random symbols (50 bits), written as ABCDE-FGHJK. */
function newCode() {
  const s = Array.from(crypto.randomBytes(10), (b) => CODE_ALPHABET[b % 32]).join('');
  return `${s.slice(0, 5)}-${s.slice(5)}`;
}
const cleanCode = (code) => String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const codeKey = (code, salt) => scrypt(cleanCode(code), Buffer.from(salt, 'base64'), 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });

const str = (v, max = 200) => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : null);

function ephemeral() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  return { privateKey, pub: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') };
}

function deriveKeys(privateKey, otherPub, secret, transcript) {
  const publicKey = crypto.createPublicKey({ key: Buffer.from(otherPub, 'base64'), format: 'der', type: 'spki' });
  if (publicKey.asymmetricKeyType !== 'x25519') throw new LinkError('protocol', 'chave inválida');
  const shared = crypto.diffieHellman({ privateKey, publicKey });
  const hash = crypto.createHash('sha256').update(JSON.stringify(transcript)).digest();
  const out = Buffer.from(crypto.hkdfSync('sha256', Buffer.concat([shared, secret]), hash, 'tiggo-lan-v2', 128));
  const mac = (key) => crypto.createHmac('sha256', key).update(hash).digest('base64');
  return { serverMac: mac(out.subarray(0, 32)), clientMac: mac(out.subarray(32, 64)), toServer: out.subarray(64, 96), toClient: out.subarray(96, 128) };
}

function sameMac(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

const nonce = (n) => {
  const b = Buffer.alloc(12);
  b.writeBigUInt64BE(BigInt(n), 4);
  return b;
};

/** What both sides use once the handshake is done. Frames only open in the order they were sent. */
class Channel {
  constructor(ws, sendKey, readKey) {
    this.ws = ws;
    this.sendKey = sendKey;
    this.readKey = readKey;
    this.sent = 0;
    this.read = 0;
    this.waiting = []; // frames that arrive before listen()
    this.onFrame = (type, body) => this.waiting.push([type, body]);
  }

  listen(onJson, onData) {
    this.onFrame = (type, body) => {
      if (type === DATA_FRAME) onData(body);
      else if (type === JSON_FRAME) onJson(JSON.parse(body.toString('utf8')));
    };
    for (const [type, body] of this.waiting.splice(0)) this.onFrame(type, body);
  }

  /** Resolves when the frame left for the network (so big files don't pile up in memory). */
  sendFrame(type, body) {
    if (this.ws.readyState !== 1) return Promise.reject(new LinkError('closed', 'Conexão encerrada.'));
    const c = crypto.createCipheriv('aes-256-gcm', this.sendKey, nonce(this.sent++));
    const frame = Buffer.concat([c.update(Buffer.from([type])), c.update(body), c.final(), c.getAuthTag()]);
    return new Promise((resolve, reject) => this.ws.send(frame, { binary: true }, (err) => (err ? reject(err) : resolve())));
  }

  send(obj) {
    return this.sendFrame(JSON_FRAME, Buffer.from(JSON.stringify(obj)));
  }

  sendData(buf) {
    return this.sendFrame(DATA_FRAME, buf);
  }

  receive(frame) {
    if (frame.length < 17) throw new LinkError('protocol', 'quadro inválido');
    const d = crypto.createDecipheriv('aes-256-gcm', this.readKey, nonce(this.read++));
    d.setAuthTag(frame.subarray(frame.length - 16));
    const plain = Buffer.concat([d.update(frame.subarray(0, frame.length - 16)), d.final()]);
    this.onFrame(plain[0], plain.subarray(1));
  }

  close() {
    try { this.ws.close(); } catch {}
  }
}

/** Shared plumbing: feeds text frames to `step` until it returns a Channel, then decrypts binary ones. */
function run(ws, start, step) {
  return new Promise((resolve, reject) => {
    let channel = null;
    let busy = false;
    const timer = setTimeout(() => fail(new LinkError('timeout', 'O outro computador não respondeu.')), HANDSHAKE_MS);
    function fail(err) {
      clearTimeout(timer);
      try { ws.close(CLOSE[err.code] || CLOSE.protocol); } catch {}
      reject(err);
    }
    ws.on('message', async (data, isBinary) => {
      try {
        if (channel) {
          if (!isBinary) throw new LinkError('protocol', 'quadro sem criptografia');
          channel.receive(data);
          return;
        }
        if (isBinary || busy || data.length > 4096) throw new LinkError('protocol', 'resposta inesperada');
        busy = true;
        // The step tells about the channel before its last message goes out, so no reply can arrive too early
        const done = await step(JSON.parse(data.toString('utf8')), (c) => (channel = c));
        busy = false;
        if (done) {
          clearTimeout(timer);
          resolve(done);
        }
      } catch (err) {
        fail(err instanceof LinkError ? err : new LinkError('protocol', 'O outro computador respondeu de um jeito inesperado.'));
      }
    });
    ws.on('close', (code) => {
      const name = Object.keys(CLOSE).find((k) => CLOSE[k] === code) || 'closed';
      clearTimeout(timer);
      reject(new LinkError(name, 'Conexão encerrada pelo outro computador.'));
    });
    ws.on('error', () => fail(new LinkError('closed', 'Conexão perdida.')));
    start();
  });
}

/**
 * Dialing side. `secretFor(serverId, salt)` gives the shared secret (Buffer) or null.
 * Resolves with { channel, id } once the other side proved it knows the same secret.
 */
function connect(ws, { id, mode, secretFor }) {
  const eph = ephemeral();
  const start = () => ws.send(JSON.stringify({ t: 'hs1', v: VERSION, mode, id, eph: eph.pub }));
  return run(ws, start, async (msg, ready) => {
    const [serverId, serverEph, salt] = [str(msg.id, 64), str(msg.eph), str(msg.salt)];
    if (msg.t !== 'hs2' || !serverId || !serverEph || !salt) throw new LinkError('protocol', 'resposta inesperada');
    if (serverId === id) throw new LinkError('protocol', 'Esse endereço é deste mesmo computador.');
    const secret = await secretFor(serverId, salt);
    if (!secret) throw new LinkError('unknown', 'Este computador ainda não foi pareado.');
    const k = deriveKeys(eph.privateKey, serverEph, secret, [VERSION, mode, id, eph.pub, serverId, serverEph, salt]);
    if (!sameMac(msg.mac, k.serverMac)) throw new LinkError('secret', 'O código não confere.');
    const channel = new Channel(ws, k.toServer, k.toClient);
    ready(channel);
    ws.send(JSON.stringify({ t: 'hs3', mac: k.clientMac }));
    return { channel, id: serverId };
  });
}

/**
 * Listening side. `secretFor(mode, clientId)` gives { secret, salt } or null.
 * Resolves with { channel, id, mode }.
 */
function accept(ws, { id, secretFor }) {
  let keys = null;
  let hello = null;
  return run(ws, () => {}, async (msg, ready) => {
    if (!keys) {
      const [mode, clientId, clientEph] = [msg.mode === 'pair' ? 'pair' : 'known', str(msg.id, 64), str(msg.eph)];
      if (msg.t !== 'hs1' || msg.v !== VERSION || !clientId || !clientEph) throw new LinkError('protocol', 'pedido inesperado');
      const known = secretFor(mode, clientId);
      if (!known) throw new LinkError(mode === 'pair' ? 'secret' : 'unknown', 'Sem código ativo.');
      const eph = ephemeral();
      keys = deriveKeys(eph.privateKey, clientEph, known.secret, [VERSION, mode, clientId, clientEph, id, eph.pub, known.salt]);
      hello = { mode, id: clientId, secret: known.secret };
      ws.send(JSON.stringify({ t: 'hs2', id, eph: eph.pub, salt: known.salt, mac: keys.serverMac }));
      return null;
    }
    if (msg.t !== 'hs3' || !sameMac(msg.mac, keys.clientMac)) throw new LinkError('secret', 'O código não confere.');
    const channel = new Channel(ws, keys.toClient, keys.toServer);
    ready(channel);
    return { channel, ...hello };
  });
}

module.exports = { connect, accept, newCode, cleanCode, codeKey, LinkError };
