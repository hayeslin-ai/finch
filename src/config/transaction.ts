/**
 * 配置读写事务协调器。
 *
 * WHY 单独一层（D8 / H12）：
 * `.env` 与 `models.json` 是两份文件，读取方（loadConfig / compose / doctor / Web）如果各读各的，
 * 一次保存就可能被另一个进程读成「新 .env + 旧 models.json」的混合版本。
 * 这里提供：
 * - 跨进程共同读写锁 `config.lock`；
 * - 同一事务版本下的不可变 ConfigSnapshot（opaque revision = 两文件指纹哈希）；
 * - 带 journal 与受控暂存目录的两文件提交/回滚状态机；
 * - 崩溃后恢复：只在指纹证据充分时补齐提交或回滚，出现第三方修改则阻断并要求人工处理。
 *
 * 支持边界（已与用户确认）：并发保证只覆盖参与共同锁的同版本 Finch 进程；
 * 指纹只能检测检查时已经发生的修改，不能原子阻止非参与者在检查后、rename 前写入。
 * 任意绕过协议的同用户外部编辑不属于受支持并发，升级/保存前必须停止外部写入者。
 *
 * 暂存文件包含 old/new 明文的短期副本（含 .env 敏感值），只位于 0700 私有配置目录、
 * 0600 权限，提交或回滚完成后立即清理；journal 本身只记录指纹与文件名，不含任何内容。
 */
import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, open, readFile, readdir, rename, rm, unlink } from 'node:fs/promises';
import path from 'node:path';

import { parseDotenv, type DotenvError } from './dotenv.js';
import { parseLimits, type LimitIssue, type Limits } from './limits.js';
import { inspectPath, type AppPaths, type PathCheck } from './paths.js';

/** 两份文件的内容指纹；null 表示文件不存在（absent，不等于空文件）。 */
export interface FileFingerprints {
  readonly env: string | null;
  readonly models: string | null;
}

/** 同一事务版本的配置快照。含敏感原文，只允许在受信主进程内使用。 */
export interface ConfigSnapshot {
  readonly schemaVersion: 1;
  /** opaque revision：由两文件指纹派生的版本标识，用于 Web 保存时的乐观并发校验。 */
  readonly revision: string;
  readonly fingerprints: FileFingerprints;
  readonly envText: string;
  readonly modelsText: string;
  readonly values: ReadonlyMap<string, string>;
  readonly envErrors: readonly DotenvError[];
  readonly modelsError?: string;
  readonly modelsDocument: Record<string, unknown>;
  readonly limits: Limits;
  readonly limitIssues: readonly LimitIssue[];
  readonly candidates: readonly { readonly provider: string; readonly modelId: string }[];
  readonly pathChecks: readonly PathCheck[];
  readonly configDirExists: boolean;
  /** 存在不安全路径（过宽权限/符号链接/非当前用户）时的原因列表；不安全文件不会被读取。 */
  readonly unsafeReasons: readonly string[];
}

export class ConfigConflictError extends Error {
  constructor() {
    super('配置在读取后被其他进程修改，请刷新后重试');
    this.name = 'ConfigConflictError';
  }
}

export class ConfigRecoveryRequiredError extends Error {
  constructor(message = '配置事务恢复需要人工处理：存在与本事务不匹配的文件或暂存指纹') {
    super(message);
    this.name = 'ConfigRecoveryRequiredError';
  }
}

export class ConfigPartialWriteError extends Error {
  constructor(message = '配置写入在提交中途失败，后续操作必须先恢复事务') {
    super(message);
    this.name = 'ConfigPartialWriteError';
  }
}

export class ConfigSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigSecurityError';
  }
}

export class ConfigLockTimeoutError extends Error {
  constructor() {
    super('等待配置锁超时：另一个 Finch 进程正在读写配置');
    this.name = 'ConfigLockTimeoutError';
  }
}

/** 公开的 journal 结构；不含任何配置值。 */
export type ConfigJournalPhase =
  | 'prepared'
  | 'env_committed'
  | 'files_committed'
  | 'committed'
  | 'rolled_back'
  | 'pending_cleanup';

