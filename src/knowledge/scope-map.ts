/**
 * 旧知识作用域兼容映射（D2 / H18）。
 *
 * WHY：知识作用域从目录 basename 改为 realpath 哈希后，旧条目的目录名（如 order-service）
 * 与新的 `ws-<hash>` 不再对应。若自动按同名回退，同名不同路径的仓库会互相读到对方的知识；
 * 若直接忽略，旧知识就全部不可达。
 * 因此采用「一对一、人工确认、可撤销」的显式映射：
 * - 映射只存于 `~/.local/share/finch/knowledge-scopes.json`（0600）；
 * - 一个旧 scope 只能绑定一个 workspaceHash；已有其他归属返回冲突；
 * - 不移动、复制、删除或重写任何历史文件；
 * - 解除只撤销别名；回滚是把上一映射以新 revision 重新提交并保留全部修订历史。
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, open, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { isValidScopeId } from '../core/service-id.js';

export const SCOPE_MAP_SCHEMA_VERSION = 1;

/** 新的哈希作用域形如 `ws-<16位十六进制>`；其余目录视为旧 basename scope。 */
const HASHED_SCOPE_PATTERN = /^ws-[0-9a-f]{16}$/;

export interface ScopeBinding {
  readonly legacyScopeId: string;
  readonly workspaceHash: string;
  readonly workspaceScopeId: string;
  /** 当前映射修订号，每次绑定/解除递增，用于乐观并发校验。 */
  readonly revision: number;
  readonly updatedAt: string;
}

export interface ScopeMapDocument {
  readonly schemaVersion: number;
  readonly bindings: Record<string, ScopeBinding>;
  /** 历史映射（含已解除），供回滚重新提交。 */
  readonly history: readonly ScopeBinding[];
}

export class ScopeMapError extends Error {
  constructor(
    readonly code: 'knowledge_scope_conflict' | 'invalid_request' | 'not_found',
    message: string,
  ) {
    super(message);
    this.name = 'ScopeMapError';
  }
}

/** 映射文件位置：数据目录根部（与 knowledge/ 平级）。 */
export function scopeMapFile(dataDir: string): string {
  return path.join(dataDir, 'knowledge-scopes.json');
}

export function emptyScopeMap(): ScopeMapDocument {
  return { schemaVersion: SCOPE_MAP_SCHEMA_VERSION, bindings: {}, history: [] };
}

/** 读取映射；不存在返回空文档；损坏或版本不兼容抛错（不静默重置）。 */
export async function readScopeMap(dataDir: string): Promise<ScopeMapDocument> {
  const file = scopeMapFile(dataDir);
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return emptyScopeMap();
    }
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ScopeMapError('invalid_request', 'knowledge-scopes.json 损坏，拒绝猜测其内容');
  }
  const doc = parsed as Partial<ScopeMapDocument>;
  if (doc.schemaVersion !== SCOPE_MAP_SCHEMA_VERSION) {
    throw new ScopeMapError('invalid_request', 'knowledge-scopes.json 版本不兼容');
  }
  return {
    schemaVersion: SCOPE_MAP_SCHEMA_VERSION,
    bindings: typeof doc.bindings === 'object' && doc.bindings !== null ? doc.bindings : {},
    history: Array.isArray(doc.history) ? doc.history : [],
  };
}

