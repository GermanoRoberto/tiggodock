const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { calc, parseCommand, parseDuration, matchApp } = require('../src/main/commands');
const { parseForecast } = require('../src/main/weather');
const { eventsBetween, normalizeUrl, calendarName } = require('../src/main/agenda');
const { Reminders } = require('../src/main/reminders');
const { Shelf } = require('../src/main/shelf');
const { Ai } = require('../src/main/ai');
const { convertDataFile } = require('../src/main/converter');
const { LocalStore } = require('../src/main/store');
const { parsePmset, parseLine } = require('../src/main/mac-hardware');
const { parseVolume, toDataUrl, parseAppleData, noticeApp, noticeBundle, browserProcess } = require('../src/main/system-control');
const { parseProgress } = require('../src/main/os-adapter');
const { readWindowsNotifications } = require('../src/main/win-notifications');

const HOUR = 3600000;
const MIN = 60000;

function testCalc() {
  const eq = (text, value) => assert.strictEqual(calc(text)?.value, value, text);
  eq('350*3', 1050);
  eq('350 x 3 =', 1050);
  eq('2+3*4', 14);
  eq('(80-12)/4', 17);
  eq('1.200 + 15%', 1380);
  eq('200-10%', 180);
  eq('10% * 50', 5);
  eq('1.234,5 + 0,5', 1235);
  eq('0,1+0,2', 0.3);
  eq('2^3^2', 512);
  eq('-2^2', -4);
  eq('R$ 10,50 * 2', 21);
  assert.strictEqual(calc('350*3').text, '1.050');
  ['', '42', 'abc', '2+', '(2+3', '1/0', '15/12 reunião', 'process.exit()', '2 3'].forEach((t) => assert.strictEqual(calc(t), null, t));
}

function testCommands() {
  const now = new Date(2026, 11, 22, 20, 0, 0);
  const p = (t) => parseCommand(t, now);
  const has = (t, expected) => {
    const r = p(t);
    Object.entries(expected).forEach(([k, v]) => assert.deepStrictEqual(r[k], v, `${t} -> ${JSON.stringify(r)}`));
  };
  has('volume 40', { type: 'volume', level: 40 });
  has('Volume 400', { type: 'volume', level: 100 });
  has('aumentar o volume', { type: 'volume', delta: 10 });
  has('mudo', { type: 'mute', on: true });
  has('Próxima música', { type: 'media', action: 'next' });
  has('foco 40', { type: 'focus', minutes: 40 });
  has('foco', { type: 'focus', minutes: null });
  has('bebi água', { type: 'water' });
  has('timer 10 minutos', { type: 'reminder', at: now.getTime() + 10 * MIN, timer: true });
  has('timer de 1h30', { type: 'reminder', at: now.getTime() + 90 * MIN });
  has('timer 90', { type: 'reminder', at: now.getTime() + 90 * MIN });
  has('lembrar tirar o bolo em 20 min', { type: 'reminder', text: 'tirar o bolo', at: now.getTime() + 20 * MIN });
  has('me lembre de ligar pra Conceição às 21:30', { type: 'reminder', text: 'ligar pra Conceição', at: new Date(2026, 11, 22, 21, 30).getTime() });
  has('lembrar reunião às 9', { type: 'reminder', text: 'reunião', at: new Date(2026, 11, 23, 9).getTime() });
  has('lembrar amanhã às 9h dentista', { type: 'reminder', text: 'dentista', at: new Date(2026, 11, 23, 9).getTime() });
  has('lembrar alongar a cada 2 horas', { type: 'reminder', text: 'alongar', repeatMs: 2 * HOUR });
  has('lembrar café hoje às 8', { type: 'error' });
  has('lembrar comprar pão', { type: 'error' });
  has('lembrar em 5 min', { type: 'error' });
  has('silêncio', { type: 'quiet', until: -1 });
  has('silêncio 1 hora', { type: 'quiet', until: now.getTime() + HOUR });
  has('parar silêncio', { type: 'quiet', until: 0 });
  has('print', { type: 'screenshot' });
  has('abrir o Spotify', { type: 'open-app', name: 'Spotify' });
  has('abrir youtube.com', { type: 'open-url', url: 'https://youtube.com' });
  has('abrir file:///etc/passwd', { type: 'open-app' });
  has('qual a capital da Austrália?', { type: 'unknown' });
  has('tempo de cozimento do arroz', { type: 'unknown' });
  assert.strictEqual(parseDuration('2 horas e 15 min'), 135 * MIN);
  assert.strictEqual(parseDuration('uma hora e meia'), 90 * MIN);
  assert.strictEqual(parseDuration('banana'), null);

  const apps = [{ name: 'Word Viewer' }, { name: 'Word' }, { name: 'Google Chrome' }, { name: 'Calculadora' }, { name: 'Música' }];
  assert.strictEqual(matchApp('word', apps).name, 'Word');
  assert.strictEqual(matchApp('chrome', apps).name, 'Google Chrome');
  assert.strictEqual(matchApp('musica', apps).name, 'Música');
  assert.strictEqual(matchApp('photoshop', apps), null);
}

