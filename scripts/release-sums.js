#!/usr/bin/env node
// Writes dist/SHA256SUMS-{version}.txt for the files the auto-updater installs
// (and the other release files), in the "hash  name" format of sha256sum.
// Usage: node scripts/release-sums.js [distDir]
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const version = require('../package.json').version;
const dist = path.resolve(process.argv[2] || 'dist');
const wanted = (name) =>
  name.includes(`-${version}`) && /\.(exe|zip|dmg)$/i.test(name) && !name.endsWith('.blockmap');

const files = fs.readdirSync(dist).filter(wanted).sort();
if (files.length === 0) {
  console.error(`Nenhum instalador ${version} em ${dist}`);
  process.exit(1);
}
const lines = files.map((name) => {
  const hash = crypto.createHash('sha256').update(fs.readFileSync(path.join(dist, name))).digest('hex');
  return `${hash}  ${name}`;
});
const out = path.join(dist, `SHA256SUMS-${version}.txt`);
fs.writeFileSync(out, lines.join('\n') + '\n');
console.log(`${out}\n${lines.join('\n')}`);
