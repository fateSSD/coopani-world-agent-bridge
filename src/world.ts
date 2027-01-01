import { randomUUID } from 'node:crypto';
import { mailRoot, register } from './addresses.mjs';
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import type { Language } from 'cortico/core/language.ts';
import type {
  EventEnvelope,
  Logger,
  PromptDocDecl,
  ToolDef,
  ToolOutcome,
  TriggerMode,
  World,
  WorldHost,
  WorldLamp,
  WorldWebUiDecl,
} from 'cortico/core/types.ts';
import type { WorldDescribe } from 'cortico/world.ts';
import {
  assertSafeFilename,
  allocateUniqueFile,
  buildSenderKey,
  hasBinaryBytes,
  isForeignActiveOwner,
  isSupportedTextExt,
  isTempFileName,
  localDateKey,
  localFileStamp,
  localIso,
  localTimeLabel,
  moveFileAtomicWithRetry,
  normForCompare,
  OWNER_LEASE_MS,
  ownerIdForDataDir,
  pathsOverlap,
  readOwnerLock,
  releaseOwnerLock,
  renameSyncWithRetry,
  sanitizeTitleSlug,
  suggestDedicatedBridgeDir,
  textBoundary,
  tryCreateOwnerLockExclusive,
  validateBridgeDir,
  writeOwnerLock,
  type BridgeDirs,
  type DirValidationResult,
} from './bridge-fs.ts';
import {
  AGENT_BRIDGE_ID,
  agentBridgeConfigGroups,
  type AgentBridgeConfigSection,
} from './config.ts';
import { formatOutboxNote, parseBriefDocument } from './frontmatter.ts';

const ENV_PROMPT_FILE = fileURLToPath(new URL('../ENV_PROMPT.md', import.meta.url));
const DESCRIBE_FILE = fileURLToPath(new URL('../describe.json', import.meta.url));
const PKG_FILE = fileURLToPath(new URL('../package.json', import.meta.url));

const PKG_VERSION: string = (() => {
  try {
    return (JSON.parse(readFileSync(PKG_FILE, 'utf8')) as { version?: string }).version ?? '0.2.0';
  } catch {
    return '0.2.0';
  }
})();

interface DescribeSpec {
  tools: Array<{
    name: string;
    description: string;
    parameters: Record<string, unknown>;
    tags: readonly ('read' | 'write' | 'speak' | 'act' | 'flow' | 'snapshot')[];
    summary?: { zh: string; en: string };
  }>;
  events: Array<{
    type: string;
    description: { zh: string; en: string };
    trigger: TriggerMode;
  }>;
  prompts?: PromptDocDecl[];
}

const RAW_DESCRIBE = JSON.parse(readFileSync(DESCRIBE_FILE, 'utf8')) as DescribeSpec;

/** 不进提示词，给宿主与扩展市场使用的单源全量自描述。 */
export const AGENT_BRIDGE_DESCRIBE: WorldDescribe = {
  tools: RAW_DESCRIBE.tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters,
    tags: [...t.tags],
    ...(t.summary ? { summary: t.summary } : {}),
  })),
  events: RAW_DESCRIBE.events.map((e) => ({ ...e })),
  ...(Array.isArray(RAW_DESCRIBE.prompts)
    ? { prompts: RAW_DESCRIBE.prompts.map((p) => ({ ...p, vars: [...(p.vars ?? [])] })) }
    : {}),
};

const MAX_READ_BYTES = 2 * 1024 * 1024;
const FRONTMATTER_SNIPPET_BYTES = 16 * 1024;
const MAX_STREAM_BYTES = 32 * 1024 * 1024;
const STREAM_CHUNK_BYTES = 64 * 1024;
const DEFAULT_POLL_MS = 2000;
const DEFAULT_STABLE_MS = 1200;
const MAX_DAILY_WARN_EVENTS = 10;
const HIDDEN_BACKOFF_INITIAL_MS = 30_000;
const HIDDEN_BACKOFF_MAX_MS = 300_000;

function readBoundedFileSync(
  safePath: string,
  maxBytes: number,
): { ok: true; buf: Buffer; size: number } | { ok: false; error: string } {
  let fd = -1;
  try {
    fd = openSync(safePath, 'r');
    const st = fstatSync(fd);
    if (!st.isFile()) {
      return { ok: false, error: '目标不是普通文件。' };
    }
    if (st.size > maxBytes) {
      return { ok: false, error: `文件体积超过 ${maxBytes} 字节上限（实际 ${st.size} 字节）。` };
    }
    const buf = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return { ok: true, buf: offset === buf.length ? buf : buf.subarray(0, offset), size: offset };
  } catch (err) {
    return { ok: false, error: `读取文件失败：${err instanceof Error ? err.message : String(err)}` };
  } finally {
    if (fd !== -1) {
      try { closeSync(fd); } catch {}
    }
  }
}

function readNoteBodyRange(
  safePath: string,
  size: number,
  offset: number,
  limit: number,
): { ok: true; totalChars: number; start: number; slice: string } | { ok: false; error: string } {
  function page(text: string, base = 0, totalChars = text.length) {
    const start = textBoundary(text, offset - base);
    const end = textBoundary(text, start + limit);
    // shortcut: 单簇超过页长时显式提示增大 limit，避免返回相同的续读位置。
    if (end === start && offset < totalChars) {
      return { ok: false as const, error: '单个字素簇超过本页上限，请增大 limit（最多 4000）或在本地查阅。' };
    }
    return { ok: true as const, totalChars, start: base + start, slice: text.slice(start, end) };
  }

  if (size <= MAX_READ_BYTES) {
    const res = readBoundedFileSync(safePath, MAX_READ_BYTES);
    if (!res.ok) return res;
    if (hasBinaryBytes(res.buf)) {
      return { ok: false, error: '文件含二进制字节（NUL 字节），拒绝作为纯文本输出。' };
    }
    const body = parseBriefDocument(res.buf.toString('utf8'), '').body;
    return page(body);
  }

  if (size > MAX_STREAM_BYTES) {
    return { ok: false, error: `文件体积过大（${size} 字节，超过 32MB 分段读取上限）。` };
  }

  let fd = -1;
  try {
    fd = openSync(safePath, 'r');
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_STREAM_BYTES) {
      return { ok: false, error: `文件体积异常或超过 32MB 上限（${st.size} 字节）。` };
    }
    const chunkBuf = Buffer.alloc(STREAM_CHUNK_BYTES);
    const decoder = new StringDecoder('utf8');
    let firstChunkChecked = false;
    let headerChecked = false;
    let headerBuf = '';
    let pendingCr = false;
    let startedBody = false;
    let bodyIdx = 0;
    let lastNonWs = 0;
    let totalReadBytes = 0;
    let windowStart = 0;
    let pageText = '';

    const pushBodyText = (rawText: string) => {
      if (!rawText) return;
      let text = rawText;
      if (!startedBody) {
        text = text.replace(/^\s+/, '');
        if (!text) return;
        startedBody = true;
      }
      const chunkStart = bodyIdx;
      const chunkEnd = chunkStart + text.length;
      // 页首可能在跨块字素簇内，页尾还需下一个码点才能判断是否断开。
      if (chunkStart <= offset + limit) {
        pageText += text;
        if (chunkEnd <= offset) {
          pageText = pageText.slice(textBoundary(pageText, pageText.length - 1));
          windowStart = chunkEnd - pageText.length;
        }
      }
      let j = text.length - 1;
      while (j >= 0 && /\s/.test(text[j]!)) j -= 1;
      if (j >= 0) {
        lastNonWs = chunkStart + j + 1;
      }
      bodyIdx = chunkEnd;
    };

    const normalizeChunk = (str: string): string => {
      let s = str;
      if (pendingCr) {
        s = s.startsWith('\n') ? s : '\n' + s;
        pendingCr = false;
      }
      if (s.endsWith('\r')) {
        pendingCr = true;
        s = s.slice(0, -1);
      }
      return s.replace(/\r\n?/g, '\n');
    };

    while (true) {
      const n = readSync(fd, chunkBuf, 0, STREAM_CHUNK_BYTES, null);
      if (n <= 0) break;
      totalReadBytes += n;
      if (totalReadBytes > MAX_STREAM_BYTES) {
        return { ok: false, error: '文件在读取期间超过 32MB 安全上限。' };
      }
      const view = chunkBuf.subarray(0, n);
      if (!firstChunkChecked) {
        firstChunkChecked = true;
        if (hasBinaryBytes(view)) {
          return { ok: false, error: '文件含二进制字节（NUL 字节），拒绝作为纯文本输出。' };
        }
      }
      const decoded = normalizeChunk(decoder.write(view));
      if (!headerChecked) {
        headerBuf += decoded;
        if (headerBuf.startsWith('\uFEFF')) headerBuf = headerBuf.slice(1);
        if (!headerBuf.startsWith('---\n')) {
          if (headerBuf.length >= 4 || n < STREAM_CHUNK_BYTES) {
            headerChecked = true;
            pushBodyText(headerBuf);
            headerBuf = '';
          }
          continue;
        }
        let searchFrom = 3;
        while (true) {
          const closeLineIdx = headerBuf.indexOf('\n---', searchFrom);
          if (closeLineIdx === -1) break;
          const after = closeLineIdx + 4;
          if (after >= headerBuf.length && n === STREAM_CHUNK_BYTES) break;
          const nextCh = headerBuf[after];
          if (nextCh === undefined || nextCh === '\n') {
            headerChecked = true;
            const rest = headerBuf.slice(nextCh === '\n' ? after + 1 : after);
            headerBuf = '';
            pushBodyText(rest);
            break;
          }
          searchFrom = after;
        }
        if (!headerChecked && headerBuf.length > STREAM_CHUNK_BYTES) {
          headerChecked = true;
          pushBodyText(headerBuf);
          headerBuf = '';
        }
      } else {
        pushBodyText(decoded);
      }
    }

    const tailDecoded = (pendingCr ? '\n' : '') + decoder.end();
    if (!headerChecked) {
      headerBuf += tailDecoded;
      if (headerBuf.startsWith('\uFEFF')) headerBuf = headerBuf.slice(1);
      if (headerBuf.startsWith('---\n')) {
        return page(parseBriefDocument(headerBuf, '').body);
      }
      pushBodyText(headerBuf);
    } else if (tailDecoded) {
      pushBodyText(tailDecoded);
    }

    return page(pageText.slice(0, Math.max(0, lastNonWs - windowStart)), windowStart, lastNonWs);
  } catch (err) {
    return { ok: false, error: `读取文件失败：${err instanceof Error ? err.message : String(err)}` };
  } finally {
    if (fd !== -1) {
      try { closeSync(fd); } catch {}
    }
  }
}

