import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, renameSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import definition, * as api from '../src/index.ts';
import { mailRoot, publicAddress, registration } from '../src/addresses.mjs';
import { unlock } from '../src/direct.mjs';

const pkg = fileURLToPath(new URL('..', import.meta.url));
const newKey = () => randomBytes(32).toString('hex');

function isolated(t) {
  const root = mkdtempSync(join(tmpdir(), 'mail-public-'));
  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  const events = [], worlds = [];
  t.after(async () => {
    for (const world of worlds) await world.stop();
    for (const [key, value] of Object.entries(previous)) {
      if (value == null) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  process.env.HOME = process.env.USERPROFILE = join(root,'home');
  mkdirSync(process.env.HOME);
  assert.equal(resolve(homedir()), resolve(process.env.HOME));
  return {
    root, events,
    async start(slot, enabled = true) {
      const dataDir = join(root, slot);
      mkdirSync(dataDir, { recursive: true });
      const world = definition.create({ cfg: { ...definition.defaults(), enabled },
        dataDir, botDir: join(root, 'profile'), botName: '同名', packageDir: pkg, repoRoot: pkg });
      worlds.push(world);
      await world.start({ pushEvent: async e => events.push(e), log: { info() {}, warn() {} } });
      const ui = world.webUi('zh');
      return { world, ui, register: value => ui.invoke('main', 'registerBox', [value]) };
    },
  };
}

test('World registers public addresses only, keeps three same-name instances apart and rechecks both endpoints', async t => {
  const s = isolated(t);
  assert.equal(definition.defaults().enabled, false);
  assert.equal(api.createDirectPort, undefined);
  const deskKey = newKey(), botKey = newKey();
  const desk = publicAddress('desk', deskKey), bot = publicAddress('bot', botKey);
  const disabled = await s.start('disabled', false);
  await assert.rejects(disabled.register({ desk, bot }));
  const boxes = [];
  const marker = randomUUID();
  for (const name of ['a','b','c']) {
    const { world, ui, register } = await s.start(name);
    assert.deepEqual(ui.panels.map(p => p.id), ['main']);
    assert.deepEqual(world.tools().map(t => t.name), ['bridge_send_note','bridge_list_archive','bridge_read_note']);
    for (const value of [{ desk, bot, path: s.root }, { desk, bot: '../other' }, { desk, bot: publicAddress('bot',deskKey) }])
      await assert.rejects(register(value));
    if (name === 'a') assert.equal(existsSync(mailRoot()), false);
    const { box } = await register({ desk, bot });
    assert.equal((await register({ desk, bot })).box, box);
    assert.equal(api.validateBridgeDir(registration(box).dir, []).ok, false);
    assert.equal(api.validateBridgeDir(mailRoot(), []).ok, false);
    assert.equal(readFileSync(join(mailRoot(), box + '.json'), 'utf8').includes(deskKey), false);
    assert.throws(() => unlock({ box, role: 'desk', key: botKey }, () => true));
    assert.throws(() => unlock({ box: '../' + box, role: 'desk', key: deskKey }, () => true));
    const d = unlock({ box, role:'desk', key:deskKey }, () => true);
    const b = unlock({ box, role:'bot', key:botKey }, () => true);
    const { pairId, code } = b({ action:'invite', to:desk });
    assert.equal(d({ action:'status' }).pairId, pairId);
    assert.throws(() => d({ action:'confirm', to:bot, pairId, code:'invalid' }));
    d({ action:'confirm', to:bot, pairId, code });
    const send = { action:'send', pairId, to:desk, id:'same', title:marker, body:marker + name };
    b(send);
    for (const old of boxes) assert.throws(() => old.b(send));
    boxes.push({ box, b, pairId, name });
    await assert.rejects(ui.invoke('direct','mail',[send]));
    await assert.rejects(ui.invoke('main','mail',[send]));
    assert.ok(!JSON.stringify(await ui.invoke('main','snapshot',[])).includes(marker));
    await world.stop();
    await assert.rejects(register({ desk, bot }));
    const restart = await s.start(name);
    assert.equal((await restart.register({ desk, bot })).box, box);
  }
  assert.equal(new Set(boxes.map(x => x.box)).size, 3);
  for (const { box, name, pairId, b } of boxes) {
    let active = true;
    const open = () => unlock({ box, role:'desk', key:deskKey }, () => active);
    const d = open();
    assert.equal(d({ action:'receive', pairId }).received, 1);
    const read = { action:'open', pairId, id:'same' };
    assert.equal(d(read).body, marker + name);
    active = false;
    assert.throws(() => d(read));
    active = true;
    assert.throws(() => d(read));
    const registered = open();
    const index = join(mailRoot(), box + '.json');
    renameSync(index, index + '.bak');
    assert.throws(() => registered(read));
    renameSync(index + '.bak', index);
    assert.throws(() => registered(read));
    const previous = open();
    b({ action:'unbind', pairId });
    assert.throws(() => b({ action:'status' }));
    const again = open();
    const next = again({ action:'invite', to:bot });
    assert.notEqual(pairId, next.pairId);
    assert.throws(() => previous({ action:'status' }));
    assert.throws(() => previous(read));
    assert.throws(() => again(read));
  }
  assert.deepEqual(s.events, []);
});