function testAgenda() {
  const ics = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'X-WR-CALNAME:Trabalho',
    'BEGIN:VTIMEZONE', 'TZID:America/Fortaleza', 'BEGIN:STANDARD', 'DTSTART:19700101T000000', 'TZOFFSETFROM:-0300', 'TZOFFSETTO:-0300', 'END:STANDARD', 'END:VTIMEZONE',
    'BEGIN:VEVENT', 'UID:1', 'SUMMARY:Reunião', 'DTSTART;TZID=America/Fortaleza:20261222T143000', 'DTEND;TZID=America/Fortaleza:20261222T153000', 'END:VEVENT',
    // Daily since 2024, skipped once and moved once
    'BEGIN:VEVENT', 'UID:2', 'SUMMARY:Daily', 'DTSTART:20240101T120000Z', 'DTEND:20240101T121500Z', 'RRULE:FREQ=DAILY', 'EXDATE:20261223T120000Z', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:2', 'RECURRENCE-ID:20261222T120000Z', 'SUMMARY:Daily (mais tarde)', 'DTSTART:20261222T180000Z', 'DTEND:20261222T181500Z', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:3', 'SUMMARY:Feriado', 'DTSTART;VALUE=DATE:20261222', 'DTEND;VALUE=DATE:20261223', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:4', 'SUMMARY:Cancelado', 'STATUS:CANCELLED', 'DTSTART:20261222T130000Z', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:5', 'SUMMARY:Mês passado', 'DTSTART:20261122T130000Z', 'DTEND:20261122T140000Z', 'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n');
  const events = eventsBetween(ics, new Date('2026-12-22T03:00:00Z'), new Date('2026-12-24T03:00:00Z'));
  const byTitle = Object.fromEntries(events.map((e) => [e.title, e]));
  assert.deepStrictEqual(Object.keys(byTitle).sort(), ['Daily (mais tarde)', 'Feriado', 'Reunião']);
  assert.strictEqual(new Date(byTitle['Reunião'].start).toISOString(), '2026-12-22T17:30:00.000Z');
  assert.strictEqual(new Date(byTitle['Daily (mais tarde)'].start).toISOString(), '2026-12-22T18:00:00.000Z');
  assert.strictEqual(byTitle.Feriado.allDay, true);
  assert.strictEqual(calendarName(ics), 'Trabalho');
  assert.strictEqual(normalizeUrl('webcal://x.com/a.ics'), 'https://x.com/a.ics');
  assert.strictEqual(normalizeUrl('file:///etc/passwd'), null);
  assert.strictEqual(normalizeUrl('http://x.com/a.ics'), null);
}

function testReminders(dir) {
  const store = new LocalStore(path.join(dir, 'rem'));
  const fired = [];
  const r = new Reminders(store, (item) => fired.push(item));
  const t0 = 1000000000000;
  r.add({ text: 'uma vez', at: t0 + MIN });
  r.add({ text: 'repete', at: t0 + MIN, repeatMs: 10 * MIN });
  assert.strictEqual(r.add({ text: '  ', at: t0 }), null);
  r.tick(t0);
  assert.strictEqual(fired.length, 0);
  r.tick(t0 + 35 * MIN); // asleep through 4 repeats: one notice each
  assert.deepStrictEqual(fired.map((f) => f.text).sort(), ['repete', 'uma vez']);
  assert.strictEqual(fired[0].late, true);
  assert.strictEqual(r.list().length, 1);
  assert.strictEqual(r.list()[0].at, t0 + 41 * MIN);
  r.remove(r.list()[0].id);
  assert.strictEqual(r.list().length, 0);
}

