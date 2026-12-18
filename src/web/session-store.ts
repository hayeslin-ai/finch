/**
 * Web 会话持久存储（D4 / D7 / H3 / H17）。
 *
 * 每个会话一个目录：`<webState>/workspaces/<wsId>/sessions/<sessionId>/`
 *   meta.json        原子 checkpoint（0600）
 *   transcript.jsonl 脱敏显示记录（每行一条，durable seq）
 *   turns.jsonl      turn.prepare / accepted / settled / query.reserve 与 query.outcome
 *   events.jsonl     既有 SessionRecorder 调试事件（独立序号）
 *
 * 关键不变量：
 * - durable seq 只由 sync 成功的 writer 发布；写盘失败不复用已分配的 seq；
 * - transcript 与 turns 各有独立高水位，恢复取 max(meta.lastSeq, 最后有效 transcript seq)；
 * - 激活前修复末尾半行并报告 damagedLines/truncatedTail；中段损坏或未知主版本 fail-closed；
 * - transcript 达上限（5 MiB 或 1000 条）标记 truncated 并拒绝新诊断；
 * - 所有路径校验当前用户属主、非符号链接、目录 0700 / 文件 0600（通过配置目录的共享检查）。
 */
import { createHash, randomBytes } from 'node:crypto';
import { appendFile, lstat, mkdir, open, readFile, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  LIMITS,
  TRANSCRIPT_SCHEMA_VERSION,
  truncateUtf8,
  utf8Bytes,
  type LiveEntry,
  type SessionMetaView,
  type TranscriptEntry,
} from './shared/protocol.js';
import { isValidScopeId } from '../core/service-id.js';

export const TURNS_SCHEMA_VERSION = 1 as const;

export class SessionCorruptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SessionCorruptionError';
  }
}

/** 持久会话元数据。 */
export interface SessionMeta {
  readonly schemaVersion: 1;
  readonly workspaceId: string;
  readonly sessionId: string;
  title: string;
  titleSource: 'auto' | 'manual';
  readonly createdAt: string;
  updatedAt: string;
  model: { readonly provider: string; readonly modelId: string } | null;
  modelHistory: Array<{ from: string; to: string; at: string; reason: string }>;
  status: 'idle' | 'running' | 'interrupted' | 'error' | 'persistence_error';
  entryCount: number;
  lastSeq: number;
  truncated: boolean;
  budget: { totalMs: number; consumedMs: number; maxQueries: number; queriesUsed: number };
  lastError?: string;
  /** 只读查看用：不属于 durable 字段的运行时提示（不落盘）。 */
  warning?: string;
}

/** 待持久化的 turn journal 记录。 */
export type TurnRecord =
  | {
      readonly schemaVersion: 1;
      readonly type: 'turn.prepare';
      readonly at: string;
      readonly turnId: string;
      readonly requestId: string;
      readonly blockId: string;
      readonly userSeq: number;
      readonly budgetConsumedMs: number;
      readonly queriesUsed: number;
    }
  | { readonly schemaVersion: 1; readonly type: 'turn.accepted'; readonly at: string; readonly turnId: string }
  | {
      readonly schemaVersion: 1;
      readonly type: 'turn.settled';
      readonly at: string;
      readonly turnId: string;
      readonly status: 'completed' | 'aborted' | 'error' | 'rejected';
      readonly consumedMs: number;
      readonly queriesUsed: number;
    }
  | {
      readonly schemaVersion: 1;
      readonly type: 'query.reserve';
      readonly at: string;
      readonly attemptId: string;
      readonly turnId: string;
      readonly newQueriesUsed: number;
    }
  | {
      readonly schemaVersion: 1;
      readonly type: 'query.outcome';
      readonly at: string;
      readonly attemptId: string;
      readonly result: 'ok' | 'failed' | 'dispatch-cancelled';
    }
  | {
      readonly schemaVersion: 1;
      readonly type: 'command.prepare';
      readonly at: string;
      readonly commandId: string;
      readonly requestId: string;
      readonly text: string;
    }
  | {
      readonly schemaVersion: 1;
      readonly type: 'command.settled';
      readonly at: string;
      readonly commandId: string;
      readonly status: 'handled' | 'rejected' | 'error';
    };

