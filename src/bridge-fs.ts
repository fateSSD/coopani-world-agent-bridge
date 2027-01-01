import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { DIRECT_DB, mailRoot } from './addresses.mjs';

export interface BridgeDirs {
  root: string;
  inbox: string;
  archived: string;
  outbox: string;
  done: string;
}

export type DirValidationResult =
  | { ok: true; dir: string; dirs: BridgeDirs }
  | { ok: false; state: 'unconfigured' | 'error'; reason: string; reasonEn?: string };

/** 本地时区 ISO 8601 字符串（带 ±HH:MM 偏移），禁止用 UTC toISOString()。 */
export function localIso(d: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const absOff = Math.abs(off);
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
    + `T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
    + `${sign}${p(Math.floor(absOff / 60))}:${p(absOff % 60)}`;
}

/** 本地自然日 YYYY-MM-DD。 */
export function localDateKey(d: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 本地可读时间 YYYY-MM-DD HH:mm。 */
export function localTimeLabel(d: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 本地文件名时间戳前缀 YYYYMMDD-HHmm。 */
export function localFileStamp(d: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

export function bridgeDirs(root: string): BridgeDirs {
  const resolved = resolve(root);
  return {
    root: resolved,
    inbox: join(resolved, 'from-agent', 'inbox'),
    archived: join(resolved, 'from-agent', 'archived'),
    outbox: join(resolved, 'to-agent', 'outbox'),
    done: join(resolved, 'to-agent', 'done'),
  };
}

function stripWinNamespacePrefix(p: string): string {
  if (process.platform !== 'win32') return p;
  if (/^\\\\\?\\UNC\\/i.test(p)) {
    return '\\\\' + p.slice(8);
  }
  if (/^\\\\\?\\[A-Za-z]:/.test(p)) {
    return p.slice(4);
  }
  return p;
}

function realpathBestEffort(p: string): string {
  const resolved = resolve(stripWinNamespacePrefix(p));
  const tail: string[] = [];
  let cur = resolved;
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    const base = cur.slice(parent.length).replace(/^[\\/]+/, '');
    if (base) tail.unshift(base);
    cur = parent;
  }
  let realBase = cur;
  if (existsSync(cur)) {
    try {
      const fn = realpathSync.native ?? realpathSync;
      realBase = stripWinNamespacePrefix(fn(cur));
    } catch {
      realBase = cur;
    }
  }
  return tail.length > 0 ? resolve(realBase, ...tail) : resolve(realBase);
}

export function normForCompare(p: string): string {
  let out = realpathBestEffort(p);
  if (out.length > 3 && (out.endsWith('\\') || out.endsWith('/'))) {
    out = out.slice(0, -1);
  }
  return process.platform === 'win32' ? out.toLowerCase() : out;
}

export function pathsOverlap(a: string, b: string): boolean {
  const na = normForCompare(a);
  const nb = normForCompare(b);
  if (na === nb) return true;
  const aPrefix = na.endsWith(sep) ? na : na + sep;
  const bPrefix = nb.endsWith(sep) ? nb : nb + sep;
  return na.startsWith(bPrefix) || nb.startsWith(aPrefix);
}

function invalidDirectory(path: string, link: boolean): DirValidationResult {
  return {
    ok: false,
    state: 'error',
    reason: link ? `交换目录或其子目录不允许为符号链接/挂载点：${path}` : `需要文件夹，此路径不是目录：${path}`,
    reasonEn: link ? `Symbolic links and junctions are not allowed here: ${path}` : `Expected a folder at ${path}`,
  };
}

/**
 * 校验并初始化独立的本地交换目录：
 * - 拒绝空值、相对路径、Windows \\.\ 与非常规 \\?\、与宿主/dataDir/工作区重合或互相包含的路径；
 * - 自动建立四个信箱子目录，并在创建后复查根与全部子目录 realpath 不含 Junction/符号链接越界，再写入删除探针校验可写性。
 */
export function validateBridgeDir(rawDir: string, forbiddenDirs: readonly string[]): DirValidationResult {
  const trimmed = typeof rawDir === 'string' ? rawDir.trim() : '';
  if (!trimmed) {
    return {
      ok: false,
      state: 'unconfigured',
      reason: '尚未配置 bridgeDir（在扩展设置里填写一个独立目录即可开启传书）。',
    };
  }
  if (/^[\\/]{2}\.[\\/]/.test(trimmed)) {
    return {
      ok: false,
      state: 'error',
      reason: 'bridgeDir 不能使用 Windows 设备命名空间路径（\\\\.\\）。',
    };
  }
  if (
    process.platform === 'win32'
    && /^[\\/]{2}\?[\\/]/i.test(trimmed)
    && !/^\\\\\?\\(?:[A-Za-z]:[\\/]|UNC\\[^\\/]+\\[^\\/]+)/i.test(trimmed)
  ) {
    return {
      ok: false,
      state: 'error',
      reason: 'bridgeDir 不能使用非常规 Windows 命名空间路径（\\\\?\\GLOBALROOT / Volume）。',
    };
  }
  const cleaned = stripWinNamespacePrefix(trimmed);
  const winValidAbs = (
    (/^[A-Za-z]:[\\/]/.test(cleaned) || /^\\\\[^\\/]+[\\/][^\\/]+/.test(cleaned))
    && !/^[\\/]{2}[.?](?:[\\/]|$)/.test(cleaned)
  );
  if (!isAbsolute(cleaned) || (process.platform === 'win32' && !winValidAbs)) {
    return {
      ok: false,
      state: 'error',
      reason: 'bridgeDir 必须是完整的绝对路径，请填入含盘符（如 D:\\...）或 UNC 共享的本地文件夹路径。',
    };
  }
  const resolved = resolve(cleaned);
  const reserved = mailRoot();
  if (existsSync(join(resolved, DIRECT_DB)) ||
      (existsSync(reserved) && (normForCompare(resolved) + sep).startsWith(normForCompare(reserved) + sep))) {
    return { ok: false, state: 'error', reason: '这是独立专箱，不能用作旧版信箱。' };
  }
  const cleanForbidden = forbiddenDirs.map((f) => (typeof f === 'string' ? f.trim() : '')).filter(Boolean);
  for (const f of cleanForbidden) {
    if (pathsOverlap(resolved, f)) {
      return {
        ok: false,
        state: 'error',
        reason: `bridgeDir 不能与宿主或运行数据目录重合或互相包含（冲突目录：${resolve(f)}）。请改用独立目录。`,
      };
    }
  }

  const dirs = bridgeDirs(resolved);
  const allDirs = [
    dirs.root,
    join(dirs.root, 'from-agent'),
    join(dirs.root, 'to-agent'),
    dirs.inbox,
    dirs.archived,
    dirs.outbox,
    dirs.done,
  ];
  try {
    let existingRootPrefix: string | null = null;
    for (const d of allDirs) {
      let st;
      try {
        st = lstatSync(d);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
        throw err;
      }
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return invalidDirectory(d, st.isSymbolicLink());
      }
      const realD = normForCompare(d);
      if (d === dirs.root) {
        existingRootPrefix = realD.endsWith(sep) ? realD : realD + sep;
      } else if (existingRootPrefix && !realD.startsWith(existingRootPrefix)) {
        return {
          ok: false,
          state: 'error',
          reason: `交换子目录真实路径越界（疑似 Junction 映射）：${d}`,
        };
      }
      for (const f of cleanForbidden) {
        if (pathsOverlap(realD, f)) {
          return {
            ok: false,
            state: 'error',
            reason: `交换目录真实路径与宿主或运行数据目录重合（冲突目录：${resolve(f)}）。`,
          };
        }
      }
    }

    mkdirSync(dirs.inbox, { recursive: true });
    mkdirSync(dirs.archived, { recursive: true });
    mkdirSync(dirs.outbox, { recursive: true });
    mkdirSync(dirs.done, { recursive: true });

    const realRoot = normForCompare(dirs.root);
    const rootPrefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep;
    for (const d of allDirs) {
      const st = lstatSync(d);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return invalidDirectory(d, st.isSymbolicLink());
      }
      const realD = normForCompare(d);
      if (d !== dirs.root && !realD.startsWith(rootPrefix)) {
        return {
          ok: false,
          state: 'error',
          reason: `交换子目录真实路径越界（疑似 Junction 映射）：${d}`,
        };
      }
      for (const f of cleanForbidden) {
        if (pathsOverlap(realD, f)) {
          return {
            ok: false,
            state: 'error',
            reason: `交换目录真实路径与宿主或运行数据目录重合（冲突目录：${resolve(f)}）。`,
          };
        }
      }
    }

    const probe = join(dirs.root, `.agent-bridge-probe-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
    writeFileSync(probe, 'ok', 'utf8');
    rmSync(probe, { force: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      state: 'error',
      reason: `交换目录不可创建或不可写：${msg}`,
    };
  }

  return { ok: true, dir: resolved, dirs };
}

