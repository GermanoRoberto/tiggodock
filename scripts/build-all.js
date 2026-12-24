#!/usr/bin/env node
// Every release file, for Windows and Mac, from one computer: Windows, Mac or Linux.
// Nothing is published. To sign, run "npm run sums" where the signing key lives.
const { buildMac } = require('./build-mac');

async function main() {
  if (process.platform === 'linux') {
    // On Linux electron-builder would run Wine just to get the uninstaller; on newer Macs it
    // extracts it by itself, and that works here too.
    require('app-builder-lib/out/util/macosVersion').isMacOsCatalina = () => true;
  }
  const { build, Platform } = require('electron-builder');
  await build({ targets: Platform.WINDOWS.createTarget(), publish: 'never' });
  await buildMac();
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