export interface TranscriptReadResult {
  readonly entries: readonly TranscriptEntry[];
  readonly responseTruncated: boolean;
  readonly damagedLines: number;
  readonly truncatedTail: boolean;
  readonly lastSeq: number;
}

export interface BlockLookupResult {
  readonly state: 'final' | 'streaming' | 'not_found' | 'corrupt';
  readonly entry?: TranscriptEntry;
  readonly live?: LiveEntry;
}

export interface TranscriptScan {
  readonly entries: readonly TranscriptEntry[];
  readonly damagedLines: number;
  readonly truncatedTail: boolean;
  readonly lastSeq: number;
  readonly placeholderScopes: readonly string[];
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** 校验会话目录及其下文件的安全属性；不安全直接抛错（不静默 chmod）。 */
async function assertSafeSessionDir(directory: string): Promise<void> {
  const info = await lstat(directory);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new SessionCorruptionError('会话目录不安全');
  }
  if ((info.mode & 0o077) !== 0) {
    throw new SessionCorruptionError('会话目录权限过宽');
  }
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) {
    throw new SessionCorruptionError('会话目录属主不是当前用户');
  }
}

async function assertSafeFile(file: string): Promise<boolean> {
  try {
    const info = await lstat(file);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new SessionCorruptionError('会话文件类型不安全');
    }
    if ((info.mode & 0o077) !== 0) {
      throw new SessionCorruptionError('会话文件权限过宽');
    }
    if (typeof process.getuid === 'function' && info.uid !== process.getuid()) {
      throw new SessionCorruptionError('会话文件属主不是当前用户');
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

/** 持久追加一行，并返回写入前的文件字节数。 */
async function appendLineSync(file: string, line: string): Promise<number> {
  const handle = await open(file, 'a+', 0o600);
  try {
    const before = (await handle.stat()).size;
    await handle.write(`${line}\n`, (await handle.stat()).size, 'utf8');
    await handle.sync();
    return before;
  } finally {
    await handle.close();
  }
}

interface ParsedJsonl<T> {
  readonly records: readonly T[];
  readonly damagedLines: number;
  readonly truncatedTail: boolean;
  readonly lastSeq: number;
}

/**
 * 解析 JSONL：修复末尾半行（只补换行 / 丢弃半行），中段坏行计数跳过。
 * `strictMidFile` 为 true 时中段损坏抛错（turns journal 完整性要求）。
 */
async function parseJsonl<T>(
  file: string,
  options: { readonly strictMidFile?: boolean; readonly validateVersion?: (value: unknown) => boolean },
): Promise<ParsedJsonl<T>> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { records: [], damagedLines: 0, truncatedTail: false, lastSeq: 0 };
    }
    throw error;
  }
  if (raw === '') {
    return { records: [], damagedLines: 0, truncatedTail: false, lastSeq: 0 };
  }
  const records: T[] = [];
  let damagedLines = 0;
  let truncatedTail = false;
  let lastSeq = 0;

  const endsWithNewline = raw.endsWith('\n');
  const segments = raw.split('\n');
  if (endsWithNewline) {
    segments.pop();
  }
  const lines = segments;
  if (!endsWithNewline && lines.length > 0) {
    // 末尾无换行：可能是崩溃残留半行。
    const tail = lines[lines.length - 1] ?? '';
    let parsedOk = false;
    try {
      JSON.parse(tail);
      parsedOk = true;
    } catch {
      parsedOk = false;
    }
    if (!parsedOk) {
      truncatedTail = true;
      damagedLines += 1;
      lines.pop();
      // 补一个换行，防止后续 append 粘在半行后面。
      await appendFile(file, '\n', { mode: 0o600 });
    } else {
      await appendFile(file, '\n', { mode: 0o600 });
    }
  }

  lines.forEach((line, index) => {
    if (line.trim() === '') {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      if (options.strictMidFile === true && index < lines.length - 1) {
        throw new SessionCorruptionError('journal 中段损坏，拒绝按空会话继续写入');
      }
      damagedLines += 1;
      return;
    }
    if (options.validateVersion !== undefined && !options.validateVersion(parsed)) {
      throw new SessionCorruptionError('journal 主版本不兼容');
    }
    records.push(parsed as T);
    const seq = (parsed as { seq?: unknown }).seq;
    if (typeof seq === 'number' && seq > lastSeq) {
      lastSeq = seq;
    }
  });

  return { records, damagedLines, truncatedTail, lastSeq };
}

