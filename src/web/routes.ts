/**
 * Web API 路由实现（D11）。
 *
 * 每个方法只做参数校验与编排；HTTP 层（server.ts）负责认证、Host/Origin、
 * 头校验、幂等键与错误编码。可重试写请求通过 RequestStore.execute 包裹，
 * 相同 Idempotency-Key 的重试返回原 ack。
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import {
  buildConfigView,
  ConfigServiceError,
  planEnvUpdate,
  planProviderUpdate,
  redactModelsSource,
} from '../config/config-service.js';
import {
  fetchProviderModels,
  resolveFetchApiKey,
  type FetchModelsRequest,
} from '../config/model-catalog.js';
import {
  commitConfigUpdate,
  ConfigConflictError,
  ConfigPartialWriteError,
  ConfigRecoveryRequiredError,
  ConfigSecurityError,
  readConfigSnapshot,
  type ConfigSnapshot,
} from '../config/transaction.js';
import { ApiError } from './http-utils.js';
import {
  bindLegacyScope,
  listLegacyScopes,
  previousBinding,
  readScopeMap,
  ScopeMapError,
  unbindLegacyScope,
} from '../knowledge/scope-map.js';
import {
  createWebSessionId,
  findSessionConflicts,
  initialMeta,
  listSessionMetas,
  WebSession,
  type SessionMeta,
} from './session-store.js';
import type { RuntimeManager } from './runtime-manager.js';
import type { RequestStore } from './request-store.js';
import type { SseHub } from './sse.js';
import {
  isSafeId,
  LIMITS,
  utf8Bytes,
  type SessionMetaView,
} from './shared/protocol.js';
import {
  readWorkspaceRegistry,
  registerWorkspace,
  resolveWorkspaceDirectory,
  touchWorkspace,
  unregisterWorkspace,
  WorkspaceError,
  verifyWorkspace,
  writeWorkspaceRegistry,
  type WorkspaceRecord,
} from './workspace-store.js';
import { listDirectories, FsBrowseError } from './fs-browse.js';
import { suggestWorkspaceFiles } from './file-suggest.js';
import type { AppPaths } from '../config/paths.js';
import { deriveScope } from '../config/load.js';

export interface WebRoutesDeps {
  readonly paths: AppPaths;
  readonly webStateDir: string;
  readonly serverEpoch: string;
  readonly sse: SseHub;
  readonly runtimeManager: RuntimeManager;
  readonly requestStore: RequestStore;
  readonly isShuttingDown: () => boolean;
  readonly requestShutdown: (reason: string) => void;
  readonly workspacePathOf: (workspaceId: string) => string | undefined;
}

interface SessionLookup {
  readonly workspaceId: string;
  readonly meta: SessionMeta;
  readonly workspacePath: string;
}

export class WebRoutes {
  /** 会话 → 工作区路径索引（由 bootstrap 与创建/打开时维护）。 */
  private readonly sessionWorkspace = new Map<string, SessionLookup>();

  constructor(private readonly deps: WebRoutesDeps) {}

  private get reservedDirs(): readonly string[] {
    const p = this.deps.paths;
    return [p.configDir, p.stateDir, p.dataDir];
  }

  private async snapshot(): Promise<ConfigSnapshot> {
    try {
      return await readConfigSnapshot(this.deps.paths);
    } catch (error) {
      if (error instanceof ConfigRecoveryRequiredError) {
        throw new ApiError('config_recovery_required');
      }
      throw error;
    }
  }

  // ---------------------------------------------------------------------------
  // 工作区与会话发现
  // ---------------------------------------------------------------------------

  /** 扫描所有工作区的会话 meta，重建会话索引（每次 bootstrap 刷新）。 */
  private async refreshSessionIndex(): Promise<void> {
    const registry = await readWorkspaceRegistry(this.deps.webStateDir);
    for (const workspace of registry.workspaces) {
      if (!isSafeId(workspace.id)) continue;
      const metas = await listSessionMetas(this.deps.webStateDir, workspace.id);
      if (!Array.isArray(metas)) continue;
      for (const meta of metas) {
        this.sessionWorkspace.set(meta.sessionId, {
          workspaceId: workspace.id,
          meta,
          workspacePath: workspace.path,
        });
        this.deps.runtimeManager.registerWorkspacePath?.(workspace.id, workspace.path);
      }
    }
  }

  /** 按 sessionId 定位会话（内存索引优先）。 */
  async lookupSession(sessionId: string): Promise<SessionLookup> {
    if (!isSafeId(sessionId)) {
      throw new ApiError('not_found');
    }
    const cached = this.sessionWorkspace.get(sessionId);
    if (cached !== undefined) {
      return cached;
    }
    const registry = await readWorkspaceRegistry(this.deps.webStateDir);
    for (const workspace of registry.workspaces) {
      const meta = await readSessionMetaSafe(this.deps.webStateDir, workspace.id, sessionId);
      if (meta !== undefined) {
        const lookup: SessionLookup = { workspaceId: workspace.id, meta, workspacePath: workspace.path };
        this.sessionWorkspace.set(sessionId, lookup);
        return lookup;
      }
    }
    throw new ApiError('not_found');
  }

  private rememberSession(meta: SessionMeta, workspacePath: string): void {
    this.sessionWorkspace.set(meta.sessionId, {
      workspaceId: meta.workspaceId,
      meta,
      workspacePath,
    });
    this.deps.runtimeManager.registerWorkspacePath?.(meta.workspaceId, workspacePath);
  }

  /** 首次启动尝试注册启动目录（越界/不可读仅提示，不阻止使用）。 */
  async ensureStartupWorkspace(cwd: string): Promise<{ registered: boolean; warning?: string }> {
    const registry = await readWorkspaceRegistry(this.deps.webStateDir);
    if (registry.workspaces.length > 0) {
      return { registered: true };
    }
    try {
      const result = await registerWorkspace(this.deps.webStateDir, cwd, this.reservedDirs);
      this.deps.runtimeManager.registerWorkspacePath?.(result.workspace.id, result.workspace.path);
      return { registered: true };
    } catch (error) {
      const message = error instanceof WorkspaceError ? error.message : '无法注册启动目录';
      return { registered: false, warning: message };
    }
  }

  // ---------------------------------------------------------------------------
  // GET /api/bootstrap
  // ---------------------------------------------------------------------------

  async bootstrap(): Promise<Record<string, unknown>> {
    await this.refreshSessionIndex();
    const snapshot = await this.snapshot();
    const registry = await readWorkspaceRegistry(this.deps.webStateDir);
    const workspaces: Array<Record<string, unknown>> = [];
    for (const record of registry.workspaces) {
      const validity = await verifyWorkspace(record, this.reservedDirs);
      const metas = await listSessionMetas(this.deps.webStateDir, record.id);
      const sessions = Array.isArray(metas)
        ? metas.map((meta) => ({
            ...toMetaView(meta),
            workspaceId: record.id,
            valid: true,
          }))
        : [];
      workspaces.push({
        id: record.id,
        path: record.path,
        displayName: path.basename(record.path),
        addedAt: record.addedAt,
        lastOpenedAt: record.lastOpenedAt,
        lastModel: record.lastModel,
        available: validity.ok,
        ...(validity.ok ? {} : { unavailableReason: validity.reason }),
        sessions,
      });
    }
    const legacyScopes = await listLegacyScopes(this.deps.paths.dataDir).catch(() => []);
    return {
      serverTime: Date.now(),
      serverEpoch: this.deps.serverEpoch,
      config: buildConfigView(snapshot),
      workspaces,
      activeRuntimes: this.deps.runtimeManager.runtimeSummary(),
      pendingDialogs: this.deps.runtimeManager.pendingDialogs(),
      knowledgeScopes: legacyScopes,
      limits: {
        activeRuntimes: LIMITS.ACTIVE_RUNTIMES,
        globalTurns: LIMITS.GLOBAL_TURNS,
        dialogDefaultTimeoutMs: LIMITS.DIALOG_DEFAULT_TIMEOUT_MS,
        dialogMaxTimeoutMs: LIMITS.DIALOG_MAX_TIMEOUT_MS,
      },
      shuttingDown: this.deps.isShuttingDown(),
    };
  }

  // ---------------------------------------------------------------------------
  // 目录导航 / 工作区
  // ---------------------------------------------------------------------------

  async fsList(pathInput: string | undefined): Promise<Record<string, unknown>> {
    try {
      return { ...(await listDirectories(pathInput)) };
    } catch (error) {
      if (error instanceof FsBrowseError) {
        throw new ApiError(error.code === 'not_found' ? 'not_found' : 'invalid_request');
      }
      throw error;
    }
  }

  async registerWorkspace(pathInput: unknown): Promise<Record<string, unknown>> {
    if (typeof pathInput !== 'string' || pathInput.trim() === '') {
      throw new ApiError('invalid_request', { field: 'path' });
    }
    try {
      const result = await registerWorkspace(this.deps.webStateDir, pathInput, this.reservedDirs);
      this.deps.runtimeManager.registerWorkspacePath?.(result.workspace.id, result.workspace.path);
      return {
        workspace: {
          id: result.workspace.id,
          path: result.workspace.path,
          displayName: path.basename(result.workspace.path),
          addedAt: result.workspace.addedAt,
          isGit: result.isGit,
        },
        created: result.created,
      };
    } catch (error) {
      this.rethrowWorkspaceError(error);
    }
  }

  async removeWorkspace(workspaceId: string): Promise<Record<string, unknown>> {
    if (!isSafeId(workspaceId)) throw new ApiError('not_found');
    // 存在活跃 runtime/command 时拒绝。
    for (const summary of this.deps.runtimeManager.runtimeSummary()) {
      if (summary.workspaceId !== workspaceId) continue;
      if (summary.turnId !== undefined || summary.commandId !== undefined || summary.state !== 'idle') {
        throw new ApiError('workspace_active', { sessionId: summary.sessionId });
      }
    }
    // 卸载该工作区的全部 idle runtime。
    for (const summary of this.deps.runtimeManager.runtimeSummary()) {
      if (summary.workspaceId === workspaceId) {
        await this.deps.runtimeManager.closeByRuntimeId(summary.sessionId, summary.runtimeId);
      }
    }
    try {
      const removed = await unregisterWorkspace(this.deps.webStateDir, workspaceId);
      for (const [sessionId, lookup] of this.sessionWorkspace) {
        if (lookup.workspaceId === workspaceId) this.sessionWorkspace.delete(sessionId);
      }
      return { removed: { id: removed.id, path: removed.path } };
    } catch (error) {
      this.rethrowWorkspaceError(error);
    }
  }

  private rethrowWorkspaceError(error: unknown): never {
    if (error instanceof WorkspaceError) {
      if (error.code === 'workspace_id_conflict') throw new ApiError('workspace_id_conflict');
      if (error.code === 'workspace_unavailable') throw new ApiError('workspace_unavailable');
      if (error.code === 'not_found') throw new ApiError('not_found');
      throw new ApiError('invalid_request');
    }
    throw error;
  }

  // ---------------------------------------------------------------------------
  // 会话
  // ---------------------------------------------------------------------------

  async listWorkspaceSessions(workspaceId: string): Promise<Record<string, unknown>> {
    const registry = await readWorkspaceRegistry(this.deps.webStateDir);
    const workspace = registry.workspaces.find((item) => item.id === workspaceId);
    if (workspace === undefined) throw new ApiError('not_found');
    await this.refreshSessionIndex();
    const metas = await listSessionMetas(this.deps.webStateDir, workspaceId);
    const list = Array.isArray(metas) ? metas : [];
    return {
      workspaceId,
      sessions: list.map((meta) => toMetaView(meta)),
    };
  }

  private chooseModel(
    snapshot: ConfigSnapshot,
    requested: unknown,
    lastModel: { provider: string; modelId: string } | undefined,
  ): { readonly provider: string; readonly modelId: string } {
    const candidates = snapshot.candidates;
    const all = candidates.map((item) => `${item.provider}/${item.modelId}`);
    if (requested !== undefined && requested !== null && requested !== '') {
      let provider: string;
      let modelId: string;
      if (typeof requested === 'string') {
        const slash = requested.indexOf('/');
        if (slash <= 0 || slash === requested.length - 1) {
          throw new ApiError('invalid_request', { field: 'model' });
        }
        provider = requested.slice(0, slash);
        modelId = requested.slice(slash + 1);
      } else if (typeof requested === 'object') {
        const record = requested as { provider?: unknown; modelId?: unknown };
        if (typeof record.provider !== 'string' || typeof record.modelId !== 'string') {
          throw new ApiError('invalid_request', { field: 'model' });
        }
        provider = record.provider;
        modelId = record.modelId;
      } else {
        throw new ApiError('invalid_request', { field: 'model' });
      }
      if (!candidates.some((item) => item.provider === provider && item.modelId === modelId)) {
        throw new ApiError('model_unavailable', { candidates: all });
      }
      return { provider, modelId };
    }
    if (lastModel !== undefined && candidates.some((item) => item.provider === lastModel.provider && item.modelId === lastModel.modelId)) {
      return lastModel;
    }
    if (candidates.length === 1) {
      const only = candidates[0]!;
      return { provider: only.provider, modelId: only.modelId };
    }
    throw new ApiError('model_unavailable', { candidates: all, allowRebind: false });
  }

  async createSession(workspaceId: string, body: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
    const registry = await readWorkspaceRegistry(this.deps.webStateDir);
    const workspace = registry.workspaces.find((item) => item.id === workspaceId);
    if (workspace === undefined) throw new ApiError('not_found');
    const validity = await verifyWorkspace(workspace, this.reservedDirs);
    if (!validity.ok) throw new ApiError('workspace_unavailable', { workspaceId });
    const snapshot = await this.snapshot();
    const model = this.chooseModel(snapshot, body['model'], workspace.lastModel);
    if (snapshot.values.get('JUMP_HOST') === undefined) {
      // 模型存在但凭证缺失等由 open 时按 model_unavailable/send_failed 处理；此处不超前拒绝。
    }

    // 会话 ID 全局唯一：生成直到无冲突。
    let sessionId = createWebSessionId();
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const allIds = registry.workspaces.map((item) => item.id);
      const conflicts = await findSessionConflicts(this.deps.webStateDir, allIds, sessionId);
      if (conflicts.length === 0) break;
      sessionId = createWebSessionId();
    }

    const meta = initialMeta({
      workspaceId,
      sessionId,
      model,
      totalMs: snapshot.limits.DIAGNOSIS_TIMEOUT_MS,
      maxQueries: snapshot.limits.MAX_QUERY_COUNT,
    });
    try {
      await WebSession.create(this.deps.webStateDir, meta);
    } catch {
      throw new ApiError('persistence_error');
    }
    this.rememberSession(meta, workspace.path);
    await touchWorkspace(this.deps.webStateDir, workspaceId, { lastOpenedAt: new Date().toISOString() });
    return { status: 201, body: { session: toMetaView(meta), workspaceId } };
  }

  /**
   * 激活会话：无 model 为普通激活；带 model 仅在 D4 失效模型恢复例外下合法。
   */
  async openSession(sessionId: string, body: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
    await this.refreshSessionIndex();
    const lookup = await this.lookupSession(sessionId);
    const snapshot = await this.snapshot();
    const candidates = snapshot.candidates;
    const modelLabelOf = (model: { provider: string; modelId: string } | null): string =>
      model === null ? '' : `${model.provider}/${model.modelId}`;
    const currentModel = lookup.meta.model;
    const currentAvailable =
      currentModel !== null &&
      candidates.some((item) => item.provider === currentModel.provider && item.modelId === currentModel.modelId);

    const requested = body['model'];
    if (requested !== undefined && requested !== null && requested !== '') {
      const next = this.chooseModel(snapshot, requested, undefined);
      const nextLabel = `${next.provider}/${next.modelId}`;
      if (currentModel !== null && currentAvailable && modelLabelOf(currentModel) !== nextLabel) {
        // 旧模型仍有效：禁止借恢复接口热切换（正常切模型必须新建会话）。
        throw new ApiError('model_rebind_forbidden');
      }
      if (currentModel !== null && currentAvailable && modelLabelOf(currentModel) === nextLabel) {
        // 同模型：走普通激活。
      } else {
        // 失效模型恢复例外：会话无 runtime/turn/command 才合法。
        if (this.deps.runtimeManager.getRuntime(sessionId) !== undefined) {
          throw new ApiError('model_rebind_forbidden');
        }
        const runtime = await this.deps.runtimeManager.openSession({
          workspaceId: lookup.workspaceId,
          sessionId,
          model: next,
          workspacePath: lookup.workspacePath,
          modelHistory: [
            ...lookup.meta.modelHistory,
            {
              from: modelLabelOf(currentModel),
              to: nextLabel,
              at: new Date().toISOString(),
              reason: 'unavailable',
            },
          ],
        });
        try {
          await runtime.session.updateMeta((meta) => ({
            ...meta,
            model: next,
            modelHistory: [
              ...meta.modelHistory,
              {
                from: modelLabelOf(meta.model),
                to: nextLabel,
                at: new Date().toISOString(),
                reason: 'unavailable',
              },
            ],
          }));
        } catch {
          // 持久更新失败：释放候选 runtime，保留原模型（D4）。
          await this.deps.runtimeManager.closeByRuntimeId(sessionId, runtime.runtimeId);
          throw new ApiError('persistence_error');
        }
        this.rememberSession(runtime.session.meta, lookup.workspacePath);
        await touchWorkspace(this.deps.webStateDir, lookup.workspaceId, {
          lastModel: next,
          lastOpenedAt: new Date().toISOString(),
        });
        return {
          status: 200,
          body: {
            session: toMetaView(runtime.session.meta),
            model: next,
            rebind: { from: modelLabelOf(lookup.meta.model), to: nextLabel, reason: 'unavailable' },
          },
        };
      }
    }

    if (currentModel === null || !currentAvailable) {
      throw new ApiError('model_unavailable', {
        candidates: candidates.map((item) => `${item.provider}/${item.modelId}`),
        allowRebind: true,
      });
    }

    // 普通激活：runtime 已存在则返回其当前状态。
    const existing = this.deps.runtimeManager.getRuntime(sessionId);
    if (existing !== undefined) {
      existing.lastActivity = Date.now();
      return {
        status: 200,
        body: { session: toMetaView(existing.session.meta), runtimeId: existing.runtimeId },
      };
    }
    const runtime = await this.deps.runtimeManager.openSession({
      workspaceId: lookup.workspaceId,
      sessionId,
      model: currentModel,
      workspacePath: lookup.workspacePath,
    });
    await touchWorkspace(this.deps.webStateDir, lookup.workspaceId, {
      lastOpenedAt: new Date().toISOString(),
      lastModel: currentModel,
    });
    return { status: 200, body: { session: toMetaView(runtime.session.meta), runtimeId: runtime.runtimeId } };
  }

  /** 确保会话 runtime 存在（发送消息前）；不存在时按普通激活尝试。 */
  private async ensureRuntime(sessionId: string): Promise<void> {
    if (this.deps.runtimeManager.getRuntime(sessionId) !== undefined) return;
    const result = await this.openSession(sessionId, {});
    void result;
  }

  async postMessage(sessionId: string, body: Record<string, unknown>, requestId: string): Promise<{ status: number; body: unknown }> {
    const text = body['text'];
    if (typeof text !== 'string' || text.trim() === '') {
      throw new ApiError('invalid_request', { field: 'text' });
    }
    if (utf8Bytes(text) > LIMITS.USER_TEXT_BYTES) {
      throw new ApiError('payload_too_large');
    }
    await this.refreshSessionIndex();
    const lookup = await this.lookupSession(sessionId);

    await this.ensureRuntime(sessionId);
    const entry = this.deps.runtimeManager.getRuntime(sessionId);
    if (entry === undefined) throw new ApiError('send_failed', { requestId });

    // 与 CLI 扩展的 user_bash 钩子一致：`!`/`!!` 本地 Shell 一律禁止，不启动模型轮次；
    // 以宿主提示写入转录并返回 handled（不删除用户操作、不消耗预算）。
    if (text.trimStart().startsWith('!')) {
      if (this.deps.runtimeManager.isSessionBusy(sessionId)) {
        throw new ApiError('session_busy', { sessionId });
      }
      const result = await this.deps.runtimeManager.rejectShellCommand(entry, requestId);
      return { status: result.status, body: result.body };
    }

    const commandName = RuntimeManager_commandNameOf(text);
    if (commandName !== undefined) {
      // 只允许白名单命令；其余内置命令 400 unsupported_command（服务端强制）。
      if (!['remote', 'remote-close', 'knowledge', 'audit'].includes(commandName)) {
        throw new ApiError('unsupported_command');
      }
    }

    if (commandName !== undefined) {
      // handled 命令：无普通用户条目；共用请求账本。
      const result = await this.deps.runtimeManager.handleCommand({
        sessionId,
        requestId,
        text,
      });
      return { status: result.status, body: result.body };
    }

    // 普通消息：202；SDK 轮次在后台继续。
    const accepted = await this.deps.runtimeManager.admitMessage({
      workspaceId: lookup.workspaceId,
      sessionId,
      requestId,
      text,
    });
    // 先返回 202（ack 由 requestStore 持久化），turn 在后台继续。
    return { status: 202, body: accepted };
  }

  /** abort：带 {turnId} 或 {commandId}，只停止该目标。 */
  async abortSession(sessionId: string, body: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
    const turnId = body['turnId'];
    const commandId = body['commandId'];
    if (typeof turnId !== 'string' && typeof commandId !== 'string') {
      throw new ApiError('invalid_request', { field: 'turnId' });
    }
    const entry = this.deps.runtimeManager.getRuntime(sessionId);
    if (entry === undefined) {
      // 目标已结束/卸载：无此目标，返回 stopped:false。
      return { status: 200, body: { stopped: false, persisted: true } };
    }
    if (typeof turnId === 'string') {
      const result = await this.deps.runtimeManager.abortTurn(entry, turnId, entry.activeTurn?.requestId ?? '', 'user');
      return { status: 200, body: result };
    }
    // commandId 目标：当前命令不可外部取消（命令等待 dialog 由 abort 拒绝对话框）。停止匹配时返回 stopped:false。
    return { status: 200, body: { stopped: entry.commandId === commandId, persisted: true } };
  }

  /** close：带 {runtimeId}；只停原目标。 */
  async closeSession(sessionId: string, body: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
    const runtimeId = body['runtimeId'];
    if (typeof runtimeId !== 'string') {
      throw new ApiError('invalid_request', { field: 'runtimeId' });
    }
    const result = await this.deps.runtimeManager.closeByRuntimeId(sessionId, runtimeId);
    return { status: 200, body: result };
  }

  async renameSession(sessionId: string, body: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
    const title = body['title'];
    if (typeof title !== 'string' || title.trim() === '' || title.length > 200) {
      throw new ApiError('invalid_request', { field: 'title' });
    }
    const lookup = await this.lookupSession(sessionId);
    const entry = this.deps.runtimeManager.getRuntime(sessionId);
    try {
      const session =
        entry?.session ?? (await WebSession.open(this.deps.webStateDir, lookup.workspaceId, sessionId));
      const meta = await session.updateMeta((current) => ({
        ...current,
        title: title.trim(),
        titleSource: 'manual',
      }));
      this.rememberSession(meta, lookup.workspacePath);
      return { status: 200, body: { session: toMetaView(meta) } };
    } catch {
      throw new ApiError('persistence_error');
    }
  }

  async deleteSession(sessionId: string, body: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
    if (body['confirm'] !== true) {
      throw new ApiError('invalid_request', { field: 'confirm' });
    }
    const lookup = await this.lookupSession(sessionId);
    const prepared = await this.deps.runtimeManager.prepareDelete(sessionId);
    if (prepared.entry === undefined) {
      // 只读查看过的会话也可能没有 runtime：直接删目录。
    }
    try {
      await rmSessionDir(this.deps.webStateDir, lookup.workspaceId, sessionId);
    } catch {
      throw new ApiError('persistence_error');
    }
    this.sessionWorkspace.delete(sessionId);
    return { status: 200, body: { deleted: sessionId } };
  }

  /** `@` 文件引用补全：仅返回当前会话所属工作区的有界相对路径候选（不读内容）。 */
  async suggestFiles(sessionId: string, query: string): Promise<Record<string, unknown>> {
    if (!isSafeId(sessionId)) throw new ApiError('not_found');
    if (query.length > 256) throw new ApiError('invalid_request', { field: 'query' });
    const lookup = await this.lookupSession(sessionId);
    const result = await suggestWorkspaceFiles(lookup.workspacePath, query);
    return { items: result.items, truncated: result.truncated };
  }

  async transcript(sessionId: string): Promise<Record<string, unknown>> {
    const lookup = await this.lookupSession(sessionId);
    const entry = this.deps.runtimeManager.getRuntime(sessionId);
    const session =
      entry?.session ?? (await WebSession.open(this.deps.webStateDir, lookup.workspaceId, sessionId));
    const result = await session.readTranscriptWindow();
    // 当会话活跃时，把进行中的实时块状态一并返回，避免客户端从空等起。
    const live: Record<string, unknown>[] = [];
    if (entry !== undefined && entry.activeTurn?.blockId !== undefined) {
      live.push({
        blockId: entry.activeTurn.blockId,
        type: 'assistant',
        status: 'streaming',
        content: entry.activeTurn.guardText,
        ...(entry.activeTurn.guardThinking === '' ? {} : { thinking: entry.activeTurn.guardThinking }),
      });
    }
    return {
      ...result,
      entries: result.entries,
      live,
      meta: toMetaView(session.meta),
      epoch: entry?.epoch,
    };
  }

  async blockLookup(sessionId: string, blockId: string): Promise<Record<string, unknown>> {
    const lookup = await this.lookupSession(sessionId);
    if (!isSafeId(blockId)) throw new ApiError('not_found');
    const entry = this.deps.runtimeManager.getRuntime(sessionId);
    if (entry !== undefined && entry.activeTurn?.blockId === blockId) {
      return {
        state: 'streaming',
        blockId,
        live: {
          blockId,
          type: 'assistant',
          status: 'streaming',
          content: entry.activeTurn.guardText,
        },
      };
    }
    const session =
      entry?.session ?? (await WebSession.open(this.deps.webStateDir, lookup.workspaceId, sessionId));
    const found = await session.findBlock(blockId);
    if (found.state === 'final' && found.entry !== undefined) {
      return { state: 'final', entry: found.entry };
    }
    if (found.state === 'corrupt') throw new ApiError('persistence_error');
    throw new ApiError('not_found');
  }

  // ---------------------------------------------------------------------------
  // 对话框 / 请求账本
  // ---------------------------------------------------------------------------

  /** 不指定会话的应答入口（dialogId 全局唯一，由 RuntimeManager 定位）。 */
  respondDialogGlobal(body: Record<string, unknown>): Record<string, unknown> {
    const dialogId = body['dialogId'];
    if (typeof dialogId !== 'string' || !isSafeId(dialogId)) {
      throw new ApiError('invalid_request', { field: 'dialogId' });
    }
    const response = this.deps.runtimeManager.resolveDialogGlobally(dialogId, body);
    return { dialogId, sessionId: response.sessionId, response };
  }

  respondDialog(sessionId: string, body: Record<string, unknown>): Record<string, unknown> {
    const dialogId = body['dialogId'];
    if (typeof dialogId !== 'string' || !isSafeId(dialogId)) {
      throw new ApiError('invalid_request', { field: 'dialogId' });
    }
    const response = this.deps.runtimeManager.resolveDialogById(sessionId, dialogId, body);
    return { dialogId, response };
  }

  requestView(requestId: string): Record<string, unknown> {
    if (!isSafeId(requestId)) throw new ApiError('not_found');
    const view = this.deps.requestStore.view(requestId);
    if (view === undefined) throw new ApiError('not_found');
    return { request: view };
  }

  // ---------------------------------------------------------------------------
  // 配置
  // ---------------------------------------------------------------------------

  private async commitConfig(
    expectedRevision: unknown,
    build: (snapshot: ConfigSnapshot) => { readonly envText: string; readonly modelsText: string },
    requestId: string,
  ): Promise<{ status: number; body: unknown }> {
    if (typeof expectedRevision !== 'string' || expectedRevision === '') {
      throw new ApiError('invalid_request', { field: 'revision' });
    }
    // 行级校验与内容生成在锁外基于快照完成；提交时在锁内重新校验 revision。
    const snapshot = await this.snapshot();
    if (snapshot.revision !== expectedRevision) {
      throw new ApiError('config_conflict', { field: 'revision' });
    }
    const built = build(snapshot);
    try {
      const result = await commitConfigUpdate(this.deps.paths, {
        expectedRevision,
        build: () => built,
        requestId,
      });
      if (result.changed) {
        // 配置已变更：关闭空闲 runtime，下一次发送将使用新快照重新创建（模型/网关/密钥变更生效）。
        await this.deps.runtimeManager.closeAllIdleRuntimes('config-changed');
      }
      return {
        status: 200,
        body: {
          config: buildConfigView(result.snapshot),
          changed: result.changed,
          envChanged: result.envChanged,
          modelsChanged: result.modelsChanged,
        },
      };
    } catch (error) {
      if (error instanceof ConfigConflictError) throw new ApiError('config_conflict');
      if (error instanceof ConfigPartialWriteError) throw new ApiError('config_partial_write', { partialWrite: true });
      if (error instanceof ConfigRecoveryRequiredError) throw new ApiError('config_recovery_required');
      if (error instanceof ConfigSecurityError) throw new ApiError('invalid_request', { reason: 'config_unsafe' });
      if (error instanceof ConfigServiceError) {
        if (error.code === 'credential_mode_required') throw new ApiError('credential_mode_required');
        if (error.code === 'credential_var_conflict') throw new ApiError('credential_var_conflict');
        throw new ApiError('invalid_request');
      }
      throw new ApiError('invalid_request');
    }
  }

  async updateEnv(body: Record<string, unknown>, requestId: string): Promise<{ status: number; body: unknown }> {
    const values = body['values'];
    if (typeof values !== 'object' || values === null || Array.isArray(values)) {
      throw new ApiError('invalid_request', { field: 'values' });
    }
    for (const [key, value] of Object.entries(values as Record<string, unknown>)) {
      if (value !== null && typeof value !== 'string') {
        throw new ApiError('invalid_request', { field: key });
      }
    }
    return this.commitConfig(
      body['revision'],
      (snapshot) => {
        const plan = planEnvUpdate(snapshot, values as Record<string, string | null>);
        return { envText: plan.envText, modelsText: snapshot.modelsText };
      },
      requestId,
    ).catch((error: unknown) => {
      if (error instanceof ConfigServiceError) {
        if (error.code === 'credential_mode_required') throw new ApiError('credential_mode_required');
        if (error.code === 'credential_var_conflict') throw new ApiError('credential_var_conflict');
        throw new ApiError('invalid_request', { field: error.details?.['field'] ?? 'values' });
      }
      throw error;
    });
  }

  async updateProvider(body: Record<string, unknown>, requestId: string): Promise<{ status: number; body: unknown }> {
    const draft = body['providerDraft'];
    if (typeof draft !== 'object' || draft === null || Array.isArray(draft)) {
      throw new ApiError('invalid_request', { field: 'providerDraft' });
    }
    try {
      return await this.commitConfig(
        body['revision'],
        (snapshot) => {
          const plan = planProviderUpdate(snapshot, draft);
          return { envText: plan.envText, modelsText: plan.modelsText };
        },
        requestId,
      );
    } catch (error) {
      if (error instanceof ConfigServiceError) {
        if (error.code === 'credential_mode_required') throw new ApiError('credential_mode_required');
        if (error.code === 'credential_var_conflict') throw new ApiError('credential_var_conflict', error.details);
        throw new ApiError('invalid_request', { field: error.details?.['field'] ?? 'providerDraft' });
      }
      throw error;
    }
  }

  /** GET /api/config/source：本地 models.json 源码（字面量密钥脱敏后展示）。 */
  async modelsSource(): Promise<Record<string, unknown>> {
    const snapshot = await this.snapshot();
    const redacted = redactModelsSource(snapshot.modelsText);
    return { revision: snapshot.revision, text: redacted.text, redacted: redacted.redacted };
  }

  /** POST /api/config/fetch-models：按表单/已保存凭证拉取上游模型目录（只读外呼）。 */
  async fetchModels(body: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
    const baseUrl = typeof body['baseUrl'] === 'string' ? body['baseUrl'].trim() : '';
    const api = typeof body['api'] === 'string' ? body['api'].trim() : '';
    if (baseUrl === '') throw new ApiError('invalid_request', { field: 'baseUrl' });
    if (api === '') throw new ApiError('invalid_request', { field: 'api' });
    const request: FetchModelsRequest = {
      baseUrl,
      api,
      ...(typeof body['credentialValue'] === 'string' && body['credentialValue'] !== ''
        ? { credentialValue: body['credentialValue'] }
        : {}),
      ...(typeof body['providerId'] === 'string' && body['providerId'] !== ''
        ? { providerId: body['providerId'] }
        : {}),
      ...(typeof body['credentialVar'] === 'string' && body['credentialVar'] !== ''
        ? { credentialVar: body['credentialVar'] }
        : {}),
    };
    const snapshot = await this.snapshot();
    const apiKey = resolveFetchApiKey(snapshot, request);
    if (apiKey === undefined) {
      throw new ApiError('invalid_request', { field: 'credentialValue' });
    }
    const result = await fetchProviderModels(request, apiKey);
    if (result.error === 'gateway_not_allowed') {
      throw new ApiError('invalid_request', { field: 'baseUrl' });
    }
    return {
      status: 200,
      body: {
        ok: result.ok,
        models: result.models,
        latencyMs: result.latencyMs,
        ...(result.status === undefined ? {} : { status: result.status }),
        ...(result.error === undefined ? {} : { error: result.error }),
      },
    };
  }

  // ---------------------------------------------------------------------------
  // 旧知识 scope 映射
  // ---------------------------------------------------------------------------

  async knowledgeScopes(): Promise<Record<string, unknown>> {
    return {
      scopes: await listLegacyScopes(this.deps.paths.dataDir),
      map: (await readScopeMap(this.deps.paths.dataDir)).bindings,
    };
  }

  async bindKnowledgeScope(workspaceId: string, body: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
    const legacyScopeId = body['legacyScopeId'];
    const revision = body['revision'];
    if (typeof legacyScopeId !== 'string' || typeof revision !== 'number' || !Number.isInteger(revision) || revision < 0) {
      throw new ApiError('invalid_request', { field: 'legacyScopeId' });
    }
    const registry = await readWorkspaceRegistry(this.deps.webStateDir);
    const workspace = registry.workspaces.find((item) => item.id === workspaceId);
    if (workspace === undefined) throw new ApiError('not_found');
    const validity = await verifyWorkspace(workspace, this.reservedDirs);
    if (!validity.ok) throw new ApiError('workspace_unavailable', { workspaceId });

    // 维护命令期间要求无运行中 turn/其他 command/知识写入；允许 idle runtime。
    for (const summary of this.deps.runtimeManager.runtimeSummary()) {
      if (summary.turnId !== undefined) throw new ApiError('session_busy', { sessionId: summary.sessionId });
    }
    try {
      const binding = await bindLegacyScope(this.deps.paths.dataDir, {
        legacyScopeId,
        workspaceHash: workspaceId,
        workspaceScopeId: `ws-${workspaceId}`,
        expectedRevision: revision,
      });
      this.invalidateRuntimeCaches();
      return { status: 200, body: { binding } };
    } catch (error) {
      this.rethrowScopeError(error);
    }
  }

  async unbindKnowledgeScope(workspaceId: string, body: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
    const legacyScopeId = body['legacyScopeId'];
    const revision = body['revision'];
    if (typeof legacyScopeId !== 'string' || typeof revision !== 'number') {
      throw new ApiError('invalid_request', { field: 'legacyScopeId' });
    }
    for (const summary of this.deps.runtimeManager.runtimeSummary()) {
      if (summary.turnId !== undefined) throw new ApiError('session_busy', { sessionId: summary.sessionId });
    }
    try {
      const unbinding = await unbindLegacyScope(this.deps.paths.dataDir, legacyScopeId, revision);
      this.invalidateRuntimeCaches();
      // 回滚信息：上一映射（如有）供用户以新 revision 重新提交。
      const map = await readScopeMap(this.deps.paths.dataDir);
      const previous = previousBinding(map, legacyScopeId);
      return { status: 200, body: { unbinding, ...(previous === undefined ? {} : { previous }) } };
    } catch (error) {
      this.rethrowScopeError(error);
    }
  }

  private rethrowScopeError(error: unknown): never {
    if (error instanceof ScopeMapError) {
      if (error.code === 'knowledge_scope_conflict') throw new ApiError('knowledge_scope_conflict');
      if (error.code === 'not_found') throw new ApiError('not_found');
      throw new ApiError('invalid_request');
    }
    throw error;
  }

  /** 提交绑定/解除后失效入口缓存：runtime 的 legacyScopes 在下次打开/命令时重新读取。 */
  private invalidateRuntimeCaches(): void {
    // 当前实现每次 /knowledge 命令都会重新读取映射（见 runtime-manager），此处无需额外动作。
  }
}