function testShelf(dir) {
  const store = new LocalStore(path.join(dir, 'shelf'));
  const file = path.join(dir, 'nota.txt');
  fs.writeFileSync(file, 'oi');
  const shelf = new Shelf(store);
  assert.strictEqual(shelf.add([file, file, 'relativo.txt', path.join(dir, 'nada.txt')]).length, 1);
  shelf.add(file);
  assert.strictEqual(shelf.list().filter((i) => i.path === file).length, 1, 'same file appears once');
  fs.unlinkSync(file);
  assert.strictEqual(shelf.list()[0].missing, true);
  assert.strictEqual(shelf.clear().length, 0);
}

/** The person sees why it failed, in the words Germano chose. */
async function testAiErrors(ai, store) {
  const real = global.setTimeout;
  global.setTimeout = (fn, ms, ...a) => real(fn, ms === 6000 ? 20 : ms, ...a);
  let used = [];
  let dropped = 0;
  const answers = (list) => {
    used = [];
    global.fetch = async (url, opts) => {
      used.push((url.match(/models\/([^:]+):/) || [])[1]);
      const next = list.length > 1 ? list.shift() : list[0];
      if (next instanceof Error) throw next;
      if (next === 'stuck') return new Promise((_, no) => opts.signal.addEventListener('abort', () => { dropped += 1; no(opts.signal.reason); }));
      const [status, body] = next;
      return { ok: status < 400, status, json: async () => body };
    };
  };
  const ask = async (list) => { answers(list); return ai.ask('oi'); };
  const ok = [200, { candidates: [{ content: { parts: [{ text: 'Olá' }] } }] }];
  const free = [429, { error: { message: 'Quota exceeded', details: [{ violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }] }] } }];
  assert.strictEqual((await ask([free])).error, 'Você chegou ao limite grátis do Google. Tente mais tarde ou use outro serviço.');
  assert.strictEqual((await ask([[429, { error: { message: 'Quota exceeded' } }]])).error, 'Você chegou ao limite do Google. Tente mais tarde ou use outro serviço.');
  assert.strictEqual((await ask([[400, { error: { message: 'API key not valid.' } }]])).error, 'A chave não foi aceita. Confira nos Ajustes.');
  assert.strictEqual((await ask([new TypeError('fetch failed')])).error, 'Sem internet.');
  assert.strictEqual(used.length, 1, 'only overload and slowness ask the light model');
  assert.strictEqual((await ask([[503, {}], ok])).text, 'Olá');
  assert.deepStrictEqual(used, ['gemini-flash-latest', 'gemini-flash-lite-latest'], 'overloaded: the light model answers');
  assert.strictEqual((await ask(['stuck', ok])).text, 'Olá', 'too slow: the light model answers');
  assert.deepStrictEqual(used, ['gemini-flash-latest', 'gemini-flash-lite-latest']);
  assert.strictEqual(dropped, 1, 'the slow request is dropped');
  assert.strictEqual((await ask([[503, {}]])).error, 'O Google está sobrecarregado agora. Tente de novo em instantes.');
  assert.strictEqual(used.length, 2);
  store.update({ aiProvider: 'openai' });
  assert.strictEqual((await ask([[503, {}]])).error, 'A OpenAI está sobrecarregada agora. Tente de novo em instantes.');
  assert.match((await ask([[429, { error: { code: 'insufficient_quota' } }]])).error, /crédito da sua chave da OpenAI acabou/);
  store.update({ aiProvider: 'gemini' });
  global.setTimeout = real;
}