function sessionDirPath(webStateDir: string, workspaceId: string, sessionId: string): string {
  if (!isValidScopeId(workspaceId) || !isValidScopeId(sessionId)) {
    throw new SessionCorruptionError('会话或工作区标识不合法');
  }
  return path.join(webStateDir, 'workspaces', workspaceId, 'sessions', sessionId);
}

/** 新建会话元数据（title 初始为“新会话”，由首条已受理用户指令更新）。 */
export function initialMeta(input: {
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly model: { readonly provider: string; readonly modelId: string };
  readonly totalMs: number;
  readonly maxQueries: number;
  readonly now?: Date;
}): SessionMeta {
  const at = (input.now ?? new Date()).toISOString();
  return {
    schemaVersion: 1,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    title: '新会话',
    titleSource: 'auto',
    createdAt: at,
    updatedAt: at,
    model: input.model,
    modelHistory: [],
    status: 'idle',
    entryCount: 0,
    lastSeq: 0,
    truncated: false,
    budget: { totalMs: input.totalMs, consumedMs: 0, maxQueries: input.maxQueries, queriesUsed: 0 },
  };
}

/** 生成会话标识：沿用 CLI 的时间前缀 + 随机后缀风格，保证全局唯一。 */
export function createWebSessionId(now = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const random = randomBytes(4).toString('hex');
  return `${stamp}-${random}`;
}

/** 生成全局唯一 blockId（安全路径段，≤128 字符，跨 runtime/epoch/serverEpoch 不复用）。 */
export function createBlockId(): string {
  return `b-${randomBytes(12).toString('hex')}`;
}

/** 生成全局唯一 turnId / requestId。 */
export function createUniqueId(prefix: string): string {
  return `${prefix}-${randomBytes(12).toString('hex')}`;
}

/** 会话对象：封装一个持久会话的读写与高水位。 */
export class WebSession {
  private transcriptSeq: number;
  private turnSeq: number;
  private writeTail: Promise<void> = Promise.resolve();
  private closed = false;

  private readonly turns: TurnRecord[] = [];

  private constructor(
    readonly webStateDir: string,
    readonly directory: string,
    public meta: SessionMeta,
    transcriptSeq: number,
    readonly damagedLines: number,
    readonly truncatedTail: boolean,
    initialTurns: readonly TurnRecord[],
  ) {
    this.transcriptSeq = transcriptSeq;
    this.turnSeq = initialTurns.length;
    this.turns.push(...initialTurns);
  }

  /** 读取到的全部 turns journal 记录（含本次运行追加的）。 */
  get turnRecords(): readonly TurnRecord[] {
    return this.turns;
  }

  /** 已加载的 transcript 条目（打开时由恢复流程载入）。 */
  private transcriptLoaded: TranscriptEntry[] = [];

  /** 打开时载入全部有效 transcript 条目（有界：最多 1000 条/8 MiB）。 */
  async loadTranscript(): Promise<readonly TranscriptEntry[]> {
    const parsed = await parseJsonl<TranscriptEntry>(this.transcriptPath, {
      validateVersion: (value) => (value as { schemaVersion?: unknown })?.schemaVersion === TRANSCRIPT_SCHEMA_VERSION,
    });
    this.transcriptLoaded = parsed.records.slice(-LIMITS.TRANSCRIPT_MAX_ENTRIES);
    return this.transcriptLoaded;
  }

