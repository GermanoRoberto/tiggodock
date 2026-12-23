// Automatic updates from GitHub releases, the same way Nuvra Dock does it:
// find the latest tag, download this platform's installer, check it against
// the signed SHA256SUMS-{ver}.txt and install it by itself, then Tiggo starts again.
//
// RELEASE CONTRACT: every release v{ver} must carry, for the updater to act:
//   - Tiggo-Setup-{ver}.exe          (Windows installer)
//   - Tiggo-{ver}-mac-x64.zip        (Mac Intel)  [+ -mac-arm64.zip when built]
//   - SHA256SUMS-{ver}.txt           (sha256sum format, one line per asset)
//   - SHA256SUMS-{ver}.txt.sig       (Ed25519 signature of that file, base64: "npm run sums")
// A platform whose file (or the sums file) is missing just isn't offered the update.
// The signature must match one of "updateKeys" in package.json. To change keys, ship a version
// that lists both, signed with the old one.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

const pkg = require('../../package.json');

const REPO = 'GermanoRoberto/tiggodock';
// Test builds may carry another address (electron-builder -c.extraMetadata.updateUrl=...); releases never do
const BASE = (pkg.updateUrl || `https://github.com/${REPO}`).replace(/\/+$/, '');
const FIRST_CHECK_MS = 20 * 1000;
const LOOP_MS = 60 * 1000;
const HOUR = 60 * 60 * 1000;

/** True when version a is newer than b ("1.2.0" > "1.1.9"). */
function newer(a, b) {
  const pa = String(a).replace(/^v/i, '').split(/[.-]/).map((n) => parseInt(n, 10) || 0);
  const pb = String(b).replace(/^v/i, '').split(/[.-]/).map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  }
  return false;
}

/** Asset this machine installs, or null where Tiggo can't update itself. */
function assetName(version, platform = process.platform, arch = process.arch) {
  if (platform === 'win32') return `Tiggo-Setup-${version}.exe`;
  if (platform === 'darwin') return `Tiggo-${version}-mac-${arch === 'arm64' ? 'arm64' : 'x64'}.zip`;
  return null;
}

/** "hash  name" lines (sha256sum / shasum -a 256) -> { name: hash }. */
function parseSums(text) {
  const out = {};
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.trim().match(/^([a-f0-9]{64})\s+\*?(.+)$/i);
    if (m) out[path.basename(m[2].trim())] = m[1].toLowerCase();
  }
  return out;
}

/** True when the sums file was signed by one of the release keys (base64 SPKI, Ed25519). */
function verifySums(text, signature, keys = pkg.updateKeys || []) {
  const sig = Buffer.from(String(signature || '').trim(), 'base64');
  if (sig.length !== 64) return false;
  return keys.some((k) => {
    try {
      const key = crypto.createPublicKey({ key: Buffer.from(k, 'base64'), format: 'der', type: 'spki' });
      return key.asymmetricKeyType === 'ed25519' && crypto.verify(null, Buffer.from(text), key, sig);
    } catch {
      return false;
    }
  });
}

class Updater {
  /**
   * @param {object} o
   * @param {string} o.version current app version
   * @param {string} o.dir folder for downloads
   * @param {string} o.exePath process.execPath
   * @param {boolean} o.packaged app.isPackaged
   * @param {() => boolean} o.isEnabled automatic updates switched on
   * @param {() => boolean} o.isBusy true while installing now would get in the way
   * @param {(status) => void} o.onStatus
   * @param {(version) => Promise<void>} o.beforeInstall last chance to tell the user
   * @param {() => void} o.quit
   */
  constructor(o) {
    this.base = BASE;
    this.keys = pkg.updateKeys || [];
    Object.assign(this, o);
    this.state = 'idle'; // idle | checking | downloading | ready | installing | error
    this.latest = null; // { version, url, asset, sha }
    this.error = null;
    this.lastCheck = null;
    this.downloaded = null; // path of the verified installer
    this.nextCheck = 0;
    this.timer = null;
  }