async function testGroq(ai, store) {
  let sent = null;
  let answer = null;
  global.fetch = async (url, opts) => {
    if (url.endsWith('/models')) return { ok: true, status: 200, json: async () => ({ data: ['whisper-large-v3', 'llama-3.3-70b-versatile', 'openai/gpt-oss-20b', 'openai/gpt-oss-120b', 'openai/gpt-oss-safeguard-20b'].map((id) => ({ id, active: true })) }) };
    sent = { url, auth: opts.headers.authorization, ...JSON.parse(opts.body) };
    const { status = 200, body, wait = null } = answer;
    return { ok: status < 400, status, headers: { get: (h) => (h === 'retry-after' ? wait : null) }, json: async () => body };
  };
  const says = (content) => ({ body: { choices: [{ message: { content } }] } });
  store.update({ aiProvider: 'groq' });
  const saved = await ai.setKey('gsk_teste');
  assert.deepStrictEqual(saved.models, ['llama-3.3-70b-versatile', 'openai/gpt-oss-120b', 'openai/gpt-oss-20b'], 'only models that chat');
  assert.strictEqual(saved.model, 'openai/gpt-oss-120b', 'a model name with a slash is kept');
  assert.strictEqual(ai.keyPage(), 'https://console.groq.com/keys');
  ai.reset();
  answer = says('<think>hum</think>\n\nOlá');
  assert.strictEqual((await ai.ask('oi')).text, 'Olá');
  assert.deepStrictEqual([sent.url, sent.auth, sent.reasoning_effort], ['https://api.groq.com/openai/v1/chat/completions', 'Bearer gsk_teste', 'low']);
  const limit = (wait) => ({ status: 429, wait, body: { error: { code: 'rate_limit_exceeded', message: 'Rate limit reached' } } });
  answer = limit('432');
  assert.strictEqual((await ai.ask('oi')).error, 'Você chegou ao limite do Groq. Tente de novo em 8 min ou use outro serviço.');
  answer = limit('12.5');
  assert.match((await ai.ask('oi')).error, /em 13 segundos/);
  answer = { status: 413, body: { error: { message: 'Request too large' } } };
  assert.match((await ai.ask('oi')).error, /grande demais .* Comece uma nova conversa/);
  answer = { status: 404, body: { error: { code: 'model_not_found', message: 'The model does not exist' } } };
  assert.match((await ai.ask('oi')).error, /Escolha outro nos Ajustes/);
  // Failed questions leave no trace, and a long conversation forgets its beginning
  answer = says('x'.repeat(3000));
  for (let i = 0; i < 6; i++) await ai.ask(`pergunta ${i}`);
  const talk = sent.messages.slice(1);
  assert.strictEqual(talk[0].role, 'user');
  assert.strictEqual(talk.length, 7, 'the last 3 answers and the new question');
  assert.strictEqual(talk[6].content, 'pergunta 5');
  await ai.setKey('');
  store.update({ aiProvider: 'gemini' });
}

function testNoticeApps() {
  const apps = [{ name: 'WhatsApp', id: '5319275A.51895FA4EA97F_cv1g1gvanyjgm!App' }, { name: 'Telegram Desktop', id: 'Telegram.TelegramDesktop' }, { name: 'Informações do Sistema', id: 'msinfo' }];
  assert.strictEqual(noticeApp({ app: 'WhatsApp', primaryId: '5319275a.51895FA4EA97F_cv1g1gvanyjgm!App' }, apps).name, 'WhatsApp');
  assert.strictEqual(noticeApp({ app: 'Telegram', primaryId: 'Telegram.Portable' }, apps).name, 'Telegram Desktop', 'falls back to the name');
  assert.strictEqual(noticeApp({ app: 'Sistema', primaryId: 'Windows.SystemToast.Algo' }, apps), null, 'never a wrong app');
  assert.deepStrictEqual(['Chrome', 'MSEdge', '308046B0AF4A39CB', 'Chrome._crx_abc', 'Telegram.TelegramDesktop'].map(browserProcess), ['chrome', 'msedge', 'firefox', '', '']);
  assert.strictEqual(noticeBundle('net.whatsapp.WhatsApp'), 'net.whatsapp.WhatsApp');
  assert.strictEqual(noticeBundle('com.google.Chrome.helper.alerts'), 'com.google.Chrome');
  assert.strictEqual(noticeBundle('com.google.Chrome.app.abc'), 'com.google.Chrome.app.abc');
  ['', '_system_center_:com.apple.x', '-a Terminal', '/Applications/X.app'].forEach((id) => assert.strictEqual(noticeBundle(id), '', id));
}

/** New here, or here before Tiggo asked for a name? */
function testAskName(dir) {
  const base = path.join(dir, 'nome');
  assert.strictEqual(new LocalStore(base).getAll().askName, 'first');
  assert.strictEqual(new LocalStore(base).getAll().askName, 'first', 'closed without answering: still new');
  const file = path.join(base, 'tiggo-state.json');
  const old = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete old.askName;
  fs.writeFileSync(file, JSON.stringify(old));
  const store = new LocalStore(base);
  assert.strictEqual(store.getAll().askName, 'update');
  store.updateFromRenderer({ askName: 'done', helloName: 'Ana' });
  store.flush();
  assert.strictEqual(new LocalStore(base).getAll().askName, 'done');
}

