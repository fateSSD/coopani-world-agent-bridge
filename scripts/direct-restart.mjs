// Run one phase per fresh Node process with --permission and a throwaway home.
import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENT_BRIDGE_DEFAULTS, AgentBridgeWorld } from '../src/index.ts';
import { createDirectPort } from '../src/direct.mjs';

assert.equal(process.permission?.has('net'), false, 'run with the offline replay harness');
const [step, name] = process.argv.slice(2);
assert.match(name, /^cold-[a-f0-9]{32}$/);
const root = resolve(tmpdir(), name);
assert.equal(dirname(root), resolve(tmpdir()));
const dir = join(root, 'box');
if (step === 'queue') {
  mkdirSync(root);
  for (const d of ['box', 'data', 'profile']) mkdirSync(join(root, d));
}
const desk = 'desk:cold';
const bot = 'bot:cold';
const now = () => new Date(Date.UTC(2026, 11, 29));
const pkg = fileURLToPath(new URL('..', import.meta.url));
const world = new AgentBridgeWorld({
  cfg: { ...AGENT_BRIDGE_DEFAULTS(), enabled: true }, dataDir: join(root, 'data'), botDir: join(root, 'profile'),
  repoRoot: pkg, packageDir: pkg, botName: '同名', now,
});
const events = [];
await world.start({ pushEvent: async e => events.push(e), log: { info() {}, warn() {} } });
const ui = world.webUi('zh');
await assert.rejects(ui.invoke('direct', 'mail', [{ action: 'status' }]));
const port = createDirectPort({ dir, self: desk, peer: bot, current: () => desk }, [], now);
const call = async req => port(req);
const a = createDirectPort({ dir, self: bot, peer: desk, current: () => bot }, [], now);
const id = 'cold-retry';
if (step === 'queue') {
  const { pairId, code } = await call({ action: 'invite', to: bot });
  a({ action: 'confirm', pairId, code, to: desk });
  await world.stop();
  assert.equal(a({ action: 'send', pairId, id, to: desk, title: '离线测试', body: '仅供合成验证' }).state, 'queued');
} else {
  const { pairId } = await call({ action: 'status' });
  const pull = () => call({ action: 'receive', pairId });
  const receipt = () => a({ action: 'receipt', pairId, id });
  const resend = () => a({ action: 'send', pairId, id, to: desk, title: '离线测试', body: '仅供合成验证' });
  if (step === 'collect') {
    assert.equal(receipt().state, 'queued');
    assert.deepEqual(await pull(), { received: 1, items: [{ id, state: 'received' }] });
    assert.equal(receipt().state, 'received');
  } else if (step === 'retry') {
    assert.equal(receipt().state, 'received');
    assert.deepEqual(resend(), receipt());
    assert.deepEqual(await pull(), { received: 0, items: [{ id, state: 'received' }] });
    assert.equal((await call({ action: 'open', pairId, id })).body, '仅供合成验证');
    assert.equal((await call({ action: 'unbind', pairId })).state, 'revoked');
  } else {
    assert.equal(step, 'revoked');
    assert.equal((await call({ action: 'status' })).state, 'revoked');
    assert.throws(resend);
    assert.throws(receipt);
    await assert.rejects(pull());
    rmSync(root, { recursive: true, force: true });
  }
  await world.stop();
}
assert.deepEqual(events, []);
console.log('ok', step, 'pid', process.pid, 'events', events.length);
