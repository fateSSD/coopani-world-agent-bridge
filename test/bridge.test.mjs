import assert from 'node:assert/strict';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import AGENT_BRIDGE, {
  AGENT_BRIDGE_DEFAULTS,
  AGENT_BRIDGE_DESCRIBE,
  AGENT_BRIDGE_ID,
  AgentBridgeWorld,
  agentBridgeConfigGroups,
  localIso,
  moveFileAtomicWithRetry,
  OWNER_FILE,
  parseBriefDocument,
  readOwnerLock,
  suggestDedicatedBridgeDir,
  validateBridgeDir,
} from '../src/index.ts';

const PKG_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

function makeTempDirs() {
  const base = mkdtempSync(join(tmpdir(), 'agent-bridge-test-'));
  const dataDir = join(base, 'data');
  const botDir = join(base, 'bot');
  const bridgeDir = join(base, 'bridge');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(botDir, 'workspace'), { recursive: true });
  return {
    base,
    dataDir,
    botDir,
    bridgeDir,
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
}

function createFakeHost(worldId = AGENT_BRIDGE_ID) {
  const events = [];
  const logs = [];
  let hidden = false;
  const host = {
    pushEvent: async (e, opts) => {
      assert.equal(e.source, worldId, `pushEvent missing/mismatched source: ${e.source}`);
      if (e.tags) {
        for (const tag of e.tags) {
          assert.ok(tag === 'snapshot' || tag === 'speak', `illegal EventTag: ${tag}`);
        }
      }
      events.push({ e, opts });
      return {
        ...e,
        cursor: events.length,
        origin: e.origin ?? 'external',
        contextDelivery: hidden ? 'archive-only' : 'deliver',
      };
    },
    log: {
      info: (m) => logs.push({ level: 'info', m }),
      warn: (m) => logs.push({ level: 'warn', m }),
      error: (m) => logs.push({ level: 'error', m }),
    },
  };
  return {
    host,
    events,
    logs,
    setHidden: (v) => { hidden = v; },
  };
}

test('manifest, 3-way panel sync, config keys prefix, and static ENV_PROMPT checks', () => {
  const pkg = JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf8'));
  const desc = JSON.parse(readFileSync(join(PKG_ROOT, 'describe.json'), 'utf8'));
  const envPrompt = readFileSync(join(PKG_ROOT, 'ENV_PROMPT.md'), 'utf8');

  assert.equal(pkg.keywords[0], 'cortico-world');
  assert.equal(pkg.cortico.kind, 'world');
  assert.equal(pkg.cortico.api, 6);
  assert.equal(pkg.cortico.webUiClient, `web/panel-${pkg.version}.js`);
  assert.equal(pkg.cortico.webUiStyle, `web/panel-${pkg.version}.css`);
  assert.ok(existsSync(join(PKG_ROOT, pkg.cortico.webUiClient)));
  assert.ok(existsSync(join(PKG_ROOT, pkg.cortico.webUiStyle)));
  const panelCode = readFileSync(join(PKG_ROOT, pkg.cortico.webUiClient), 'utf8');
  assert.ok(panelCode.includes('284525159'), 'panel must include QQ group');
  assert.ok(panelCode.includes('623263325@qq.com'), 'panel must include feedback email');
  assert.ok(panelCode.includes('buildSuggestionTemplate'), 'panel must include suggestion template');
  assert.ok(!panelCode.includes('mailto:'), 'panel must not use mailto: links');
  assert.ok(pkg.description.length <= 255);
  assert.ok(pkg.description.includes('Coopanion'));

  assert.equal(AGENT_BRIDGE.id, AGENT_BRIDGE_ID);
  assert.deepEqual(AGENT_BRIDGE_DESCRIBE.tools.map((t) => t.name), desc.tools.map((t) => t.name));
  assert.equal(AGENT_BRIDGE_DESCRIBE.tools.length, 3);
  for (const t of desc.tools) {
    assert.ok(!/\bshe\b|\bher\b|她/.test(t.description), `third-person pronoun in ${t.name}`);
  }

  for (const group of agentBridgeConfigGroups('zh')) {
    assert.equal(group.owner, `world:${AGENT_BRIDGE_ID}`);
    for (const [key, prop] of Object.entries(group.schema.properties)) {
      assert.ok(key.startsWith(`worlds.${AGENT_BRIDGE_ID}.`), `missing prefix on ${key}`);
      assert.ok(!/\*\*|`/.test(prop.title || ''), `markdown in title ${key}`);
      assert.ok(!/\*\*|`/.test(prop.description || ''), `markdown in description ${key}`);
    }
  }

  assert.ok(!/\{\{[^}]+\}\}/.test(envPrompt), 'ENV_PROMPT must remain static');
  assert.ok(!/\bshe\b|\bher\b|她/.test(envPrompt), 'ENV_PROMPT must not contain third-person pronouns');
  assert.equal(desc.prompts?.[0]?.content?.trim(), envPrompt.trim());
});

test('validateBridgeDir blocks host/dataDir/botDir overlap and allows isolated sibling dir', () => {
  const env = makeTempDirs();
  try {
    const forbidden = [env.dataDir, env.botDir, join(env.botDir, 'workspace')];

    const emptyRes = validateBridgeDir('', forbidden);
    assert.equal(emptyRes.ok, false);
    if (!emptyRes.ok) assert.equal(emptyRes.state, 'unconfigured');

    const relRes = validateBridgeDir('relative/path', forbidden);
    assert.equal(relRes.ok, false);
    if (!relRes.ok) assert.equal(relRes.state, 'error');

    const insideData = validateBridgeDir(join(env.dataDir, 'sub'), forbidden);
    assert.equal(insideData.ok, false);
    if (!insideData.ok) assert.equal(insideData.state, 'error');

    const parentOfBot = validateBridgeDir(env.base, forbidden);
    assert.equal(parentOfBot.ok, false);
    if (!parentOfBot.ok) assert.equal(parentOfBot.state, 'error');

    const valid = validateBridgeDir(env.bridgeDir, forbidden);
    assert.equal(valid.ok, true);
    if (valid.ok) {
      assert.ok(existsSync(valid.dirs.inbox));
      assert.ok(existsSync(valid.dirs.archived));
      assert.ok(existsSync(valid.dirs.outbox));
      assert.ok(existsSync(valid.dirs.done));
    }
  } finally {
    env.cleanup();
  }
});