function testStoreVault(dir) {
  const base = path.join(dir, 'vault');
  const file = path.join(base, 'tiggo-state.json');
  const read = () => fs.readFileSync(file, 'utf8');
  const vault = { seal: (t) => Buffer.from(t).reverse().toString('base64'), open: (b) => Buffer.from(b, 'base64').reverse().toString() };
  const geminiKey = `AIza${'x'.repeat(35)}`;
  // State written by 1.2.0
  fs.mkdirSync(base);
  fs.writeFileSync(file, JSON.stringify({ pairPin: '4821', savedPeers: [{ address: '192.168.0.9:3847', pin: '7777' }], agendas: [{ name: 'Eu', url: 'https://cal/segredo.ics' }], clipboardHistory: [{ text: geminiKey }, { text: 'oi mundo' }], waterGoal: 6 }));
  let store = new LocalStore(base, vault);
  assert.deepStrictEqual(store.getAll().agendas.map((a) => a.name), ['Eu']);
  assert.strictEqual(store.getAll().waterGoal, 6);
  assert.strictEqual(store.getAll().lanEnabled, true, 'was using it before');
  assert.deepStrictEqual(store.getAll().clipboardHistory.map((c) => c.text), ['oi mundo'], 'old API keys leave the history');
  for (const s of ['4821', '7777', 'segredo', 'oi mundo', geminiKey]) assert(!read().includes(s), `${s} must not be readable on disk`);
  store.addClipboardEntry(`chave: ${geminiKey}`);
  store.addClipboardEntry('texto comum');
  assert.deepStrictEqual(store.getAll().clipboardHistory.map((c) => c.text), ['texto comum', 'oi mundo']);
  store.forgetClipboardText('texto comum');
  store.savePaired({ id: 'abc', key: Buffer.alloc(32, 7), name: 'Notebook' });
  store.flush();
  store = new LocalStore(base, vault);
  assert.strictEqual(store.getPairKey('abc').length, 32);
  assert.strictEqual(store.getAll().pairedPeers, undefined, 'keys stay in the store');
  // A vault that refuses once doesn't lose anything
  const denied = new LocalStore(base, { ...vault, open: () => { throw new Error('negado'); } });
  denied.update({ waterGoal: 9 });
  denied.flush();
  assert.strictEqual(new LocalStore(base, vault).getAll().agendas.length, 1);
  assert.strictEqual(new LocalStore(path.join(dir, 'novo'), vault).getAll().lanEnabled, false, 'closed for new people');
}

function testConverterNames(dir) {
  const input = path.join(dir, 'lista.csv');
  fs.writeFileSync(input, 'a\n1');
  fs.writeFileSync(path.join(dir, 'lista.json'), 'meu arquivo');
  assert.strictEqual(path.basename(convertDataFile(input, 'json').outPath), 'lista (1).json');
  assert.strictEqual(fs.readFileSync(path.join(dir, 'lista.json'), 'utf8'), 'meu arquivo');
}