const WIN_RESERVED_STEMS = /^(CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[0-9]|LPT[0-9])$/i;

/**
 * 严格校验信箱内单个文件名，防路径穿越、斜杠、空字节、控制符、尾点尾空格、ADS 流、保留设备名、盘符与符号链接逃逸。
 */
export function assertSafeFilename(boxDir: string, filename: string): string {
  if (typeof filename !== 'string' || !filename.trim()) {
    throw new Error('filename 不能为空。');
  }
  if (filename !== filename.trimEnd() || /[. ]$/.test(filename) || /[\u0000-\u001f]/.test(filename)) {
    throw new Error(`非法文件名：${filename}（禁止尾部空白、结尾点号或控制字符）。`);
  }
  const name = filename;
  if (
    name.includes('/')
    || name.includes('\\')
    || name.includes(':')
    || name === '.'
    || name === '..'
    || name.trimStart().startsWith('.')
    || /^[A-Za-z]:/.test(name)
  ) {
    throw new Error(`非法文件名：${filename}（仅允许当前信箱内的纯文件名，禁止路径分隔符、冒号或越界符）。`);
  }
  const stem = (name.split('.')[0] ?? '').trim();
  if (WIN_RESERVED_STEMS.test(stem)) {
    throw new Error(`非法文件名：${filename}（系统保留设备名）。`);
  }
  const resolvedBox = realpathBestEffort(boxDir);
  const target = resolve(resolvedBox, name);
  if (normForCompare(dirname(target)) !== normForCompare(resolvedBox)) {
    throw new Error(`非法路径：${filename} 超出信箱目录边界。`);
  }
  if (existsSync(target)) {
    const st = lstatSync(target);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`拒绝读取符号链接或非普通文件：${name}`);
    }
    const realTarget = realpathBestEffort(target);
    if (normForCompare(dirname(realTarget)) !== normForCompare(resolvedBox)) {
      throw new Error(`拒绝读取目录外映射文件：${name}`);
    }
  }
  return target;
}

