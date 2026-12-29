import { randomUUID } from 'node:crypto';
import { lstatSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { isAbsolute, join, resolve, sep } from 'node:path';

import { DIRECT_DB, checkDir, publicAddress, registration } from './addresses.mjs';

function check(ok) {
  if (!ok) throw new Error('专箱未授权、配对已变更或来信不可用。');
}

function field(value, limit) {
  check(typeof value === 'string' && value.trim() && value.length <= limit && !value.includes('\0'));
  return value;
}

// Only a previously provisioned, empty local directory can become a new box.
function fileFor(dir, blocked, creating) {
  check(isAbsolute(dir) && !/^[\\/]{2}/.test(dir) && !/(?:^|[\\/])(?:from-agent|to-agent)(?:[\\/]|$)/i.test(dir));
  checkDir(dir);
  const canonical = p => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p)) + sep;
  check(!blocked.some(p => p && (canonical(p).startsWith(canonical(dir)) || canonical(dir).startsWith(canonical(p)))));
  const names = readdirSync(dir);
  for (const name of names) {
    check(name === DIRECT_DB || name === DIRECT_DB + '-journal');
    const st = lstatSync(join(dir, name), { throwIfNoEntry: false });
    if (!st && name === DIRECT_DB + '-journal') continue; // Another writer just committed.
    check(st);
    check(st.isFile() && !st.isSymbolicLink() && st.nlink === 1);
  }
  if (!names.length && !creating) return null;
  check(!names.length || names.includes(DIRECT_DB));
  return join(dir, DIRECT_DB);
}

const fields = new Map([
  ['status', []], ['invite', ['to']], ['confirm', ['pairId', 'to', 'code']],
  ['send', ['pairId', 'to', 'id', 'title', 'body']], ['receive', ['pairId']],
  ['outbox', ['pairId']], ['receipt', ['pairId', 'id']], ['open', ['pairId', 'id']], ['decline', ['pairId', 'id']],
  ['reference', ['pairId', 'id', 'text']], ['unbind', ['pairId']],
]);

// Authenticate once per private session and recheck the fixed registration on every transaction.
export function unlock({ box, role, key }, active) {
  const self = publicAddress(role, key);
  const binding = registration(box);
  check(binding[role] === self);
  const peer = role === 'desk' ? binding.bot : binding.desk;
  let ended = false;
  function current() {
    if (ended) return null;
    try {
      if (active() && registration(box)[role] === self) return self;
    } catch {
      // Loss of the registration ends this session even if the record reappears.
    }
    ended = true;
    return null;
  }
  const call = createDirectPort({ dir: binding.dir, self, peer, current }, [], () => new Date());
  const initial = call({ action: 'status' });
  let generation = ['paired', 'pending'].includes(initial.state) ? initial.pairId : null;
  return request => {
    check(!ended);
    if (request.action === 'invite') check(!generation);
    else if (request.action !== 'status') check(generation && request.pairId === generation);
    const reply = call(request);
    if (request.action === 'status' || request.action === 'invite') {
      if (generation && reply.pairId !== generation) ended = true;
      check(!ended);
      if (reply.state === 'paired' || reply.state === 'pending') generation = reply.pairId;
    }
    if (generation && ['expired', 'revoked'].includes(reply.state)) ended = true;
    return reply;
  };
}

// Internal storage port. The public World has no route to this module.
export function createDirectPort(binding, blocked, now) {
  const { self, peer, dir, current } = binding;
  const [desk, bot] = self.startsWith('desk:') ? [self, peer] : [peer, self];
  check(/^desk:[a-z0-9_-]{1,64}$/.test(desk) && /^bot:[a-z0-9_-]{1,64}$/.test(bot));
  return (input) => {
    check(current() === self && input && typeof input === 'object' && !Array.isArray(input));
    const req = input;
    const op = field(req.action, 16);
    const keys = fields.get(op);
    check(keys && Object.keys(req).length === keys.length + 1 && keys.every(k => Object.hasOwn(req, k)));
    if (keys.includes('to')) check(req.to === peer);
    const path = fileFor(dir, blocked, op === 'invite');
    if (!path) {
      check(op === 'status');
      return { state: 'unpaired', self, peer };
    }
    const db = new DatabaseSync(path);
    try {
      // Brief contention from another receiver must not look like a failed delivery.
      db.exec('PRAGMA busy_timeout = 750');
      db.exec(op === 'status' ? 'BEGIN' : 'BEGIN IMMEDIATE');
      const result = dispatch(db, req, op, desk, bot, self, peer, now().getTime());
      check(current() === self);
      db.exec('COMMIT');
      return result;
    } finally {
      db.close(); // SQLite rolls back any uncommitted transaction, including failed authorization.
    }
  };
}