interface InFlightPushedEntry {
  dirKey?: string;
  targetName: string;
  size: number;
  mtimeMs: number;
  unlinkOnly?: boolean;
}

function readFrontmatterSnippet(
  safePath: string,
  size: number,
  fallbackTitle: string,
): { title: string; source: string } {
  let fd = -1;
  try {
    fd = openSync(safePath, 'r');
    const st = fstatSync(fd);
    if (!st.isFile()) {
      return { title: fallbackTitle, source: '外部工坊' };
    }
    const want = Math.min(st.size, size, FRONTMATTER_SNIPPET_BYTES);
    if (want <= 0) {
      return { title: fallbackTitle, source: '外部工坊' };
    }
    const buf = Buffer.alloc(want);
    let readTotal = 0;
    while (readTotal < want) {
      const n = readSync(fd, buf, readTotal, want - readTotal, readTotal);
      if (n <= 0) break;
      readTotal += n;
    }
    const slice = readTotal === want ? buf : buf.subarray(0, readTotal);
    if (hasBinaryBytes(slice)) {
      return { title: fallbackTitle, source: '外部工坊' };
    }
    const text = new StringDecoder('utf8').write(slice);
    const parsed = parseBriefDocument(text, fallbackTitle);
    return { title: parsed.title, source: parsed.source };
  } catch {
    return { title: fallbackTitle, source: '外部工坊' };
  } finally {
    if (fd !== -1) {
      try { closeSync(fd); } catch {}
    }
  }
}

interface BridgeState {
  schema: 1;
  dailyDate: string;
  dailyCount: number;
  limitWarnedDate: string;
  dailyWarnCount: number;
  warnLimitWarnedDate: string;
  knownDoneInitialized: boolean;
  knownDoneDir: string;
  knownDone: string[];
  inFlightPushed: Record<string, InFlightPushedEntry>;
}

type PendingSettlement =
  | {
      kind: 'inbox';
      dirKey: string;
      inboxFilename: string;
      fullPath: string;
      archivedDir: string;
      targetName: string;
      size: number;
      mtimeMs: number;
      dayKey: string;
    }
  | {
      kind: 'warn';
      dirKey: string;
      inboxFilename: string;
      fullPath: string;
      archivedDir: string;
      targetName: string;
      size: number;
      mtimeMs: number;
      dayKey: string;
    }
  | {
      kind: 'warn-limit';
      dirKey: string;
      inboxFilename: string;
      fullPath: string;
      archivedDir: string;
      targetName: string;
      size: number;
      mtimeMs: number;
      dayKey: string;
    }
  | {
      kind: 'daily-limit-warn';
      dirKey: string;
      inboxFilename: string;
      fullPath: string;
      archivedDir: string;
      targetName: string;
      size: number;
      mtimeMs: number;
      dayKey: string;
    }
  | {
      kind: 'done';
      filename: string;
    };

type PushResult =
  | { status: 'delivered' }
  | { status: 'pending'; cursor: number }
  | { status: 'hidden' }
  | { status: 'aborted' };

interface StabilityTrack {
  size: number;
  mtimeMs: number;
  stableSince: number;
  emptyWarned?: boolean;
}

export interface NoteMetadata {
  filename: string;
  title: string;
  source: string;
  chars?: number;
  bytes?: number;
  mtimeMs: number;
  mtimeLabel: string;
}

export interface AgentBridgeWorldOptions {
  cfg: AgentBridgeConfigSection;
  dataDir: string;
  botDir: string;
  packageDir: string;
  repoRoot: string;
  botName: string;
  persist?: (patch: Partial<AgentBridgeConfigSection>) => void;
  pollMs?: number;
  stableMs?: number;
  ownerLeaseMs?: number;
  hiddenBackoffMs?: number;
  now?: () => Date;
}

type BoxKind = 'archived' | 'outbox' | 'done';

export class AgentBridgeWorld implements World {
  readonly id = AGENT_BRIDGE_ID;
  private host: WorldHost | null = null;
  private log: Logger | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private tickPromise: Promise<void> | null = null;
  private lastTickAt = 0;
  private runGen = 0;
  private dirGen = 0;
  private stateLoaded = false;
  private stateText?: string;
  private readonly pausePath: string;
  private activeDir: string | null = null;
  private hiddenBackoffUntil = 0;
  private hiddenProbeCount = 0;

  private readonly opts: AgentBridgeWorldOptions;
  private readonly statePath: string;
  private readonly myOwnerId: string;
  private readonly pollMs: number;
  private readonly stableMs: number;
  private readonly ownerLeaseMs: number;
  private readonly hiddenBackoffInitialMs: number;
  private readonly now: () => Date;

  private state: BridgeState;
  private stateDirtyBlocked = false;
  private dirStatus: DirValidationResult;
  private lastValidatedRawDir: string | null = null;
  private ownerConflict: { botName: string; updatedAt: number } | null = null;
  private claimedDir: string | null = null;
  private lastLeaseWriteAt = 0;

  private readonly inboxStability = new Map<string, StabilityTrack>();
  /** 已推过事件的 inbox 文件待重试归档表（含尺寸/mtime 指纹，并持久化到 BridgeState 防重启重放）。 */
  private readonly inFlightPushed = new Map<string, InFlightPushedEntry>();
  private readonly instanceId = randomUUID();
  private readonly pendingSettlement = new Map<number, PendingSettlement>();
  private readonly pendingInboxFiles = new Set<string>();
  private readonly pendingDoneFiles = new Set<string>();
  private readonly pendingArchiveOps = new Set<Promise<void>>();

  constructor(opts: AgentBridgeWorldOptions) {
    this.opts = opts;
    this.pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
    this.stableMs = opts.stableMs ?? DEFAULT_STABLE_MS;
    this.ownerLeaseMs = opts.ownerLeaseMs ?? OWNER_LEASE_MS;
    this.hiddenBackoffInitialMs = opts.hiddenBackoffMs ?? HIDDEN_BACKOFF_INITIAL_MS;
    this.now = opts.now ?? (() => new Date());
    this.myOwnerId = ownerIdForDataDir(opts.dataDir || opts.botDir || opts.botName || 'companion');
    this.statePath = join(opts.dataDir, `${AGENT_BRIDGE_ID}-state.json`);
    this.pausePath = this.statePath + '.paused';
    this.state = this.defaultState();
    this.dirStatus = {
      ok: false,
      state: 'unconfigured',
      reason: '尚未启动或未配置 bridgeDir。',
    };
  }

  /** 始终读取活配置引用，保障 x-hot 热改即时生效。 */
  private get cfg(): AgentBridgeConfigSection {
    return this.opts.cfg;
  }

  private defaultState(): BridgeState {
    return {
      schema: 1,
      dailyDate: localDateKey(this.now()),
      dailyCount: 0,
      limitWarnedDate: '',
      dailyWarnCount: 0,
      warnLimitWarnedDate: '',
      knownDoneInitialized: false,
      knownDoneDir: '',
      knownDone: [],
      inFlightPushed: {},
    };
  }

  private forbiddenDirs(): string[] {
    return [
      this.opts.dataDir,
      this.opts.botDir,
      this.opts.packageDir,
      this.opts.repoRoot,
      this.opts.botDir ? join(this.opts.botDir, 'workspace') : '',
    ].filter(Boolean);
  }

  private checkedState(raw: Partial<BridgeState>): BridgeState {
    const { dailyDate, dailyCount } = raw;
    if ((raw.schema !== undefined && raw.schema !== 1)
      || typeof dailyDate !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(dailyDate)
      || !Number.isFinite(Date.parse(dailyDate)) || new Date(dailyDate).toISOString().slice(0, 10) !== dailyDate
      || dailyDate > localDateKey(this.now())
      || typeof dailyCount !== 'number' || !Number.isSafeInteger(dailyCount) || dailyCount < 0) {
      throw new Error('无法核实入站日期或计数。');
    }
    const state = { ...this.defaultState(), ...raw, dailyDate, dailyCount };
    if (!Number.isSafeInteger(state.dailyWarnCount) || state.dailyWarnCount < 0
      || typeof state.limitWarnedDate !== 'string' || typeof state.warnLimitWarnedDate !== 'string'
      || typeof state.knownDoneInitialized !== 'boolean' || typeof state.knownDoneDir !== 'string'
      || !Array.isArray(state.knownDone) || state.knownDone.some(name => typeof name !== 'string')
      || !state.inFlightPushed || typeof state.inFlightPushed !== 'object' || Array.isArray(state.inFlightPushed)) {
      throw new Error('告警、回执或待归档记录无效。');
    }
    for (const [name, entry] of Object.entries(state.inFlightPushed)) {
      if (!entry || typeof entry.targetName !== 'string'
        || [name, entry.targetName].some(n => !n || n === '.' || n === '..' || /[\\/:\0]/.test(n))
        || !Number.isSafeInteger(entry.size) || entry.size < 0 || !Number.isFinite(entry.mtimeMs)
        || (entry.dirKey !== undefined && typeof entry.dirKey !== 'string')
        || (entry.unlinkOnly !== undefined && typeof entry.unlinkOnly !== 'boolean')) {
        throw new Error('待归档记录无效。');
      }
    }
    return state;
  }

  private useState(state: BridgeState): void {
    this.state = state;
    this.stateLoaded = true;
    this.inFlightPushed.clear();
    for (const [name, entry] of Object.entries(state.inFlightPushed)) this.inFlightPushed.set(name, entry);
  }

