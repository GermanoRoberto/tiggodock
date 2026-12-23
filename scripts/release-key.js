#!/usr/bin/env node
// Creates the key that signs Tiggo's releases, once, on the release computer.
// Usage: node release-key.js        (prints the public part; safe to run again)
// The private part stays in ~/.tiggo-release and must never go to the repository, a message or a build.
// Needs only Node, so this file can be copied and run by itself.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const KEY_FILE = path.join(process.env.TIGGO_KEY_DIR || path.join(os.homedir(), '.tiggo-release'), 'update-key.pem');

const publicOf = (key) => crypto.createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64');

function readKey(file = KEY_FILE) {
  return crypto.createPrivateKey(fs.readFileSync(file, 'utf8'));
}

function createKey(file = KEY_FILE) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32') {
    // Only this person's Windows user may open the folder
    execFileSync('icacls', [dir, '/inheritance:r', '/grant:r', `${os.userInfo().username}:(OI)(CI)F`], { stdio: 'ignore' });
  }
  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  // "wx" never replaces an existing key: losing it would stop every automatic update
  fs.writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }), { flag: 'wx', mode: 0o600 });
}

if (require.main === module) {
  if (!fs.existsSync(KEY_FILE)) createKey();
  console.log(`Chave guardada em: ${KEY_FILE}`);
  console.log('Faça uma cópia desse arquivo em um pendrive ou gerenciador de senhas.');
  console.log(`Parte pública: ${publicOf(readKey())}`);
}

module.exports = { KEY_FILE, readKey, createKey, publicOf };
