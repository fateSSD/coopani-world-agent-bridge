import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import {
  AGENT_BRIDGE_DEFAULTS, AgentBridgeWorld, bridgeDirs, buildSenderKey, localDateKey, sanitizeTitleSlug, validateBridgeDir,
} from '../src/index.ts';
import panel from '../web/panel-0.2.0.js';

async function mailbox(t, initial) {
  const base = mkdtempSync(join(tmpdir(), 'bridge-roundtrip-'));
  const dirs = bridgeDirs(join(base, 'mail'));
  const cfg = { ...AGENT_BRIDGE_DEFAULTS(), enabled: true, bridgeDir: dirs.root, maxInlineChars: 200 };
  const dataDir = join(base, 'data');
  mkdirSync(dataDir);
  const statePath = join(dataDir, 'agent-bridge-state.json');
  if (initial != null) writeFileSync(statePath, initial);
  const options = {
    cfg, dataDir, botDir: join(base, 'bot'), packageDir: process.cwd(), repoRoot: process.cwd(),
    botName: 'Test', stableMs: 0, pollMs: 3600000,
  };
  let world = new AgentBridgeWorld(options);
  const events = [];
  t.after(async () => {
    await world.stop();
    assert.equal(dirname(resolve(base)), resolve(tmpdir()));
    rmSync(base, { recursive: true, force: true });
  });
  const host = {
    log: { info() {}, warn() {} }, withdrawPending: () => true,
    pushEvent(e) { const entry = { ...e, cursor: events.length + 1 }; events.push(entry); return entry; },
  };
  await world.start(host);
  async function restart() {
    await world.stop();
    world = new AgentBridgeWorld(options);
    await world.start(host);
    return world;
  }
  const snapshot = () => world.webUi('zh').invoke('main', 'snapshot', []);
  const tools = Object.fromEntries(world.tools().map(tool => [tool.name, tool.handler]));
  return { world, cfg, dirs, events, snapshot, tools, statePath, restart };
}

const family = '👨‍👩‍👧‍👦';
test('slug, sender key, Windows outbox and exact leading-space filenames', async t => {
  const { cfg, dirs, snapshot, tools, world, events } = await mailbox(t);
  cfg.maxInlineChars = null;
  cfg.dailyInboundLimit = false;
  const snap = await snapshot();
  assert.deepEqual([snap.maxInlineChars, snap.dailyInboundLimit], [1500, 30]);
  cfg.maxInlineChars = cfg.dailyInboundLimit = 0;
  assert.deepEqual([(await snapshot()).maxInlineChars, (await snapshot()).dailyInboundLimit], [200, 1]);

  const prefix = '标'.repeat(47);
  const title = prefix + '𠮷𠀋' + family;
  assert.equal(sanitizeTitleSlug(prefix + family), prefix);
  assert.equal(sanitizeTitleSlug('标'.repeat(46) + '𠮷𠀋'), '标'.repeat(46) + '𠮷');
  assert.match(buildSenderKey('test', '标'.repeat(31) + family + title), /^test:h:标{31}-[a-f0-9]{12}$/);
  await tools.bridge_send_note({ title, content: '正文' });
  const [name] = readdirSync(dirs.outbox);
  assert.ok(name.endsWith(prefix + '.md'));
  assert.equal((await snapshot()).recentOutbox[0].filename, name);
  const file = join(dirs.inbox, ' 前导.md');
  writeFileSync(file, '带空格');
  writeFileSync(join(dirs.archived, '前导.md'), '无空格');
  assert.match(validateBridgeDir(file, []).reason, /不是目录/);
  const en = await world.webUi('en').invoke('main', 'setBridgeDir', [file]);
  assert.match(en.error, /Expected a folder/);
  await world.tick();
  await world.tick();
  assert.match(events[0].text, /待归档/);
  world.onEventsSettled(events, 'delivered');
  await flush();
  const read = await tools.bridge_read_note({ box: 'archived', filename: ' 前导.md' });
  assert.match(read.text, /带空格/);
  assert.doesNotMatch(read.text, /无空格/);
});

