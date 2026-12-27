#!/usr/bin/env node
// Builds dist/Tiggo-{version}-mac-{x64,arm64}.zip on any system, Windows included.
// electron-builder refuses to build for the Mac on Windows, where symlinks and executable bits
// would be lost on disk. So the app is never unpacked: the official Electron zip is rewritten
// entry by entry, with the same app.asar that goes into the Windows installer.
// Usage: node scripts/build-mac.js [resourcesDir] (after the Windows build)
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const plist = require('plist');
const asar = require('@electron/asar');
const afterPack = require('./after-pack');

const ROOT = path.join(__dirname, '..');
const pkg = require('../package.json');
const NAME = pkg.build.productName;
const ID = pkg.build.appId;
const ARCHS = ['x64', 'arm64'];
const FRAMEWORK = 'Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework';
const FILE = 0o100644;
const DIR = 0o40755;

/** Entries of a zip, with their data still compressed. */
function readZip(buf) {
  const end = buf.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
  if (end < 0) throw new Error('zip do Electron inválido');
  const count = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  const entries = [];
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('zip do Electron inválido');
    const nameLen = buf.readUInt16LE(p + 28);
    const size = buf.readUInt32LE(p + 20);
    const local = buf.readUInt32LE(p + 42);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    entries.push({
      name: buf.toString('utf8', p + 46, p + 46 + nameLen),
      method: buf.readUInt16LE(p + 10),
      time: buf.readUInt32LE(p + 12),
      crc: buf.readUInt32LE(p + 16),
      size: buf.readUInt32LE(p + 24),
      mode: buf.readUInt32LE(p + 38) >>> 16,
      packed: buf.subarray(start, start + size)
    });
    p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  return entries;
}

/** Zip with Unix modes, so symlinks and executables survive wherever it was written. */
function writeZip(entries) {
  const body = [];
  const central = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name);
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(0x800, 2); // UTF-8 names
    common.writeUInt16LE(e.method, 4);
    common.writeUInt32LE(e.time, 6);
    common.writeUInt32LE(e.crc, 10);
    common.writeUInt32LE(e.packed.length, 14);
    common.writeUInt32LE(e.size, 18);
    common.writeUInt16LE(name.length, 22);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE((e.mode << 16) >>> 0, 6);
    tail.writeUInt32LE(offset, 10);
    body.push(Buffer.from('PK\x03\x04', 'latin1'), common, name, e.packed);
    central.push(Buffer.from('PK\x01\x02\x14\x03', 'latin1'), common, tail, name);
    offset += 30 + name.length + e.packed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 'latin1');
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...body, directory, end]);
}

const unpack = (e) => (e.method === 0 ? e.packed : zlib.inflateRawSync(e.packed));

function pack(name, data, mode, time) {
  const packed = zlib.deflateRawSync(data);
  return { name, mode, time, method: 8, crc: zlib.crc32(data), size: data.length, packed };
}