export interface ConfigJournal {
  readonly schemaVersion: 1;
  readonly txId: string;
  readonly phase: ConfigJournalPhase;
  readonly oldFp: FileFingerprints;
  readonly newFp: FileFingerprints;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly requestId?: string;
}

export interface RecoveryResult {
  readonly status: 'clean' | 'committed' | 'rolled_back';
  readonly txId?: string;
  readonly journal?: ConfigJournal;
}

const LOCK_FILE_NAME = 'config.lock';
const JOURNAL_FILE_NAME = 'web-config.journal';
const JOURNAL_SCHEMA_VERSION = 1;
const TX_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const LOCK_TIMEOUT_MS = 5_000;
const LOCK_POLL_MS = 15;

function sha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

/** 由两文件指纹计算快照 revision。 */
export function revisionOf(fingerprints: FileFingerprints): string {
  return sha256(`${fingerprints.env ?? 'absent'}|${fingerprints.models ?? 'absent'}`);
}

/** 暂存目录只允许位于配置目录内的固定 basename，绝不接受 journal 自带的任意路径。 */
export function stagingDirectory(configDir: string, txId: string): string {
  if (!TX_ID_PATTERN.test(txId)) {
    throw new ConfigRecoveryRequiredError('事务标识不合法');
  }
  return path.join(configDir, `.web-config-${txId}`);
}

