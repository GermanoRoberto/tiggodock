const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { WebSocket } = require('ws');

function httpPost(port, urlPath, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(body);
    const req = http.request(
      { hostname: '127.0.0.1', port, path: urlPath, method: 'POST', headers: { 'Content-Length': data.length, ...headers } },
      (res) => {
        let out = '';
        res.on('data', (c) => (out += c));
        res.on('end', () => resolve({ status: res.statusCode, body: out, headers: res.headers }));
      }
    );
    req.on('error', reject);
    req.end(data);
  });
}

const { LocalStore } = require('../src/main/store');
const { csvToJson, jsonToCsv, convertDataFile } = require('../src/main/converter');
const { LanBridge } = require('../src/main/lan-bridge');
const { parseHardwareStatus } = require('../src/main/os-adapter');

async function run() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tiggo-test-'));

  try {
    // 1. Store persistence & water counter
    const storeA = new LocalStore(path.join(tmpDir, 'win'));
    storeA.update({ deviceName: 'Windows-Test', port: 13847, lanPort: 13857, lanEnabled: true });
    storeA.incrementWater(2);
    storeA.flush();
    const reloaded = new LocalStore(path.join(tmpDir, 'win'));
    assert.strictEqual(reloaded.getAll().waterToday, 2, 'Water counter should persist');
    reloaded.addClipboardEntry('https://github.com/Louis-CFM/coucou', 'Local');
    assert.strictEqual(reloaded.getAll().clipboardHistory[0].text, 'https://github.com/Louis-CFM/coucou');
    console.log('✓ LocalStore persistence & clipboard history passed');

    // 2. Converter CSV <-> JSON
    const csvSample = 'nome,valor\nTiggo,10\nCoucou,20';
    const jsonOut = csvToJson(csvSample);
    const parsed = JSON.parse(jsonOut);
    assert.strictEqual(parsed.length, 2);
    assert.strictEqual(parsed[0].nome, 'Tiggo');
    const backToCsv = jsonToCsv(jsonOut);
    assert(backToCsv.includes('Tiggo,10'));

    const sampleFile = path.join(tmpDir, 'dados.csv');
    fs.writeFileSync(sampleFile, csvSample, 'utf8');
    const converted = convertDataFile(sampleFile, 'json');
    assert(fs.existsSync(converted.outPath), 'Converted JSON file must exist');
    console.log('✓ File converter (CSV -> JSON -> CSV) passed');

    // 3. LAN Bridge (Windows <-> Mac peer sync + remote permission approval + LAN AirDrop)
    const storeB = new LocalStore(path.join(tmpDir, 'mac'));
    storeB.update({ deviceName: 'Mac-Test', port: 13849, lanPort: 13859, lanEnabled: true });

    // Renderer may not change protected keys
    storeB.updateFromRenderer({
      lanEnabled: false,
      port: 1,
      deviceId: 'x',
      notifSound: false,
      clipboardPreview: false,
      hardwareIndicators: false
    });
    assert.strictEqual(storeB.getAll().lanEnabled, true, 'lanEnabled must not be writable through store:update');
    assert.strictEqual(storeB.getAll().port, 13849);
    assert.strictEqual(storeB.getAll().notifSound, false);
    assert.strictEqual(storeB.getAll().clipboardPreview, false);
    assert.strictEqual(storeB.getAll().hardwareIndicators, false);
    console.log('✓ Store whitelist for renderer updates passed');

    // Hardware privacy / system status parser
    const hw = parseHardwareStatus(JSON.stringify({
      camActive: true,
      camApp: 'C:#Program Files#Google#Chrome#Application#chrome.exe',
      micActive: true,
      micApp: 'Microsoft.Teams_8wekyb3d8bbwe',
      capsLock: true,
      numLock: false,
      hasBattery: true,
      charging: false,
      batteryPct: 18
    }));
    assert.strictEqual(hw.camActive, true);
    assert.strictEqual(hw.camApp, 'chrome');
    assert.strictEqual(hw.micActive, true);
    assert.strictEqual(hw.micApp, 'Teams');
    assert.strictEqual(hw.capsLock, true);
    assert.strictEqual(hw.batteryPct, 18);
    assert.strictEqual(parseHardwareStatus('invalid'), null);
    console.log('✓ Hardware privacy & system status parser passed');

    const winBridge = new LanBridge(storeA);
    const macBridge = new LanBridge(storeB);
    macBridge.dropDir = path.join(tmpDir, 'drop');
    await winBridge.start();
    await macBridge.start();

    // Nobody gets in before a code is shown, nor with a wrong one
    const MAC = '127.0.0.1:13859';
    assert.match((await winBridge.connectToPeer(MAC)).error, /pareados/);
    assert.strictEqual((await winBridge.connectToPeer(MAC, 'AAAAA-AAAAA')).ok, false, 'No code on screen: refused');
    const { pairing } = await macBridge.createPairCode();
    assert.match(pairing.code, /^[2-9A-HJ-NP-Z]{5}-[2-9A-HJ-NP-Z]{5}$/);
    const wrong = pairing.code.startsWith('AAAAA') ? 'BBBBB-BBBBB' : 'AAAAA-AAAAA';
    assert.strictEqual((await winBridge.connectToPeer(MAC, wrong)).ok, false, 'Wrong code must be rejected');
    assert.strictEqual((await winBridge.connectToPeer(MAC, '123')).ok, false);
    assert.strictEqual(macBridge.peers.size, 0, 'Rejected peer must not be registered');

    // A raw socket gets nothing, can't inject, and a web page can't even open one
    const rogue = new WebSocket(`ws://${MAC}`);
    const rogueMsgs = [];
    rogue.on('message', (m) => rogueMsgs.push(String(m)));
    await new Promise((r) => rogue.on('open', r));
    let injected = false;
    const markInjected = () => (injected = true);
    macBridge.on('remote-clipboard', markInjected);
    rogue.send(JSON.stringify({ type: 'clipboard_sync', text: 'pwned' }));
    await new Promise((r) => rogue.on('close', r));
    assert.strictEqual(injected, false, 'Unauthenticated message must be ignored');
    assert.strictEqual(rogueMsgs.length, 0, 'Unauthenticated socket must not receive data');
    macBridge.off('remote-clipboard', markInjected);
    const page = new WebSocket(`ws://${MAC}`, { origin: 'https://example.com' });
    assert.strictEqual(await new Promise((r) => { page.on('open', () => r('open')); page.on('error', () => r('refused')); }), 'refused');

    // Everything that crosses the network, seen from the middle
    const net = require('net');
    let wire = '';
    const spy = net.createServer((c) => {
      const up = net.connect(13859, '127.0.0.1');
      c.on('data', (d) => { wire += d.toString('latin1'); up.write(d); });
      up.on('data', (d) => { wire += d.toString('latin1'); c.write(d); });
      for (const [x, y] of [[c, up], [up, c]]) { x.on('close', () => y.destroy()); x.on('error', () => {}); }
    });
    await new Promise((r) => spy.listen(13860, '127.0.0.1', r));
    // Typed in lower case without the dash
    const paired = await winBridge.connectToPeer('127.0.0.1:13860', pairing.code.toLowerCase().replace('-', ''));
    assert.strictEqual(paired.ok, true, paired.error);
    assert.strictEqual(macBridge.getPeerSnapshot().pairing, null, 'A code works once');
    winBridge.sendClipboardToPeers('SEGREDO-NA-REDE');
    await new Promise((r) => setTimeout(r, 100));
    assert(wire.includes('hs2') && !wire.includes('SEGREDO') && !wire.includes('Windows-Test'), 'Nothing readable on the wire');
    assert(!wire.includes(pairing.code) && !wire.includes(storeB.getPairKey(storeA.getAll().deviceId).toString('base64')));
    assert(!JSON.stringify([storeA.getAll(), winBridge.getPeerSnapshot()]).includes(storeA.getPairKey(storeB.getAll().deviceId).toString('base64')), 'Keys never reach the window');
    spy.close();
    const other = new LanBridge(new LocalStore(path.join(tmpDir, 'other')));
    other.store.update({ lanEnabled: true });
    assert.strictEqual((await other.connectToPeer(MAC, pairing.code)).ok, false, 'Used code must be refused');
    console.log('✓ LAN pairing and encryption passed');

    // Paired computers come back without a code; altered traffic ends the connection
    winBridge.disconnectPeer(storeB.getAll().deviceId);
    await new Promise((r) => setTimeout(r, 100));
    const conn = await winBridge.connectToPeer(MAC);
    assert.strictEqual(conn.ok, true, conn.error);
    const macId = conn.id;
    assert.throws(() => winBridge.peers.get(macId).channel.receive(Buffer.alloc(40)));
    await winBridge.connectToPeer(MAC);

    // Wait briefly for hello handshake
    await new Promise((r) => setTimeout(r, 150));

    // Remote permission sync test: Windows asks, Mac approves!
    let macReceivedReq = null;
    macBridge.once('agent-permission', (req) => {
      macReceivedReq = req;
      macBridge.resolvePermission(req.id, 'allow');
    });

    const { decisionPromise } = winBridge.createPermissionRequest({
      agent: 'Claude Code',
      project: 'demo',
      command: 'npm test'
    });
    const decision = await decisionPromise;
    assert.strictEqual(decision, 'allow', 'Mac remote approval must resolve Windows request');
    assert(macReceivedReq && macReceivedReq.remote === true, 'Mac should flag request as remote');
    console.log('✓ LAN Agent Permission Sync (Windows <-> Mac) passed');

    // LAN AirDrop file transfer test
    let receivedDrop = null;
    macBridge.once('file-received', (info) => {
      receivedDrop = info;
    });
    const dropResult = await winBridge.sendFileToPeer(macId, sampleFile);
    assert.strictEqual(dropResult.ok, true, 'LAN AirDrop transfer should succeed');
    assert(receivedDrop && fs.existsSync(receivedDrop.filePath), 'Dropped file must be saved on peer');
    // Clean up test drop file
    try { fs.unlinkSync(receivedDrop.filePath); } catch {}
    console.log('✓ LAN File Drop (AirDrop Windows -> Mac) passed');

    // Duplicate names don't overwrite, big files arrive whole, paths stay in the folder
    const first = await winBridge.sendFileToPeer(macId, sampleFile);
    const second = await winBridge.sendFileToPeer(macId, sampleFile);
    assert(first.ok && second.ok);
    assert.strictEqual(fs.readdirSync(macBridge.dropDir).length, 2, 'Same name must not overwrite');
    await assert.rejects(winBridge.sendFileToPeer('desconhecido', sampleFile), 'Only connected peers');
    const big = path.join(tmpDir, 'grande.bin');
    fs.writeFileSync(big, require('crypto').randomBytes(5 * 1024 * 1024 + 7));
    await Promise.all([winBridge.sendFileToPeer(macId, big), winBridge.sendFileToPeer(macId, sampleFile)]);
    assert(fs.readFileSync(big).equals(fs.readFileSync(path.join(macBridge.dropDir, 'grande.bin'))), 'Big file must arrive whole');
    const winPeer = winBridge.peers.get(macId);
    await winPeer.channel.send({ type: 'file_start', id: 'x', name: '..\\..\\fora.txt', size: 1 });
    await winPeer.channel.sendData(Buffer.from('a'));
    await winPeer.channel.send({ type: 'file_end', id: 'x' });
    await winPeer.channel.send({ type: 'file_start', id: 'y', name: 'mentira.txt', size: 1 });
    await winPeer.channel.sendData(Buffer.from('mais que um'));
    for (const bad of [{ type: 'clipboard_sync', text: { a: 1 } }, { type: 'notification_mirror' }, { type: 'agent_permission_request', payload: null }, null, 7]) await winPeer.channel.send(bad);
    await new Promise((r) => setTimeout(r, 150));
    assert.deepStrictEqual(fs.readdirSync(macBridge.dropDir).sort(), ['dados (1).csv', 'dados (2).csv', 'dados.csv', 'fora.txt', 'grande.bin']);
    console.log('✓ LAN Drop auth + unique names passed');

    // Hook endpoint: token + JSON required, no CORS
    const noToken = await httpPost(13849, '/api/agent/permission?async=1', '{}', { 'Content-Type': 'application/json' });
    assert.strictEqual(noToken.status, 401);
    const textPlain = await httpPost(13849, '/api/agent/permission?async=1', '{}', {
      'Content-Type': 'text/plain',
      'X-Tiggo-Token': macBridge.getHookToken()
    });
    assert.strictEqual(textPlain.status, 415);
    const okHook = await httpPost(13849, '/api/agent/permission?async=1', JSON.stringify({ command: 'ls' }), {
      'Content-Type': 'application/json',
      'X-Tiggo-Token': macBridge.getHookToken()
    });
    assert.strictEqual(okHook.status, 200);
    assert.strictEqual(okHook.headers['access-control-allow-origin'], undefined, 'No CORS');
    macBridge.resolvePermission(JSON.parse(okHook.body).id, 'deny');
    // A long command reaches the screen whole; one past the limit goes back to the agent's own prompt
    const hookHeaders = { 'Content-Type': 'application/json', 'X-Tiggo-Token': macBridge.getHookToken() };
    const longCmd = `echo ok${' '.repeat(5000)}; fim-é-aqui`;
    const seen = new Promise((r) => macBridge.once('agent-permission', r));
    await httpPost(13849, '/api/agent/permission?async=1', JSON.stringify({ command: longCmd }), hookHeaders);
    const longReq = await seen;
    assert.strictEqual(longReq.command, longCmd);
    macBridge.resolvePermission(longReq.id, 'deny');
    assert.strictEqual((await httpPost(13849, '/api/agent/permission', JSON.stringify({ command: 'x'.repeat(70000) }), hookHeaders)).status, 413);
    // Odd requests get an answer instead of an error
    for (const url of ['//', '/%zz', '/api/health']) assert.strictEqual((await httpPost(13849, url, '{}')).status, 404);
    assert.notStrictEqual(macBridge.hookServer.address().address, '0.0.0.0', 'Agents only on this computer');
    console.log('✓ Hook endpoint token/JSON checks passed');

    // Agent hook formats (Claude, Codex, Gemini CLI, Antigravity)
    const { parseInput, formatDecision } = require('../scripts/agent-hook');
    assert.strictEqual(parseInput('antigravity', { toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } }, cwd: '/x/app' }).command, 'npm test');
    assert.strictEqual(parseInput('gemini', { tool_name: 'run_shell_command', tool_input: { command: 'ls' } }).command, 'ls');
    assert.strictEqual(formatDecision('claude', 'allow').hookSpecificOutput.permissionDecision, 'allow');
    assert.strictEqual(formatDecision('antigravity', 'allow').decision, 'auto_approve');
    assert.strictEqual(formatDecision('gemini', 'deny').decision, 'deny');
    assert.strictEqual(formatDecision('codex', 'allow').hookSpecificOutput.permissionDecision, 'allow');
    assert.strictEqual(formatDecision('claude', 'timeout'), null);
    console.log('✓ Agent hook formats passed');

    // LAN Notification Mirror test (Windows WhatsApp -> Mac)
    const mirroredNotif = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Notification mirror timeout')), 3000);
      macBridge.once('remote-notification', (msg) => {
        clearTimeout(t);
        resolve(msg);
      });
      winBridge.sendNotificationToPeers({
        id: 999,
        app: 'WhatsApp',
        category: 'whatsapp',
        title: 'João',
        body: 'Bora testar o Tiggo!'
      });
    });
    assert.strictEqual(mirroredNotif.notif.app, 'WhatsApp');
    console.log('✓ LAN Notification Mirror (WhatsApp -> Mac) passed');

    // Forgetting or turning off closes the door
    macBridge.forgetPeer(storeA.getAll().deviceId);
    await new Promise((r) => setTimeout(r, 100));
    assert.strictEqual(winBridge.peers.size, 0);
    assert.strictEqual((await winBridge.connectToPeer(MAC)).ok, false, 'Forgotten computer needs a new code');
    await macBridge.setLanEnabled(false);
    assert.match((await winBridge.connectToPeer(MAC)).error, /Não encontrei/);
    console.log('✓ LAN off/forget passed');

    winBridge.stop();
    macBridge.stop();
    // Auto-updater helpers (Nuvra model: tag -> asset -> SHA256SUMS)
    const { newer, assetName, parseSums } = require('../src/main/updater');
    assert.strictEqual(newer('1.2.0', '1.1.9'), true);
    assert.strictEqual(newer('v1.1.0', '1.1.0'), false);
    assert.strictEqual(newer('1.10.0', '1.9.3'), true);
    assert.strictEqual(newer('1.0.9', '1.1.0'), false);
    assert.strictEqual(assetName('1.2.0', 'win32', 'x64'), 'Tiggo-Setup-1.2.0.exe');
    assert.strictEqual(assetName('1.2.0', 'darwin', 'x64'), 'Tiggo-1.2.0-mac-x64.zip');
    assert.strictEqual(assetName('1.2.0', 'linux', 'x64'), null);
    const sums = parseSums(`${'a'.repeat(64)}  Tiggo-Setup-1.2.0.exe\r\n${'B'.repeat(64)} *Tiggo-1.2.0-mac-x64.zip\n`);
    assert.strictEqual(sums['Tiggo-Setup-1.2.0.exe'], 'a'.repeat(64));
    assert.strictEqual(sums['Tiggo-1.2.0-mac-x64.zip'], 'b'.repeat(64));
    console.log('✓ Updater version/asset/checksum helpers passed');

    console.log('\nALL SMOKE TESTS PASSED!');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