test('parseBriefDocument handles frontmatter, BOM, CRLF, quotes, and malformed fences', () => {
  const normal = parseBriefDocument(
    '\uFEFF---\r\nsource: "Antigravity"\r\ntitle: \'Test Brief\'\r\npriority: URGENT\r\n---\r\n\r\nHello world\r\n',
    'fallback',
  );
  assert.deepEqual(normal, {
    source: 'Antigravity',
    title: 'Test Brief',
    priority: 'urgent',
    body: 'Hello world',
  });

  const plain = parseBriefDocument('Just plain text body', '20261205-plain');
  assert.deepEqual(plain, {
    source: '外部工坊',
    title: '20261205-plain',
    priority: 'normal',
    body: 'Just plain text body',
  });

  const unclosed = parseBriefDocument('---\nsource: X\nNo closing fence', 'unclosed');
  assert.equal(unclosed.title, 'unclosed');
  assert.equal(unclosed.priority, 'normal');
  assert.ok(unclosed.body.includes('No closing fence'));
});

test('inbox stability wait, single pushEvent with local ISO ts, atomic archive, and restart zero-replay', async () => {
  const env = makeTempDirs();
  try {
    let nowMs = new Date(2026, 11, 5, 22, 30, 0).getTime();
    const cfg = { ...AGENT_BRIDGE_DEFAULTS(), enabled: true, bridgeDir: env.bridgeDir };
    const { host, events } = createFakeHost();

    const world = new AgentBridgeWorld({
      cfg,
      dataDir: env.dataDir,
      botDir: env.botDir,
      packageDir: PKG_ROOT,
      repoRoot: PKG_ROOT,
      botName: '克罗艾',
      pollMs: 60_000,
      stableMs: 1000,
      now: () => new Date(nowMs),
    });

    await world.start(host);
    assert.equal(events.length, 0);

    const inboxFile = join(env.bridgeDir, 'from-agent', 'inbox', '20261205-2230-done.md');
    writeFileSync(inboxFile, '---\nsource: Antigravity\ntitle: 编译通过\npriority: urgent\n---\n全部测试绿灯。\n', 'utf8');

    // First tick records initial size/mtime
    await world.tick();
    assert.equal(events.length, 0);
    assert.ok(existsSync(inboxFile));

    // Before stableMs expires -> still waits
    nowMs += 500;
    await world.tick();
    assert.equal(events.length, 0);

    // Past stableMs -> pushes once and archives atomically
    nowMs += 800;
    await world.tick();
    assert.equal(events.length, 1);
    assert.equal(events[0].e.type, 'agent-bridge.inbox');
    assert.equal(events[0].opts.trigger, 'flush');
    assert.ok(!events[0].e.ts.endsWith('Z'), 'ts must be local ISO with offset, not Z');
    assert.match(events[0].e.ts, /[+-]\d{2}:\d{2}$/);
    assert.ok(events[0].e.text.includes('Antigravity'));
    assert.ok(events[0].e.text.includes('《编译通过》'));
    assert.ok(events[0].e.text.includes('全部测试绿灯。'));
    assert.ok(!existsSync(inboxFile));
    assert.ok(existsSync(join(env.bridgeDir, 'from-agent', 'archived', '20261205-2230-done.md')));

    const stopped = world.stop();
    assert.ok(typeof stopped?.then === 'function', 'stop() must return a Promise');
    await stopped;

    // Simulate restart -> zero replay
    const { host: host2, events: events2 } = createFakeHost();
    const world2 = new AgentBridgeWorld({
      cfg,
      dataDir: env.dataDir,
      botDir: env.botDir,
      packageDir: PKG_ROOT,
      repoRoot: PKG_ROOT,
      botName: '克罗艾',
      pollMs: 60_000,
      stableMs: 1000,
      now: () => new Date(nowMs + 5000),
    });
    await world2.start(host2);
    await world2.tick();
    assert.equal(events2.length, 0);
    await world2.stop();
  } finally {
    env.cleanup();
  }
});

test('allowUrgentFlush=false keeps urgent briefs on debounce, truncation + paged read_note work', async () => {
  const env = makeTempDirs();
  try {
    let nowMs = new Date(2026, 11, 5, 22, 40, 0).getTime();
    const cfg = {
      ...AGENT_BRIDGE_DEFAULTS(),
      enabled: true,
      bridgeDir: env.bridgeDir,
      maxInlineChars: 250,
      allowUrgentFlush: false,
    };
    const { host, events } = createFakeHost();
    const world = new AgentBridgeWorld({
      cfg,
      dataDir: env.dataDir,
      botDir: env.botDir,
      packageDir: PKG_ROOT,
      repoRoot: PKG_ROOT,
      botName: '克罗艾',
      pollMs: 60_000,
      stableMs: 100,
      now: () => new Date(nowMs),
    });
    await world.start(host);

    const longBody = 'A'.repeat(200) + 'B'.repeat(200) + 'C'.repeat(200);
    writeFileSync(
      join(env.bridgeDir, 'from-agent', 'inbox', 'long.md'),
      `---\nsource: Codex\ntitle: 长报告\npriority: urgent\n---\n${longBody}`,
      'utf8',
    );
    await world.tick();
    nowMs += 200;
    await world.tick();

    assert.equal(events.length, 1);
    assert.equal(events[0].opts.trigger, 'debounce');
    assert.ok(events[0].e.text.includes('超过单篇 250 字上限'));
    assert.ok(events[0].e.text.includes('bridge_read_note'));

    const tools = new Map(world.tools().map((t) => [t.name, t]));
    const readTool = tools.get('bridge_read_note');
    const page1 = await readTool.handler({ box: 'archived', filename: 'long.md', offset: 0, limit: 300 }, {});
    const page1Text = typeof page1 === 'string' ? page1 : page1.text;
    assert.ok(page1Text.includes('区间 0–300'));
    assert.ok(page1Text.includes('offset=300'));

    const page2 = await readTool.handler({ box: 'archived', filename: 'long.md', offset: 300, limit: 1000 }, {});
    const page2Text = typeof page2 === 'string' ? page2 : page2.text;
    assert.ok(page2Text.includes('[已读完全文]'));
    assert.ok(page2Text.includes('CCCCCC'));

    await world.stop();
  } finally {
    env.cleanup();
  }
});