  private readStateText(): string | undefined {
    try {
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(this.statePath));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw err;
    }
  }

  private loadState(): void {
    try {
      // 暂停记录只保留已确认的下限和收件指纹，不能代替外部修复的状态文件。
      if (!this.stateLoaded && existsSync(this.pausePath)) {
        this.stateDirtyBlocked = true;
        const saved = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(this.pausePath)));
        if (saved !== null) this.useState(this.checkedState(saved));
      }
      const raw = this.readStateText();
      if (!this.stateDirtyBlocked && this.stateLoaded && raw === this.stateText) return;
      if (raw === undefined) {
        if (this.stateDirtyBlocked || this.stateLoaded) throw new Error('已存在的状态文件缺失。');
        this.useState(this.defaultState());
        return;
      }
      const next = this.checkedState(JSON.parse(raw));
      if ((this.stateDirtyBlocked && next.dailyDate !== localDateKey(this.now()))
        || (this.stateLoaded && (next.dailyDate < this.state.dailyDate
          || (next.dailyDate === this.state.dailyDate && next.dailyCount < this.state.dailyCount)))) {
        throw new Error('未恢复当日已确认的入站计数。');
      }
      let confirmedChanges = false;
      if (this.stateDirtyBlocked && this.stateLoaded) {
        const repaired = JSON.stringify(next);
        // 暂停期间可能收到已发事件的送达确认，恢复后只补归档，不再投递。
        next.inFlightPushed = { ...next.inFlightPushed, ...Object.fromEntries(this.inFlightPushed) };
        if (next.knownDoneDir === this.state.knownDoneDir) {
          next.knownDone = [...new Set([...next.knownDone, ...this.state.knownDone])];
        }
        if (next.dailyDate === this.state.dailyDate) {
          next.dailyWarnCount = Math.max(next.dailyWarnCount, this.state.dailyWarnCount);
          if (this.state.limitWarnedDate === next.dailyDate) next.limitWarnedDate = next.dailyDate;
          if (this.state.warnLimitWarnedDate === next.dailyDate) next.warnLimitWarnedDate = next.dailyDate;
        }
        confirmedChanges = JSON.stringify(next) !== repaired;
      }
      this.useState(next);
      this.stateText = raw;
      if (this.stateDirtyBlocked) {
        if (confirmedChanges) this.writeState(this.statePath);
        rmSync(this.pausePath, { force: true });
        this.stateDirtyBlocked = false;
      }
    } catch (err) {
      if (!this.stateDirtyBlocked) this.pauseState(err);
    }
  }

  private pauseState(err: unknown): void {
    this.stateDirtyBlocked = true;
    this.inboxStability.clear();
    this.log?.warn?.('状态无法核实，保留原文件并暂停自动投递与归档。' + String(err));
    this.saveState();
  }

  private writeState(path: string): void {
    const saved = this.stateLoaded ? {
      ...this.state,
      knownDone: [...new Set(this.state.knownDone)],
      inFlightPushed: Object.fromEntries(this.inFlightPushed),
    } : null;
    const raw = JSON.stringify(saved, null, 2) + '\n';
    const tmp = path + '.tmp-' + randomUUID();
    try {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(tmp, raw, 'utf8');
      if (path === this.statePath && this.readStateText() !== this.stateText) {
        throw new Error('保存前状态文件已改变。');
      }
      renameSyncWithRetry(tmp, path, 3);
      if (path === this.statePath) this.stateText = raw;
    } catch (err) {
      try { rmSync(tmp, { force: true }); } catch {}
      throw err;
    }
  }

  private saveState(): void {
    try {
      this.writeState(this.stateDirtyBlocked ? this.pausePath : this.statePath);
    } catch (err) {
      if (!this.stateDirtyBlocked) this.pauseState(err);
      else this.log?.warn?.('暂停记录无法保存。' + String(err));
    }
  }

  private refreshDirValidation(force = false): DirValidationResult {
    const raw = typeof this.cfg.bridgeDir === 'string' ? this.cfg.bridgeDir : '';
    if (!force && this.lastValidatedRawDir === raw && this.dirStatus.ok) {
      try {
        const d = this.dirStatus.dirs;
        for (const sub of [
          d.root,
          join(d.root, 'from-agent'),
          join(d.root, 'to-agent'),
          d.inbox,
          d.archived,
          d.outbox,
          d.done,
        ]) {
          const st = lstatSync(sub);
          if (st.isSymbolicLink() || !st.isDirectory()) {
            throw new Error('subdir invalid');
          }
        }
        return this.dirStatus;
      } catch {
        // 目录在运行期被删或替换为符号链接，重新执行完整校验
      }
    }
    const res = validateBridgeDir(raw, this.forbiddenDirs());
    this.dirStatus = res;
    this.lastValidatedRawDir = raw;
    return res;
  }

  private rolloverDailyIfNeeded(): void {
    if (this.stateDirtyBlocked) return;
    const today = localDateKey(this.now());
    if (this.state.dailyDate !== today) {
      this.state.dailyDate = today;
      this.state.dailyCount = 0;
      this.state.limitWarnedDate = '';
      this.state.dailyWarnCount = 0;
      this.state.warnLimitWarnedDate = '';
      this.saveState();
    }
  }

  private effectiveMaxInlineChars(): number {
    const n = this.cfg.maxInlineChars;
    if (!Number.isFinite(n)) return 1500;
    return Math.min(8000, Math.max(200, Math.floor(n)));
  }

  private effectiveDailyLimit(): number {
    const n = this.cfg.dailyInboundLimit;
    if (!Number.isFinite(n)) return 30;
    return Math.min(500, Math.max(1, Math.floor(n)));
  }

  /* ---------- 生命周期 ---------- */

  private isRunActive(gen: number, dGen?: number): boolean {
    if (this.runGen !== gen || this.host === null) return false;
    return dGen === undefined || this.dirGen === dGen;
  }

  private isHiddenBackedOff(): boolean {
    return this.now().getTime() < this.hiddenBackoffUntil;
  }

  private resetHiddenBackoff(): void {
    this.hiddenBackoffUntil = 0;
    this.hiddenProbeCount = 0;
  }

  private async withdrawAndClearPending(forceClearAll = false): Promise<void> {
    const entries = [...this.pendingSettlement.entries()];
    for (const [cursor, item] of entries) {
      const hasWithdraw = typeof this.host?.withdrawPending === 'function';
      let withdrawn = false;
      if (hasWithdraw) {
        try {
          withdrawn = Boolean(await this.host!.withdrawPending!(cursor));
        } catch {
          withdrawn = false;
        }
      }
      if (forceClearAll || withdrawn || !hasWithdraw) {
        this.pendingSettlement.delete(cursor);
        if (item.kind === 'done') {
          this.pendingDoneFiles.delete(item.filename);
        } else {
          this.pendingInboxFiles.delete(item.inboxFilename);
        }
      }
    }
  }

  async start(host: WorldHost): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    const gen = ++this.runGen;
    this.resetHiddenBackoff();
    this.host = host;
    this.log = host.log;
    this.lastTickAt = this.now().getTime();
    this.loadState();
    this.refreshDirValidation(true);

    if (this.dirStatus.ok && this.ensureOwnership(this.dirStatus.dir)) {
      this.activeDir = this.dirStatus.dir;
      const dirKey = normForCompare(this.dirStatus.dir);
      if (!this.state.knownDoneInitialized || this.state.knownDoneDir !== dirKey) {
        this.seedInitialDone(this.dirStatus.dirs, dirKey);
      }
    } else {
      this.activeDir = null;
    }

    if (this.tickPromise) {
      await this.tickPromise.catch(() => {});
      if (!this.isRunActive(gen)) return;
    }
    await this.tick();
    if (!this.isRunActive(gen)) {
      return;
    }
    this.timer = setInterval(() => {
      this.tick().catch((err) => {
        this.log?.warn?.(`工坊传书轮询异常：${err instanceof Error ? err.message : String(err)}`);
      });
    }, this.pollMs);
    this.timer.unref?.();
    host.log.info(`工坊传书已启动 v${PKG_VERSION}`);
  }

  async stop(): Promise<void> {
    const stopGen = ++this.runGen;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.tickPromise) {
      await this.tickPromise.catch(() => {});
      if (this.runGen !== stopGen) return;
    }
    await this.withdrawAndClearPending(true);
    if (this.runGen !== stopGen) return;
    while (this.pendingArchiveOps.size > 0) {
      await Promise.allSettled([...this.pendingArchiveOps]);
      if (this.runGen !== stopGen) return;
    }
    this.pendingSettlement.clear();
    this.pendingInboxFiles.clear();
    this.pendingDoneFiles.clear();
    if (this.claimedDir) {
      releaseOwnerLock(this.claimedDir, this.myOwnerId);
      this.claimedDir = null;
    }
    this.activeDir = null;
    this.ownerConflict = null;
    this.lastLeaseWriteAt = 0;
    this.resetHiddenBackoff();
    this.inboxStability.clear();
    this.host = null;
    this.log = null;
  }

  private ensureOwnership(rootDir: string): boolean {
    const nowMs = this.now().getTime();
    const lock = readOwnerLock(rootDir);
    if (isForeignActiveOwner(lock, this.myOwnerId, nowMs, this.ownerLeaseMs)) {
      const foreignName = lock?.botName || '另一只桌宠';
      if (!this.ownerConflict || this.ownerConflict.botName !== foreignName) {
        this.log?.warn?.(`交换目录 ${rootDir} 正被「${foreignName}」占用，已自动暂停消费以防多宠抢信。`);
      }
      this.ownerConflict = { botName: foreignName, updatedAt: lock?.updatedAt ?? nowMs };
      return false;
    }

    const oldClaimed = this.claimedDir && normForCompare(this.claimedDir) !== normForCompare(rootDir)
      ? this.claimedDir
      : null;

    const rec = {
      schema: 1 as const,
      ownerId: this.myOwnerId,
      botName: this.opts.botName || 'Coopanion',
      pid: process.pid,
      updatedAt: nowMs,
    };

    if (!this.claimedDir || oldClaimed || nowMs - this.lastLeaseWriteAt >= 10_000) {
      let claimed = false;
      if (!lock) {
        const excl = tryCreateOwnerLockExclusive(rootDir, rec);
        if (excl === 'created') {
          claimed = true;
        } else if (excl === 'exists') {
          const check = readOwnerLock(rootDir);
          if (isForeignActiveOwner(check, this.myOwnerId, nowMs, this.ownerLeaseMs)) {
            const foreignName = check?.botName || '另一只桌宠';
            this.ownerConflict = { botName: foreignName, updatedAt: check?.updatedAt ?? nowMs };
            return false;
          }
          claimed = writeOwnerLock(rootDir, rec) && readOwnerLock(rootDir)?.ownerId === this.myOwnerId;
        }
      } else {
        claimed = writeOwnerLock(rootDir, rec) && readOwnerLock(rootDir)?.ownerId === this.myOwnerId;
      }
      if (!claimed) {
        const latest = readOwnerLock(rootDir);
        if (isForeignActiveOwner(latest, this.myOwnerId, nowMs, this.ownerLeaseMs)) {
          this.ownerConflict = { botName: latest?.botName || '另一只桌宠', updatedAt: latest?.updatedAt ?? nowMs };
        }
        return false;
      }
      if (oldClaimed) {
        releaseOwnerLock(oldClaimed, this.myOwnerId);
      }
      this.claimedDir = rootDir;
      this.lastLeaseWriteAt = nowMs;
    }

    this.ownerConflict = null;
    return true;
  }

  private seedInitialDone(dirs: BridgeDirs, dirKey?: string): void {
    if (this.stateDirtyBlocked) return;
    try {
      const existing = readdirSync(dirs.done, { withFileTypes: true })
        .filter((e) => e.isFile() && !isTempFileName(e.name) && isSupportedTextExt(e.name))
        .map((e) => e.name);
      this.state.knownDone = Array.from(new Set(existing));
      this.state.knownDoneInitialized = true;
      this.state.knownDoneDir = dirKey || normForCompare(dirs.root);
      this.saveState();
    } catch {
      // ignore on transient read failure
    }
  }

  /* ---------- 轮询主逻辑 ---------- */

  /** 可在测试或外部触发时显式等待本轮扫描完成。 */
  async tick(): Promise<void> {
    if (this.tickPromise) return this.tickPromise;
    const p = this.runTick().finally(() => {
      if (this.tickPromise === p) {
        this.tickPromise = null;
      }
    });
    this.tickPromise = p;
    return p;
  }

  private async runTick(): Promise<void> {
    const gen = this.runGen;
    const dGen = this.dirGen;
    this.lastTickAt = this.now().getTime();
    this.loadState();
    const validation = this.refreshDirValidation(false);
    if (!validation.ok) {
      if (this.claimedDir) {
        releaseOwnerLock(this.claimedDir, this.myOwnerId);
        this.claimedDir = null;
        this.lastLeaseWriteAt = 0;
      }
      this.activeDir = null;
      this.ownerConflict = null;
      this.inboxStability.clear();
      await this.withdrawAndClearPending(false);
      return;
    }

    const dirKey = normForCompare(validation.dir);
    if (this.claimedDir && normForCompare(this.claimedDir) !== dirKey) {
      releaseOwnerLock(this.claimedDir, this.myOwnerId);
      this.claimedDir = null;
      this.lastLeaseWriteAt = 0;
      this.inboxStability.clear();
      for (const [k, v] of this.inFlightPushed.entries()) {
        if (v.dirKey && v.dirKey !== dirKey) this.inFlightPushed.delete(k);
      }
      await this.withdrawAndClearPending(false);
    }

    if (!this.ensureOwnership(validation.dir)) {
      this.activeDir = null;
      return;
    }

    if (this.stateDirtyBlocked) return;
    if (!this.activeDir || normForCompare(this.activeDir) !== dirKey) {
      const wasActive = this.activeDir !== null;
      this.inboxStability.clear();
      for (const [k, v] of this.inFlightPushed.entries()) {
        if (v.dirKey && v.dirKey !== dirKey) this.inFlightPushed.delete(k);
      }
      await this.withdrawAndClearPending(false);
      this.resetHiddenBackoff();
      this.activeDir = validation.dir;
      if (wasActive || !this.state.knownDoneInitialized || this.state.knownDoneDir !== dirKey) {
        this.seedInitialDone(validation.dirs, dirKey);
      }
    }

    if (!this.isRunActive(gen, dGen)) return;
    this.rolloverDailyIfNeeded();
    if (this.stateDirtyBlocked || this.isHiddenBackedOff()) return;
    await this.processInbox(validation.dirs, dirKey, gen, dGen);
    if (this.stateDirtyBlocked || !this.isRunActive(gen, dGen) || this.isHiddenBackedOff()) return;
    await this.processDone(validation.dirs, dirKey, gen, dGen);
  }

  private async push(
    type: string,
    senderKey: string,
    text: string,
    trigger: TriggerMode,
  ): Promise<PushResult> {
    const host = this.host;
    if (!host || this.stateDirtyBlocked) return { status: 'aborted' };
    try {
      const supportsSettled = typeof host.withdrawPending === 'function'
        || (typeof host.pushDeferred === 'function' && host.pushDeferred.length > 0);
      const envelope = await host.pushEvent(
        {
          type,
          source: this.id,
          senderKey,
          ts: localIso(this.now()),
          text,
          meta: { instanceId: this.instanceId },
        },
        { trigger },
      );
      if (envelope && envelope.contextDelivery === 'archive-only') {
        this.hiddenProbeCount += 1;
        const delayMs = Math.min(
          HIDDEN_BACKOFF_MAX_MS,
          this.hiddenBackoffInitialMs * Math.pow(2, Math.max(0, this.hiddenProbeCount - 1)),
        );
        this.hiddenBackoffUntil = this.now().getTime() + delayMs;
        return { status: 'hidden' };
      }
      this.resetHiddenBackoff();
      if (supportsSettled) {
        if (typeof envelope?.cursor === 'number') {
          return { status: 'pending', cursor: envelope.cursor };
        }
        this.log?.warn?.(`推送工坊传书事件缺少 cursor，已保护性取消记账/归档（type=${type}）`);
        return { status: 'aborted' };
      }
      return { status: 'delivered' };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const msg = err instanceof Error ? err.message : String(err);
      if (code === 'HOST_LIFECYCLE_ENDED' || msg.includes('host lifecycle ended')) {
        return { status: 'aborted' };
      }
      this.log?.warn?.(`推送工坊传书事件失败：${msg}`);
      return { status: 'aborted' };
    }
  }

  private trackArchiveOp(op: Promise<void>): void {
    this.pendingArchiveOps.add(op);
    void op.finally(() => {
      this.pendingArchiveOps.delete(op);
    });
  }

  onEventsSettled(events: readonly EventEnvelope[], outcome: 'delivered' | 'discarded'): void {
    for (const ev of events) {
      if (ev.source !== this.id) continue;
      if (ev.meta?.instanceId !== this.instanceId) continue;
      const item = this.pendingSettlement.get(ev.cursor);
      if (!item) continue;
      this.loadState();
      this.pendingSettlement.delete(ev.cursor);

      if (item.kind === 'done') {
        this.pendingDoneFiles.delete(item.filename);
        if (outcome === 'delivered' && !this.state.knownDone.includes(item.filename)) {
          this.state.knownDone.push(item.filename);
          this.saveState();
        }
        continue;
      }

      if (outcome === 'discarded') {
        this.pendingInboxFiles.delete(item.inboxFilename);
        this.inboxStability.delete(item.inboxFilename);
        continue;
      }

      if (item.kind === 'inbox') {
        this.rolloverDailyIfNeeded();
        if (item.dayKey === this.state.dailyDate) {
          this.state.dailyCount += 1;
          this.saveState();
        }
      } else if (item.kind === 'daily-limit-warn') {
        this.rolloverDailyIfNeeded();
        if (item.dayKey === this.state.dailyDate) {
          this.state.limitWarnedDate = item.dayKey;
          this.saveState();
        }
      } else if (item.kind === 'warn') {
        this.rolloverDailyIfNeeded();
        if (item.dayKey === this.state.dailyDate) {
          this.state.dailyWarnCount += 1;
          this.saveState();
        }
      } else if (item.kind === 'warn-limit') {
        this.rolloverDailyIfNeeded();
        if (item.dayKey === this.state.dailyDate) {
          this.state.warnLimitWarnedDate = item.dayKey;
          this.saveState();
        }
      }

      this.trackArchiveOp(
        this.archiveSafely(
          item.fullPath,
          item.archivedDir,
          item.targetName,
          item.inboxFilename,
          item.size,
          item.mtimeMs,
          item.dirKey,
        ).finally(() => {
          this.pendingInboxFiles.delete(item.inboxFilename);
        }),
      );
    }
  }

  private async processInbox(dirs: BridgeDirs, dirKey: string, gen: number, dGen: number): Promise<void> {
    // 1. 若上一拍已成功 pushEvent 但移动失败，核对指纹一致后优先完成归档而不重推事件
    for (const [filename, pending] of [...this.inFlightPushed.entries()]) {
      if (this.stateDirtyBlocked || !this.isRunActive(gen, dGen)) return;
      if (pending.dirKey && pending.dirKey !== dirKey) continue;
      const src = join(dirs.inbox, filename);
      let st;
      try {
        st = lstatSync(src);
      } catch {
        this.inFlightPushed.delete(filename);
        this.saveState();
        continue;
      }
      if (st.isSymbolicLink() || !st.isFile() || st.size !== pending.size || st.mtimeMs !== pending.mtimeMs) {
        this.inFlightPushed.delete(filename);
        this.saveState();
        continue;
      }
      try {
        if (pending.unlinkOnly) {
          unlinkSync(src);
        } else {
          await moveFileAtomicWithRetry(src, dirs.archived, pending.targetName);
        }
        this.inFlightPushed.delete(filename);
        this.saveState();
      } catch (err) {
        const tagged = err as Error & { movedToDest?: boolean; targetName?: string };
        if (tagged?.movedToDest) {
          this.inFlightPushed.set(filename, { ...pending, dirKey, targetName: tagged.targetName || pending.targetName, unlinkOnly: true });
          this.saveState();
        }
        this.log?.warn?.(`补归档失败（将在下一轮重试）：${filename} - ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    let entries;
    try {
      entries = readdirSync(dirs.inbox, { withFileTypes: true });
    } catch (err) {
      this.dirStatus = {
        ok: false,
        state: 'error',
        reason: `无法读取收件箱目录：${err instanceof Error ? err.message : String(err)}`,
      };
      return;
    }

    const candidates: Array<{ name: string; fullPath: string; size: number; mtimeMs: number }> = [];
    const currentNames = new Set<string>();
    for (const entry of entries) {
      if (isTempFileName(entry.name)) continue;
      if (!entry.isFile()) continue;
      currentNames.add(entry.name);
      if (this.inFlightPushed.has(entry.name) || this.pendingInboxFiles.has(entry.name)) continue;

      const fullPath = join(dirs.inbox, entry.name);
      let st;
      try {
        st = lstatSync(fullPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink() || !st.isFile()) continue;
      if (st.size === 0) {
        this.inboxStability.delete(entry.name);
        continue;
      }
      candidates.push({ name: entry.name, fullPath, size: st.size, mtimeMs: st.mtimeMs });
    }

    // 确定性顺序：按修改时间升序 -> 文件名升序
    candidates.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));

    const nowMs = this.now().getTime();
    for (const item of candidates) {
      if (this.stateDirtyBlocked || !this.isRunActive(gen, dGen) || this.isHiddenBackedOff()) break;

      const prev = this.inboxStability.get(item.name);
      if (!prev || prev.size !== item.size || prev.mtimeMs !== item.mtimeMs) {
        this.inboxStability.set(item.name, {
          size: item.size,
          mtimeMs: item.mtimeMs,
          stableSince: nowMs,
        });
        continue;
      }

      if (nowMs - prev.stableSince < this.stableMs) {
        continue;
      }

      const consumeRes = await this.consumeInboxFile(dirs, dirKey, item.name, item.fullPath, item.size, prev);
      if (consumeRes === 'hidden') {
        break;
      }
      this.inboxStability.delete(item.name);
    }

    for (const tracked of [...this.inboxStability.keys()]) {
      if (!currentNames.has(tracked)) {
        this.inboxStability.delete(tracked);
      }
    }
  }

  private allocateArchivedUnique(archivedDir: string, desiredName: string, dirKey = ''): string {
    let candidate = allocateUniqueFile(archivedDir, desiredName);
    const taken = new Set<string>();
    for (const item of this.pendingSettlement.values()) {
      if (item.kind !== 'done') taken.add(item.targetName);
    }
    for (const pending of this.inFlightPushed.values()) {
      if (!pending.dirKey || !dirKey || pending.dirKey === dirKey) {
        taken.add(pending.targetName);
      }
    }
    const ext = extname(desiredName);
    const stem = ext ? desiredName.slice(0, -ext.length) : desiredName;
    let seq = 2;
    while (existsSync(join(archivedDir, candidate)) || taken.has(candidate)) {
      candidate = `${stem}-${seq}${ext}`;
      seq += 1;
    }
    return candidate;
  }

  private pendingInboxCountForDay(dayKey: string): number {
    let count = 0;
    for (const item of this.pendingSettlement.values()) {
      if (item.kind === 'inbox' && item.dayKey === dayKey) count += 1;
    }
    return count;
  }

  private hasPendingDailyLimitWarn(dayKey: string): boolean {
    for (const item of this.pendingSettlement.values()) {
      if (item.kind === 'daily-limit-warn' && item.dayKey === dayKey) return true;
    }
    return false;
  }

  private pendingWarnCountForDay(dayKey: string): number {
    let count = 0;
    for (const item of this.pendingSettlement.values()) {
      if (item.kind === 'warn' && item.dayKey === dayKey) count += 1;
    }
    return count;
  }

  private hasPendingWarnLimitForDay(dayKey: string): boolean {
    for (const item of this.pendingSettlement.values()) {
      if (item.kind === 'warn-limit' && item.dayKey === dayKey) return true;
    }
    return false;
  }

  private async pushWarnWithDailyCap(
    senderKey: string,
    text: string,
  ): Promise<{ res: PushResult; warnKind: 'warn' | 'warn-limit' | 'silent'; dayKey: string }> {
    this.rolloverDailyIfNeeded();
    const today = this.state.dailyDate;
    if (!this.host) return { res: { status: 'aborted' }, warnKind: 'warn', dayKey: today };
    if (this.isHiddenBackedOff()) return { res: { status: 'hidden' }, warnKind: 'warn', dayKey: today };

    const pendingWarns = this.pendingWarnCountForDay(today);
    if (this.state.dailyWarnCount + pendingWarns < MAX_DAILY_WARN_EVENTS) {
      const res = await this.push('agent-bridge.warn', senderKey, text, 'piggyback');
      if (res.status === 'delivered') {
        this.state.dailyWarnCount += 1;
        this.saveState();
      }
      return { res, warnKind: 'warn', dayKey: today };
    }
    if (this.state.warnLimitWarnedDate !== today && !this.hasPendingWarnLimitForDay(today)) {
      const res = await this.push(
        'agent-bridge.warn',
        `bridge:warn:warn-limit-${today}`,
        `[工坊传书] 今日告警通知已达 ${MAX_DAILY_WARN_EVENTS} 条上限，后续非文本/空/超大异常文件将静默归档，避免重复打扰。`,
        'piggyback',
      );
      if (res.status === 'delivered') {
        this.state.warnLimitWarnedDate = today;
        this.saveState();
      }
      return { res, warnKind: 'warn-limit', dayKey: today };
    }
    // 已达每日告警上限且当日汇总已发送：在宿主在线且未隐藏时静默归档
    return { res: { status: 'delivered' }, warnKind: 'silent', dayKey: today };
  }

  private async handlePushAndArchiveWarn(
    dirs: BridgeDirs,
    dirKey: string,
    filename: string,
    fullPath: string,
    archivedName: string,
    track: StabilityTrack,
    text: string,
  ): Promise<'consumed' | 'hidden' | 'aborted'> {
    const { res, warnKind, dayKey } = await this.pushWarnWithDailyCap(buildSenderKey('bridge:warn', archivedName), text);
    if (res.status === 'hidden') return 'hidden';
    if (res.status === 'aborted') return 'aborted';
    if (res.status === 'pending') {
      this.pendingInboxFiles.add(filename);
      this.pendingSettlement.set(res.cursor, {
        kind: warnKind === 'warn-limit' ? 'warn-limit' : 'warn',
        dirKey,
        inboxFilename: filename,
        fullPath,
        archivedDir: dirs.archived,
        targetName: archivedName,
        size: track.size,
        mtimeMs: track.mtimeMs,
        dayKey,
      });
      return 'consumed';
    }
    await this.archiveSafely(fullPath, dirs.archived, archivedName, filename, track.size, track.mtimeMs, dirKey);
    return 'consumed';
  }

  private async consumeInboxFile(
    dirs: BridgeDirs,
    dirKey: string,
    filename: string,
    fullPath: string,
    fileSize: number,
    track: StabilityTrack,
  ): Promise<'consumed' | 'hidden' | 'aborted'> {
    this.rolloverDailyIfNeeded();
    if (!isSupportedTextExt(filename)) {
      const archivedName = this.allocateArchivedUnique(dirs.archived, filename, dirKey);
      return this.handlePushAndArchiveWarn(
        dirs,
        dirKey,
        filename,
        fullPath,
        archivedName,
        track,
        `[工坊传书] 收件箱收到非文本/不支持的文件 ${filename}（仅支持 .md / .txt 纯文本），已跳过正文解析，文件待归档。`,
      );
    }

    if (fileSize > MAX_READ_BYTES) {
      const archivedName = this.allocateArchivedUnique(dirs.archived, filename, dirKey);
      const oversizeHint = fileSize > MAX_STREAM_BYTES
        ? `[工坊传书] 收件箱简报 ${filename} 体积过大（${fileSize} 字节，已超过 ${Math.round(MAX_STREAM_BYTES / 1024 / 1024)}MB 极限），无法通过 bridge_read_note 在线分段读取，文件待归档，请拆分后再传或本地查阅。`
        : `[工坊传书] 收件箱简报 ${filename} 体积过大（${fileSize} 字节，超过 2MB 直出上限），文件待归档。归档后请用 bridge_list_archive 确认文件名，再用 bridge_read_note 分段读取。`;
      return this.handlePushAndArchiveWarn(
        dirs,
        dirKey,
        filename,
        fullPath,
        archivedName,
        track,
        oversizeHint,
      );
    }

    const readRes = readBoundedFileSync(fullPath, MAX_READ_BYTES);
    if (!readRes.ok) {
      this.log?.warn?.(`读取收件箱文件失败 ${filename}：${readRes.error}`);
      return 'aborted';
    }
    const buf = readRes.buf;

    if (hasBinaryBytes(buf)) {
      const archivedName = this.allocateArchivedUnique(dirs.archived, filename, dirKey);
      return this.handlePushAndArchiveWarn(
        dirs,
        dirKey,
        filename,
        fullPath,
        archivedName,
        track,
        `[工坊传书] 文件 ${filename} 检测到二进制字节内容（NUL 字节），信箱仅读取纯文本与 Markdown，已跳过正文，文件待归档。`,
      );
    }

    const rawText = buf.toString('utf8');
    const fallbackTitle = filename.replace(/\.[^.]+$/, '');
    const parsed = parseBriefDocument(rawText, fallbackTitle);

    if (!parsed.body) {
      const archivedName = this.allocateArchivedUnique(dirs.archived, filename, dirKey);
      return this.handlePushAndArchiveWarn(
        dirs,
        dirKey,
        filename,
        fullPath,
        archivedName,
        track,
        `[工坊传书] 收件箱文件 ${filename} 正文为空，文件待归档。`,
      );
    }

    this.rolloverDailyIfNeeded();
    const limit = this.effectiveDailyLimit();
    const today = localDateKey(this.now());
    const archivedName = this.allocateArchivedUnique(dirs.archived, filename, dirKey);

    const pendingInflight = this.pendingInboxCountForDay(today);
    if (this.state.dailyCount < limit && this.state.dailyCount + pendingInflight >= limit) {
      return 'aborted';
    }

    if (this.state.dailyCount >= limit) {
      if (!this.host) return 'aborted';
      if (this.isHiddenBackedOff()) return 'hidden';
      if (this.state.limitWarnedDate !== today) {
        if (this.hasPendingDailyLimitWarn(today)) {
          return 'aborted';
        }
        const warnRes = await this.push(
          'agent-bridge.warn',
          `bridge:warn:daily-limit-${today}`,
          `[工坊传书] 今日入站简报已达 ${limit} 篇上限，本次收件 ${filename} 待归档。后续简报将直接归档，可通过 bridge_list_archive 查看。`,
          'piggyback',
        );
        if (warnRes.status === 'hidden') return 'hidden';
        if (warnRes.status === 'aborted') return 'aborted';
        if (warnRes.status === 'pending') {
          this.pendingInboxFiles.add(filename);
          this.pendingSettlement.set(warnRes.cursor, {
            kind: 'daily-limit-warn',
            dirKey,
            inboxFilename: filename,
            fullPath,
            archivedDir: dirs.archived,
            targetName: archivedName,
            size: track.size,
            mtimeMs: track.mtimeMs,
            dayKey: today,
          });
          return 'consumed';
        }
        this.state.limitWarnedDate = today;
        this.saveState();
      }
      await this.archiveSafely(fullPath, dirs.archived, archivedName, filename, track.size, track.mtimeMs, dirKey);
      return 'consumed';
    }

    const maxInline = this.effectiveMaxInlineChars();
    const timeLabel = localTimeLabel(this.now());
    const totalChars = parsed.body.length;
    const trigger: TriggerMode =
      parsed.priority === 'urgent' && this.cfg.allowUrgentFlush !== false ? 'flush' : 'debounce';

    let eventText: string;
    if (totalChars > maxInline) {
      const truncatedBody = parsed.body.slice(0, textBoundary(parsed.body, maxInline));
      eventText = `[工坊传书] 收到来自 ${parsed.source} 的简报《${parsed.title}》（${timeLabel}），因正文共 ${totalChars} 字超过单篇 ${maxInline} 字上限，以下仅展示前段：${truncatedBody}…（文件待归档。归档后请用 bridge_list_archive 确认文件名，再用 bridge_read_note 从 offset=${truncatedBody.length} 继续读取）`;
    } else {
      eventText = `[工坊传书] 收到来自 ${parsed.source} 的简报《${parsed.title}》（${timeLabel}）：${parsed.body}（文件待归档）`;
    }

    const pushRes = await this.push(
      'agent-bridge.inbox',
      buildSenderKey('bridge:inbox', archivedName),
      eventText,
      trigger,
    );
    if (pushRes.status === 'hidden') {
      return 'hidden';
    }
    if (pushRes.status === 'aborted') {
      return 'aborted';
    }
    if (pushRes.status === 'pending') {
      this.pendingInboxFiles.add(filename);
      this.pendingSettlement.set(pushRes.cursor, {
        kind: 'inbox',
        dirKey,
        inboxFilename: filename,
        fullPath,
        archivedDir: dirs.archived,
        targetName: archivedName,
        size: track.size,
        mtimeMs: track.mtimeMs,
        dayKey: today,
      });
      return 'consumed';
    }

    this.rolloverDailyIfNeeded();
    if (this.state.dailyDate === today) {
      this.state.dailyCount += 1;
      this.saveState();
    }

    await this.archiveSafely(fullPath, dirs.archived, archivedName, filename, track.size, track.mtimeMs, dirKey);
    return 'consumed';
  }

  private async archiveSafely(
    src: string,
    archivedDir: string,
    targetName: string,
    inboxFilename: string,
    size: number,
    mtimeMs: number,
    dirKey = this.activeDir ? normForCompare(this.activeDir) : '',
  ): Promise<void> {
    if (this.stateDirtyBlocked) {
      this.inFlightPushed.set(inboxFilename, { dirKey, targetName, size, mtimeMs });
      this.saveState();
      return;
    }
    let preStat;
    try {
      preStat = lstatSync(src);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
      this.log?.warn?.(`归档前读取属性失败：${inboxFilename} - ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    if (preStat.isSymbolicLink() || !preStat.isFile() || preStat.size !== size || preStat.mtimeMs !== mtimeMs) {
      this.log?.warn?.(`收件箱文件在投递期间被修改或替换，已跳过旧档归档以重新读取：${inboxFilename}`);
      return;
    }

    try {
      await moveFileAtomicWithRetry(src, archivedDir, targetName);
    } catch (err) {
      const tagged = err as Error & { movedToDest?: boolean; targetName?: string };
      this.inFlightPushed.set(inboxFilename, {
        dirKey,
        targetName: tagged?.targetName || targetName,
        size,
        mtimeMs,
        unlinkOnly: tagged?.movedToDest === true,
      });
      this.saveState();
      this.log?.warn?.(`归档移动失败（已记录占位，防重复推送）：${inboxFilename} - ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async processDone(dirs: BridgeDirs, dirKey: string, gen: number, dGen: number): Promise<void> {
    let entries;
    try {
      entries = readdirSync(dirs.done, { withFileTypes: true });
    } catch {
      return;
    }

    if (!this.state.knownDoneInitialized || this.state.knownDoneDir !== dirKey) {
      this.seedInitialDone(dirs, dirKey);
      return;
    }

    const activeNames = entries
      .filter((e) => e.isFile() && !isTempFileName(e.name) && isSupportedTextExt(e.name))
      .map((e) => e.name);
    const activeSet = new Set(activeNames);
    const prunedKnown = this.state.knownDone.filter((name) => activeSet.has(name));
    if (prunedKnown.length !== this.state.knownDone.length) {
      this.state.knownDone = prunedKnown;
      this.saveState();
    }

    const knownSet = new Set(this.state.knownDone);
    const newlyDone = activeNames
      .filter((name) => !knownSet.has(name) && !this.pendingDoneFiles.has(name))
      .sort();

    if (newlyDone.length === 0) return;

    const timeLabel = localTimeLabel(this.now());
    for (const filename of newlyDone) {
      if (this.stateDirtyBlocked || !this.isRunActive(gen, dGen) || this.isHiddenBackedOff()) return;
      const fullPath = join(dirs.done, filename);
      let title = filename.replace(/\.[^.]+$/, '');
      try {
        const st = lstatSync(fullPath);
        if (st.isFile() && !st.isSymbolicLink()) {
          if (st.size <= MAX_READ_BYTES) {
            const readRes = readBoundedFileSync(fullPath, MAX_READ_BYTES);
            if (readRes.ok) {
              title = parseBriefDocument(readRes.buf.toString('utf8'), title).title;
            }
          } else {
            title = readFrontmatterSnippet(fullPath, st.size, title).title;
          }
        }
      } catch {
        // fallback to filename
      }

      const pushRes = await this.push(
        'agent-bridge.done',
        buildSenderKey('bridge:done', filename),
        `[工坊传书] 你此前留给工坊的便签《${title}》已于 ${timeLabel} 被外部取走（移入 done/${filename}）。`,
        'piggyback',
      );
      if (pushRes.status === 'aborted' || pushRes.status === 'hidden') break;
      if (pushRes.status === 'pending') {
        this.pendingDoneFiles.add(filename);
        this.pendingSettlement.set(pushRes.cursor, { kind: 'done', filename });
        continue;
      }
      if (!this.state.knownDone.includes(filename)) {
        this.state.knownDone.push(filename);
        this.saveState();
      }
    }
  }

  /* ---------- 工具实现 ---------- */

  tools(): ToolDef[] {
    const byName = new Map(AGENT_BRIDGE_DESCRIBE.tools.map((t) => [t.name, t]));
    const declSend = byName.get('bridge_send_note')!;
    const declList = byName.get('bridge_list_archive')!;
    const declRead = byName.get('bridge_read_note')!;

    return [
      {
        name: declSend.name,
        description: declSend.description,
        parameters: declSend.parameters,
        tags: [...declSend.tags],
        handler: async (args) => this.handleSendNote(args as Record<string, unknown>),
      },
      {
        name: declList.name,
        description: declList.description,
        parameters: declList.parameters,
        tags: [...declList.tags],
        handler: async (args) => this.handleListArchive(args as Record<string, unknown>),
      },
      {
        name: declRead.name,
        description: declRead.description,
        parameters: declRead.parameters,
        tags: [...declRead.tags],
        handler: async (args) => this.handleReadNote(args as Record<string, unknown>),
      },
    ];
  }

  private resolveBoxDir(dirs: BridgeDirs, box: BoxKind): string {
    if (box === 'archived') return dirs.archived;
    if (box === 'outbox') return dirs.outbox;
    return dirs.done;
  }

  private async checkToolDirReady(): Promise<{ ok: true; dirs: BridgeDirs } | { ok: false; error: string }> {
    const validation = this.refreshDirValidation(false);
    if (!validation.ok) {
      return { ok: false, error: validation.reason };
    }
    const dirKey = normForCompare(validation.dir);
    if (this.claimedDir && normForCompare(this.claimedDir) !== dirKey) {
      releaseOwnerLock(this.claimedDir, this.myOwnerId);
      this.claimedDir = null;
      this.lastLeaseWriteAt = 0;
      this.inboxStability.clear();
      await this.withdrawAndClearPending(false);
    }
    if (this.host) {
      if (!this.ensureOwnership(validation.dir)) {
        return {
          ok: false,
          error: `交换目录正被另一只桌宠「${this.ownerConflict?.botName || '未命名桌宠'}」占用，已自动暂停读写。请打开面板切换本宠专属目录。`,
        };
      }
    } else {
      const lock = readOwnerLock(validation.dir);
      if (isForeignActiveOwner(lock, this.myOwnerId, this.now().getTime(), this.ownerLeaseMs)) {
        return {
          ok: false,
          error: `交换目录正被另一只桌宠「${lock?.botName || '未命名桌宠'}」占用，已暂停读写。`,
        };
      }
    }
    return { ok: true, dirs: validation.dirs };
  }

  private async handleSendNote(args: Record<string, unknown>): Promise<ToolOutcome> {
    const title = typeof args?.title === 'string' ? args.title.trim() : '';
    const content = typeof args?.content === 'string' ? args.content.trim() : '';
    const target = typeof args?.target === 'string' ? args.target.trim() : undefined;

    if (!title || !content) {
      return {
        text: '写入外发便签失败：必须同时提供非空的 title 和 content。',
        failed: true,
      };
    }

    const ready = await this.checkToolDirReady();
    if (!ready.ok) {
      return {
        text: `无法写入外发便签：${ready.error}`,
        failed: true,
      };
    }

    const now = this.now();
    const desiredName = `${localFileStamp(now)}-${sanitizeTitleSlug(title)}.md`;
    const filename = allocateUniqueFile(ready.dirs.outbox, desiredName);
    const outPath = join(ready.dirs.outbox, filename);

    const formatted = formatOutboxNote({
      source: this.opts.botName || 'Coopanion',
      title,
      createdAt: localIso(now),
      ...(target ? { target } : {}),
      content,
    });

    const tmpOut = join(ready.dirs.outbox, `.tmp-out-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.md`);
    try {
      writeFileSync(tmpOut, formatted, 'utf8');
      renameSyncWithRetry(tmpOut, outPath, 3);
    } catch (err) {
      try { rmSync(tmpOut, { force: true }); } catch {}
      return {
        text: `写入外发便签失败：${err instanceof Error ? err.message : String(err)}`,
        failed: true,
      };
    }

    return {
      text: `已将便签《${title}》写入发件箱：to-agent/outbox/${filename}（路径：${outPath}）。提示：这只代表已放进发件箱，需等外部工坊取走移入 done/ 才算对方已接收。`,
    };
  }

  private listBoxEntries(boxDir: string, limit: number): NoteMetadata[] {
    if (!existsSync(boxDir)) return [];
    let entries;
    try {
      entries = readdirSync(boxDir, { withFileTypes: true });
    } catch {
      return [];
    }

    const statRows: Array<{ filename: string; fullPath: string; size: number; mtimeMs: number }> = [];
    for (const entry of entries) {
      if (!entry.isFile() || isTempFileName(entry.name) || !isSupportedTextExt(entry.name)) continue;
      const fullPath = join(boxDir, entry.name);
      try {
        const st = lstatSync(fullPath);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        statRows.push({
          filename: entry.name,
          fullPath,
          size: st.size,
          mtimeMs: st.mtimeMs,
        });
      } catch {
        // skip unstatable entry
      }
    }

    statRows.sort((a, b) => b.mtimeMs - a.mtimeMs || b.filename.localeCompare(a.filename));

    const rows: NoteMetadata[] = [];
    for (const item of statRows) {
      if (rows.length >= limit) break;
      const fallbackTitle = item.filename.replace(/\.[^.]+$/, '');
      try {
        if (item.size <= MAX_READ_BYTES) {
          const raw = readFileSync(item.fullPath, 'utf8');
          const parsed = parseBriefDocument(raw, fallbackTitle);
          rows.push({
            filename: item.filename,
            title: parsed.title,
            source: parsed.source,
            chars: parsed.body.length,
            mtimeMs: item.mtimeMs,
            mtimeLabel: localTimeLabel(new Date(item.mtimeMs)),
          });
        } else {
          const head = readFrontmatterSnippet(item.fullPath, item.size, fallbackTitle);
          rows.push({
            filename: item.filename,
            title: head.title,
            source: head.source,
            bytes: item.size,
            mtimeMs: item.mtimeMs,
            mtimeLabel: localTimeLabel(new Date(item.mtimeMs)),
          });
        }
      } catch {
        // skip unreadable single file
      }
    }

    return rows;
  }

  private async handleListArchive(args: Record<string, unknown>): Promise<ToolOutcome> {
    const rawArg = args?.box;
    let box: BoxKind;
    if (rawArg === undefined || rawArg === null || (typeof rawArg === 'string' && rawArg.trim() === '')) {
      box = 'archived';
    } else if (rawArg === 'archived' || rawArg === 'outbox' || rawArg === 'done') {
      box = rawArg;
    } else {
      return {
        text: `列出信箱失败：box 必须是 archived、outbox 或 done 之一（收到：${String(rawArg)}）。`,
        failed: true,
      };
    }
    const rawLimit = typeof args?.limit === 'number' && Number.isFinite(args.limit) ? Math.floor(args.limit) : 10;
    const limit = Math.min(30, Math.max(1, rawLimit));

    const ready = await this.checkToolDirReady();
    if (!ready.ok) {
      return {
        text: `无法列出传书信箱：${ready.error}`,
        failed: true,
      };
    }

    const targetDir = this.resolveBoxDir(ready.dirs, box);
    const items = this.listBoxEntries(targetDir, limit);
    if (items.length === 0) {
      return { text: `信箱 ${box}/ 目前为空。` };
    }

    const lines = items.map(
      (item, i) => `${i + 1}. ${item.filename} | ${item.mtimeLabel} | 《${item.title}》 (${item.source}${item.bytes != null ? `·大文件, ${item.bytes} 字节` : `, ${item.chars} 字`})`,
    );
    return {
      text: `信箱 ${box}/（按时间倒序，共返回 ${items.length} 条元数据，不含正文）：\n${lines.join('\n')}`,
    };
  }

  private async handleReadNote(args: Record<string, unknown>): Promise<ToolOutcome> {
    const rawBox = typeof args?.box === 'string' ? args.box.trim() : '';
    const filename = typeof args?.filename === 'string' ? args.filename : '';
    if (rawBox !== 'archived' && rawBox !== 'outbox' && rawBox !== 'done') {
      return {
        text: '读取失败：box 必须是 archived、outbox 或 done 之一。',
        failed: true,
      };
    }
    if (!filename) {
      return {
        text: '读取失败：必须提供准确的 filename。',
        failed: true,
      };
    }

    const ready = await this.checkToolDirReady();
    if (!ready.ok) {
      return {
        text: `无法读取信箱文件：${ready.error}`,
        failed: true,
      };
    }

    const boxDir = this.resolveBoxDir(ready.dirs, rawBox);
    let safePath: string;
    try {
      safePath = assertSafeFilename(boxDir, filename);
    } catch (err) {
      return {
        text: err instanceof Error ? err.message : String(err),
        failed: true,
      };
    }

    if (!existsSync(safePath)) {
      return {
        text: `文件不存在：${rawBox}/${filename}。请先用 bridge_list_archive 确认文件名。`,
        failed: true,
      };
    }

    if (!isSupportedTextExt(filename)) {
      return {
        text: `不支持读取非文本文件 ${filename}（仅支持 .md / .txt，扩展名为 ${extname(filename) || '无'}）。`,
        failed: true,
      };
    }

    let st;
    try {
      st = lstatSync(safePath);
    } catch (err) {
      return {
        text: `读取文件属性失败：${err instanceof Error ? err.message : String(err)}`,
        failed: true,
      };
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      return {
        text: `拒绝读取符号链接或非普通文件：${filename}`,
        failed: true,
      };
    }

    const offsetRaw = typeof args?.offset === 'number' && Number.isFinite(args.offset) ? Math.floor(args.offset) : 0;
    const offset = Math.max(0, offsetRaw);
    const limitRaw = typeof args?.limit === 'number' && Number.isFinite(args.limit) ? Math.floor(args.limit) : 1500;
    const limit = Math.min(4000, Math.max(100, limitRaw));

    const range = readNoteBodyRange(safePath, st.size, offset, limit);
    if (!range.ok) {
      return {
        text: `${filename}：${range.error}`,
        failed: true,
      };
    }

    const totalChars = range.totalChars;
    if (offset >= totalChars && totalChars > 0) {
      return {
        text: `文件 ${rawBox}/${filename} 共 ${totalChars} 字，当前 offset=${offset} 已到末尾，剩余 0 字。`,
      };
    }

    const nextOffset = range.start + range.slice.length;
    const remainingChars = Math.max(0, totalChars - nextOffset);

    return {
      text: [
        `[${rawBox}/${filename}] 区间 ${range.start}–${nextOffset} / 共 ${totalChars} 字（剩余 ${remainingChars} 字）：`,
        '',
        range.slice,
        remainingChars > 0 ? `\n[提示] 还有 ${remainingChars} 字未读，下次可传 offset=${nextOffset} 继续读取。` : '\n[已读完全文]',
      ].join('\n'),
    };
  }

  /* ---------- 提示词与 WebUI ---------- */

  envPromptVars(): Record<string, string> | null {
    // 纯静态前缀，严禁注入动态文件列表或时间戳，保护 Prompt Cache。
    return {};
  }

  private buildLamps(isZh: boolean): WorldLamp[] {
    this.loadState();
    const dirLamp: WorldLamp = this.ownerConflict
      ? {
          label: isZh ? '信箱目录' : 'Mailbox Dir',
          state: 'error',
          hint: isZh
            ? `检测到另一只桌宠「${this.ownerConflict.botName}」正在占用此交换目录，已自动暂停消费以防抢信。请打开「工坊传书」面板为本桌宠一键新建独立信箱目录。`
            : `Another companion ("${this.ownerConflict.botName}") is actively using this folder. Watching is paused to avoid conflicts. Open Agent Bridge panel to assign a dedicated folder.`,
        }
      : !this.dirStatus.ok
        ? this.dirStatus.state === 'unconfigured'
          ? {
              label: isZh ? '信箱目录' : 'Mailbox Dir',
              state: 'offline',
              hint: isZh
                ? '还没填 bridgeDir，现在不会监听任何目录；不用管，或者去「设置」/ 面板里填一个独立目录就能用。'
                : 'bridgeDir is empty; watching is paused. Set an isolated folder in Settings or Panel when ready.',
            }
          : {
              label: isZh ? '信箱目录' : 'Mailbox Dir',
              state: 'error',
              hint: isZh
                ? `${this.dirStatus.reason} 请去「设置」/ 面板里改填一个可写的独立目录。`
                : `${this.dirStatus.reasonEn ?? this.dirStatus.reason} Fix bridgeDir in Settings or Panel.`,
            }
        : {
            label: isZh ? '信箱目录' : 'Mailbox Dir',
            state: 'online',
            hint: isZh ? '信箱目录可用。' : 'Mailbox folder available.',
          };

    if (this.stateDirtyBlocked) {
      return [dirLamp, {
        label: isZh ? '收信状态' : 'Collection',
        state: 'error',
        hint: isZh
          ? '今日额度无法核实，自动投递和归档已暂停。原件留在待收目录，修复状态文件并通过校验后恢复。'
          : 'Daily quota unverifiable. Delivery and archiving are paused. Originals stay in the inbox until the repaired state passes validation.',
      }];
    }
    const idleMs = this.now().getTime() - this.lastTickAt;
    const staleThreshold = Math.max(3 * this.pollMs, 180_000);
    const heartbeatLamp: WorldLamp = !this.timer
      ? {
          label: isZh ? '轮询心跳' : 'Poller',
          state: 'offline',
          hint: isZh ? '轮询尚未启动（无需干预，启用 World 后自动开启）。' : 'Poller not started yet.',
        }
      : idleMs > staleThreshold
        ? {
            label: isZh ? '轮询心跳' : 'Poller',
            state: 'error',
            hint: isZh
              ? `已经 ${Math.round(idleMs / 60_000)} 分钟没有推进轮询，请检查扩展或重启 Core。`
              : `Poller idle for ${Math.round(idleMs / 60_000)} min. Try restarting Core.`,
          }
        : {
            label: isZh ? '轮询心跳' : 'Poller',
            state: 'online',
            hint: isZh ? `正常轮询中（每 ${Math.round(this.pollMs / 1000)} 秒检查一次信箱）。` : `Polling normally every ${Math.round(this.pollMs / 1000)}s.`,
          };

    return [dirLamp, heartbeatLamp];
  }

  private countFiles(dir: string): number {
    try {
      return readdirSync(dir, { withFileTypes: true }).filter(
        (e) => e.isFile() && !isTempFileName(e.name),
      ).length;
    } catch {
      return 0;
    }
  }

  private buildSnapshot(isZh = true) {
    this.loadState();
    const v = this.refreshDirValidation(false);
    this.rolloverDailyIfNeeded();
    if (v.ok && this.host) {
      this.ensureOwnership(v.dir);
    } else if (v.ok) {
      const lock = readOwnerLock(v.dir);
      if (isForeignActiveOwner(lock, this.myOwnerId, this.now().getTime(), this.ownerLeaseMs)) {
        this.ownerConflict = {
          botName: lock?.botName || '另一只桌宠',
          updatedAt: lock?.updatedAt ?? this.now().getTime(),
        };
      } else {
        this.ownerConflict = null;
      }
    } else {
      this.ownerConflict = null;
    }

    const currentDir = typeof this.cfg.bridgeDir === 'string' ? this.cfg.bridgeDir.trim() : '';
    const botName = this.opts.botName || 'Coopanion';

    const counts = v.ok && !this.ownerConflict
      ? {
          inbox: this.countFiles(v.dirs.inbox),
          archived: this.countFiles(v.dirs.archived),
          outbox: this.countFiles(v.dirs.outbox),
          done: this.countFiles(v.dirs.done),
        }
      : { inbox: 0, archived: 0, outbox: 0, done: 0 };

    const recentArchived = v.ok && !this.ownerConflict ? this.listBoxEntries(v.dirs.archived, 8) : [];
    const recentOutbox = v.ok && !this.ownerConflict ? this.listBoxEntries(v.dirs.outbox, 8) : [];

    const dirState = this.ownerConflict ? 'conflict' : (v.ok ? 'online' : v.state);
    const dirProblem = this.ownerConflict
      ? `检测到另一只桌宠「${this.ownerConflict.botName}」正在占用该目录，已自动暂停消费以防抢信，请为本宠切换或一键新建独立目录。`
      : (v.ok ? '' : isZh ? v.reason : v.reasonEn ?? v.reason);

    return {
      version: PKG_VERSION,
      botName,
      bridgeDir: currentDir,
      dirState,
      conflictBot: this.ownerConflict?.botName ?? '',
      dirProblem,
      stateDirtyBlocked: this.stateDirtyBlocked,
      suggestedDedicatedDir: suggestDedicatedBridgeDir(currentDir, botName, this.forbiddenDirs()),
      counts,
      dailyDate: this.state.dailyDate,
      dailyCount: this.stateDirtyBlocked ? null : this.state.dailyCount,
      lastKnownDailyCount: this.stateDirtyBlocked && this.stateLoaded && this.state.dailyDate === localDateKey(this.now())
        ? this.state.dailyCount : undefined,
      dailyInboundLimit: this.effectiveDailyLimit(),
      maxInlineChars: this.effectiveMaxInlineChars(),
      allowUrgentFlush: this.cfg.allowUrgentFlush !== false,
      recentArchived,
      recentOutbox,
    };
  }

  private async handleSetBridgeDir(args: unknown[], isZh: boolean): Promise<{
    ok: boolean;
    error?: string;
    bridgeDir?: string;
    previousDir?: string;
    unchanged?: boolean;
    snapshot?: ReturnType<AgentBridgeWorld['buildSnapshot']>;
  }> {
    const myDirGen = ++this.dirGen;
    if (this.tickPromise) {
      await this.tickPromise.catch(() => {});
      if (this.dirGen !== myDirGen) {
        return { ok: false, error: '目录切换请求已被更新的操作覆盖，请重试。' };
      }
    }
    this.loadState();
    const first = Array.isArray(args) ? args[0] : args;
    const rawDir = typeof first === 'string'
      ? first
      : first && typeof first === 'object' && typeof (first as { dir?: unknown }).dir === 'string'
        ? (first as { dir: string }).dir
        : '';

    const previousDir = typeof this.cfg.bridgeDir === 'string' ? this.cfg.bridgeDir.trim() : '';

    const res = validateBridgeDir(rawDir, this.forbiddenDirs());
    if (!res.ok) {
      return { ok: false, error: isZh ? res.reason : res.reasonEn ?? res.reason };
    }

    const lock = readOwnerLock(res.dir);
    if (isForeignActiveOwner(lock, this.myOwnerId, this.now().getTime(), this.ownerLeaseMs)) {
      return {
        ok: false,
        error: `目录正被另一只桌宠「${lock?.botName || '未命名桌宠'}」占用，请换一个独立文件夹。`,
      };
    }

    const newDirKey = normForCompare(res.dir);
    const unchanged = Boolean(previousDir) && normForCompare(previousDir) === newDirKey;

    if (unchanged) {
      this.ownerConflict = null;
      this.refreshDirValidation(true);
      if (this.host && !this.ensureOwnership(res.dir)) {
        const conflict = this.ownerConflict as { botName?: string } | null;
        return {
          ok: false,
          error: `目录正被另一只桌宠「${conflict?.botName || '未命名桌宠'}」占用，无法保留当前锁定。`,
        };
      }
      if (!this.state.knownDoneInitialized || this.state.knownDoneDir !== newDirKey) {
        this.seedInitialDone(res.dirs, newDirKey);
      }
      return {
        ok: true,
        bridgeDir: res.dir,
        previousDir,
        unchanged: true,
        snapshot: this.buildSnapshot(),
      };
    }

    if (this.host && !this.ensureOwnership(res.dir)) {
      return {
        ok: false,
        error: `目录锁定失败（可能正被另一只桌宠「${this.ownerConflict?.botName || '未命名桌宠'}」占用），请换一个独立文件夹。`,
      };
    }

    await this.withdrawAndClearPending(false);
    this.resetHiddenBackoff();
    this.opts.persist?.({ bridgeDir: res.dir });
    this.opts.cfg.bridgeDir = res.dir;
    this.inboxStability.clear();
    for (const [k, v] of this.inFlightPushed.entries()) {
      if (v.dirKey && v.dirKey !== newDirKey) this.inFlightPushed.delete(k);
    }
    this.ownerConflict = null;
    this.lastValidatedRawDir = null;
    this.activeDir = res.dir;
    this.refreshDirValidation(true);
    this.seedInitialDone(res.dirs, newDirKey);

    return {
      ok: true,
      bridgeDir: res.dir,
      previousDir,
      unchanged: false,
      snapshot: this.buildSnapshot(),
    };
  }

  webUi(language?: Language): WorldWebUiDecl {
    // The host may request the panel declaration immediately before the first start.
    const started = this.runGen || 1;
    const isZh = !language || language.startsWith('zh');
    return {
      label: isZh ? '工坊传书' : 'Agent Bridge',
      lamps: this.buildLamps(isZh),
      config: agentBridgeConfigGroups(language),
      promptDocs: [
        {
          key: `worlds.${AGENT_BRIDGE_ID}.envPrompt`,
          title: isZh ? '工坊传书提示词' : 'Agent Bridge Prompt',
          description: isZh
            ? '说明通过信箱能看到什么、看不到什么，以及什么时候写外发便签。'
            : 'Defines mailbox boundaries and handoff conventions for the companion.',
          path: ENV_PROMPT_FILE,
          role: 'envPrompt',
          vars: [],
        },
      ],
      panels: [
        {
          id: 'main',
          title: isZh ? '工坊传书' : 'Agent Bridge',
          description: isZh
            ? '配置目录信箱，或为当前桌宠登记本机一对一专箱的公开地址。'
            : 'Configure a folder mailbox or register public addresses for local one-to-one mail.',
        },
      ],
      invoke: async (panel, method, args) => {
        if (panel !== 'main') {
          throw new Error(`未知面板：${panel}`);
        }
        if (method === 'snapshot' || method === '') {
          return this.buildSnapshot(isZh);
        }
        if (method === 'registerBox') {
          const addresses = Array.isArray(args) && args.length === 1 ? args[0] : null;
          const blocked = [...this.forbiddenDirs(), this.cfg.bridgeDir];
          if (!this.isRunActive(started) || !this.cfg.enabled || !this.opts.dataDir ||
              !addresses || typeof addresses !== 'object' || Object.keys(addresses).sort().join(',') !== 'bot,desk' ||
              blocked.some(p => p && pathsOverlap(p, mailRoot()))) throw new Error('专箱登记不可用。');
          try {
            const pair = addresses as { desk: string; bot: string };
            return register(this.myOwnerId, pair.desk, pair.bot);
          } catch {
            throw new Error('登记失败，请检查双方公开地址和本机目录权限。');
          }
        }
        if (method === 'setBridgeDir') {
          return this.handleSetBridgeDir(args ?? [], isZh);
        }
        throw new Error(`没有这个方法：${method}`);
      },
    };
  }
}