/** Release pages served locally: only what the release key signed gets installed. */
async function testUpdater(dir) {
  const http = require('http');
  const crypto = require('crypto');
  const childProcess = require('child_process');
  const { createKey, readKey, publicOf } = require('../scripts/release-key');
  const { writeSums } = require('../scripts/release-sums');
  const keyFile = path.join(dir, 'chaves', 'update-key.pem');
  createKey(keyFile);
  assert.throws(() => createKey(keyFile), /EEXIST/, 'an existing key is never replaced');
  const pub = publicOf(readKey(keyFile));
  const otherKey = path.join(dir, 'outra', 'update-key.pem');
  createKey(otherKey);

  const dist = path.join(dir, 'dist');
  fs.mkdirSync(dist);
  const setup = path.join(dist, 'Tiggo-Setup-9.0.1.exe');
  fs.writeFileSync(setup, 'instalador bom');
  assert.throws(() => writeSums(dist, { version: '9.0.1', trusted: [pub], keyFile }), /mac-x64\.zip.*mac-arm64\.zip/, 'a version without the Mac files is never signed');
  for (const arch of ['x64', 'arm64']) fs.writeFileSync(path.join(dist, `Tiggo-9.0.1-mac-${arch}.zip`), arch);
  assert.throws(() => writeSums(dist, { version: '9.0.1', trusted: [pub], keyFile: otherKey }), /updateKeys/);
  writeSums(dist, { version: '9.0.1', trusted: [pub], keyFile });
  const sumsFile = path.join(dist, 'SHA256SUMS-9.0.1.txt');
  const good = { sums: fs.readFileSync(sumsFile, 'utf8'), sig: fs.readFileSync(`${sumsFile}.sig`, 'utf8') };

  let tag = 'v9.0.1';
  const server = http.createServer((req, res) => {
    if (req.url === '/releases/latest') return res.writeHead(302, { location: `/releases/tag/${tag}` }).end();
    const file = path.join(dist, path.basename(req.url));
    if (!fs.existsSync(file)) return res.writeHead(404).end();
    res.end(fs.readFileSync(file));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));

  // Load the updater as Windows with a spawn that only takes notes
  const realSpawn = childProcess.spawn;
  const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  const ran = [];
  childProcess.spawn = (file) => { ran.push(fs.readFileSync(file, 'utf8')); return { unref() {} }; };
  Object.defineProperty(process, 'platform', { value: 'win32' });
  delete require.cache[require.resolve('../src/main/updater')];
  const { Updater } = require('../src/main/updater');
  let n = 0;
  const attempt = async (extra = {}) => {
    ran.length = 0;
    const u = new Updater({ version: '9.0.0', base: `http://127.0.0.1:${server.address().port}`, keys: [pub], dir: path.join(dir, `up${n++}`), exePath: 'x', packaged: true, isEnabled: () => true, isBusy: () => false, quit() {}, ...extra });
    await u.tick();
    return { ran: [...ran], error: u.error, u };
  };
  const put = (sums, sig) => {
    fs.writeFileSync(sumsFile, sums);
    if (sig === null) fs.rmSync(`${sumsFile}.sig`, { force: true });
    else fs.writeFileSync(`${sumsFile}.sig`, sig);
  };
  try {
    assert.deepStrictEqual((await attempt()).ran, ['instalador bom'], 'a signed release installs');
    assert.deepStrictEqual((await attempt({ keys: [publicOf(readKey(otherKey)), pub] })).ran, ['instalador bom'], 'any listed key works');

    // Someone who can publish but doesn't have the key
    fs.writeFileSync(setup, 'instalador ruim');
    const badSums = `${crypto.createHash('sha256').update('instalador ruim').digest('hex')}  Tiggo-Setup-9.0.1.exe\n`;
    put(badSums, good.sig);
    assert.match((await attempt()).error, /assinatura/);
    put(badSums, crypto.sign(null, Buffer.from(badSums), readKey(otherKey)).toString('base64'));
    assert.match((await attempt()).error, /assinatura/);
    assert.deepStrictEqual(ran, []);
    put(badSums, null);
    let r = await attempt();
    assert.deepStrictEqual([r.ran, r.u.status().available], [[], false], 'no signature, no offer');
    put(good.sums, good.sig);
    assert.match((await attempt()).error, /SHA256SUMS/);
    // An old signed release under a new number has no file for that number
    tag = 'v9.0.2';
    fs.copyFileSync(sumsFile, path.join(dist, 'SHA256SUMS-9.0.2.txt'));
    fs.copyFileSync(`${sumsFile}.sig`, path.join(dist, 'SHA256SUMS-9.0.2.txt.sig'));
    assert.strictEqual((await attempt()).u.status().available, false);
    tag = 'v9.0.1';

    // Changed on disk between the check and the start
    fs.writeFileSync(setup, 'instalador bom');
    r = await attempt({ async beforeInstall() { fs.writeFileSync(path.join(this.dir, 'Tiggo-Setup-9.0.1.exe'), 'trocado'); } });
    assert.deepStrictEqual(r.ran, []);
    assert.match(r.error, /mudou/);
    // A different file left by an earlier build of the same number is downloaded again
    const stale = path.join(dir, 'velho');
    fs.mkdirSync(stale);
    fs.writeFileSync(path.join(stale, 'Tiggo-Setup-9.0.1.exe'), 'teste antigo');
    assert.deepStrictEqual((await attempt({ dir: stale })).ran, ['instalador bom']);
  } finally {
    childProcess.spawn = realSpawn;
    Object.defineProperty(process, 'platform', realPlatform);
    server.close();
  }
}