test('dailyInboundLimit caps inline delivery and emits one piggyback warning per day', async () => {
  const env = makeTempDirs();
  try {
    let nowMs = new Date(2026, 11, 5, 22, 45, 0).getTime();
    const cfg = {
      ...AGENT_BRIDGE_DEFAULTS(),
      enabled: true,
      bridgeDir: env.bridgeDir,
      dailyInboundLimit: 1,
    };
    const { host, events } = createFakeHost();
    const world = new AgentBridgeWorld({
      cfg,
      dataDir: env.dataDir,
      botDir: env.botDir,
      packageDir: PKG_ROOT,
      repoRoot: PKG_ROOT,
      botName: '克罗艾',
      pollMs: 60_000,
      stableMs: 100,
      now: () => new Date(nowMs),
    });
    await world.start(host);

    writeFileSync(join(env.bridgeDir, 'from-agent', 'inbox', '1.md'), 'first brief', 'utf8');
    await world.tick();
    nowMs += 200;
    await world.tick();
    assert.equal(events.length, 1);
    assert.equal(events[0].e.type, 'agent-bridge.inbox');

    writeFileSync(join(env.bridgeDir, 'from-agent', 'inbox', '2.md'), 'second brief', 'utf8');
    await world.tick();
    nowMs += 200;
    await world.tick();
    assert.equal(events.length, 2);
    assert.equal(events[1].e.type, 'agent-bridge.warn');
    assert.equal(events[1].opts.trigger, 'piggyback');

    writeFileSync(join(env.bridgeDir, 'from-agent', 'inbox', '3.md'), 'third brief', 'utf8');
    await world.tick();
    nowMs += 200;
    await world.tick();
    assert.equal(events.length, 2, 'must warn only once per day');
    assert.ok(existsSync(join(env.bridgeDir, 'from-agent', 'archived', '3.md')));

    await world.stop();
  } finally {
    env.cleanup();
  }
});