export function isTempFileName(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    name.trimStart().startsWith('.')
    || lower.endsWith('.tmp')
    || lower.endsWith('.part')
    || lower.endsWith('.crdownload')
    || lower.endsWith('.swp')
    || name.endsWith('~')
  );
}

export function isSupportedTextExt(name: string): boolean {
  const ext = extname(name).toLowerCase();
  return ext === '.md' || ext === '.txt';
}

export function hasBinaryBytes(buf: Buffer): boolean {
  const limit = Math.min(buf.length, 4096);
  for (let i = 0; i < limit; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

const graphemes = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;

// shortcut: 无 Segmenter 时仅保留完整码点，若需在旧运行时保护组合字符则需补充分段实现。
export function textBoundary(text: string, index: number): number {
  if (index <= 0) return 0;
  if (index >= text.length) return text.length;
  return graphemes?.segment(text).containing(index)?.index ?? (text.codePointAt(index - 1)! > 0xffff ? index - 1 : index);
}

export function sanitizeTitleSlug(title: string): string {
  const cleaned = title
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '');
  if (!cleaned) return 'note';
  return cleaned.slice(0, textBoundary(cleaned, 48)).replace(/^[.-]+|[.-]+$/g, '') || 'note';
}

/** 构造稳定可控长度的 senderKey，超长文件名走独立 :h: 前缀避免与短名冲突。 */
export function buildSenderKey(prefix: string, filename: string): string {
  if (filename.length <= 64) return `${prefix}:${filename}`;
  const hash = createHash('sha256').update(filename).digest('hex').slice(0, 12);
  return `${prefix}:h:${filename.slice(0, textBoundary(filename, 32))}-${hash}`;
}

/** 在目标目录分配不重名的文件名（重名时追加 -2, -3...）。 */
export function allocateUniqueFile(dir: string, desiredName: string): string {
  const ext = extname(desiredName);
  const stem = ext ? desiredName.slice(0, -ext.length) : desiredName;
  let candidate = desiredName;
  let seq = 2;
  while (existsSync(join(dir, candidate))) {
    candidate = `${stem}-${seq}${ext}`;
    seq += 1;
  }
  return candidate;
}

const RETRY_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface MoveOps {
  renameFn?: (src: string, dest: string) => void;
  copyFn?: (src: string, dest: string) => void;
  unlinkFn?: (target: string) => void;
  retries?: number;
  baseDelayMs?: number;
}

/**
 * 原子移入目标目录；在 Windows 上遇到 EBUSY / EPERM / EACCES 短暂锁定时按指数退避重试，
 * 跨盘符遇到 EXDEV 时自动降级为临时文件拷贝后原子改名再删源。
 */
export async function moveFileAtomicWithRetry(
  src: string,
  destDir: string,
  desiredName: string,
  ops: MoveOps = {},
): Promise<string> {
  const renameFn = ops.renameFn ?? renameSync;
  const copyFn = ops.copyFn ?? copyFileSync;
  const unlinkFn = ops.unlinkFn ?? unlinkSync;
  const maxRetries = ops.retries ?? 5;
  const baseDelayMs = ops.baseDelayMs ?? 50;

  let targetName = existsSync(join(destDir, desiredName))
    ? allocateUniqueFile(destDir, desiredName)
    : desiredName;
  let dest = join(destDir, targetName);
  let movedToDest = false;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (movedToDest) {
      try {
        unlinkFn(src);
        return targetName;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code ?? '';
        if (code === 'ENOENT') return targetName;
        if (RETRY_CODES.has(code) && attempt < maxRetries) {
          await sleep(baseDelayMs * (2 ** attempt));
          continue;
        }
        const tagged = err instanceof Error ? err : new Error(String(err));
        (tagged as Error & { movedToDest?: boolean; targetName?: string }).movedToDest = true;
        (tagged as Error & { movedToDest?: boolean; targetName?: string }).targetName = targetName;
        throw tagged;
      }
    }
    try {
      renameFn(src, dest);
      return targetName;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code ?? '';
      if (code === 'EXDEV') {
        const tmpDest = join(destDir, `.moving-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}-${targetName}`);
        try {
          copyFn(src, tmpDest);
          renameFn(tmpDest, dest);
          movedToDest = true;
          unlinkFn(src);
          return targetName;
        } catch (exErr) {
          if (!movedToDest) {
            try { rmSync(tmpDest, { force: true }); } catch {}
          }
          const exCode = (exErr as NodeJS.ErrnoException)?.code ?? '';
          if (movedToDest && exCode === 'ENOENT') return targetName;
          if (RETRY_CODES.has(exCode) && attempt < maxRetries) {
            await sleep(baseDelayMs * (2 ** attempt));
            continue;
          }
          const tagged = exErr instanceof Error ? exErr : new Error(String(exErr));
          if (movedToDest) {
            (tagged as Error & { movedToDest?: boolean; targetName?: string }).movedToDest = true;
            (tagged as Error & { movedToDest?: boolean; targetName?: string }).targetName = targetName;
          }
          throw tagged;
        }
      }
      if (RETRY_CODES.has(code) && attempt < maxRetries) {
        await sleep(baseDelayMs * (2 ** attempt));
        continue;
      }
      throw err;
    }
  }
  return targetName;
}

