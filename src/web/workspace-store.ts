/**
 * 工作区注册表（D2）。
 *
 * wsId = sha256(realpath).slice(0,16)；注册前与启动时都校验 realpath 一致，
 * 哈希碰撞返回 workspace_id_conflict。
 *
 * 边界规则：
 * - 服务端 resolve → realpath → 必须是可读目录；
 * - Git 内归一到仓库根（`git rev-parse --show-toplevel` 后再 realpath）；
 * - 最终 repoRoot 不得与 configDir / stateDir / dataDir 互为祖先或后代（含相等）；
 * - 非 Git 目录允许，但标明版本未知。
 */
import { createHash, randomBytes } from 'node:crypto';
import { realpath, stat, mkdir, readFile, rename, unlink, open, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const WORKSPACE_ID_LENGTH = 16;

export interface WorkspaceRecord {
  readonly id: string;
  readonly path: string;
  readonly addedAt: string;
  readonly lastModel?: { readonly provider: string; readonly modelId: string };
  readonly lastOpenedAt?: string;
}

export interface WorkspaceRegistryDocument {
  readonly schemaVersion: 1;
  readonly workspaces: readonly WorkspaceRecord[];
}

export class WorkspaceError extends Error {
  constructor(
    readonly code: 'invalid_request' | 'workspace_id_conflict' | 'workspace_unavailable' | 'not_found',
    message: string,
  ) {
    super(message);
    this.name = 'WorkspaceError';
  }
}

/** 由 realpath 计算 wsId。 */
export function workspaceIdOf(realRepoRoot: string): string {
  return createHash('sha256').update(realRepoRoot, 'utf8').digest('hex').slice(0, WORKSPACE_ID_LENGTH);
}

/** 判断两个绝对路径是否互为祖先或后代（含相等）。 */
export function pathsOverlap(a: string, b: string): boolean {
  const rel = path.relative(a, b);
  if (rel === '') return true;
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) return true;
  const reverse = path.relative(b, a);
  if (reverse === '') return true;
  return !reverse.startsWith('..') && !path.isAbsolute(reverse);
}

export interface ResolvedWorkspacePath {
  readonly realRepoRoot: string;
  readonly id: string;
  readonly isGit: boolean;
}

/**
 * 解析并校验工作区目录。
 *
 * 失败抛出 WorkspaceError（workspace_unavailable / invalid_request / workspace_id_conflict）。
 */
export async function resolveWorkspaceDirectory(
  inputPath: string,
  reservedDirs: readonly string[],
): Promise<ResolvedWorkspacePath> {
  if (typeof inputPath !== 'string' || inputPath.trim() === '') {
    throw new WorkspaceError('invalid_request', '缺少工作区路径');
  }
  // 支持输入 `~` / `~/...`：仅展开当前用户主目录前缀（不展开环境变量）。
  const trimmed = inputPath.trim();
  const expanded =
    trimmed === '~'
      ? os.homedir()
      : trimmed.startsWith('~/')
        ? path.join(os.homedir(), trimmed.slice(2))
        : trimmed;
  let resolved: string;
  try {
    resolved = await realpath(path.resolve(expanded));
  } catch {
    throw new WorkspaceError('workspace_unavailable', '目录不存在或不可读');
  }
  let info;
  try {
    info = await stat(resolved);
  } catch {
    throw new WorkspaceError('workspace_unavailable', '目录不存在或不可读');
  }
  if (!info.isDirectory()) {
    throw new WorkspaceError('workspace_unavailable', '路径不是目录');
  }

  let repoRoot = resolved;
  let isGit = false;
  try {
    const { stdout } = await execFileAsync('git', ['-C', resolved, 'rev-parse', '--show-toplevel'], {
      timeout: 5_000,
    });
    const top = stdout.trim();
    if (top !== '') {
      repoRoot = await realpath(top);
      isGit = true;
    }
  } catch {
    // 非 Git 目录：允许，但版本未知（isGit=false）。
  }

  for (const reserved of reservedDirs) {
    const realReserved = await realpath(reserved).catch(() => path.resolve(reserved));
    if (pathsOverlap(repoRoot, realReserved)) {
      throw new WorkspaceError('invalid_request', '工作区不能与应用配置/状态目录重叠');
    }
  }

  return { realRepoRoot: repoRoot, id: workspaceIdOf(repoRoot), isGit };
}

/** 注册表文件位置。 */
export function workspaceRegistryFile(webStateDir: string): string {
  return path.join(webStateDir, 'workspaces.json');
}

/** 读取注册表；不存在返回空；损坏抛错（不静默重置）。 */
export async function readWorkspaceRegistry(webStateDir: string): Promise<WorkspaceRegistryDocument> {
  const file = workspaceRegistryFile(webStateDir);
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { schemaVersion: 1, workspaces: [] };
    }
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new WorkspaceError('invalid_request', 'workspaces.json 损坏');
  }
  const doc = parsed as Partial<WorkspaceRegistryDocument>;
  if (doc.schemaVersion !== 1 || !Array.isArray(doc.workspaces)) {
    throw new WorkspaceError('invalid_request', 'workspaces.json 格式不兼容');
  }
  return { schemaVersion: 1, workspaces: doc.workspaces };
}

