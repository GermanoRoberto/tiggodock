#!/usr/bin/env node
// Writes dist/SHA256SUMS-{version}.txt for the release files, in the "hash  name" format of
// sha256sum, and signs it (SHA256SUMS-{version}.txt.sig). The updater needs both.
// Usage: node scripts/release-sums.js [distDir]
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { readKey, publicOf, KEY_FILE } = require('./release-key');
const { assetName } = require('../src/main/updater');

const pkg = require('../package.json');

function writeSums(dist, { version = pkg.version, trusted = pkg.updateKeys || [], keyFile = KEY_FILE } = {}) {
  const wanted = (name) => name.includes(`-${version}`) && /\.(exe|zip|dmg)$/i.test(name);
  const files = fs.readdirSync(dist).filter(wanted).sort();
  if (files.length === 0) throw new Error(`Nenhum instalador ${version} em ${dist}`);
  // Every version goes out for Windows and Mac together
  const missing = [['win32', 'x64'], ['darwin', 'x64'], ['darwin', 'arm64']].map(([os, arch]) => assetName(version, os, arch)).filter((n) => !files.includes(n));
  if (missing.length > 0) throw new Error(`Falta ${missing.join(', ')} em ${dist}. Rode "npm run dist" para gerar Windows e Mac.`);
  if (!fs.existsSync(keyFile)) throw new Error(`Chave de assinatura não encontrada em ${keyFile}`);
  const key = readKey(keyFile);
  // A release signed with a key the app doesn't know would never be installed
  if (!trusted.includes(publicOf(key))) throw new Error('A chave deste computador não é a que está em updateKeys (package.json).');

  const lines = files.map((name) => {
    const hash = crypto.createHash('sha256').update(fs.readFileSync(path.join(dist, name))).digest('hex');
    return `${hash}  ${name}`;
  });
  const out = path.join(dist, `SHA256SUMS-${version}.txt`);
  const text = Buffer.from(lines.join('\n') + '\n');
  fs.writeFileSync(out, text);
  fs.writeFileSync(`${out}.sig`, crypto.sign(null, text, key).toString('base64') + '\n');
  return { out, lines };
}

if (require.main === module) {
  try {
    const { out, lines } = writeSums(path.resolve(process.argv[2] || 'dist'));
    console.log(`${out}\n${out}.sig\n${lines.join('\n')}`);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}

module.exports = { writeSums };