export const OWNER_FILE = '.agent-bridge-owner.json';
export const OWNER_LEASE_MS = 30_000;

export interface OwnerLockRecord {
  schema: 1;
  ownerId: string;
  botName: string;
  pid: number;
  updatedAt: number;
}

/** 为本宠生成稳定的匿名占用标识（对 dataDir 做规范化哈希，不向交换目录写入本机路径）。 */
export function ownerIdForDataDir(dataDir: string): string {
  return createHash('sha256').update(normForCompare(dataDir)).digest('hex').slice(0, 16);
}

export function readOwnerLock(rootDir: string): OwnerLockRecord | null {
  try {
    const raw = readFileSync(join(rootDir, OWNER_FILE), 'utf8');
    const parsed = JSON.parse(raw) as Partial<OwnerLockRecord>;
    if (
      parsed
      && parsed.schema === 1
      && typeof parsed.ownerId === 'string'
      && parsed.ownerId.length > 0
      && typeof parsed.updatedAt === 'number'
      && Number.isFinite(parsed.updatedAt)
    ) {
      return {
        schema: 1,
        ownerId: parsed.ownerId,
        botName: typeof parsed.botName === 'string' && parsed.botName.trim() ? parsed.botName.trim() : '另一只桌宠',
        pid: typeof parsed.pid === 'number' ? parsed.pid : 0,
        updatedAt: parsed.updatedAt,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function isForeignActiveOwner(
  lock: OwnerLockRecord | null,
  myOwnerId: string,
  nowMs: number,
  leaseMs: number = OWNER_LEASE_MS,
): boolean {
  if (!lock) return false;
  if (lock.ownerId === myOwnerId) return false;
  return nowMs - lock.updatedAt < leaseMs;
}

export function renameSyncWithRetry(src: string, dest: string, retries = 3): void {
  for (let i = 0; i < retries; i += 1) {
    try {
      renameSync(src, dest);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code ?? '';
      if (!RETRY_CODES.has(code) || i === retries - 1) throw err;
      try {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15 * (i + 1));
      } catch {}
    }
  }
}

export function tryCreateOwnerLockExclusive(
  rootDir: string,
  rec: OwnerLockRecord,
): 'created' | 'exists' | 'error' {
  try {
    writeFileSync(join(rootDir, OWNER_FILE), JSON.stringify(rec, null, 2) + '\n', {
      encoding: 'utf8',
      flag: 'wx',
    });
    return 'created';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === 'EEXIST' ? 'exists' : 'error';
  }
}

export function writeOwnerLock(rootDir: string, rec: OwnerLockRecord): boolean {
  const target = join(rootDir, OWNER_FILE);
  const tmp = join(rootDir, `.agent-bridge-owner.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  try {
    writeFileSync(tmp, JSON.stringify(rec, null, 2) + '\n', 'utf8');
    renameSyncWithRetry(tmp, target, 3);
    return true;
  } catch {
    try { rmSync(tmp, { force: true }); } catch {}
    return false;
  }
}

export function releaseOwnerLock(rootDir: string, myOwnerId: string): void {
  try {
    const current = readOwnerLock(rootDir);
    if (current && current.ownerId === myOwnerId) {
      rmSync(join(rootDir, OWNER_FILE), { force: true });
    }
  } catch {
    // ignore
  }
}

/** 根据当前交换目录的父目录与当前桌宠名，生成避开 forbiddenDirs 的本宠专属独立目录建议。 */
export function suggestDedicatedBridgeDir(
  currentDir: string,
  botName: string,
  forbiddenDirs: readonly string[] = [],
): string {
  const trimmed = typeof currentDir === 'string' ? currentDir.trim() : '';
  if (!trimmed) return '';
  const cleanForbidden = forbiddenDirs.map((f) => (typeof f === 'string' ? f.trim() : '')).filter(Boolean);
  const resolved = resolve(stripWinNamespacePrefix(trimmed));
  const slug = sanitizeTitleSlug(botName || 'companion');
  let baseDir = dirname(resolved);

  for (let depth = 0; depth < 6; depth += 1) {
    const primary = join(baseDir, `${slug}-bridge`);
    const candidate = normForCompare(primary) === normForCompare(resolved)
      ? join(baseDir, `${slug}-bridge-2`)
      : primary;
    const conflicts = cleanForbidden.some((f) => pathsOverlap(candidate, f));
    if (!conflicts) return candidate;
    const nextParent = dirname(baseDir);
    if (!nextParent || nextParent === baseDir) break;
    baseDir = nextParent;
  }
  return '';
}