async function testAi(dir) {
  const store = new LocalStore(path.join(dir, 'ai'));
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from([...s].reverse().join('')),
    decryptString: (b) => [...b.toString()].reverse().join('')
  };
  const calls = [];
  const realFetch = global.fetch;
  global.fetch = async (url, opt = {}) => {
    calls.push({ url, ...opt, body: opt.body && JSON.parse(opt.body) });
    const json = (status, body) => ({ ok: status < 400, status, json: async () => body });
    const key = opt.headers['x-api-key'] || opt.headers.authorization || opt.headers['x-goog-api-key'];
    if (/errada/.test(key)) return json(401, { error: { message: 'invalid x-api-key' } });
    if (url.includes('anthropic.com/v1/models')) return json(200, { data: [{ id: 'claude-sonnet-5-6' }, { id: 'claude-opus-5-6' }] });
    if (url.includes('anthropic.com/v1/messages')) return json(200, { stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: 'Camberra.' }] });
    if (url.includes('openai.com/v1/models')) return json(200, { data: [{ id: 'gpt-9', created: 9 }, { id: 'gpt-9-mini', created: 9 }, { id: 'gpt-9-audio', created: 10 }, { id: 'whisper', created: 1 }] });
    if (url.includes('openai.com')) return json(200, { choices: [{ message: { content: 'Oi' } }] });
    if (url.includes(':generateContent')) return json(200, { candidates: [{ content: { parts: [{ text: 'Olá' }] } }] });
    return json(200, { models: [{ name: 'models/gemini-flash-latest', supportedGenerationMethods: ['generateContent'] }, { name: 'models/embedding', supportedGenerationMethods: ['embedContent'] }] });
  };
  try {
    const ai = new Ai({ dir, safeStorage, store });
    assert.strictEqual((await ai.ask('oi')).ok, false, 'no key, no call');
    assert.strictEqual(calls.length, 0);
    assert.strictEqual((await ai.setKey('errada')).ok, false);
    assert.strictEqual(ai.status().ready, false, 'a refused key is not saved');
    const saved = await ai.setKey('segredo-123');
    assert.strictEqual(saved.model, 'claude-opus-5-6');
    assert(!JSON.stringify(saved).includes('segredo'), 'key never goes back to the window');
    assert(!fs.readFileSync(path.join(dir, 'ai-keys.json'), 'utf8').includes('segredo'), 'key is not stored in clear');
    assert(!JSON.stringify(store.getAll()).includes('segredo'));
    assert.deepStrictEqual(await ai.ask('capital da Austrália?'), { ok: true, text: 'Camberra.', label: 'Claude' });
    await ai.ask('e do Brasil?');
    assert.strictEqual(calls[calls.length - 1].body.messages.length, 3, 'follow-up carries the conversation');
    ai.reset();

    store.update({ aiProvider: 'openai' });
    assert.strictEqual((await ai.setKey('k')).model, 'gpt-9-mini');
    assert.strictEqual((await ai.ask('oi')).text, 'Oi');
    store.update({ aiProvider: 'gemini' });
    assert.strictEqual((await ai.setKey('k')).model, 'gemini-flash-latest');
    assert.strictEqual((await ai.ask('oi')).text, 'Olá');
    await testAiErrors(ai, store);
    await testGroq(ai, store);
    await ai.setKey('');
    assert.strictEqual(ai.status().ready, false);
  } finally {
    global.fetch = realFetch;
  }
}