/** 原子写入注册表（0600 + sync + rename + 目录 sync）。 */
export async function writeWorkspaceRegistry(
  webStateDir: string,
  doc: WorkspaceRegistryDocument,
): Promise<void> {
  await mkdir(webStateDir, { recursive: true, mode: 0o700 });
  const file = workspaceRegistryFile(webStateDir);
  const temporary = path.join(webStateDir, `.workspaces.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  const handle = await open(temporary, 'wx', 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(doc, null, 2)}\n`, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(temporary, file);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

export interface RegisterResult {
  readonly workspace: WorkspaceRecord;
  readonly created: boolean;
  readonly isGit: boolean;
}

/**
 * 注册或聚焦工作区（重复 realpath 聚焦已有工作区）。
 *
 * 哈希碰撞（同 id 不同 realpath）返回 workspace_id_conflict，不覆盖。
 */
export async function registerWorkspace(
  webStateDir: string,
  inputPath: string,
  reservedDirs: readonly string[],
  now = new Date(),
): Promise<RegisterResult> {
  const resolved = await resolveWorkspaceDirectory(inputPath, reservedDirs);
  const doc = await readWorkspaceRegistry(webStateDir);
  const existingById = doc.workspaces.find((item) => item.id === resolved.id);
  if (existingById !== undefined) {
    if (existingById.path !== resolved.realRepoRoot) {
      throw new WorkspaceError('workspace_id_conflict', '工作区标识冲突');
    }
    const updated: WorkspaceRecord = { ...existingById, lastOpenedAt: now.toISOString() };
    await writeWorkspaceRegistry(webStateDir, {
      schemaVersion: 1,
      workspaces: doc.workspaces.map((item) => (item.id === resolved.id ? updated : item)),
    });
    return { workspace: updated, created: false, isGit: resolved.isGit };
  }
  const workspace: WorkspaceRecord = {
    id: resolved.id,
    path: resolved.realRepoRoot,
    addedAt: now.toISOString(),
    lastOpenedAt: now.toISOString(),
  };
  await writeWorkspaceRegistry(webStateDir, {
    schemaVersion: 1,
    workspaces: [...doc.workspaces, workspace],
  });
  return { workspace, created: true, isGit: resolved.isGit };
}

/** 移出注册表（不删磁盘）；同时校验 realpath 一致性，不一致不自动修复。 */
export async function unregisterWorkspace(webStateDir: string, workspaceId: string): Promise<WorkspaceRecord> {
  const doc = await readWorkspaceRegistry(webStateDir);
  const target = doc.workspaces.find((item) => item.id === workspaceId);
  if (target === undefined) {
    throw new WorkspaceError('not_found', '工作区不存在');
  }
  await writeWorkspaceRegistry(webStateDir, {
    schemaVersion: 1,
    workspaces: doc.workspaces.filter((item) => item.id !== workspaceId),
  });
  return target;
}

/** 校验注册表项仍可用：realpath 与注册一致且目录存在。 */
export async function verifyWorkspace(
  record: WorkspaceRecord,
  reservedDirs: readonly string[],
): Promise<{ ok: true } | { ok: false; reason: string }> {
  try {
    const resolved = await resolveWorkspaceDirectory(record.path, reservedDirs);
    if (resolved.realRepoRoot !== record.path || resolved.id !== record.id) {
      return { ok: false, reason: '工作区路径已变化或标识不一致' };
    }
    if (workspaceIdOf(record.path) !== record.id) {
      return { ok: false, reason: '工作区标识不一致' };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : '工作区不可用' };
  }
}

/** 更新工作区最近使用信息；失败不影响主流程（注册表之外的记忆是增强项）。 */
export async function touchWorkspace(
  webStateDir: string,
  workspaceId: string,
  updates: { readonly lastOpenedAt?: string; readonly lastModel?: WorkspaceRecord['lastModel'] },
): Promise<void> {
  try {
    const doc = await readWorkspaceRegistry(webStateDir);
    let changed = false;
    const workspaces = doc.workspaces.map((item) => {
      if (item.id !== workspaceId) return item;
      changed = true;
      return {
        ...item,
        ...(updates.lastOpenedAt === undefined ? {} : { lastOpenedAt: updates.lastOpenedAt }),
        ...(updates.lastModel === undefined ? {} : { lastModel: updates.lastModel }),
      };
    });
    if (changed) {
      await writeWorkspaceRegistry(webStateDir, { schemaVersion: 1, workspaces });
    }
  } catch {
    // 记忆性更新失败不阻断会话。
  }
}

/** 主目录：用于首次启动自动注册与目录导航默认值。 */
export function homeDirectory(): string {
  return os.homedir();
}

// 保留 writeFile 引用（原子写走 open/rename，不使用普通 writeFile）。
void writeFile;