test('814 B and streamed BOM/CRLF notes keep graphemes and report actual UTF-16 offsets', async t => {
  const { world, dirs, events, tools, snapshot } = await mailbox(t);
  const header = '\uFEFF---\r\ntitle: 简报\r\n---\r\n';
  const first = '文'.repeat(199) + '𠮷𠀋\r\n' + family + 'e\u0301';
  const small = header + first + 'x'.repeat(814 - Buffer.byteLength(header + first));
  const large = small + 'a'.repeat(65536 - 814 - 4) + family + '汉'.repeat(710000);
  assert.equal(Buffer.byteLength(small), 814);
  const notes = [['小.md', small], ['大.txt', large], ['组合.md', header + 'B'.repeat(196) + family + '完']];
  for (const [file, raw] of notes) writeFileSync(join(dirs.inbox, file), raw);
  await world.tick();
  await world.tick();
  assert.equal(events.length, 3);
  assert.deepEqual(readdirSync(dirs.archived), []);
  for (const e of events) {
    assert.match(e.text, /待归档/);
    assert.doesNotMatch(e.text, /已归档|archived\/|\p{Surrogate}|\uFFFD/u);
  }
  assert.ok(events.some(e => e.text.includes('文'.repeat(199) + '…') && e.text.includes('offset=199')));
  assert.ok(events.some(e => e.text.includes('B'.repeat(196) + '…') && e.text.includes('offset=196')));
  world.onEventsSettled(events, 'delivered');
  await flush();
  const big = (await snapshot()).recentArchived.find(r => r.filename === '大.txt');
  assert.equal(big.bytes, Buffer.byteLength(large));
  assert.equal(big.chars, undefined);
  assert.ok((await tools.bridge_list_archive({})).text.includes(big.bytes + ' 字节'));
  writeFileSync(join(dirs.archived, 'long.txt'), 'a' + '\u0301'.repeat(210));
  const overflow = await tools.bridge_read_note({ box: 'archived', filename: 'long.txt', limit: 200 });
  assert.equal(overflow.failed, true);
  assert.match(overflow.text, /增大 limit/);
  for (const [filename, raw] of notes) {
    const expected = raw.slice(header.length).replaceAll('\r\n', '\n');
    const segments = new Intl.Segmenter().segment(expected);
    const chunks = [];
    let offset = 0;
    while (offset < expected.length) {
      const limit = offset < 400 ? 200 : 4000;
      const { text } = await tools.bridge_read_note({ box: 'archived', filename, offset, limit });
      const [, start, end, total, body] = text.match(/区间 (\d+)–(\d+) \/ 共 (\d+) 字.*\n\n([\s\S]*)\n\n\[/);
      assert.equal(+start, offset);
      assert.equal(+total, expected.length);
      assert.ok(body.length > 0 && body.length <= limit);
      assert.equal(segments.containing(offset).index, offset);
      assert.equal(+end, offset + body.length);
      if (+end < +total) assert.ok(text.includes('offset=' + end + ' '));
      chunks.push(body);
      offset = +end;
    }
    assert.ok(chunks.join('') === expected);
    const middle = await tools.bridge_read_note({ box: 'archived', filename, offset: 200, limit: 200 });
    assert.match(middle.text, /区间 (199|196)–/);
    assert.doesNotMatch(middle.text, /\p{Surrogate}|\uFFFD/u);
  }
});

function mountPanel(invoke, language = 'zh') {
  const container = { querySelector: () => null, addEventListener(key, fn) { this[key] = fn; } };
  const root = { ownerDocument: { createElement: () => container }, replaceChildren() {}, appendChild() {} };
  panel.panels.main.mount({ root, language, invoke, interval(fn) { container.refresh = fn; } });
  return container;
}

test('invalid snapshots and rows recover, stats stay plain, full quota shows with empty inbox', async () => {
  let value = null;
  const panel = mountPanel(async () => value);
  await flush();
  assert.match(panel.innerHTML, /状态数据无效/);
  value = { counts: null, recentOutbox: [null, 0, false], recentArchived: [null], recentDone: [null] };
  panel.refresh();
  await flush();
  assert.match(panel.innerHTML, /ab-stats/);
  assert.doesNotMatch(panel.innerHTML, /undefined|ab-list-item/);
  value = { counts: { inbox: 0, archived: '<b>4</b>' }, dailyCount: 30, dailyInboundLimit: 30,
    dirState: 'online', recentArchived: [null, { title: '<b>test</b>', bytes: 2130000 }] };
  panel.refresh();
  await flush();
  assert.match(panel.innerHTML, /今日入站额度已满/);
  assert.match(panel.innerHTML, /2130000 字节/);
  assert.match(panel.innerHTML, /&lt;b&gt;test/);
  assert.doesNotMatch(panel.innerHTML, /<b>|undefined/);
  assert.equal(panel.innerHTML.match(/仅展示最近 8 条/g).length, 2);
});

test('single poll in flight, delayed snapshot cannot roll a directory change back', async () => {
  const old = { dirState: 'online', bridgeDir: 'old-dir' };
  const pending = Promise.withResolvers();
  let calls = 0;
  const view = mountPanel(async method => {
    if (method === 'setBridgeDir') return { ok: true, snapshot: { ...old, bridgeDir: 'new-dir' } };
    return ++calls === 1 ? old : pending.promise;
  });
  await flush();
  view.refresh();
  view.refresh();
  assert.equal(calls, 2);
  await view.click({ target: { closest: () => ({ getAttribute: key => key === 'data-action' ? 'save-dir' : null }) } });
  pending.resolve(old);
  await flush();
  assert.match(view.innerHTML, /value="new-dir"/);
});

test('unverifiable quota pauses both kinds of delivery and preserves originals through restart', async t => {
  const bad = '{broken';
  const box = await mailbox(t, bad);
  const { events, dirs, snapshot, statePath } = box;
  const file = join(dirs.inbox, '保留.md');
  writeFileSync(file, '原件');
  writeFileSync(join(dirs.done, '回执.md'), '已取走');
  await box.world.tick();
  await box.world.tick();
  const snap = await snapshot();
  assert.equal(snap.stateDirtyBlocked, true);
  assert.equal(snap.dailyCount, null);
  assert.equal(snap.lastKnownDailyCount, undefined);
  assert.equal(readFileSync(statePath, 'utf8'), bad);
  for (const lang of ['zh', 'en']) {
    const lamps = box.world.webUi(lang).lamps;
    assert.deepEqual(lamps.map(l => l.state), ['online', 'error']);
    assert.match(lamps[1].hint, /无法核实|unverifiable/);
    const panel = mountPanel(async () => snap, lang);
    await flush();
    assert.match(panel.innerHTML, /无法核实|unverifiable/);
    assert.doesNotMatch(panel.innerHTML, /0\/30/);
  }

  rmSync(statePath);
  const world = await box.restart();
  assert.equal((await snapshot()).stateDirtyBlocked, true);
  assert.equal(existsSync(statePath), false);
  const good = { schema: 1, dailyDate: localDateKey(), dailyCount: 7, knownDone: [] };
  for (const invalid of [{}, { dailyCount: null }, { dailyCount: false }, { dailyCount: -1 },
    { dailyCount: 1.5 }, { dailyDate: '2025-02-29' }, { dailyDate: '2000-01-01' }, { inFlightPushed: { '保留.md': {} } }]) {
    const raw = JSON.stringify(Object.keys(invalid).length ? { ...good, ...invalid } : invalid);
    writeFileSync(statePath, raw);
    await world.tick();
    assert.equal((await snapshot()).stateDirtyBlocked, true);
    assert.equal(readFileSync(statePath, 'utf8'), raw);
  }
  assert.equal(events.length, 0);
  assert.equal(readFileSync(file, 'utf8'), '原件');
  assert.deepEqual(readdirSync(dirs.archived), []);
  writeFileSync(statePath, JSON.stringify(good));
  await world.tick();
  await world.tick();
  assert.equal(events.length, 1);
  assert.equal((await snapshot()).dailyCount, 7);
  assert.deepEqual(world.webUi('en').lamps.map(l => l.state), ['online', 'online']);
  world.onEventsSettled(events, 'delivered');
  await flush();
  assert.equal((await snapshot()).dailyCount, 8);
  assert.equal(readFileSync(join(dirs.archived, '保留.md'), 'utf8'), '原件');
  assert.equal(existsSync(file), false);
  const fresh = await box.restart();
  await fresh.tick();
  assert.equal(events.length, 1);
  assert.equal((await snapshot()).dailyCount, 8);
});

test('late delivery during corruption retains the confirmed quota floor and archives only after verified repair', async t => {
  const box = await mailbox(t);
  const { world, dirs, statePath, snapshot, events, cfg } = box;
  cfg.dailyInboundLimit = 1;
  const before = readFileSync(statePath, 'utf8');
  const file = join(dirs.inbox, '已送达.md');
  writeFileSync(file, '正文');
  await world.tick();
  await world.tick();
  assert.equal(events.length, 1);
  writeFileSync(statePath, 'bad');
  world.onEventsSettled(events, 'delivered');
  await flush();
  assert.equal(readFileSync(statePath, 'utf8'), 'bad');
  assert.equal((await snapshot()).lastKnownDailyCount, 1);
  const fresh = await box.restart();
  writeFileSync(statePath, before);
  await fresh.tick();
  const paused = await snapshot();
  assert.equal(paused.stateDirtyBlocked, true);
  assert.equal(paused.dailyCount, null);
  assert.equal(paused.lastKnownDailyCount, 1);
  assert.equal(readFileSync(file, 'utf8'), '正文');
  assert.equal(readFileSync(statePath, 'utf8'), before);
  writeFileSync(statePath, JSON.stringify({ ...JSON.parse(before), dailyCount: 1 }));
  await fresh.tick();
  await fresh.tick();
  assert.equal(events.length, 1);
  assert.equal((await snapshot()).dailyCount, 1);
  assert.equal(readFileSync(join(dirs.archived, '已送达.md'), 'utf8'), '正文');
  assert.equal(existsSync(statePath + '.paused'), false);
  writeFileSync(join(dirs.inbox, '满额.md'), '第二封');
  await fresh.tick();
  await fresh.tick();
  assert.equal(events.length, 2);
  assert.equal(events[1].type, 'agent-bridge.warn');
  fresh.onEventsSettled([events[1]], 'delivered');
  await flush();
  assert.equal((await snapshot()).dailyCount, 1);
  assert.equal((await snapshot()).counts.archived, 2);
});

test('viewer unlocks address generation on a role switch without applying stale data', async t => {
  const fields = { setup: { isConnected: true }, role: { value: 'desk' } };
  const pending = Promise.withResolvers();
  const globals = {
    window: new EventTarget(), location: { hash: '#test' }, history: { replaceState() {} },
    document: Object.assign(new EventTarget(), { getElementById: id => fields[id] ??= {} }),
  };
  Object.assign(globalThis, globals);
  t.after(() => { for (const k of Object.keys(globals)) delete globalThis[k]; });
  t.mock.method(globalThis, 'setTimeout', () => 0);
  t.mock.method(globalThis, 'fetch', async path => ({ ok: true, json: () => path === '/start'
    ? { session: 'test', expires: Date.now() + 1000 } : pending.promise }));
  await import('../web/viewer.js');
  await flush();
  const click = fields.make.onclick();
  assert.equal(fields.make.disabled, true);
  fields.role.value = 'bot';
  fields.role.onchange();
  pending.resolve({ key: 'stale' });
  await click;
  assert.equal(fields.make.disabled, false);
  assert.equal(fields.key.value, '');
  assert.equal(fields.address.hidden, true);
});