function testParsers() {
  const w = parseForecast({
    current: { time: '2026-12-22T20:15', temperature_2m: 27.6, apparent_temperature: 30.1, weather_code: 2 },
    hourly: { time: ['2026-12-22T20:00', '2026-12-22T21:00', '2026-12-22T22:00'], temperature_2m: [28, 27, 26], weather_code: [2, 61, 0], precipitation_probability: [0, 60, 5] },
    daily: { time: ['2026-12-22'], temperature_2m_min: [24.4], temperature_2m_max: [31.2], weather_code: [61], precipitation_probability_max: [70] }
  }, { name: 'Fortaleza' });
  assert.strictEqual(w.temp, 28);
  assert.strictEqual(w.text, 'Parcialmente nublado');
  assert.strictEqual(w.hours[0].time, '21:00');
  assert.deepStrictEqual([w.days[0].min, w.days[0].max, w.days[0].icon], [24, 31, 'rain']);

  assert.deepStrictEqual(parsePmset("Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t85%; charging; 0:40 remaining"), { hasBattery: true, charging: true, batteryPct: 85 });
  assert.strictEqual(parsePmset("Now drawing from 'AC Power'\n").hasBattery, false);
  assert.deepStrictEqual(parseLine('{"caps":true,"cam":false,"mic":true,"full":true}'), { camActive: false, micActive: true, capsLock: true, topState: 'full' });
  assert.strictEqual(parseLine('{"full":true,"game":true}').topState, 'game');
  assert.strictEqual(parseLine('{"full":false,"game":false}').topState, 'free');
  assert.strictEqual(parseLine('lixo'), null);

  assert.deepStrictEqual(parseVolume('45|False'), { level: 45, muted: false });
  assert.deepStrictEqual(parseVolume('100|true'), { level: 100, muted: true });
  assert.strictEqual(parseVolume('missing value|false'), null);
  assert.deepStrictEqual(parseProgress('12,5', '200,25'), { position: 12.5, duration: 200.25 });
  assert.deepStrictEqual(parseProgress(10, 0), { position: null, duration: null });
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(200)]);
  assert(toDataUrl(jpeg).startsWith('data:image/jpeg;base64,'));
  assert.strictEqual(toDataUrl(Buffer.alloc(200)), null);
  assert.strictEqual(parseAppleData(`«data tdta${jpeg.toString('hex').toUpperCase()}»`).length, jpeg.length);
}

async function testWindowsNotifications(dir) {
  let DatabaseSync;
  try { ({ DatabaseSync } = require('node:sqlite')); } catch { return console.log('- Windows notifications skipped (this Node has no SQLite)'); }
  const file = path.join(dir, 'wpn.db');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE NotificationHandler (RecordId INTEGER, PrimaryId TEXT); CREATE TABLE Notification (Id INTEGER, HandlerId INTEGER, Type TEXT, Payload BLOB, ArrivalTime INTEGER)');
  db.exec("INSERT INTO NotificationHandler VALUES (1, '5319275A.51895FA4EA97F_cv1g1gvanyjgm!App'), (2, 'Chrome')");
  const add = db.prepare("INSERT INTO Notification VALUES (?, ?, ?, ?, (1798000000000 + 11644473600000) * 10000)");
  const toast = (...texts) => Buffer.from(`<toast><visual><binding template="ToastGeneric">${texts.map((t) => `<text id="1">${t}</text>`).join('')}<text/></binding></visual></toast>`);
  add.run(1, 1, 'toast', toast('Ana &amp; Zé', 'Oi &#x1F431; &lt;3'));
  add.run(2, 1, 'badge', toast('x'));
  add.run(3, 2, 'toast', toast('Bia', 'Olá', 'web.whatsapp.com'));
  db.close();
  const { ok, items } = await readWindowsNotifications(0, 15, file);
  assert.strictEqual(ok, true);
  assert.deepStrictEqual(items.map((i) => [i.id, i.app, i.title, i.body]), [[1, 'WhatsApp', 'Ana & Zé', 'Oi 🐱 <3'], [3, 'WhatsApp Web', 'Bia', 'Olá — web.whatsapp.com']]);
  assert.strictEqual(items[0].arrivalTime, 1798000000000);
  assert.deepStrictEqual((await readWindowsNotifications(1, 15, file)).items.map((i) => i.id), [3]);
  assert.strictEqual((await readWindowsNotifications(0, 15, path.join(dir, 'nada.db'))).error, 'unreadable');
  console.log('✓ Windows notifications passed');
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tiggo-feat-'));
  try {
    testCalc(); console.log('✓ Quick math passed');
    testCommands(); console.log('✓ Commands and times passed');
    testAgenda(); console.log('✓ iCal agenda (time zones, repeats, exceptions) passed');
    testReminders(dir); console.log('✓ Reminders passed');
    testShelf(dir); console.log('✓ Shelf passed');
    await testAi(dir); console.log('✓ AI providers and key storage passed');
    testNoticeApps(); console.log('✓ App behind a notice passed');
    testAskName(dir); console.log('✓ Asking for the name passed');
    testStoreVault(dir); console.log('✓ Vault, migration from 1.2.0 and secrets in the clipboard passed');
    testConverterNames(dir);
    await testUpdater(dir); console.log('✓ Signed updates passed');
    testParsers(); console.log('✓ Weather, battery, volume and cover parsers passed');
    await testWindowsNotifications(dir);
    console.log('\nALL FEATURE TESTS PASSED!');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
