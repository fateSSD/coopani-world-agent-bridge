// Explicit local integration only. No network except numeric IPv4 loopback.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { request } from 'node:http';
import definition from '../src/index.ts';
import { startViewer } from '../src/viewer.mjs';

const root = mkdtempSync(join(tmpdir(), 'bridge-loopback-'));
process.env.HOME = process.env.USERPROFILE = join(root,'private');
mkdirSync(process.env.HOME);
assert.equal(resolve(homedir()),resolve(process.env.HOME));
const pkg = fileURLToPath(new URL('..', import.meta.url));
const worlds = [], servers = [], events = [];

async function view(role, prior) {
  const server = await startViewer();
  servers.push(server);
  const url = new URL(server.url);
  assert.equal(url.hostname, '127.0.0.1');
  const launch = url.hash.slice(1);
  let proof = launch;
  const post = (path, value = {}, overrides = {}, expected = 200) => new Promise((resolve, reject) => {
    const raw = JSON.stringify(value);
    const req = request({ hostname: '127.0.0.1', port: url.port, path, method: 'POST',
      headers: { origin:url.origin, 'content-type':'application/json', 'content-length':Buffer.byteLength(raw),
        'x-mail-view':proof, ...overrides }, agent:false }, res => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', s => { data += s; });
      res.on('end', () => {
        try {
          assert.equal(res.headers['cache-control'], 'no-store');
          assert.equal(res.statusCode, expected);
          resolve(JSON.parse(data));
        } catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.end(raw);
  });
  await post('/start', {}, { origin:'null' }, 403);
  await post('/start', {}, { host:'localhost' }, 403);
  await post('/start', {}, { 'x-mail-view':'wrong' }, 403);
  const { session } = await post('/start');
  await post('/start', {}, {}, 403);
  proof = session;
  await post('/mail', { action:'status' }, {}, 403);
  await post('/file', { file:'../' }, {}, 403);
  const identity = prior || await post('/address', { role });
  return { ...identity, post,
    async enter(box) {
      await post('/enter', { box, key:identity.key, role, dir:root }, {}, 403);
      await post('/enter', { box, key:'0'.repeat(64), role }, {}, 403);
      await post('/enter', { box, key:identity.key, role });
      await post('/enter', { box, key:identity.key, role }, {}, 403);
      await post('/mail', { action:'status' }, { 'x-mail-view':launch }, 403);
    },
    mail: (data, status=200) => post('/mail', data, {}, status),
  };
}
try {
  const groups = [];
  for (let i=0; i<3; i++) {
    const dataDir = join(root,'data-'+i);
    mkdirSync(dataDir);
    const world = definition.create({ cfg:{...definition.defaults(), enabled:true}, dataDir, botName:'同名',
      botDir:join(root,'profile-'+i), packageDir:pkg, repoRoot:pkg });
    await world.start({ pushEvent: async e => events.push(e), log:{info(){},warn(){}} });
    worlds.push(world);
    const d = await view('desk'), b = await view('bot');
    const ui = world.webUi('zh');
    const { box } = await ui.invoke('main','registerBox',[{desk:d.address,bot:b.address}]);
    await d.enter(box);
    await b.enter(box);
    const { code, pairId } = await d.mail({ action:'invite',to:b.address });
    assert.equal((await b.mail({ action:'status' })).pairId, pairId);
    await b.mail({ action:'confirm',pairId,to:d.address,code:'wrong' },403);
    await b.mail({ action:'confirm',pairId,to:d.address,code });
    await b.mail({ action:'confirm',pairId,to:d.address,code },403);
    groups.push({d,b,box,pairId,i});
  }
  for (const {d,b,box,pairId,i} of groups) {
    for (const [sender,reader] of [[d,b],[b,d]]) {
      const id = 'same';
      const body = reader.address + i + ' <script>inert()</script>';
      const letter = {action:'send',pairId,id,to:reader.address,title:'plain',body};
      await sender.mail({...letter, to:groups[(i+1)%3].b.address},403);
      await sender.mail({...letter, command:'unused'},403);
      await sender.mail(letter);
      await sender.mail(letter);
      const pull = {action:'receive',pairId};
      const ack = {action:'receipt',id,pairId};
      assert.equal((await reader.mail(pull)).received,1);
      const received = await sender.mail(ack);
      assert.equal(received.state,'received');
      assert.equal((await reader.mail(pull)).received,0);
      assert.equal((await reader.mail({action:'open',pairId,id})).body,body);
      assert.equal((await reader.mail({action:'reference',pairId,id,text:body})).scope,'this-view');
      assert.deepEqual(await sender.mail(ack),received);
    }
    const second = await view('desk',d);
    await second.post('/enter',{ role:'desk', box:groups[(i+1)%3].box, key:d.key },{},403);
    await second.enter(box);
    assert.equal((await second.mail({action:'receive',pairId})).received,0);
    await b.mail({action:'unbind',pairId});
    await d.mail({action:'open',pairId,id:'same'},403);
    await second.mail({action:'receipt',pairId,id:'same'},403);
    for (const endpoint of [b,d,second]) await endpoint.post('/end');
  }
  assert.deepEqual(events,[]);
  console.log('PASS World.create -> public registration -> 3 local pairs, 6 directions, auth, retry, read, reference, restart and unbind; events=0');
} finally {
  for (const server of servers) server.close();
  for (const world of worlds) await world.stop();
  rmSync(root,{recursive:true,force:true});
}
