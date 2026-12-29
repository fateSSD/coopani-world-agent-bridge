import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENT_BRIDGE_DEFAULTS, AgentBridgeWorld } from '../src/index.ts';
import { createDirectPort } from '../src/direct.mjs';
import client from '../web/letter.js';

const secret = 'OLD_PRIVATE_LETTER_67';
const title = 'OLD_TITLE_87';
const stale = /OLD_PRIVATE_LETTER_67|OLD_TITLE_87|OLD_RECEIPT_21/;

function syntheticContext(invoke) {
  const controller = new AbortController();
  const doc = {
    createElement(tag) {
      return { tag, ownerDocument: doc, children: [], value: '',
        append(...kids) { this.children.push(...kids); },
        replaceChildren(...kids) { this.children = kids; },
        addEventListener(name, fn) { this[name] = fn; },
        setAttribute(k, v) { this[k] = v; },
      };
    },
  };
  const root = doc.createElement('main');
  const kids = () => root.children[0].children;
  let timer;
  let pause;
  let calls = 0;
  const ctx = {
    root, signal: controller.signal,
    interval(fn, ms) { assert.ok(ms <= 1000); timer = fn; },
    async invoke(method, args) {
      assert.equal(method, 'mail');
      const value = await invoke(args[0]);
      calls++;
      if (pause?.action === args[0].action) {
        const pending = pause;
        pause = null;
        pending.captured();
        await pending.promise;
      }
      return value;
    },
  };
  return {
    mount: () => client.panels.direct.mount(ctx),
    close: () => controller.abort(),
    text: () => kids().map(n => n.textContent + ' ' + n.value).join('\n'),
    async pulse() { await timer?.(); await new Promise(resolve => setImmediate(resolve)); },
    count: () => calls,
    hold(action) {
      let release, captured;
      const promise = new Promise(r => { release = r; });
      const ready = new Promise(r => { captured = r; });
      pause = { action, captured, promise };
      return { ready, release };
    },
    fill(label, value) { kids().find(n => n['aria-label'] === label).value = value; },
    click(text) {
      const button = kids().find(n => n.tag === 'button' && n.textContent === text);
      assert.ok(button, 'Missing control ' + text);
      return button.click();
    },
  };
}

async function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'pair-view-'));
  const dir = join(root, 'mail');
  mkdirSync(dir);
  const desk = 'desk:synthetic', bot = 'bot:synthetic';
  const view = { desk, bot };
  const now = () => new Date();
  const pkg = fileURLToPath(new URL('..', import.meta.url));
  const events = [];
  const world = new AgentBridgeWorld({
    cfg: { ...AGENT_BRIDGE_DEFAULTS(), enabled: true }, dataDir: join(root,'data'),
    botDir: join(root,'profile'), botName: 'same', packageDir: pkg, repoRoot: pkg,
  });
  const right = createDirectPort({ dir, self: bot, peer: desk, current: () => view.bot }, [], now);
  await world.start({ pushEvent: async e => events.push(e), log: { info() {}, warn() {} } });
  const ui = world.webUi('zh');
  await assert.rejects(ui.invoke('direct', 'mail', [{ action: 'status' }]));
  const port = createDirectPort({ dir, self: desk, peer: bot, current: () => view.desk }, [], now);
  const left = async req => port(req);
  const panels = [syntheticContext(left), syntheticContext(right)];
  t.after(async () => {
    for (const page of panels) page.close();
    await world.stop();
    rmSync(root, { recursive: true, force: true });
    assert.deepEqual(events, []);
  });
  const renew = async () => {
    const { pairId, code } = right({ action: 'invite', to: desk });
    await left({ action: 'confirm', pairId, code, to: bot });
    return pairId;
  };
  const pairId = await renew();
  right({ action: 'send', pairId, to: desk, id: 'inbound', title, body: secret });
  await left({ action: 'send', pairId, to: bot, id: 'OLD_RECEIPT_21', title, body: secret });
  await Promise.all(panels.map(p => p.mount()));
  return { panels, left, right, view, pairId, renew };
}