/** 原子持久化映射：同目录临时文件 0600 → sync → rename → sync 目录。 */
async function writeScopeMap(dataDir: string, doc: ScopeMapDocument): Promise<void> {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const file = scopeMapFile(dataDir);
  const temporary = path.join(dataDir, `.knowledge-scopes.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  let handle;
  try {
    handle = await open(temporary, 'wx', 0o600);
    await handle.writeFile(`${JSON.stringify(doc, null, 2)}\n`, 'utf8');
    await handle.sync();
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
  await handle.close();
  await rename(temporary, file);
  try {
    const dir = await open(dataDir, 'r');
    await dir.sync().catch(() => undefined);
    await dir.close();
  } catch {
    // 目录 fsync 尽力而为。
  }
}

export interface LegacyScopeCandidate {
  readonly legacyScopeId: string;
  readonly entryCount: number;
  readonly bound?: ScopeBinding;
}

/** 扫描知识根目录下的既有 scope：返回旧 basename scope 列表与绑定状态（不读正文）。 */
export async function listLegacyScopes(dataDir: string): Promise<readonly LegacyScopeCandidate[]> {
  const map = await readScopeMap(dataDir);
  const root = path.join(dataDir, 'knowledge');
  let directories: string[];
  try {
    const { readdir } = await import('node:fs/promises');
    directories = (await readdir(root, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    directories = [];
  }

  const candidates: LegacyScopeCandidate[] = [];
  for (const name of directories.sort()) {
    if (HASHED_SCOPE_PATTERN.test(name) || !isValidScopeId(name)) {
      continue;
    }
    let entryCount = 0;
    try {
      const { readdir } = await import('node:fs/promises');
      const entries = await readdir(path.join(root, name), { withFileTypes: true });
      entryCount = entries.filter((entry) => entry.isDirectory()).length;
    } catch {
      entryCount = 0;
    }
    const bound = map.bindings[name];
    candidates.push({
      legacyScopeId: name,
      entryCount,
      ...(bound === undefined ? {} : { bound }),
    });
  }
  return candidates;
}

/** 读取当前工作区可用的全部 scope：主哈希 scope 在前，其后是明确绑定的旧 scope。 */
export function readableScopes(
  map: ScopeMapDocument,
  workspaceHash: string,
  workspaceScopeId: string,
): readonly string[] {
  const legacy = Object.values(map.bindings)
    .filter((binding) => binding.workspaceHash === workspaceHash && binding.workspaceScopeId === workspaceScopeId)
    .map((binding) => binding.legacyScopeId)
    .sort();
  return [workspaceScopeId, ...legacy];
}

export interface BindRequest {
  readonly legacyScopeId: string;
  readonly workspaceHash: string;
  readonly workspaceScopeId: string;
  /** 看到旧绑定时携带的 revision；未绑定为 0。不一致返回冲突。 */
  readonly expectedRevision: number;
}

/** 绑定旧 scope 到当前工作区；一对一，冲突即拒绝。 */
export async function bindLegacyScope(dataDir: string, request: BindRequest): Promise<ScopeBinding> {
  if (!isValidScopeId(request.legacyScopeId) || HASHED_SCOPE_PATTERN.test(request.legacyScopeId)) {
    throw new ScopeMapError('invalid_request', 'legacyScopeId 不是有效的旧作用域标识');
  }
  if (!/^[0-9a-f]{16}$/.test(request.workspaceHash)) {
    throw new ScopeMapError('invalid_request', 'workspaceHash 不合法');
  }
  const map = await readScopeMap(dataDir);
  const existing = map.bindings[request.legacyScopeId];
  const currentRevision = existing?.revision ?? 0;
  if (currentRevision !== request.expectedRevision) {
    throw new ScopeMapError('knowledge_scope_conflict', '旧知识绑定已被修改，请刷新后重试');
  }
  if (existing !== undefined && existing.workspaceHash !== request.workspaceHash) {
    throw new ScopeMapError('knowledge_scope_conflict', '该旧作用域已绑定到其他工作区');
  }
  const binding: ScopeBinding = {
    legacyScopeId: request.legacyScopeId,
    workspaceHash: request.workspaceHash,
    workspaceScopeId: request.workspaceScopeId,
    revision: currentRevision + 1,
    updatedAt: new Date().toISOString(),
  };
  const next: ScopeMapDocument = {
    schemaVersion: SCOPE_MAP_SCHEMA_VERSION,
    bindings: { ...map.bindings, [request.legacyScopeId]: binding },
    history: [...map.history, binding],
  };
  await writeScopeMap(dataDir, next);
  return binding;
}

/** 解除绑定；只撤销别名，不动任何历史知识文件。 */
export async function unbindLegacyScope(
  dataDir: string,
  legacyScopeId: string,
  expectedRevision: number,
): Promise<ScopeBinding> {
  const map = await readScopeMap(dataDir);
  const existing = map.bindings[legacyScopeId];
  if (existing === undefined) {
    throw new ScopeMapError('not_found', '旧作用域尚未绑定');
  }
  if (existing.revision !== expectedRevision) {
    throw new ScopeMapError('knowledge_scope_conflict', '旧知识绑定已被修改，请刷新后重试');
  }
  const { [legacyScopeId]: _removed, ...rest } = map.bindings;
  void _removed;
  const tombstone: ScopeBinding = {
    ...existing,
    revision: existing.revision + 1,
    updatedAt: new Date().toISOString(),
  };
  const next: ScopeMapDocument = {
    schemaVersion: SCOPE_MAP_SCHEMA_VERSION,
    bindings: rest,
    history: [...map.history, tombstone],
  };
  await writeScopeMap(dataDir, next);
  return tombstone;
}

/** 找到上一映射内容（对回滚：重新提交上一归属、以新 revision）。 */
export function previousBinding(
  map: ScopeMapDocument,
  legacyScopeId: string,
): ScopeBinding | undefined {
  const active = map.bindings[legacyScopeId];
  const entries = map.history.filter((binding) => binding.legacyScopeId === legacyScopeId);
  if (entries.length === 0) return undefined;
  const last = entries[entries.length - 1]!;
  // 若最后一条就是当前有效映射，取它之前的一条（“上一映射”）。
  if (active !== undefined && last.revision === active.revision) {
    return entries.length >= 2 ? entries[entries.length - 2] : undefined;
  }
  return last;
}

/** 判断文件是否存在且为普通文件（供诊断用）。 */
export async function scopeMapExists(dataDir: string): Promise<boolean> {
  try {
    const info = await stat(scopeMapFile(dataDir));
    return info.isFile();
  } catch {
    return false;
  }
}

// 保留 writeFile 导入引用避免未使用告警（文档化原子替写不可用普通 writeFile）。
void writeFile;