/** Same switches as the Windows build (after-pack.js), applied to the framework binary. */
async function setFuses(data) {
  const { flipFuses } = await import('@electron/fuses');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tiggo-mac-'));
  try {
    const file = path.join(tmp, 'framework');
    fs.writeFileSync(file, data);
    await afterPack({ electronPlatformName: 'darwin', packager: { addElectronFuses: (_, config) => flipFuses(file, config) } });
    return fs.readFileSync(file);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function mainPlist(text, asarFile) {
  const header = asar.getRawHeader(asarFile).headerString;
  return plist.build({
    ...plist.parse(text),
    CFBundleDisplayName: NAME,
    CFBundleExecutable: NAME,
    CFBundleIconFile: 'icon.icns',
    CFBundleIdentifier: ID,
    CFBundleName: NAME,
    CFBundleShortVersionString: pkg.version,
    CFBundleVersion: pkg.version,
    LSApplicationCategoryType: pkg.build.mac.category,
    NSHumanReadableCopyright: `Copyright © ${new Date().getFullYear()} ${pkg.author}`,
    ElectronAsarIntegrity: {
      'Resources/app.asar': { algorithm: 'SHA256', hash: crypto.createHash('sha256').update(header).digest('hex') }
    }
  });
}

/** suffix is "", " (GPU)", " (Plugin)" or " (Renderer)". */
function helperPlist(text, suffix) {
  const kind = suffix.replace(/[^a-z]/gi, '');
  return plist.build({
    ...plist.parse(text),
    CFBundleDisplayName: `${NAME} Helper${suffix}`,
    CFBundleExecutable: `${NAME} Helper${suffix}`,
    CFBundleIdentifier: `${ID}.helper${kind ? `.${kind}` : ''}`,
    CFBundleVersion: pkg.version
  });
}

async function buildApp(electron, resources) {
  const asarFile = path.join(resources, 'app.asar');
  const out = [];
  let time = 0;
  for (const e of electron) {
    if (e.name === 'LICENSE') out.push({ ...e, name: `${NAME}.app/Contents/Resources/LICENSE.electron.txt` });
    if (e.name === 'LICENSES.chromium.html') out.push({ ...e, name: `${NAME}.app/Contents/Resources/${e.name}` });
    if (!e.name.startsWith('Electron.app/')) continue;
    time = e.time;
    const inside = e.name.slice('Electron.app/'.length);
    if (/^Contents\/Resources\/(default_app\.asar|electron\.icns)$/.test(inside) || inside.startsWith('Contents/_CodeSignature/')) continue;
    const name = `${NAME}.app/${inside
      .replace(/^Contents\/MacOS\/Electron$/, `Contents/MacOS/${NAME}`)
      .replace(/^(Contents\/Frameworks\/)Electron( Helper[^/]*\.app)/, `$1${NAME}$2`)
      .replace(/(\.app\/Contents\/MacOS\/)Electron( Helper)/, `$1${NAME}$2`)}`;
    const helper = inside.match(/^Contents\/Frameworks\/Electron Helper([^/]*)\.app\/Contents\/Info\.plist$/);
    if (inside === 'Contents/Info.plist') out.push(pack(name, Buffer.from(mainPlist(unpack(e).toString(), asarFile)), e.mode, time));
    else if (helper) out.push(pack(name, Buffer.from(helperPlist(unpack(e).toString(), helper[1])), e.mode, time));
    else if (inside === FRAMEWORK) out.push(pack(name, await setFuses(unpack(e)), e.mode, time));
    else out.push({ ...e, name });
  }

  const add = (from, to) => {
    if (fs.statSync(from).isDirectory()) {
      out.push({ ...pack(`${to}/`, Buffer.alloc(0), DIR, time), method: 0, packed: Buffer.alloc(0) });
      for (const n of fs.readdirSync(from).sort()) add(path.join(from, n), `${to}/${n}`);
    } else out.push(pack(to, fs.readFileSync(from), FILE, time));
  };
  const target = `${NAME}.app/Contents/Resources`;
  add(asarFile, `${target}/app.asar`);
  add(`${asarFile}.unpacked`, `${target}/app.asar.unpacked`);
  add(path.join(ROOT, 'assets/icon.icns'), `${target}/icon.icns`);

  const names = new Set(out.map((e) => e.name));
  for (const need of [`Contents/MacOS/${NAME}`, 'Contents/Info.plist', FRAMEWORK, ...['', ' (GPU)', ' (Plugin)', ' (Renderer)'].map((s) => `Contents/Frameworks/${NAME} Helper${s}.app/Contents/MacOS/${NAME} Helper${s}`)]) {
    if (!names.has(`${NAME}.app/${need}`)) throw new Error(`O Electron mudou de formato: falta ${need}`);
  }
  return out;
}

async function buildMac({ resources = path.join(ROOT, 'dist/win-unpacked/resources'), dist = path.join(ROOT, 'dist') } = {}) {
  const packed = JSON.parse(asar.extractFile(path.join(resources, 'app.asar'), 'package.json'));
  if (packed.version !== pkg.version) throw new Error(`A pasta ${resources} é da versão ${packed.version}, não da ${pkg.version}. Gere o Windows de novo.`);
  const { downloadArtifact } = await import('@electron/get');
  const files = [];
  for (const arch of ARCHS) {
    const zip = await downloadArtifact({
      version: require('electron/package.json').version,
      platform: 'darwin',
      arch,
      artifactName: 'electron',
      checksums: require('electron/checksums.json')
    });
    const file = path.join(dist, `${NAME}-${pkg.version}-mac-${arch}.zip`);
    fs.writeFileSync(file, writeZip(await buildApp(readZip(fs.readFileSync(zip)), resources)));
    console.log(`  • ${path.relative(process.cwd(), file)}`);
    files.push(file);
  }
  return files;
}

if (require.main === module) {
  buildMac({ resources: process.argv[2] && path.resolve(process.argv[2]) }).catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}

module.exports = { buildMac, readZip, writeZip, pack, unpack };