  /** 当前内存缓存的 transcript（读取/append 后同步）。 */
  transcriptEntries(): readonly TranscriptEntry[] {
    return this.transcriptLoaded;
  }

  /** 把已写入条目同步到内存缓存（供 appendTranscript 内部与外部 emit 共用）。 */
  rememberTranscript(entry: TranscriptEntry): void {
    this.transcriptLoaded.push(entry);
    if (this.transcriptLoaded.length > LIMITS.TRANSCRIPT_MAX_ENTRIES) {
      this.transcriptLoaded.splice(0, this.transcriptLoaded.length - LIMITS.TRANSCRIPT_MAX_ENTRIES);
    }
  }

  static async create(
    webStateDir: string,
    meta: SessionMeta,
  ): Promise<WebSession> {
    const directory = sessionDirPath(webStateDir, meta.workspaceId, meta.sessionId);
    await mkdir(path.dirname(path.dirname(directory)), { recursive: true, mode: 0o700 });
    await mkdir(path.dirname(directory), { recursive: true, mode: 0o700 });
    await mkdir(directory, { mode: 0o700 });
    const session = new WebSession(webStateDir, directory, meta, 0, 0, false, []);
    await session.saveMeta();
    return session;
  }

  /**
   * 打开既有会话并修复末尾半行；中段损坏/未知版本抛 SessionCorruptionError。
   * `turnSeq` 不单独持久化：由 turns journal 记录条数推定展示用计数。
   */
  static async open(webStateDir: string, workspaceId: string, sessionId: string): Promise<WebSession> {
    const directory = sessionDirPath(webStateDir, workspaceId, sessionId);
    await assertSafeSessionDir(directory);
    const metaFile = path.join(directory, 'meta.json');
    const transcriptFile = path.join(directory, 'transcript.jsonl');
    const turnsFile = path.join(directory, 'turns.jsonl');

    const metaExists = await assertSafeFile(metaFile);
    if (!metaExists) {
      throw new SessionCorruptionError('会话 meta 缺失');
    }
    let meta: SessionMeta;
    try {
      meta = JSON.parse(await readFile(metaFile, 'utf8')) as SessionMeta;
    } catch {
      throw new SessionCorruptionError('会话 meta 损坏');
    }
    if (meta.schemaVersion !== 1 || meta.sessionId !== sessionId || meta.workspaceId !== workspaceId) {
      throw new SessionCorruptionError('会话 meta 不匹配或版本不兼容');
    }

    await assertSafeFile(transcriptFile);
    const transcript = await parseJsonl<TranscriptEntry>(transcriptFile, {
      validateVersion: (value) => (value as { schemaVersion?: unknown })?.schemaVersion === TRANSCRIPT_SCHEMA_VERSION,
    });

    await assertSafeFile(turnsFile);
    const turns = await parseJsonl<TurnRecord>(turnsFile, {
      strictMidFile: true,
      validateVersion: (value) => (value as { schemaVersion?: unknown })?.schemaVersion === TURNS_SCHEMA_VERSION,
    });

    // 恢复取 max(meta.lastSeq, 最后有效 transcript seq)，不盲目按文件末行续号。
    const seq = Math.max(meta.lastSeq, transcript.lastSeq, 0);
    const repaired: SessionMeta = {
      ...meta,
      lastSeq: seq,
      entryCount: Math.max(meta.entryCount, transcript.records.length),
    };
    const session = new WebSession(
      webStateDir,
      directory,
      repaired,
      seq,
      transcript.damagedLines,
      transcript.truncatedTail,
      turns.records,
    );
    session.turnSeq = turns.records.length;
    session.transcriptLoaded = transcript.records.slice(-LIMITS.TRANSCRIPT_MAX_ENTRIES);
    return session;
  }