/** 目录 fsync：失败通常表示文件系统不支持（EINVAL/ENOTSUP），不视为致命错误。 */
async function fsyncDirectory(directory: string): Promise<void> {
  let handle;
  try {
    handle = await open(directory, 'r');
    await handle.sync();
  } catch {
    // 部分文件系统不支持目录 fsync；尽力而为。
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** 持久写文件：临时文件 0600 → write → sync → rename → sync 父目录。 */
export async function writeFileDurable(target: string, content: string, mode = 0o600): Promise<void> {
  const directory = path.dirname(target);
  const temporary = path.join(
    directory,
    `.${path.basename(target)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  );
  let handle;
  try {
    handle = await open(temporary, 'wx', mode);
    await handle.writeFile(content, 'utf8');
    await handle.sync();
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
  await handle.close();
  try {
    await rename(temporary, target);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
  await fsyncDirectory(directory);
}

/** 持久追加一行（JSONL）；每行独立 write + sync，失败不复用序号。 */
export async function appendLineDurable(target: string, line: string): Promise<void> {
  const handle = await open(target, 'a', 0o600);
  try {
    await handle.write(`${line}\n`, null, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** 读取文件指纹；不存在或不是普通文件（含符号链接）均视为 null/不可用。 */
async function readFingerprintSafe(target: string): Promise<{ exists: boolean; fingerprint: string | null; unsafe: boolean }> {
  try {
    const info = await lstat(target);
    if (info.isSymbolicLink() || !info.isFile()) {
      return { exists: true, fingerprint: null, unsafe: true };
    }
    const content = await readFile(target, 'utf8');
    return { exists: true, fingerprint: sha256(content), unsafe: false };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { exists: false, fingerprint: null, unsafe: false };
    }
    return { exists: true, fingerprint: null, unsafe: true };
  }
}

interface LockInfo {
  readonly pid: number;
  readonly token: string;
  readonly createdAt: string;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * 尝试获取共同配置锁；失败返回 false，由调用方决定等待还是跳过。
 *
 * 未写完/无法解析的锁文件按「不可用」处理：不抢占可能存活的持有者。
 */
async function tryAcquireLock(lockPath: string): Promise<{ release: () => Promise<void> } | undefined> {
  const token = randomBytes(12).toString('hex');
  const payload: LockInfo = { pid: process.pid, token, createdAt: new Date().toISOString() };
  try {
    const handle = await open(lockPath, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(payload), 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    return {
      release: async () => {
        try {
          const text = await readFile(lockPath, 'utf8');
          const parsed = JSON.parse(text) as Partial<LockInfo>;
          if (parsed.token === token) {
            await unlink(lockPath);
          }
        } catch {
          // 锁文件已被清理或损坏：释放是尽力操作。
        }
      },
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw error;
    }
    // 已有锁：检查持有进程是否已退出；只有确认死亡才清理 stale 锁。
    try {
      const raw = await readFile(lockPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<LockInfo>;
      if (typeof parsed.pid === 'number' && !isProcessAlive(parsed.pid)) {
        await unlink(lockPath).catch(() => undefined);
        return tryAcquireLock(lockPath);
      }
    } catch {
      // 锁文件未写完或损坏：按不可用处理，不抢占。
    }
    return undefined;
  }
}

/** 在共同配置锁内执行回调；超时抛出 ConfigLockTimeoutError。 */
export async function withConfigLock<T>(
  paths: AppPaths,
  fn: () => Promise<T>,
  options?: { readonly timeoutMs?: number },
): Promise<T> {
  const lockPath = path.join(paths.configDir, LOCK_FILE_NAME);
  const deadline = Date.now() + (options?.timeoutMs ?? LOCK_TIMEOUT_MS);
  for (;;) {
    const lock = await tryAcquireLock(lockPath);
    if (lock !== undefined) {
      try {
        return await fn();
      } finally {
        await lock.release();
      }
    }
    if (Date.now() >= deadline) {
      throw new ConfigLockTimeoutError();
    }
    await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
  }
}

async function readJournalUnlocked(paths: AppPaths): Promise<ConfigJournal | undefined> {
  const journalPath = path.join(paths.configDir, JOURNAL_FILE_NAME);
  let raw: string;
  try {
    raw = await readFile(journalPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw new ConfigRecoveryRequiredError('配置事务日志不可读');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ConfigRecoveryRequiredError('配置事务日志损坏，无法自动恢复');
  }
  const journal = parsed as Partial<ConfigJournal>;
  if (
    journal.schemaVersion !== JOURNAL_SCHEMA_VERSION ||
    typeof journal.txId !== 'string' ||
    !TX_ID_PATTERN.test(journal.txId) ||
    typeof journal.phase !== 'string' ||
    journal.oldFp === undefined ||
    journal.newFp === undefined
  ) {
    throw new ConfigRecoveryRequiredError('配置事务日志字段不完整或版本不兼容');
  }
  return journal as ConfigJournal;
}

async function writeJournalUnlocked(paths: AppPaths, journal: ConfigJournal): Promise<void> {
  const journalPath = path.join(paths.configDir, JOURNAL_FILE_NAME);
  await writeFileDurable(journalPath, `${JSON.stringify(journal)}\n`, 0o600);
}

async function cleanupTransactionUnlocked(paths: AppPaths, journal: ConfigJournal): Promise<void> {
  const journalPath = path.join(paths.configDir, JOURNAL_FILE_NAME);
  let cleanupFailed = false;
  try {
    await rm(stagingDirectory(paths.configDir, journal.txId), { recursive: true, force: true });
  } catch {
    cleanupFailed = true;
  }
  if (cleanupFailed) {
    // 清理失败：记录 pending_cleanup，下次锁内继续清理（文件已提交或已回滚，不影响一致性）。
    try {
      await writeJournalUnlocked(paths, { ...journal, phase: 'pending_cleanup', updatedAt: new Date().toISOString() });
    } catch {
      // 尽力记录；即使失败，下一次仍会读到原 journal 并重试清理。
    }
    return;
  }
  await unlink(journalPath).catch(() => undefined);
  await fsyncDirectory(paths.configDir);
}

async function readStagedContent(directory: string, name: string): Promise<string> {
  const file = path.join(directory, name);
  const info = await lstat(file);
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new ConfigRecoveryRequiredError('暂存文件类型不安全');
  }
  return readFile(file, 'utf8');
}

/**
 * 恢复未决配置事务；调用方必须已持有 config.lock。
 *
 * 规则：
 * - committed：只清理，不回滚；
 * - prepared/env_committed/files_committed：两文件均为 new 指纹 → 补齐为 committed；
 *   均为 old 或 new（无第三方修改）→ 用暂存 old 回滚到原状态；存在其他指纹 → 阻断。
 */
export async function recoverConfigTransactionUnlocked(paths: AppPaths): Promise<RecoveryResult> {
  const journal = await readJournalUnlocked(paths);
  if (journal === undefined) {
    return { status: 'clean' };
  }

  if (journal.phase === 'committed' || journal.phase === 'pending_cleanup') {
    if (journal.phase === 'pending_cleanup') {
      await cleanupTransactionUnlocked(paths, { ...journal, phase: 'pending_cleanup' });
    } else {
      await cleanupTransactionUnlocked(paths, journal);
    }
    return { status: 'committed', txId: journal.txId, journal: { ...journal, phase: 'committed' } };
  }
  if (journal.phase === 'rolled_back') {
    await cleanupTransactionUnlocked(paths, journal);
    return { status: 'rolled_back', txId: journal.txId, journal };
  }

  const env = await readFingerprintSafe(paths.envFile);
  const models = await readFingerprintSafe(paths.modelsFile);
  if (env.unsafe || models.unsafe) {
    throw new ConfigRecoveryRequiredError('配置事务恢复检测到不安全或不可读的目标文件');
  }
  const envClass =
    env.fingerprint === journal.newFp.env ? 'new' : env.fingerprint === journal.oldFp.env ? 'old' : 'other';
  const modelsClass =
    models.fingerprint === journal.newFp.models ? 'new' : models.fingerprint === journal.oldFp.models ? 'old' : 'other';

  // committed 之前的任何阶段（prepared / env_committed / files_committed）都默认回滚到两份 old：
  // 只有 committed journal 才代表提交完成。两份文件均处于 old 或 new 指纹属可恢复状态；
  // 出现其他指纹说明有第三方修改，必须阻断，不能覆盖人工改动。
  if (envClass === 'other' || modelsClass === 'other') {
    throw new ConfigRecoveryRequiredError();
  }

  const directory = stagingDirectory(paths.configDir, journal.txId);
  // 回滚：仅恢复当前处于 new 指纹的文件；old 为 absent 且当前是 new 时删除该文件。
  const targets: Array<{
    readonly file: string;
    readonly stagedOld: string;
    readonly current: 'old' | 'new';
    readonly oldFp: string | null;
  }> = [
    { file: paths.envFile, stagedOld: 'env.old', current: envClass, oldFp: journal.oldFp.env },
    { file: paths.modelsFile, stagedOld: 'models.old', current: modelsClass, oldFp: journal.oldFp.models },
  ];

  for (const target of targets) {
    if (target.current !== 'new') {
      continue;
    }
    if (target.oldFp === null) {
      await unlink(target.file).catch(() => undefined);
    } else {
      let oldContent: string;
      try {
        oldContent = await readStagedContent(directory, target.stagedOld);
      } catch {
        throw new ConfigRecoveryRequiredError('缺少或损坏的回滚暂存文件');
      }
      if (sha256(oldContent) !== target.oldFp) {
        throw new ConfigRecoveryRequiredError('回滚暂存内容指纹不匹配');
      }
      await writeFileDurable(target.file, oldContent, 0o600);
    }
  }

  const afterEnv = await readFingerprintSafe(paths.envFile);
  const afterModels = await readFingerprintSafe(paths.modelsFile);
  if (afterEnv.fingerprint !== journal.oldFp.env || afterModels.fingerprint !== journal.oldFp.models) {
    throw new ConfigRecoveryRequiredError('回滚后回读指纹与旧版本不一致');
  }

  const rolledBack: ConfigJournal = { ...journal, phase: 'rolled_back', updatedAt: new Date().toISOString() };
  await writeJournalUnlocked(paths, rolledBack);
  await cleanupTransactionUnlocked(paths, rolledBack);
  return { status: 'rolled_back', txId: journal.txId, journal: rolledBack };
}

/** 仅允许在已持有锁时调用的快照读取。 */
export async function readConfigSnapshotUnlocked(paths: AppPaths): Promise<ConfigSnapshot> {
  const pathChecks: PathCheck[] = [
    inspectPath(paths.configDir, 'directory'),
    inspectPath(paths.envFile, 'file'),
    inspectPath(paths.modelsFile, 'file'),
  ];
  const [dirCheck, envCheck, modelsCheck] = pathChecks;
  const unsafeReasons: string[] = [];
  for (const check of [dirCheck, envCheck, modelsCheck]) {
    if (check !== undefined && check.exists && check.unsafe) {
      unsafeReasons.push(`${check.path}：${check.reason ?? '路径不安全'}`);
    }
  }

  let envText = '';
  let envFp: string | null = null;
  let envErrors: readonly DotenvError[] = [];
  let values = new Map<string, string>();
  if (envCheck?.exists && !envCheck.unsafe) {
    envText = await readFile(paths.envFile, 'utf8');
    envFp = sha256(envText);
    const parsed = parseDotenv(envText);
    envErrors = parsed.errors;
    values = new Map(parsed.values);
  }

  let modelsText = '';
  let modelsFp: string | null = null;
  let modelsError: string | undefined;
  let modelsDocument: Record<string, unknown> = { providers: {} };
  if (modelsCheck?.exists && !modelsCheck.unsafe) {
    modelsText = await readFile(paths.modelsFile, 'utf8');
    modelsFp = sha256(modelsText);
    try {
      const parsed: unknown = modelsText.trim() === '' ? { providers: {} } : JSON.parse(modelsText);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        modelsError = 'models.json 顶层必须是对象';
      } else {
        modelsDocument = parsed as Record<string, unknown>;
      }
    } catch {
      modelsError = 'models.json 不是合法的 JSON';
    }
  }

  const fingerprints: FileFingerprints = { env: envFp, models: modelsFp };
  const { limits, issues: limitIssues } = parseLimits(values);

  const candidates: Array<{ provider: string; modelId: string }> = [];
  const providers = modelsDocument['providers'];
  if (typeof providers === 'object' && providers !== null && !Array.isArray(providers)) {
    for (const [provider, rawConfig] of Object.entries(providers as Record<string, unknown>)) {
      if (typeof rawConfig !== 'object' || rawConfig === null) {
        continue;
      }
      const models = (rawConfig as { models?: unknown }).models;
      if (!Array.isArray(models)) {
        continue;
      }
      for (const model of models) {
        const id = (model as { id?: unknown } | null)?.id;
        if (typeof id === 'string' && id !== '') {
          candidates.push({ provider, modelId: id });
        }
      }
    }
  }

  return {
    schemaVersion: 1,
    revision: revisionOf(fingerprints),
    fingerprints,
    envText,
    modelsText,
    values,
    envErrors,
    ...(modelsError === undefined ? {} : { modelsError }),
    modelsDocument,
    limits,
    limitIssues,
    candidates,
    pathChecks,
    configDirExists: dirCheck?.exists === true && !dirCheck.unsafe,
    unsafeReasons,
  };
}

/**
 * 读取同一事务版本的配置快照。
 *
 * 配置目录存在且安全时在共同锁内恢复未决 journal 并读取；
 * 目录不存在或不安全时做只读降级（不创建目录、不抢锁），由调用方按 issues 报告。
 */
export async function readConfigSnapshot(paths: AppPaths): Promise<ConfigSnapshot> {
  const dirCheck = inspectPath(paths.configDir, 'directory');
  if (!dirCheck.exists || dirCheck.unsafe) {
    return readConfigSnapshotUnlocked(paths);
  }
  return withConfigLock(paths, async () => {
    await recoverConfigTransactionUnlocked(paths);
    return readConfigSnapshotUnlocked(paths);
  });
}

export interface CommitConfigOptions {
  /** 读取快照时得到的 opaque revision；不一致说明配置被并发修改。 */
  readonly expectedRevision: string;
  /** 基于当前快照生成新文本；只会在已通过 revision 校验后调用。 */
  readonly build: (snapshot: ConfigSnapshot) => { readonly envText: string; readonly modelsText: string };
  /** 由请求账本传入的事务标识；省略时随机生成。 */
  readonly txId?: string;
  readonly requestId?: string;
  /** 故障注入断点（仅测试使用）：到达指定阶段后模拟进程崩溃。 */
  readonly crashAt?: ConfigCrashPoint;
}

export interface CommitConfigResult {
  readonly snapshot: ConfigSnapshot;
  readonly txId: string;
  readonly changed: boolean;
  readonly envChanged: boolean;
  readonly modelsChanged: boolean;
}

function parseModelsStrict(text: string): Record<string, unknown> {
  const parsed: unknown = text.trim() === '' ? {} : JSON.parse(text);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('models.json 顶层必须是对象');
  }
  return parsed as Record<string, unknown>;
}

/**
 * 两文件事务提交；调用方不需要自己加锁。
 *
 * 状态机（写锁内，步骤见 D8）：
 *   prepared → rename .env → env_committed → rename models.json → files_committed
 *   → 回读校验 → committed → 清理暂存与 journal
 * 任意 rename 之前的失败（冲突、校验）不留下任何痕迹；进入 prepared 之后的失败保留 journal 供恢复。
 */
export async function commitConfigUpdate(
  paths: AppPaths,
  options: CommitConfigOptions,
): Promise<CommitConfigResult> {
  const dirCheck = inspectPath(paths.configDir, 'directory');
  if (!dirCheck.exists) {
    throw new ConfigSecurityError('配置目录不存在，请先运行 finch init');
  }
  if (dirCheck.unsafe) {
    throw new ConfigSecurityError(dirCheck.reason ?? '配置目录不安全');
  }

  return withConfigLock(paths, async () => {
    // 先恢复上一个未决事务（若恢复失败则阻断本次写入）。
    await recoverConfigTransactionUnlocked(paths);
    const snapshot = await readConfigSnapshotUnlocked(paths);
    if (snapshot.unsafeReasons.length > 0) {
      throw new ConfigSecurityError(snapshot.unsafeReasons[0] ?? '配置文件不安全');
    }
    if (snapshot.revision !== options.expectedRevision) {
      throw new ConfigConflictError();
    }

    const built = options.build(snapshot);
    // 先校验 `.env` 与 `models.json` 新内容，解析不过绝不进入写阶段。
    const parsedEnv = parseDotenv(built.envText);
    if (parsedEnv.errors.length > 0) {
      const first = parsedEnv.errors[0]!;
      throw new Error(`.env 第 ${String(first.line)} 行：${first.reason}`);
    }
    try {
      parseModelsStrict(built.modelsText);
    } catch (error) {
      throw new Error(error instanceof Error ? error.message : 'models.json 新内容不合法');
    }

    const newFp: FileFingerprints = {
      env: sha256(built.envText),
      models: sha256(built.modelsText),
    };
    const oldFp = snapshot.fingerprints;
    const envChanged = newFp.env !== oldFp.env;
    const modelsChanged = newFp.models !== oldFp.models;
    if (!envChanged && !modelsChanged) {
      return {
        snapshot,
        txId: options.txId ?? randomBytes(8).toString('hex'),
        changed: false,
        envChanged: false,
        modelsChanged: false,
      };
    }

    const txId = options.txId ?? randomBytes(8).toString('hex');
    if (!TX_ID_PATTERN.test(txId)) {
      throw new Error('事务标识不合法');
    }
    const directory = stagingDirectory(paths.configDir, txId);

    // 1. 受控暂存：old 副本（用于回滚）、new 暂存（用于 rename），全部 0600 + sync。
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const writeStaged = async (name: string, content: string): Promise<void> => {
      const handle = await open(path.join(directory, name), 'wx', 0o600);
      try {
        await handle.writeFile(content, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
    };
    if (oldFp.env !== null) {
      await writeStaged('env.old', snapshot.envText);
    }
    if (oldFp.models !== null) {
      await writeStaged('models.old', snapshot.modelsText);
    }
    await writeStaged('env.new', built.envText);
    await writeStaged('models.new', built.modelsText);
    await fsyncDirectory(directory);

    const now = new Date().toISOString();
    const journal: ConfigJournal = {
      schemaVersion: JOURNAL_SCHEMA_VERSION,
      txId,
      phase: 'prepared',
      oldFp,
      newFp,
      createdAt: now,
      updatedAt: now,
      ...(options.requestId === undefined ? {} : { requestId: options.requestId }),
    };

    // 2. prepared journal 落盘后才开始 rename。
    await writeJournalUnlocked(paths, journal);
    hitCrashPoint(options.crashAt, 'after-prepared');

    try {
      // 3. rename .env → 更新 env_committed。
      await rename(path.join(directory, 'env.new'), paths.envFile);
      await fsyncDirectory(paths.configDir);
      hitCrashPoint(options.crashAt, 'after-env-rename');
      await writeJournalUnlocked(paths, { ...journal, phase: 'env_committed', updatedAt: new Date().toISOString() });
      hitCrashPoint(options.crashAt, 'after-env-journal');

      // 4. rename models.json → 更新 files_committed。
      await rename(path.join(directory, 'models.new'), paths.modelsFile);
      await fsyncDirectory(paths.configDir);
      hitCrashPoint(options.crashAt, 'after-models-rename');
      await writeJournalUnlocked(paths, { ...journal, phase: 'files_committed', updatedAt: new Date().toISOString() });
      hitCrashPoint(options.crashAt, 'after-files-journal');

      // 5. 回读两文件校验指纹、解析与组合一致性。
      const readBackEnv = await readFingerprintSafe(paths.envFile);
      const readBackModels = await readFingerprintSafe(paths.modelsFile);
      if (readBackEnv.fingerprint !== newFp.env || readBackModels.fingerprint !== newFp.models) {
        throw new Error('配置回读指纹与预期不一致');
      }
      const after = await readConfigSnapshotUnlocked(paths);
      if (after.envErrors.length > 0) {
        throw new Error('配置回读解析失败');
      }
      if (after.modelsError !== undefined) {
        throw new Error('models.json 回读解析失败');
      }

      // 6. committed journal 落盘 → 清理。到此文件层面已提交；调用方据此落请求 ack。
      const committed: ConfigJournal = { ...journal, phase: 'committed', updatedAt: new Date().toISOString() };
      await writeJournalUnlocked(paths, committed);
      hitCrashPoint(options.crashAt, 'after-committed-journal');
      await cleanupTransactionUnlocked(paths, committed);

      return {
        snapshot: after,
        txId,
        changed: true,
        envChanged,
        modelsChanged,
      };
    } catch (error) {
      if (error instanceof Error && error.name === 'SimulatedCrash') {
        // 测试断点：模拟进程被杀，保留 journal 与暂存供下一次恢复验证。
        throw error;
      }
      // 已进入提交阶段：保留 journal 与暂存，由下一次锁内恢复按指纹回滚或补齐。
      throw new ConfigPartialWriteError(
        error instanceof Error ? `配置提交中断：${error.message}` : '配置提交中断',
      );
    }
  });
}

/** 列出配置目录中可能残留的暂存目录（仅用于诊断；不在正常路径上）。 */
export async function listStagingDirectories(paths: AppPaths): Promise<readonly string[]> {
  try {
    const entries = await readdir(paths.configDir, { withFileTypes: true });
    return entries.filter((entry) => entry.name.startsWith('.web-config-')).map((entry) => entry.name);
  } catch {
    return [];
  }
}

/** 配置提交阶段断点（仅测试崩溃恢复使用）。 */
export type ConfigCrashPoint =
  | 'after-prepared'
  | 'after-env-rename'
  | 'after-env-journal'
  | 'after-models-rename'
  | 'after-files-journal'
  | 'after-committed-journal';

/** 到达指定断点时抛出模拟崩溃错误，越过提交阶段的 catch。 */
function hitCrashPoint(crashAt: ConfigCrashPoint | undefined, point: ConfigCrashPoint): void {
  if (crashAt !== point) {
    return;
  }
  const crash = new Error(`simulated crash at ${point}`);
  crash.name = 'SimulatedCrash';
  throw crash;
}