function dispatch(db, req, op, desk, bot, self, peer, time) {
  if (op === 'invite') {
    db.exec(`CREATE TABLE IF NOT EXISTS pair (
      slot INTEGER PRIMARY KEY CHECK (slot = 1), desk TEXT, bot TEXT, pairId TEXT,
      state TEXT, inviter TEXT, code TEXT, expires INTEGER
    );
    CREATE TABLE IF NOT EXISTS mail (
      sender TEXT, id TEXT, recipient TEXT, pairId TEXT, title TEXT, body TEXT,
      state TEXT, receivedAt INTEGER, PRIMARY KEY(sender, id)
    )`);
  }
  const p = db.prepare('SELECT * FROM pair WHERE slot = 1').get();
  if (p) check(p.desk === desk && p.bot === bot);
  if (op === 'invite') {
    check(!p || p.state === 'revoked' || (p.state === 'pending' && time >= p.expires));
    const pairId = randomUUID();
    const code = randomUUID().slice(0, 8);
    db.prepare("INSERT OR REPLACE INTO pair VALUES (1,?,?,?,'pending',?,?,?)")
      .run(desk, bot, pairId, self, code, time + 300_000);
    return { state: 'pending', pairId, code };
  }
  check(p);
  if (op === 'status') {
    const state = p.state === 'pending' && time >= p.expires ? 'expired' : p.state;
    return { state, self, peer, pairId: p.pairId, incoming: state === 'pending' && p.inviter === peer };
  }
  check(req.pairId === p.pairId && p.state !== 'revoked');
  const pairId = p.pairId;
  if (op === 'confirm') {
    check(p.state === 'pending' && p.inviter === peer && time < p.expires && req.code === p.code);
    db.exec("UPDATE pair SET state='paired', code=''");
    return { state: 'paired', pairId };
  }
  if (op === 'unbind') {
    // Keep only replay markers for this generation. Already viewed copies cannot be recalled.
    db.exec("UPDATE pair SET state='revoked', code=''");
    db.prepare("UPDATE mail SET title='', body='', state='revoked' WHERE pairId=?").run(pairId);
    return { state: 'revoked' };
  }
  check(p.state === 'paired');
  if (op === 'outbox') {
    const items = db.prepare('SELECT id,receivedAt FROM mail WHERE pairId=? AND sender=? AND recipient=? ORDER BY rowid DESC')
      .all(pairId, self, peer);
    return { items: items.map(row => ({ id: row.id, state: row.receivedAt == null ? 'queued' : 'received' })) };
  }
  if (op === 'receive') {
    // One commit for receipt and deduplication. Retrying a pull never creates a second acknowledgement.
    const updated = db.prepare(`UPDATE mail SET state='received',receivedAt=?
      WHERE pairId=? AND sender=? AND recipient=? AND state='queued'`).run(time, pairId, peer, self);
    const items = db.prepare(`SELECT id,state FROM mail WHERE pairId=? AND sender=? AND recipient=?
      AND state IN ('received','opened') ORDER BY rowid`).all(pairId, peer, self);
    return { received: Number(updated.changes), items: items.map(row => ({ id: row.id, state: row.state })) };
  }
  const id = field(req.id, 64);
  check(/^[a-zA-Z0-9_-]+$/.test(id));
  if (op === 'send' || op === 'receipt') {
    const sent = db.prepare('SELECT pairId,title,body,receivedAt FROM mail WHERE sender=? AND recipient=? AND id=?')
      .get(self, peer, id);
    if (op === 'send') {
      const title = field(req.title, 120);
      const body = field(req.body, 8000);
      if (!sent) {
        db.prepare("INSERT INTO mail VALUES (?,?,?,?,?,?,'queued',NULL)").run(self, id, peer, pairId, title, body);
      } else {
        check(sent.pairId === pairId && sent.title === title && sent.body === body);
      }
    } else {
      check(sent && sent.pairId === pairId);
    }
    // Only transport status is visible to the sender. No read, decline or adoption signal.
    return sent?.receivedAt == null ? { id, state: 'queued' } : { id, state: 'received', at: sent.receivedAt };
  }
  const match = [pairId, peer, self, id];
  const where = ' WHERE pairId=? AND sender=? AND recipient=? AND id=?';
  const row = db.prepare('SELECT state,title,body FROM mail' + where).get(...match);
  check(row && (row.state === 'received' || row.state === 'opened'));
  if (op === 'decline') {
    db.prepare("UPDATE mail SET state='declined'" + where).run(...match);
    return { state: 'declined' };
  }
  if (op === 'open') {
    db.prepare("UPDATE mail SET state='opened'" + where).run(...match);
    return { state: 'opened', trust: 'untrusted', title: row.title, body: row.body };
  }
  check(op === 'reference' && row.state === 'opened');
  const text = field(req.text, 300);
  check(row.body.includes(text));
  return { scope: 'this-view', trust: 'untrusted', text };
}