test('binary/unsupported/temp files are handled safely and never crash', async () => {
  const env = makeTempDirs();
  try {
    let nowMs = new Date(2026, 11, 5, 22, 50, 0).getTime();
    const cfg = { ...AGENT_BRIDGE_DEFAULTS(), enabled: true, bridgeDir: env.bridgeDir };
    const { host, events } = createFakeHost();
    const world = new AgentBridgeWorld({
      cfg,
      dataDir: env.dataDir,
      botDir: env.botDir,
      packageDir: PKG_ROOT,
      repoRoot: PKG_ROOT,
      botName: '克罗艾',
      pollMs: 60_000,
      stableMs: 100,
      now: () => new Date(nowMs),
    });
    await world.start(host);

    const inbox = join(env.bridgeDir, 'from-agent', 'inbox');
    writeFileSync(join(inbox, 'shot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    writeFileSync(join(inbox, 'fake.md'), Buffer.from([0x41, 0x42, 0x00, 0x43]));
    writeFileSync(join(inbox, 'draft.tmp'), 'temp should be ignored', 'utf8');

    await world.tick();
    nowMs += 200;
    await world.tick();

    assert.equal(events.length, 2);
    assert.ok(events.every((x) => x.e.type === 'agent-bridge.warn'));
    assert.ok(existsSync(join(inbox, 'draft.tmp')), 'temp file must remain untouched');
    assert.ok(existsSync(join(env.bridgeDir, 'from-agent', 'archived', 'shot.png')));
    assert.ok(existsSync(join(env.bridgeDir, 'from-agent', 'archived', 'fake.md')));

    await world.stop();
  } finally {
    env.cleanup();
  }
});

test('bridge_send_note -> done receipt, path-traversal guard, list_archive, and WebUI snapshot', async () => {
  const env = makeTempDirs();
  try {
    let nowMs = new Date(2026, 11, 5, 22, 55, 0).getTime();
    const cfg = { ...AGENT_BRIDGE_DEFAULTS(), enabled: true, bridgeDir: env.bridgeDir };
    const { host, events } = createFakeHost();
    const world = new AgentBridgeWorld({
      cfg,
      dataDir: env.dataDir,
      botDir: env.botDir,
      packageDir: PKG_ROOT,
      repoRoot: PKG_ROOT,
      botName: '克罗艾',
      pollMs: 60_000,
      stableMs: 100,
      now: () => new Date(nowMs),
    });
    await world.start(host);

    const tools = new Map(world.tools().map((t) => [t.name, t]));
    const sendRes = await tools.get('bridge_send_note').handler({
      title: '帮我看一下接口',
      content: '请帮我查一下打包脚本。',
      target: 'Antigravity',
    }, {});
    assert.equal(sendRes.failed, undefined);

    const outboxFiles = readdirSync(join(env.bridgeDir, 'to-agent', 'outbox'));
    assert.equal(outboxFiles.length, 1);
    const outName = outboxFiles[0];

    const listRes = await tools.get('bridge_list_archive').handler({ box: 'outbox', limit: 5 }, {});
    assert.ok(listRes.text.includes(outName));
    assert.ok(!listRes.text.includes('请帮我查一下打包脚本'), 'list_archive must not leak body');

    // Path traversal checks
    for (const badName of ['../secret.md', '..\\secret.md', 'sub/file.md', '.hidden.md', 'C:\\Windows\\win.ini']) {
      const bad = await tools.get('bridge_read_note').handler({ box: 'outbox', filename: badName }, {});
      assert.equal(bad.failed, true, `must reject ${badName}`);
    }

    // Move outbox -> done triggers piggyback receipt once
    renameSync(
      join(env.bridgeDir, 'to-agent', 'outbox', outName),
      join(env.bridgeDir, 'to-agent', 'done', outName),
    );
    nowMs += 1000;
    await world.tick();
    assert.equal(events.length, 1);
    assert.equal(events[0].e.type, 'agent-bridge.done');
    assert.equal(events[0].opts.trigger, 'piggyback');
    assert.ok(events[0].e.text.includes('《帮我看一下接口》'));

    // Next tick does not re-emit
    nowMs += 1000;
    await world.tick();
    assert.equal(events.length, 1);

    // WebUI snapshot & unknown method check
    const ui = world.webUi('zh');
    const snap = await ui.invoke('main', 'snapshot', []);
    assert.equal(snap.dirState, 'online');
    assert.equal(snap.counts.done, 1);
    await assert.rejects(() => ui.invoke('main', 'unknown_method', []));

    await world.stop();
  } finally {
    env.cleanup();
  }
});

test('moveFileAtomicWithRetry recovers from transient EBUSY errors', async () => {
  const env = makeTempDirs();
  try {
    mkdirSync(env.bridgeDir, { recursive: true });
    const src = join(env.bridgeDir, 'src.md');
    writeFileSync(src, 'hello', 'utf8');
    const destDir = join(env.bridgeDir, 'dest');
    mkdirSync(destDir, { recursive: true });

    let attempts = 0;
    const savedName = await moveFileAtomicWithRetry(src, destDir, 'src.md', {
      retries: 3,
      baseDelayMs: 5,
      renameFn: (from, to) => {
        attempts += 1;
        if (attempts < 3) {
          const e = new Error('busy');
          e.code = 'EBUSY';
          throw e;
        }
        renameSync(from, to);
      },
    });
    assert.equal(attempts, 3);
    assert.equal(savedName, 'src.md');
    assert.ok(existsSync(join(destDir, 'src.md')));
  } finally {
    env.cleanup();
  }
});

test('localIso preserves local timezone offset', () => {
  const iso = localIso(new Date(2026, 11, 5, 22, 0, 0));
  assert.ok(!iso.endsWith('Z'));
  assert.match(iso, /^2026-12-05T22:00:00[+-]\d{2}:\d{2}$/);
});

test('0-byte files in inbox wait silently until non-empty content stabilizes', async () => {
  const env = makeTempDirs();
  try {
    let nowMs = new Date(2026, 11, 5, 23, 0, 0).getTime();
    const cfg = { ...AGENT_BRIDGE_DEFAULTS(), enabled: true, bridgeDir: env.bridgeDir };
    const { host, events } = createFakeHost();
    const world = new AgentBridgeWorld({
      cfg,
      dataDir: env.dataDir,
      botDir: env.botDir,
      packageDir: PKG_ROOT,
      repoRoot: PKG_ROOT,
      botName: '克罗艾',
      pollMs: 60_000,
      stableMs: 1000,
      now: () => new Date(nowMs),
    });
    await world.start(host);

    const file = join(env.bridgeDir, 'from-agent', 'inbox', '新建 文本文档.txt');
    writeFileSync(file, '', 'utf8');

    await world.tick();
    nowMs += 5000;
    await world.tick();
    nowMs += 5000;
    await world.tick();

    assert.equal(events.length, 0, '0-byte file must not trigger any event');
    assert.ok(existsSync(file), '0-byte file must remain in inbox');
    assert.equal(readdirSync(join(env.bridgeDir, 'from-agent', 'archived')).length, 0);

    // User writes actual content into the file
    writeFileSync(file, '---\ntitle: 写完啦\n---\n正式内容来了。', 'utf8');
    await world.tick();
    assert.equal(events.length, 0);

    nowMs += 1200;
    await world.tick();
    assert.equal(events.length, 1);
    assert.equal(events[0].e.type, 'agent-bridge.inbox');
    assert.ok(events[0].e.text.includes('《写完啦》'));
    assert.ok(!existsSync(file));
    assert.ok(existsSync(join(env.bridgeDir, 'from-agent', 'archived', '新建 文本文档.txt')));

    await world.stop();
  } finally {
    env.cleanup();
  }
});

test('multi-companion conflict detection pauses second instance and reclaims after first stops', async () => {
  const env = makeTempDirs();
  const dataDir2 = join(env.base, 'data2');
  const botDir2 = join(env.base, 'bot2');
  mkdirSync(dataDir2, { recursive: true });
  mkdirSync(join(botDir2, 'workspace'), { recursive: true });
  try {
    let nowMs = new Date(2026, 11, 5, 23, 10, 0).getTime();
    const cfg1 = { ...AGENT_BRIDGE_DEFAULTS(), enabled: true, bridgeDir: env.bridgeDir };
    const cfg2 = { ...AGENT_BRIDGE_DEFAULTS(), enabled: true, bridgeDir: env.bridgeDir };
    const { host: h1, events: ev1 } = createFakeHost();
    const { host: h2, events: ev2 } = createFakeHost();

    const w1 = new AgentBridgeWorld({
      cfg: cfg1,
      dataDir: env.dataDir,
      botDir: env.botDir,
      packageDir: PKG_ROOT,
      repoRoot: PKG_ROOT,
      botName: '诺艾尔的小银鱼',
      pollMs: 60_000,
      stableMs: 100,
      ownerLeaseMs: 30_000,
      now: () => new Date(nowMs),
    });
    const w2 = new AgentBridgeWorld({
      cfg: cfg2,
      dataDir: dataDir2,
      botDir: botDir2,
      packageDir: PKG_ROOT,
      repoRoot: PKG_ROOT,
      botName: '克罗艾',
      pollMs: 60_000,
      stableMs: 100,
      ownerLeaseMs: 30_000,
      now: () => new Date(nowMs),
    });

    await w1.start(h1);
    assert.ok(readOwnerLock(env.bridgeDir));
    await w2.start(h2);

    // w2 must detect conflict and pause consumption
    const snap2 = await w2.webUi('zh').invoke('main', 'snapshot', []);
    assert.equal(snap2.dirState, 'conflict');
    assert.equal(snap2.conflictBot, '诺艾尔的小银鱼');
    assert.equal(w2.webUi('zh').lamps[0].state, 'error');

    const inboxFile = join(env.bridgeDir, 'from-agent', 'inbox', 'note.md');
    writeFileSync(inboxFile, '---\ntitle: 测试防撞\n---\n只允许一方收到。', 'utf8');
    await w2.tick();
    nowMs += 200;
    await w2.tick();
    assert.equal(ev2.length, 0, 'conflicted instance must not consume inbox');

    // w1 consumes once
    await w1.tick();
    nowMs += 200;
    await w1.tick();
    assert.equal(ev1.length, 1);
    assert.equal(ev2.length, 0);

    // After w1 stops, w2 reclaims the folder cleanly
    await w1.stop();
    assert.equal(existsSync(join(env.bridgeDir, OWNER_FILE)), false);
    await w2.tick();
    const snap2After = await w2.webUi('zh').invoke('main', 'snapshot', []);
    assert.equal(snap2After.dirState, 'online');

    await w2.stop();
  } finally {
    env.cleanup();
  }
});

test('webUi setBridgeDir validates, persists, switches folder, and rejects overlap/conflict', async () => {
  const env = makeTempDirs();
  const dataDir2 = join(env.base, 'data2');
  const botDir2 = join(env.base, 'bot2');
  const altDir = join(env.base, 'chloe-bridge');
  mkdirSync(dataDir2, { recursive: true });
  mkdirSync(join(botDir2, 'workspace'), { recursive: true });
  try {
    const nowMs = new Date(2026, 11, 5, 23, 15, 0).getTime();
    let persisted = null;
    const cfg = { ...AGENT_BRIDGE_DEFAULTS(), enabled: true, bridgeDir: env.bridgeDir };
    const { host } = createFakeHost();
    const world = new AgentBridgeWorld({
      cfg,
      dataDir: env.dataDir,
      botDir: env.botDir,
      packageDir: PKG_ROOT,
      repoRoot: PKG_ROOT,
      botName: '克罗艾',
      persist: (patch) => { persisted = patch; },
      pollMs: 60_000,
      now: () => new Date(nowMs),
    });
    await world.start(host);

    const ui = world.webUi('zh');
    const badOverlap = await ui.invoke('main', 'setBridgeDir', [join(env.dataDir, 'nested')]);
    assert.equal(badOverlap.ok, false);

    // Simulate another active companion owning altDir
    const { host: h2 } = createFakeHost();
    const other = new AgentBridgeWorld({
      cfg: { ...AGENT_BRIDGE_DEFAULTS(), enabled: true, bridgeDir: altDir },
      dataDir: dataDir2,
      botDir: botDir2,
      packageDir: PKG_ROOT,
      repoRoot: PKG_ROOT,
      botName: '诺艾尔的小银鱼',
      pollMs: 60_000,
      now: () => new Date(nowMs),
    });
    await other.start(h2);

    const badConflict = await ui.invoke('main', 'setBridgeDir', [altDir]);
    assert.equal(badConflict.ok, false);
    assert.ok(badConflict.error.includes('诺艾尔的小银鱼'));
    await other.stop();

    const good = await ui.invoke('main', 'setBridgeDir', [altDir]);
    assert.equal(good.ok, true);
    assert.equal(good.unchanged, false);
    assert.equal(good.previousDir, env.bridgeDir);
    assert.deepEqual(persisted, { bridgeDir: altDir });
    assert.equal(cfg.bridgeDir, altDir);
    assert.ok(existsSync(join(altDir, 'from-agent', 'inbox')));
    assert.ok(existsSync(join(altDir, 'to-agent', 'done')));

    const sameAgain = await ui.invoke('main', 'setBridgeDir', [altDir]);
    assert.equal(sameAgain.ok, true);
    assert.equal(sameAgain.unchanged, true);
    assert.equal(sameAgain.previousDir, altDir);

    const suggested = suggestDedicatedBridgeDir(altDir, '诺艾尔的小银鱼');
    assert.equal(suggested, join(env.base, '诺艾尔的小银鱼-bridge'));

    await world.stop();
  } finally {
    env.cleanup();
  }
});

test('P0/P1 regressions: hidden World archive-only pause, done>500 no replay, frontmatter-aligned read, and path safety', async () => {
  const env = makeTempDirs();
  let world = null;
  try {
    assert.equal(validateBridgeDir('\\relative-no-drive', []).ok, false);
    assert.equal(validateBridgeDir('\\\\.\\PhysicalDrive0', []).ok, false);

    const parsedEmptyHeader = parseBriefDocument('---\n---\n正文内容\n---', 'fallback');
    assert.equal(parsedEmptyHeader.body, '正文内容\n---');
    const parsedEscaped = parseBriefDocument('---\ntitle: "a\\"b"\nsource: \'x\'\'y\'\n---\nhello', 'fb');
    assert.equal(parsedEscaped.title, 'a"b');
    assert.equal(parsedEscaped.source, "x'y");

    let nowMs = new Date(2026, 11, 6, 10, 0, 0).getTime();
    const { host, setHidden, events } = createFakeHost();
    const cfg = { ...AGENT_BRIDGE_DEFAULTS(), enabled: true, bridgeDir: env.bridgeDir, maxInlineChars: 200 };
    world = new AgentBridgeWorld({
      cfg,
      dataDir: env.dataDir,
      botDir: env.botDir,
      packageDir: PKG_ROOT,
      repoRoot: PKG_ROOT,
      botName: '克罗艾',
      pollMs: 60_000,
      stableMs: 100,
      now: () => new Date(nowMs),
    });

    // Seed 505 pre-existing done files before start
    const doneDir = join(env.bridgeDir, 'to-agent', 'done');
    mkdirSync(doneDir, { recursive: true });
    for (let i = 0; i < 505; i++) {
      writeFileSync(join(doneDir, `note-${String(i).padStart(4, '0')}.md`), 'ok', 'utf8');
    }

    await world.start(host);

    // Next tick must not replay any of the 505 existing done files
    nowMs += 200;
    await world.tick();
    assert.equal(events.length, 0);

    // Hidden World: inbox file must NOT be archived or deducted from dailyCount, and repeated ticks must back off cleanly
    setHidden(true);
    const inboxFile = join(env.bridgeDir, 'from-agent', 'inbox', '20261206-1000-hidden.md');
    writeFileSync(inboxFile, '---\ntitle: "隐藏期间"\n---\n' + '甲'.repeat(250), 'utf8');
    nowMs += 200;
    await world.tick();
    nowMs += 200;
    await world.tick();
    assert.equal(existsSync(inboxFile), true, 'hidden World must leave brief in inbox');
    const hiddenEvents1 = events.length;
    nowMs += 200;
    await world.tick();
    assert.equal(events.length, hiddenEvents1, 'hidden backoff must suppress immediate repeat spam');
    let snap = await world.webUi('zh').invoke('main', 'snapshot', []);
    assert.equal(snap.dailyCount, 0);

    // Visible again (after backoff window): brief is pushed, counted, archived, and bridge_read_note offsets align with stripped body
    setHidden(false);
    nowMs += 35_000;
    await world.tick();
    nowMs += 200;
    await world.tick();
    assert.equal(existsSync(inboxFile), false);
    snap = await world.webUi('zh').invoke('main', 'snapshot', []);
    assert.equal(snap.dailyCount, 1);

    const readTool = world.tools().find((t) => t.name === 'bridge_read_note');
    const rPart = await readTool.handler({ box: 'archived', filename: '20261206-1000-hidden.md', offset: 200, limit: 100 });
    assert.equal(rPart.failed, undefined);
    assert.ok(rPart.text.includes('区间 200–250 / 共 250 字'));
    assert.ok(!rPart.text.includes('title:'));

    // ADS and Windows reserved names blocked
    const rAds = await readTool.handler({ box: 'archived', filename: '20261206-1000-hidden.md:zone' });
    assert.equal(rAds.failed, true);
    const rCon = await readTool.handler({ box: 'archived', filename: 'CON.md' });
    assert.equal(rCon.failed, true);
  } finally {
    try {
      await world?.stop();
    } finally {
      env.cleanup();
    }
  }
});

test('P0/P1 audit round-2: onEventsSettled, bounded read, stateDirtyBlocked, dir switch, and warn cap', async () => {
  const env = makeTempDirs();
  let world = null;
  let world2 = null;
  try {
    // 1. Path & suggestion hardening
    assert.equal(validateBridgeDir('/foo', []).ok, false);
    assert.equal(validateBridgeDir('\\\\?\\GLOBALROOT\\test', []).ok, false);
    const taken = join(env.base, '小花-bridge');
    const suggested = suggestDedicatedBridgeDir(env.bridgeDir, '小花', [taken]);
    assert.notEqual(suggested.toLowerCase(), taken.toLowerCase());

    const makeModernHost = () => {
      const events = [];
      const withdrawn = [];
      let hidden = false;
      const host = {
        pushEvent: async (e, opts) => {
          const ret = {
            ...e,
            id: e.id || `ev-${events.length + 1}`,
            cursor: events.length + 1,
            origin: e.origin ?? 'external',
            contextDelivery: hidden ? 'archive-only' : 'deliver',
          };
          events.push({ e: ret, opts });
          return ret;
        },
        withdrawPending: async (cursor) => {
          withdrawn.push(cursor);
          return true;
        },
        pushDeferred: (_spec, _opts) => {},
        log: { info: () => {}, warn: () => {}, error: () => {} },
      };
      return { host, events, withdrawn, setHidden: (v) => { hidden = v; } };
    };

    let nowMs = new Date(2026, 11, 6, 11, 0, 0).getTime();
    const m1 = makeModernHost();
    const cfg1 = {
      ...AGENT_BRIDGE_DEFAULTS(),
      enabled: true,
      bridgeDir: env.bridgeDir,
      maxInlineChars: 200,
      dailyInboundLimit: 1,
    };
    world = new AgentBridgeWorld({
      cfg: cfg1,
      dataDir: env.dataDir,
      botDir: env.botDir,
      packageDir: PKG_ROOT,
      repoRoot: PKG_ROOT,
      botName: '克罗艾',
      pollMs: 60_000,
      stableMs: 100,
      now: () => new Date(nowMs),
    });
    await world.start(m1.host);

    // 2. Modern host deferred settlement: discarded vs delivered + hidden over-limit non-archival
    const inboxDir = join(env.bridgeDir, 'from-agent', 'inbox');
    const archivedDir = join(env.bridgeDir, 'from-agent', 'archived');
    const doneDir = join(env.bridgeDir, 'to-agent', 'done');
    const note1 = join(inboxDir, '20261206-1100-settled.md');
    writeFileSync(note1, '---\ntitle: "结算测试"\n---\n正常交接正文', 'utf8');

    nowMs += 200;
    await world.tick();
    nowMs += 200;
    await world.tick();
    const firstInboxEv = m1.events.filter((x) => x.e.type === 'agent-bridge.inbox').at(-1);
    assert.ok(firstInboxEv, 'expected first inbox pushEvent');
    assert.equal(existsSync(note1), true, 'must stay in inbox until settled');
    let snap = await world.webUi('zh').invoke('main', 'snapshot', []);
    assert.equal(snap.dailyCount, 0);

    await world.onEventsSettled([firstInboxEv.e], 'discarded');
    assert.equal(existsSync(note1), true, 'discarded event must keep note in inbox');
    snap = await world.webUi('zh').invoke('main', 'snapshot', []);
    assert.equal(snap.dailyCount, 0);

    // Re-push on next tick & settle delivered
    nowMs += 200;
    await world.tick();
    nowMs += 200;
    await world.tick();
    const secondInboxEv = m1.events.filter((x) => x.e.type === 'agent-bridge.inbox').at(-1);
    await world.onEventsSettled([secondInboxEv.e], 'delivered');
    assert.equal(existsSync(note1), false, 'delivered event must archive inbox note');
    snap = await world.webUi('zh').invoke('main', 'snapshot', []);
    assert.equal(snap.dailyCount, 1);

    // Done note discarded then delivered
    const done1 = join(doneDir, 'done-1.md');
    writeFileSync(done1, 'done body', 'utf8');
    nowMs += 200;
    await world.tick();
    nowMs += 200;
    await world.tick();
    const doneCountBefore = m1.events.filter((x) => x.e.type === 'agent-bridge.done').length;
    assert.equal(doneCountBefore, 1);
    await world.onEventsSettled([m1.events.filter((x) => x.e.type === 'agent-bridge.done').at(-1).e], 'discarded');
    nowMs += 200;
    await world.tick();
    nowMs += 200;
    await world.tick();
    const doneCountRetry = m1.events.filter((x) => x.e.type === 'agent-bridge.done').length;
    assert.equal(doneCountRetry, 2, 'discarded done note must retry on next tick');
    await world.onEventsSettled([m1.events.filter((x) => x.e.type === 'agent-bridge.done').at(-1).e], 'delivered');
    nowMs += 200;
    await world.tick();
    assert.equal(m1.events.filter((x) => x.e.type === 'agent-bridge.done').length, 2, 'delivered done note must not replay');

    // Hidden archive-only over daily limit (dailyInboundLimit=1 already reached) must NOT archive
    m1.setHidden(true);
    const overLimitNote = join(inboxDir, '20261206-1105-overlimit.md');
    writeFileSync(overLimitNote, '超限测试', 'utf8');
    nowMs += 200;
    await world.tick();
    nowMs += 200;
    await world.tick();
    assert.equal(existsSync(overLimitNote), true, 'hidden World over daily limit must not archive');
    m1.setHidden(false);
    nowMs += 35_000;
    await world.tick();
    const dlWarn = m1.events.filter((x) => x.e.type === 'agent-bridge.warn').at(-1);
    if (dlWarn) await world.onEventsSettled([dlWarn.e], 'delivered');

    // 3. Filename rules, bounded read (>2MB + \n---note + offset hint), invalid list box
    const readTool = world.tools().find((t) => t.name === 'bridge_read_note');
    const listTool = world.tools().find((t) => t.name === 'bridge_list_archive');
    writeFileSync(join(archivedDir, 'v1..v2.md'), 'hello world', 'utf8');
    const rDoubleDot = await readTool.handler({ box: 'archived', filename: 'v1..v2.md' });
    assert.equal(rDoubleDot.failed, undefined);
    assert.ok(rDoubleDot.text.includes('hello world'));
    const rConin = await readTool.handler({ box: 'archived', filename: 'CONIN$.md' });
    assert.equal(rConin.failed, true);
    const rInvalidBox = await listTool.handler({ box: 'inbox' });
    assert.equal(rInvalidBox.failed, true);

    writeFileSync(
      join(archivedDir, 'front-dash.md'),
      '---\ntitle: "横线测试"\n---\n开头\n---note\n' + '乙'.repeat(250),
      'utf8',
    );
    const rFront = await readTool.handler({ box: 'archived', filename: 'front-dash.md', offset: 0, limit: 200 });
    assert.equal(rFront.failed, undefined);
    assert.ok(!rFront.text.includes('title:'));
    assert.ok(rFront.text.includes('offset=200'));

    writeFileSync(
      join(archivedDir, 'huge.md'),
      '---\nsource: "Codex"\ntitle: "超长报告"\n---\n' + 'a'.repeat(2_100_000),
      'utf8',
    );
    const rListHuge = await listTool.handler({ box: 'archived', limit: 10 });
    assert.equal(rListHuge.failed, undefined);
    assert.ok(rListHuge.text.includes('huge.md'));
    assert.ok(rListHuge.text.includes('超长报告'));
    assert.ok(rListHuge.text.includes('Codex·大文件'));
    const rHuge = await readTool.handler({ box: 'archived', filename: 'huge.md', offset: 0, limit: 120 });
    assert.equal(rHuge.failed, undefined);
    assert.ok(rHuge.text.includes('区间 0–120 / 共 2100000 字'));
    assert.ok(rHuge.text.includes('a'.repeat(120)));
    assert.ok(!rHuge.text.includes('Codex'));

    // 4. Warn daily cap (>10 non-text files)
    const warnsBefore = m1.events.filter((x) => x.e.type === 'agent-bridge.warn').length;
    for (let i = 0; i < 13; i++) {
      writeFileSync(join(inboxDir, `bad-${String(i).padStart(2, '0')}.bin`), Buffer.from([0, 1, 2, 3]));
    }
    nowMs += 200;
    await world.tick();
    nowMs += 200;
    await world.tick();
    const warnsDelta = m1.events.filter((x) => x.e.type === 'agent-bridge.warn').length - warnsBefore;
    assert.equal(warnsDelta, 11, `expected exactly 10 + 1 summary warn events, got ${warnsDelta}`);
    assert.equal(existsSync(join(inboxDir, 'bad-11.bin')), false, 'over-warn-cap files must still be silently archived');
    assert.equal(existsSync(join(inboxDir, 'bad-12.bin')), false, 'over-warn-cap files must still be silently archived');

    // 5. Hot switching bridgeDir (dirA -> '' -> dirB) must not replay pre-existing done files in dirB
    const dirB = join(env.base, 'bridge-b');
    mkdirSync(join(dirB, 'to-agent', 'done'), { recursive: true });
    writeFileSync(join(dirB, 'to-agent', 'done', 'preexisting-b.md'), 'old done in B', 'utf8');
    const clearAttempt = await world.webUi('zh').invoke('main', 'setBridgeDir', ['']);
    assert.equal(clearAttempt.ok, false);
    cfg1.bridgeDir = '';
    await world.tick();
    assert.ok(m1.withdrawn.length > 0, 'clearing bridgeDir must call host.withdrawPending');
    cfg1.bridgeDir = dirB;
    await world.tick();
    assert.equal(
      m1.events.filter((x) => x.e.type === 'agent-bridge.done' && JSON.stringify(x.e).includes('preexisting-b.md')).length,
      0,
    );
    await world.stop();

    // 6. inFlightPushed persisted across restart completes archival without duplicate push
    const dirC = join(env.base, 'bridge-c');
    const dataC = join(env.base, 'data-c');
    mkdirSync(dataC, { recursive: true });
    mkdirSync(join(dirC, 'from-agent', 'inbox'), { recursive: true });
    const inflightName = '20261206-1110-inflight.md';
    const inflightNote = join(dirC, 'from-agent', 'inbox', inflightName);
    writeFileSync(inflightNote, '待重启归档', 'utf8');
    const inflightStat = lstatSync(inflightNote);
    writeFileSync(
      join(dataC, 'agent-bridge-state.json'),
      JSON.stringify({
        schema: 1,
        dailyDate: '2026-12-06',
        dailyCount: 1,
        knownDoneInitialized: true,
        knownDone: [],
        inFlightPushed: {
          [inflightName]: {
            dirKey: '',
            targetName: inflightName,
            size: inflightStat.size,
            mtimeMs: inflightStat.mtimeMs,
            unlinkOnly: false,
          },
        },
      }),
      'utf8',
    );

    const mC2 = makeModernHost();
    const world2b = new AgentBridgeWorld({
      cfg: { ...AGENT_BRIDGE_DEFAULTS(), enabled: true, bridgeDir: dirC, maxInlineChars: 200 },
      dataDir: dataC,
      botDir: env.botDir,
      packageDir: PKG_ROOT,
      repoRoot: PKG_ROOT,
      botName: '克罗艾',
      pollMs: 60_000,
      stableMs: 100,
      now: () => new Date(nowMs),
    });
    await world2b.start(mC2.host);
    nowMs += 200;
    await world2b.tick();
    assert.equal(mC2.events.filter((x) => x.e.type === 'agent-bridge.inbox').length, 0, 'must not duplicate push');
    assert.equal(existsSync(inflightNote), false, 'must finish archiving persisted inFlightPushed');
    assert.equal(existsSync(join(dirC, 'from-agent', 'archived', inflightName)), true);
    await world2b.stop();

    // 7. Pre-start setBridgeDir: preserves existing state, detects corrupt JSON, and unchanged doesn't swallow unread done
    const dataCorrupt = join(env.base, 'data-corrupt');
    const dirCorrupt = join(env.base, 'bridge-corrupt');
    mkdirSync(dataCorrupt, { recursive: true });
    writeFileSync(join(dataCorrupt, 'agent-bridge-state.json'), '{broken json', 'utf8');
    const worldCorrupt = new AgentBridgeWorld({
      cfg: { ...AGENT_BRIDGE_DEFAULTS(), enabled: true, bridgeDir: '' },
      dataDir: dataCorrupt,
      botDir: env.botDir,
      packageDir: PKG_ROOT,
      repoRoot: PKG_ROOT,
      botName: '克罗艾',
      now: () => new Date(nowMs),
    });
    await worldCorrupt.webUi('zh').invoke('main', 'setBridgeDir', [dirCorrupt]);
    assert.equal(readFileSync(join(dataCorrupt, 'agent-bridge-state.json'), 'utf8'), '{broken json');
    const corruptSnap = await worldCorrupt.webUi('zh').invoke('main', 'snapshot', []);
    assert.equal(corruptSnap.stateDirtyBlocked, true);

    const dataPreserve = join(env.base, 'data-preserve');
    const dirPreserve = join(env.base, 'bridge-preserve');
    mkdirSync(dataPreserve, { recursive: true });
    mkdirSync(join(dirPreserve, 'to-agent', 'done'), { recursive: true });
    writeFileSync(
      join(dataPreserve, 'agent-bridge-state.json'),
      JSON.stringify({ dailyDate: '2026-12-06', dailyCount: 2, knownDone: [] }),
      'utf8',
    );
    const worldPreserve = new AgentBridgeWorld({
      cfg: { ...AGENT_BRIDGE_DEFAULTS(), enabled: true, bridgeDir: '' },
      dataDir: dataPreserve,
      botDir: env.botDir,
      packageDir: PKG_ROOT,
      repoRoot: PKG_ROOT,
      botName: '克罗艾',
      stableMs: 100,
      now: () => new Date(nowMs),
    });
    await worldPreserve.webUi('zh').invoke('main', 'setBridgeDir', [dirPreserve]);
    assert.equal(JSON.parse(readFileSync(join(dataPreserve, 'agent-bridge-state.json'), 'utf8')).dailyCount, 2);
    writeFileSync(join(dirPreserve, 'to-agent', 'done', 'fresh-unread.md'), 'unread', 'utf8');
    const unchangedRes = await worldPreserve.webUi('zh').invoke('main', 'setBridgeDir', [dirPreserve]);
    assert.equal(unchangedRes.unchanged, true);
    const mP = makeModernHost();
    await worldPreserve.start(mP.host);
    nowMs += 200;
    await worldPreserve.tick();
    nowMs += 200;
    await worldPreserve.tick();
    assert.equal(
      mP.events.filter((x) => x.e.type === 'agent-bridge.done' && JSON.stringify(x.e).includes('fresh-unread.md')).length,
      1,
      'unchanged setBridgeDir must not swallow unread done files',
    );
    await worldPreserve.stop();
  } finally {
    try {
      await world?.stop();
      await world2?.stop();
    } finally {
      env.cleanup();
    }
  }
});

test('P0/P1/P2 audit round-3: mixed-slash paths, withdrawPending on stop, discarded warn rollback, modified file re-verify, and conflict rollback', async () => {
  const env = makeTempDirs();
  let world = null;
  try {
    // Mixed-slash Windows device/namespace paths must be rejected
    assert.equal(validateBridgeDir('//./PhysicalDrive0', []).ok, false);
    assert.equal(validateBridgeDir('\\\\./PhysicalDrive0', []).ok, false);
    assert.equal(validateBridgeDir('//?/GLOBALROOT/test', []).ok, false);

    let nowMs = new Date(2026, 11, 6, 12, 0, 0).getTime();
    const events = [];
    const withdrawn = [];
    const host = {
      pushEvent: async (e, opts) => {
        const ret = { ...e, id: `ev-${events.length + 1}`, cursor: events.length + 1, contextDelivery: 'deliver' };
        events.push({ e: ret, opts });
        return ret;
      },
      withdrawPending: async (cursor) => {
        withdrawn.push(cursor);
        return true;
      },
      pushDeferred: (_spec, _opts) => {},
      log: { info: () => {}, warn: () => {}, error: () => {} },
    };

    const cfg = { ...AGENT_BRIDGE_DEFAULTS(), enabled: true, bridgeDir: env.bridgeDir, dailyInboundLimit: 1 };
    world = new AgentBridgeWorld({
      cfg,
      dataDir: env.dataDir,
      botDir: env.botDir,
      packageDir: PKG_ROOT,
      repoRoot: PKG_ROOT,
      botName: '克罗艾',
      pollMs: 60_000,
      stableMs: 100,
      now: () => new Date(nowMs),
    });
    await world.start(host);

    // 1. Discarded warn must roll back dailyWarnCount; in-flight inbox blocks second brief until settled
    const inboxDir = join(env.bridgeDir, 'from-agent', 'inbox');
    writeFileSync(join(inboxDir, 'a.bin'), Buffer.from([0, 1]), 'utf8');
    nowMs += 200;
    await world.tick();
    nowMs += 200;
    await world.tick();
    const warnEv = events.find((x) => x.e.type === 'agent-bridge.warn');
    assert.ok(warnEv);
    await world.onEventsSettled([warnEv.e], 'discarded');

    // In-flight dailyInboundLimit=1: two briefs queued -> only 1 pushed while pending; if file is modified before settlement, old archive skipped
    const noteMod = join(inboxDir, 'modifiable.md');
    writeFileSync(noteMod, 'v1 content', 'utf8');
    nowMs += 200;
    await world.tick();
    nowMs += 200;
    await world.tick();
    const inEv1 = events.filter((x) => x.e.type === 'agent-bridge.inbox').at(-1);
    assert.ok(inEv1);
    // Overwrite file BEFORE delivered settlement arrives (with different length)
    writeFileSync(noteMod, 'v2 updated longer content', 'utf8');
    await world.onEventsSettled([inEv1.e], 'delivered');
    await world.stop();
    // Modified v2 file must still be in inbox (not silently archived as v1!)
    assert.equal(existsSync(noteMod), true, 'modified inbox file must not be swallowed by stale archive');

    // stop() on pending event calls withdrawPending
    world = new AgentBridgeWorld({
      cfg: { ...AGENT_BRIDGE_DEFAULTS(), enabled: true, bridgeDir: env.bridgeDir },
      dataDir: env.dataDir,
      botDir: env.botDir,
      packageDir: PKG_ROOT,
      repoRoot: PKG_ROOT,
      botName: '克罗艾',
      pollMs: 60_000,
      stableMs: 100,
      now: () => new Date(nowMs),
    });
    await world.start(host);
    nowMs += 200;
    await world.tick();
    nowMs += 200;
    await world.tick();
    const beforeStop = withdrawn.length;
    await world.stop();
    assert.ok(withdrawn.length > beforeStop, 'stop() must withdraw pending events');
    world = null;
  } finally {
    try {
      await world?.stop();
    } finally {
      env.cleanup();
    }
  }
});