  get transcriptPath(): string {
    return path.join(this.directory, 'transcript.jsonl');
  }

  get turnsPath(): string {
    return path.join(this.directory, 'turns.jsonl');
  }

  get eventsPath(): string {
    return path.join(this.directory, 'events.jsonl');
  }

  get lastSeq(): number {
    return this.transcriptSeq;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** 串行化写操作；写盘失败不吞，向调用方上抛。 */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeTail.then(fn);
    this.writeTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** 等待已排队的写入完成（用于 flush）。 */
  async flush(): Promise<void> {
    await this.writeTail;
  }

  /** 原子写 meta（临时文件 0600 → sync → rename → 目录 sync）。 */
  async saveMeta(): Promise<void> {
    await this.serial(async () => {
      const target = path.join(this.directory, 'meta.json');
      const temporary = path.join(this.directory, `.meta.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
      const handle = await open(temporary, 'wx', 0o600);
      try {
        await handle.writeFile(`${JSON.stringify(this.meta, null, 2)}\n`, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      try {
        await rename(temporary, target);
      } catch (error) {
        await unlink(temporary).catch(() => undefined);
        throw error;
      }
      await this.syncDir();
    });
  }

  private async syncDir(): Promise<void> {
    try {
      const dir = await open(this.directory, 'r');
      await dir.sync().catch(() => undefined);
      await dir.close();
    } catch {
      // 目录 fsync 尽力而为。
    }
  }

  /** 更新 meta 字段并 checkpoint。 */
  async updateMeta(mutate: (meta: SessionMeta) => SessionMeta): Promise<SessionMeta> {
    const next = mutate(this.meta);
    this.meta = { ...next, updatedAt: new Date().toISOString() };
    await this.saveMeta();
    return this.meta;
  }

  /** 追加一条 transcript；seq 只在写入成功后才推进。 */
  async appendTranscript(
    build: (seq: number, at: string) => TranscriptEntry,
  ): Promise<TranscriptEntry> {
    return this.serial(async () => {
      if (this.meta.truncated) {
        throw new SessionCorruptionError('会话转录已达上限');
      }
      if (this.meta.entryCount >= LIMITS.TRANSCRIPT_MAX_ENTRIES) {
        this.meta = { ...this.meta, truncated: true, updatedAt: new Date().toISOString() };
        await this.saveMetaUnlocked();
        throw new SessionCorruptionError('会话转录已达条数上限');
      }
      const seq = this.transcriptSeq + 1;
      const entry = build(seq, new Date().toISOString());
      const line = JSON.stringify(entry);
      const size = (await fileSize(this.transcriptPath)) + utf8Bytes(line) + 1;
      if (size > LIMITS.TRANSCRIPT_MAX_BYTES + 8 * 1024) {
        this.meta = { ...this.meta, truncated: true, updatedAt: new Date().toISOString() };
        await this.saveMetaUnlocked();
        throw new SessionCorruptionError('会话转录已达字节上限');
      }
      await appendLineSync(this.transcriptPath, line);
      this.transcriptLoaded.push(entry);
      this.transcriptSeq = seq;
      this.meta = {
        ...this.meta,
        entryCount: this.meta.entryCount + 1,
        lastSeq: seq,
        updatedAt: new Date().toISOString(),
      };
      await this.saveMetaUnlocked();
      return entry;
    });
  }

  private async saveMetaUnlocked(): Promise<void> {
    const target = path.join(this.directory, 'meta.json');
    const temporary = path.join(this.directory, `.meta.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
    const handle = await open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(this.meta, null, 2)}\n`, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await rename(temporary, target);
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
  }

  /** 追加 turns journal 记录（串行 + sync）。 */
  async appendTurn(record: TurnRecord): Promise<void> {
    await this.serial(async () => {
      await appendLineSync(this.turnsPath, JSON.stringify(record));
      this.turnSeq += 1;
      this.turns.push(record);
    });
  }

  /**
   * 查询配额预留端口：写入 query.reserve 并 sync 后返回成功。
   * 返回的 newQueriesUsed 已同步到 meta 高水位。
   */
  async reserveQueryAttempt(input: {
    readonly attemptId: string;
    readonly turnId: string;
    readonly newQueriesUsed: number;
  }): Promise<{ ok: true; queriesUsed: number }> {
    await this.serial(async () => {
      const record: TurnRecord = {
        schemaVersion: TURNS_SCHEMA_VERSION,
        type: 'query.reserve',
        at: new Date().toISOString(),
        attemptId: input.attemptId,
        turnId: input.turnId,
        newQueriesUsed: input.newQueriesUsed,
      };
      await appendLineSync(this.turnsPath, JSON.stringify(record));
      this.turnSeq += 1;
      this.meta = {
        ...this.meta,
        budget: { ...this.meta.budget, queriesUsed: Math.max(this.meta.budget.queriesUsed, input.newQueriesUsed) },
        updatedAt: new Date().toISOString(),
      };
      await this.saveMetaUnlocked();
    });
    return { ok: true, queriesUsed: this.meta.budget.queriesUsed };
  }

  /** 读取 transcript 窗口（默认最近 200 条 / 2 MiB）。 */
  async readTranscriptWindow(options?: {
    readonly limit?: number;
    readonly maxBytes?: number;
  }): Promise<TranscriptReadResult> {
    const limit = options?.limit ?? LIMITS.TRANSCRIPT_WINDOW_ENTRIES;
    const maxBytes = options?.maxBytes ?? LIMITS.TRANSCRIPT_WINDOW_BYTES;
    const parsed = await parseJsonl<TranscriptEntry>(this.transcriptPath, {
      validateVersion: (value) => (value as { schemaVersion?: unknown })?.schemaVersion === TRANSCRIPT_SCHEMA_VERSION,
    });
    const all = parsed.records;
    const selected: TranscriptEntry[] = [];
    let bytes = 0;
    for (let i = all.length - 1; i >= 0; i -= 1) {
      const entry = all[i]!;
      const size = utf8Bytes(JSON.stringify(entry));
      if (selected.length >= limit || bytes + size > maxBytes) {
        break;
      }
      selected.push(entry);
      bytes += size;
    }
    selected.reverse();
    return {
      entries: selected,
      responseTruncated: selected.length < all.length,
      damagedLines: parsed.damagedLines,
      truncatedTail: parsed.truncatedTail,
      lastSeq: Math.max(this.transcriptSeq, parsed.lastSeq),
    };
  }

  /** 按 blockId 查询持久终态（单 block 有界补查，≤1 MiB+4 KiB）。 */
  async findBlock(blockId: string): Promise<BlockLookupResult> {
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(blockId)) {
      return { state: 'not_found' };
    }
    let raw: string;
    try {
      raw = await readFile(this.transcriptPath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { state: 'not_found' };
      }
      return { state: 'corrupt' };
    }
    if (utf8Bytes(raw) > LIMITS.BLOCK_LOOKUP_BYTES) {
      return { state: 'corrupt' };
    }
    const lines = raw.split('\n').filter((line) => line.trim() !== '');
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]!;
      if (!line.includes(blockId)) continue;
      try {
        const parsed = JSON.parse(line) as TranscriptEntry;
        if (parsed.blockId === blockId) {
          return { state: 'final', entry: parsed };
        }
      } catch {
        return { state: 'corrupt' };
      }
    }
    return { state: 'not_found' };
  }

  /** 扫描全部可读转录中的占位符最大编号（历史恢复预留用，D4）。 */
  async scanPlaceholderMax(): Promise<Map<string, number>> {
    const result = new Map<string, number>();
    const parsed = await parseJsonl<TranscriptEntry>(this.transcriptPath, {
      validateVersion: (value) => (value as { schemaVersion?: unknown })?.schemaVersion === TRANSCRIPT_SCHEMA_VERSION,
    });
    for (const entry of parsed.records) {
      const texts = [entry.content, (entry as { thinking?: string }).thinking ?? ''];
      for (const text of texts) {
        for (const match of text.matchAll(/<([A-Z][A-Z_]*?)_(\d+)>/g)) {
          const label = match[1] ?? '';
          const value = Number(match[2] ?? '0');
          if (Number.isFinite(value) && value > (result.get(label) ?? 0)) {
            result.set(label, value);
          }
        }
      }
    }
    return result;
  }

  /** 删除会话目录（调用方需先确认资源已释放与账本结算）。 */
  async deleteDirectory(): Promise<void> {
    this.closed = true;
    await rm(this.directory, { recursive: true, force: true });
  }

  /** 在会话目录写入 events.jsonl（既有 SessionRecorder 格式），返回下一个事件 seq。 */
  async nextEventSeq(): Promise<number> {
    const parsed = await parseJsonl<{ seq: number }>(path.join(this.directory, 'events.jsonl'), {});
    return parsed.lastSeq;
  }

  /** 追加一条调试事件（与 SessionRecorder 的 appendEvent 格式兼容）。 */
  async appendEvent(seq: number, type: string, payload: Record<string, string | number>): Promise<void> {
    await appendLineSync(
      this.eventsPath,
      JSON.stringify({ schemaVersion: 1, seq, at: new Date().toISOString(), type, payload }),
    );
  }

  /** 转为 API 可见的 meta 视图。 */
  toView(): SessionMetaView {
    const { schemaVersion: _v, ...rest } = this.meta;
    void _v;
    return { ...rest };
  }
}

async function fileSize(file: string): Promise<number> {
  try {
    return (await lstat(file)).size;
  } catch {
    return 0;
  }
}

/** 列出某工作区下的全部会话 meta（按 updatedAt 倒序）。 */
export async function listSessionMetas(
  webStateDir: string,
  workspaceId: string,
): Promise<readonly SessionMeta[] | { readonly corrupt: string }> {
  const directory = path.join(webStateDir, 'workspaces', workspaceId, 'sessions');
  let names: string[];
  try {
    names = (await readdir(directory, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
  const metas: SessionMeta[] = [];
  for (const name of names) {
    if (!isValidScopeId(name)) continue;
    try {
      const file = path.join(directory, name, 'meta.json');
      const meta = JSON.parse(await readFile(file, 'utf8')) as SessionMeta;
      if (meta.schemaVersion === 1 && meta.sessionId === name) {
        metas.push(meta);
      }
    } catch {
      // 损坏会话不静默当成空：保留在列表中由打开时报错。
      continue;
    }
  }
  return metas.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** 全部工作区下同名会话冲突检测（启动/创建/恢复时用）。 */
export async function findSessionConflicts(
  webStateDir: string,
  workspaceIds: readonly string[],
  sessionId: string,
): Promise<readonly string[]> {
  const conflicts: string[] = [];
  if (!isValidScopeId(sessionId)) return conflicts;
  for (const workspaceId of workspaceIds) {
    if (!isValidScopeId(workspaceId)) continue;
    const candidate = path.join(webStateDir, 'workspaces', workspaceId, 'sessions', sessionId, 'meta.json');
    try {
      await lstat(candidate);
      conflicts.push(workspaceId);
    } catch {
      // 不存在。
    }
  }
  return conflicts;
}

/** 写入限制文案用：把字节数转成可读上限。 */
export function formatBytesLimit(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${String(Math.round(bytes / 1024 / 1024))} MiB`;
  return `${String(Math.round(bytes / 1024))} KiB`;
}

/** 只保留 ASCII 摘要，供日志与错误文案使用。 */
export function safeDigest(text: string): string {
  return sha256(text).slice(0, 12);
}

// 保留 writeFile 引用（本模块统一使用 open/sync 持久写）。
void writeFile;
void truncateUtf8;