  /** Portable .exe and dev runs can't replace themselves: they only point to the release. */
  get canInstall() {
    if (!this.packaged || process.env.PORTABLE_EXECUTABLE_DIR) return false;
    if (process.platform === 'win32') return true;
    if (process.platform === 'darwin') return Boolean(this.bundlePath());
    return false;
  }

  bundlePath() {
    const m = String(this.exePath).match(/^(.*?\.app)\/Contents\/MacOS\//);
    return m ? m[1] : null;
  }

  status() {
    return {
      current: this.version,
      latest: this.latest ? this.latest.version : null,
      available: Boolean(this.latest && this.latest.asset && newer(this.latest.version, this.version)),
      url: this.latest ? this.latest.url : `https://github.com/${REPO}/releases/latest`,
      canInstall: this.canInstall,
      state: this.state,
      error: this.error,
      lastCheck: this.lastCheck
    };
  }

  emit() {
    if (this.onStatus) this.onStatus(this.status());
  }

  start() {
    this.nextCheck = Date.now() + FIRST_CHECK_MS;
    this.timer = setInterval(() => this.tick().catch(() => {}), LOOP_MS);
    setTimeout(() => this.tick().catch(() => {}), FIRST_CHECK_MS + 500);
  }

  stop() {
    clearInterval(this.timer);
  }

  async tick() {
    if (Date.now() >= this.nextCheck) {
      await this.check();
      const rateLimited = /403|429/.test(this.error || '');
      const jitter = Math.floor(Math.random() * HOUR);
      this.nextCheck = Date.now() + (rateLimited ? 6 * HOUR : this.error ? HOUR : 24 * HOUR + jitter);
    }
    if (this.isEnabled() && this.status().available && this.canInstall && !this.isBusy()) {
      await this.install();
    }
  }

  /** Latest tag from GitHub's web redirect (no API rate limit), then its sums file. */
  async check() {
    if (this.state === 'downloading' || this.state === 'installing') return this.status();
    this.state = 'checking';
    this.emit();
    try {
      const res = await fetch(`${this.base}/releases/latest`, {
        method: 'HEAD',
        redirect: 'manual',
        headers: { 'User-Agent': `Tiggo/${this.version}` }
      });
      const loc = res.headers.get('location') || '';
      const tag = (loc.match(/\/releases\/tag\/([^/?#]+)/) || [])[1];
      this.lastCheck = Date.now();
      if (!tag) {
        this.latest = null;
        if (res.status >= 400 && res.status !== 404) throw new Error(`GitHub respondeu ${res.status}`);
        this.state = 'idle';
        this.error = null;
        this.emit();
        return this.status();
      }
      const version = decodeURIComponent(tag).replace(/^v/i, '');
      const url = `${this.base}/releases/tag/${tag}`;
      this.latest = { version, url, asset: null, sha: null, tag };
      if (/^\d+\.\d+\.\d+$/.test(version) && newer(version, this.version)) {
        const name = assetName(version);
        if (name) {
          const sums = await this.fetchText(`${this.base}/releases/download/${tag}/SHA256SUMS-${version}.txt`);
          const sig = sums ? await this.fetchText(`${this.base}/releases/download/${tag}/SHA256SUMS-${version}.txt.sig`) : null;
          if (sums && sig && !verifySums(sums, sig, this.keys)) throw new Error('a assinatura da versão nova não confere');
          const sha = sums && sig ? parseSums(sums)[name] : null;
          // Without this platform's file, its checksum or the signature the release is incomplete: wait for the full one
          if (sha) this.latest = { ...this.latest, asset: name, sha };
        }
      }
      this.state = 'idle';
      this.error = null;
    } catch (err) {
      this.state = 'error';
      this.error = `Não deu para procurar atualização: ${err.message}`;
    }
    this.emit();
    return this.status();
  }

  async fetchText(url) {
    const res = await fetch(url, { headers: { 'User-Agent': `Tiggo/${this.version}` } });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`GitHub respondeu ${res.status}`);
    return res.text();
  }

  /** Download to dir and check the sha256; a file that doesn't match is deleted. */
  async download() {
    const { version, asset, sha, tag } = this.latest;
    fs.mkdirSync(this.dir, { recursive: true });
    const dest = path.join(this.dir, asset);
    if (fs.existsSync(dest) && (await sha256File(dest)) === sha) return dest;
    this.state = 'downloading';
    this.emit();
    const res = await fetch(`${this.base}/releases/download/${tag}/${asset}`, {
      headers: { 'User-Agent': `Tiggo/${this.version}` }
    });
    if (!res.ok || !res.body) throw new Error(`download de ${version} falhou (${res.status})`);
    const part = `${dest}.part`;
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(part));
    const got = await sha256File(part);
    if (got !== sha) {
      fs.rmSync(part, { force: true });
      throw new Error('o arquivo baixado não bate com o SHA256SUMS');
    }
    fs.renameSync(part, dest);
    return dest;
  }

  async install() {
    if (this.state === 'downloading' || this.state === 'installing') return;
    const target = this.latest;
    try {
      const file = await this.download();
      this.state = 'installing';
      this.emit();
      if (this.beforeInstall) await this.beforeInstall(target.version);
      if ((await sha256File(file)) !== target.sha) throw new Error('o arquivo baixado mudou antes de instalar');
      if (process.platform === 'win32') {
        // Silent NSIS install over the current one; --force-run opens Tiggo again when it ends
        spawn(file, ['/S', '--updated', '--force-run'], { detached: true, stdio: 'ignore' }).unref();
      } else {
        this.swapMacBundle(file);
      }
      this.quit();
    } catch (err) {
      this.state = 'error';
      this.error = `Atualização falhou: ${err.message}`;
      // try again on the next daily check, not every minute
      this.latest = null;
      this.emit();
    }
  }

  /** Unzip next to the old Tiggo.app, then a small script swaps them once this process has quit. */
  swapMacBundle(zipPath) {
    const bundle = this.bundlePath();
    const parent = path.dirname(bundle);
    fs.accessSync(parent, fs.constants.W_OK);
    const stage = fs.mkdtempSync(path.join(this.dir, 'stage-'));
    const unzip = require('child_process').spawnSync('/usr/bin/ditto', ['-x', '-k', zipPath, stage]);
    if (unzip.status !== 0) throw new Error('não deu para abrir o zip da atualização');
    const fresh = fs.readdirSync(stage).find((n) => n.endsWith('.app'));
    if (!fresh) throw new Error('o zip da atualização não tem o Tiggo.app');
    const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
    const script = [
      '#!/bin/sh',
      `while kill -0 ${process.pid} 2>/dev/null; do sleep 0.5; done`,
      `rm -rf ${q(bundle + '.old')}`,
      `mv ${q(bundle)} ${q(bundle + '.old')} || exit 1`,
      `if /usr/bin/ditto ${q(path.join(stage, fresh))} ${q(bundle)}; then rm -rf ${q(bundle + '.old')}; else rm -rf ${q(bundle)}; mv ${q(bundle + '.old')} ${q(bundle)}; fi`,
      // Tiggo isn't signed by Apple: clear quarantine and sign it locally, like install.sh does
      `/usr/bin/xattr -cr ${q(bundle)} 2>/dev/null`,
      `/usr/bin/codesign --force --deep --sign - ${q(bundle)} >/dev/null 2>&1`,
      `rm -rf ${q(stage)}`,
      `/usr/bin/open ${q(bundle)}`
    ].join('\n');
    const scriptPath = path.join(this.dir, 'swap.sh');
    fs.writeFileSync(scriptPath, script, { mode: 0o755 });
    spawn('/bin/sh', [scriptPath], { detached: true, stdio: 'ignore' }).unref();
  }
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file)
      .on('data', (c) => h.update(c))
      .on('end', () => resolve(h.digest('hex')))
      .on('error', reject);
  });
}

module.exports = { Updater, newer, assetName, parseSums, verifySums, REPO };