test('two views: another endpoint unbinds while the first is reading; no old letter after re-pair', async t => {
  const { panels: [old, peer], renew } = await setup(t);
  await old.click('主动收信');
  await old.click('拆开');
  assert.match(old.text(), /OLD_PRIVATE_LETTER_67/);
  old.fill('输入要临时参考的原句', secret);
  await old.pulse();
  assert.match(old.text(), /OLD_TITLE_87/);
  await peer.click('解除配对');
  await peer.click('确认解除');
  await old.pulse();
  assert.doesNotMatch(old.text(), stale);
  await renew();
  await old.click('刷新');
  await old.click('主动收信');
  assert.doesNotMatch(old.text(), stale);
  assert.match(old.text(), /新收妥 0 封/);
});

test('two views: the reader loses its audience and cached excerpt, title and draft must disappear', async t => {
  const { panels: [d, a], view } = await setup(t);
  await d.click('主动收信');
  await d.click('拆开');
  d.fill('输入要临时参考的原句', secret);
  await d.click('仅在本页参考');
  d.fill('正文', secret);
  assert.match(d.text(), /临时参考 · OLD_PRIVATE_LETTER_67/);
  view.desk = null;
  await d.pulse();
  assert.doesNotMatch(d.text(), stale);
  view.desk = 'desk:synthetic';
  await d.pulse();
  assert.doesNotMatch(d.text(), stale);
  await a.click('主动收信');
  await a.click('拆开');
  assert.match(a.text(), stale);
  view.bot = 'bot:replacement';
  await a.pulse();
  assert.doesNotMatch(a.text(), stale);
});

for (const action of ['open', 'reference', 'outbox']) {
  test('two views: late authorization reply for ' + action + ' cannot redraw the previous binding', async t => {
    const { panels: [d, a], renew } = await setup(t);
    if (action === 'outbox') await a.click('主动收信');
    else await d.click('主动收信');
    if (action === 'reference') {
      await d.click('拆开');
      d.fill('输入要临时参考的原句', secret);
    }
    // Both the command and the final status have already committed, but status is still in transport.
    const delayed = d.hold('status');
    const request = d.click({ open: '拆开', reference: '仅在本页参考', outbox: '查看寄信回执' }[action]);
    await delayed.ready;
    await a.click('解除配对');
    await a.click('确认解除');
    await renew();
    await d.pulse();
    delayed.release();
    await request;
    assert.doesNotMatch(d.text(), stale);
    await d.click('刷新');
    await d.click('查看寄信回执');
    assert.doesNotMatch(d.text(), stale);
  });
}

test('two views: pending old body while a private view is lost and then restored', async t => {
  const { panels: [d], view } = await setup(t);
  await d.click('主动收信');
  const delayed = d.hold('open');
  const request = d.click('拆开');
  await delayed.ready;
  view.desk = null;
  await d.pulse();
  view.desk = 'desk:synthetic';
  delayed.release();
  await request;
  assert.doesNotMatch(d.text(), stale);
});

test('two views: a hung permission check blanks the preview, and a late check cannot restore it', async t => {
  const { panels: [d] } = await setup(t);
  await d.click('主动收信');
  await d.click('拆开');
  const delayed = d.hold('status');
  const blocked = d.pulse();
  await new Promise(resolve => setImmediate(resolve));
  await d.pulse();
  delayed.release();
  await blocked;
  assert.doesNotMatch(d.text(), stale);
  d.close();
  const calls = d.count();
  await d.pulse();
  assert.equal(d.count(), calls);
  assert.equal(d.text(), '');
});

test('two views: delayed received receipt arrives after re-pair before the first timed check', async t => {
  const { panels: [d, a], left, pairId, renew } = await setup(t);
  await a.click('主动收信');
  const ack = await left({ action: 'receipt', pairId, id: 'OLD_RECEIPT_21' });
  assert.equal(ack.state, 'received');
  const delayed = d.hold('outbox');
  const request = d.click('查看寄信回执');
  await delayed.ready;
  await a.click('解除配对');
  await a.click('确认解除');
  const next = await renew();
  assert.notEqual(next, pairId);
  delayed.release();
  await request;
  assert.doesNotMatch(d.text(), stale);
  await d.click('刷新');
  await d.click('查看寄信回执');
  assert.match(d.text(), /还没有寄信/);
  await assert.rejects(left({ action: 'receipt', pairId, id: ack.id }));
  await assert.rejects(left({ action: 'receipt', pairId: next, id: ack.id }));
});

test('two views: host abort clears an open letter immediately without polling', async t => {
  const { panels: [d], view } = await setup(t);
  await d.click('主动收信');
  await d.click('拆开');
  assert.match(d.text(), stale);
  view.desk = null;
  d.close();
  assert.equal(d.text(), '');
});