/** 把 SessionMeta 转成对外视图（不含内部字段）。 */
export function toMetaView(meta: SessionMeta): SessionMetaView {
  return {
    sessionId: meta.sessionId,
    workspaceId: meta.workspaceId,
    title: meta.title,
    titleSource: meta.titleSource,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    model: meta.model,
    modelHistory: meta.modelHistory,
    status: meta.status,
    entryCount: meta.entryCount,
    lastSeq: meta.lastSeq,
    truncated: meta.truncated,
    budget: meta.budget,
    ...(meta.lastError === undefined ? {} : { lastError: meta.lastError }),
  };
}

async function readSessionMetaSafe(
  webStateDir: string,
  workspaceId: string,
  sessionId: string,
): Promise<SessionMeta | undefined> {
  try {
    const file = path.join(webStateDir, 'workspaces', workspaceId, 'sessions', sessionId, 'meta.json');
    const meta = JSON.parse(await readFile(file, 'utf8')) as SessionMeta;
    if (meta.schemaVersion !== 1 || meta.sessionId !== sessionId) return undefined;
    return meta;
  } catch {
    return undefined;
  }
}

async function rmSessionDir(webStateDir: string, workspaceId: string, sessionId: string): Promise<void> {
  const { rm } = await import('node:fs/promises');
  await rm(path.join(webStateDir, 'workspaces', workspaceId, 'sessions', sessionId), { recursive: true, force: true });
}

/** 与 RuntimeManager.commandNameOf 等价，避免循环依赖直接调用静态方法。 */
function RuntimeManager_commandNameOf(text: string): string | undefined {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith('/')) return undefined;
  const match = /^\/([A-Za-z0-9_-]+)/.exec(trimmed);
  return match?.[1];
}

void deriveScope;
void ConfigServiceError;
void resolveWorkspaceDirectory;
void writeWorkspaceRegistry;
