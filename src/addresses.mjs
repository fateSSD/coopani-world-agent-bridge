// The host handles public addresses only. Private keys stay in the on-demand viewer.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

export const DIRECT_DB = '.direct-v1.sqlite';
export const mailRoot = () => join(homedir(), '.coopani-world-agent-bridge');
const digest = text => createHash('sha256').update(text).digest('hex').slice(0, 32);

function requireValid(ok) {
  if (!ok) throw new Error('请核对本机专箱号和双方公开地址。');
}

export function publicAddress(role, key) {
  requireValid((role === 'desk' || role === 'bot') && typeof key === 'string' && /^[a-f0-9]{64}$/.test(key));
  return role + ':' + digest(key);
}

function boxFor(owner, desk, bot) {
  requireValid(typeof owner === 'string' && /^[a-f0-9]{16}$/.test(owner));
  requireValid(typeof desk === 'string' && /^desk:[a-f0-9]{32}$/.test(desk));
  requireValid(typeof bot === 'string' && /^bot:[a-f0-9]{32}$/.test(bot) && desk.slice(5) !== bot.slice(4));
  return digest([owner, desk, bot].join('/'));
}

const canonical = value => process.platform === 'win32' ? value.toLowerCase() : value;
export function checkDir(dir) {
  const stat = lstatSync(dir);
  requireValid(stat.isDirectory() && !stat.isSymbolicLink() && !/^[\\/]{2}/.test(dir)
    && canonical(resolve(dir)) === canonical(realpathSync.native(dir)));
}

function paths(box, create) {
  requireValid(typeof box === 'string' && /^[a-f0-9]{32}$/.test(box));
  const home = homedir();
  requireValid(isAbsolute(home));
  checkDir(home);
  const root = mailRoot();
  const dir = join(root, box);
  for (const folder of [root, dir]) {
    if (create && !existsSync(folder)) mkdirSync(folder, { mode: 0o700 });
    checkDir(folder);
    requireValid(!existsSync(join(folder, 'from-agent')) && !existsSync(join(folder, 'to-agent')));
  }
  return { dir, file: join(root, box + '.json') };
}

export function registration(box) {
  const { dir, file } = paths(box, false);
  const st = lstatSync(file);
  requireValid(st.isFile() && !st.isSymbolicLink() && st.nlink === 1 && st.size <= 256);
  const { owner, desk, bot } = JSON.parse(readFileSync(file, 'utf8'));
  requireValid(boxFor(owner, desk, bot) === box);
  return { dir, owner, desk, bot };
}

// Repeating registration cannot replace either address or reset an existing pair.
export function register(owner, desk, bot) {
  const box = boxFor(owner, desk, bot);
  const { file } = paths(box, true);
  if (!existsSync(file)) writeFileSync(file, JSON.stringify({ owner, desk, bot }), { flag: 'wx', mode: 0o600 });
  registration(box);
  return { box };
}
