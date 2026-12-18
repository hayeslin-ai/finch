/**
 * 运行时管理器（D3 / D4.1 / D5 / D6 / H1 / H2 / H5 / H7 / H9 / H14 / H16）。
 *
 * 职责：
 * - 每会话至多一个活跃 runtime（受控 worker + 会话核心）；活跃 ≤4，全局 SDK turn ≤2；
 * - 容量在任何异步 compose/prompt 之前同步预留；无空闲可卸载对象返回 capacity_busy；
 * - 状态机：idle → admitting → starting → running ↔ waiting → draining → idle
 *   （另有 command / closing / interrupted / error / persistence_error）；
 * - SDK 执行事实只认 agent_start / agent_settled；host 可发送状态还要求持久收尾完成；
 * - starting 超时（5 秒）fail-closed：拒绝 dialog、abort、终止旧 runtime、标记 interrupted；
 * - 工具执行、授权、审批、预算、脱敏、证据、持久化全部在宿主本进程完成；
 *   worker 只跑 SDK 轮次并经控制帧转发工具调用与 UI 对话框；
 * - StreamGuard 保护每个 assistant block 的已发送前缀（100ms 节流累计替换）；
 * - 预算由统一谓词 reconcileBudgetState 驱动，不在 dialog.resolve 中直接 resume。
 */
import path from 'node:path';

import type { ExtensionContext, ExtensionUIContext, ToolDefinition } from '../app/web-types.js';

import {
  createWebUiContext,
  shouldRunBudget,
  validateDialogResponse,
  type WebDialogRequest,
  type WebDialogResult,
  type WebUiHost,
} from '../app/web-ui.js';
import { buildHistorySeed, reservePlaceholders } from '../app/history-seed.js';
import { buildProviderModelProjection } from '../app/snapshot-provider.js';
import { createSessionCore, type SessionCore } from '../app/session-core.js';
import { loadConfig, type LoadedConfig } from '../config/load.js';
import type { AppPaths } from '../config/paths.js';
import type { ConfigSnapshot } from '../config/transaction.js';
import { QueryQuota } from '../core/query-quota.js';
import { parseUserInput } from '../cli/input.js';
import { createDiagnosisExtension } from '../agent/extension.js';
import { auditResultOf, toolSummaryOf } from '../agent/audit-summary.js';
import { StreamGuard } from '../security/stream-guard.js';
import { spawnWorkerClient, type WorkerClient } from '../agent/worker-client.js';
import {
  WORKER_PROTOCOL_VERSION,
  encodeFrame,
  type HostToWorkerFrame,
  type WorkerToHostFrame,
} from '../agent/worker-protocol.js';
import { homedir } from 'node:os';
import { ApiError } from './http-utils.js';
import {
  createBlockId,
  createUniqueId,
  initialMeta,
  WebSession,
  type SessionMeta,
  type TurnRecord,
} from './session-store.js';
import {
  LIMITS,
  truncateUtf8,
  utf8Bytes,
  type DialogResponse,
  type DialogView,
  type LiveEntry,
  type SessionEvent,
  type SnapshotSession,
  type TranscriptAssistantEntry,
  type TranscriptEntry,
  type TranscriptToolEntry,
} from './shared/protocol.js';

export type RuntimeState =
  | 'admitting'
  | 'starting'
  | 'running'
  | 'waiting'
  | 'command'
  | 'draining'
  | 'idle'
  | 'closing'
  | 'interrupted'
  | 'error'
  | 'persistence_error';

/** 返回给 HTTP 层的受理结果。 */
export interface AcceptedTurn {
  readonly disposition: 'started';
  readonly requestId: string;
  readonly turnId: string;
}

interface ActiveTurn {
  readonly turnId: string;
  readonly requestId: string;
  userBlockId: string | undefined;
  readonly epoch: string;
  state: RuntimeState;
  readonly startedAt: number;
  sdkStarted: boolean;
  cancelled: boolean;
  readonly terminalBlocks: Set<string>;
  assistantPhase: 'none' | 'active' | 'done';
  blockId?: string;
  guard?: ReturnType<typeof createStreamGuard>;
  rawText: string;
  rawThinking: string;
  guardText: string;
  guardThinking: string;
  patchBytes: number;
  patchTimer?: NodeJS.Timeout;
  lastPatchAt: number;
  /** 该 turn 已写入的 tool 块（toolCallId → 信息）。 */
  readonly toolBlocks: Map<string, { blockId: string; toolName: string; summary: string; startedAt: number }>;
  startingTimer?: NodeJS.Timeout;
  /** 是否由 /remote kickoff 发起。 */
  readonly kickoff: boolean;
  /** 受理结果 resolve（preflight 收到时）。 */
  accept: (result: AcceptedTurn) => void;
  reject: (error: Error) => void;
  /** 释放全局 SDK turn 名额（只生效一次）。 */
  releaseSlot: () => void;
  /** 用户条目是否已发送 durable final 事件（pending → final 只发生一次）。 */
  userFinalized: boolean;
}

interface PendingDialog {
  readonly dialogId: string;
  readonly view: DialogView;
  readonly request: WebDialogRequest;
  readonly resolve: (result: WebDialogResult) => void;
  timer?: NodeJS.Timeout;
  signal?: AbortSignal;
  onAbort?: () => void;
  resolved: boolean;
}

interface RuntimeEntry {
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly runtimeId: string;
  readonly epoch: string;
  readonly key: string;
  readonly session: WebSession;
  readonly core: SessionCore;
  readonly config: LoadedConfig;
  readonly modelLabel: string;
  readonly model: { readonly provider: string; readonly modelId: string };
  readonly workspacePath: string;
  readonly worker: WorkerClient;
  readonly uiContext: ExtensionUIContext;
  readonly extensionContext: ExtensionContext;
  readonly commands: Map<string, (args: string, ctx: ExtensionContext) => Promise<void>>;
  state: RuntimeState;
  activeTurn: ActiveTurn | undefined;
  commandId: string | undefined;
  commandRequestId: string | undefined;
  commandBusy: boolean;
  pendingDialogs: PendingDialog[];
  queuedDialogs: PendingDialog[];
  readonly resolvedDialogIds: Set<string>;
  readonly transcript: TranscriptEntry[];
  eventId: number;
  lastActivity: number;
  persistenceBroken: boolean;
  closing: boolean;
  cancelled: boolean;
  sdkTurnActive: boolean;
  aborting: boolean;
  stopping: Promise<void> | undefined;
  /** 由宿主捕获的 sendUserMessage（/remote kickoff）。 */
  capturedKickoff: string | undefined;
  /** worker 帧处理的串行队列：保证 message-end 的持久写入先于 agent-settled 的结算。 */
  frameTail: Promise<void>;
}

export interface RuntimeManagerHost {
  readonly paths: AppPaths;
  readonly webStateDir: string;
  readonly serverEpoch: string;
  readonly broadcast: (event: SessionEvent) => void;
  readonly readSnapshot: () => Promise<ConfigSnapshot>;
  readonly workspacePath: (workspaceId: string) => string | undefined;
  readonly isShuttingDown: () => boolean;
  readonly log?: (line: string) => void;
  /** 测试注入的 worker 工厂；省略时使用真实子进程。 */
  readonly spawnWorker?: (options: { readonly cwd: string }) => WorkerClient;
  /** 请求账本 outcome 记录（可选）。 */
  readonly recordOutcome?: (requestId: string, outcome: unknown) => Promise<void>;
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** withTimeout：超时后返回 undefined，不取消底层 promise（由调用方继续兜底）。 */
async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  if (ms <= 0) return undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** 构造 StreamGuard。 */
function createStreamGuard(redactor: SessionCore['redactor']): StreamGuard {
  return new StreamGuard(redactor);
}

/** 构造 ExtensionContext（host 侧工具执行与命令处理器使用）。 */
function buildExtensionContext(input: {
  readonly cwd: string;
  readonly ui: ExtensionUIContext;
  readonly hasUI: boolean;
  readonly sessionManager: unknown;
  readonly isIdle: () => boolean;
  readonly abort: () => void;
  readonly getContextUsage?: () => undefined;
}): ExtensionContext {
  return {
    ui: input.ui,
    mode: 'rpc',
    hasUI: input.hasUI,
    cwd: input.cwd,
    sessionManager: input.sessionManager as ExtensionContext['sessionManager'],
    modelRegistry: {} as ExtensionContext['modelRegistry'],
    model: undefined,
    scopedModels: [],
    isIdle: input.isIdle,
    isProjectTrusted: () => false,
    signal: undefined,
    abort: input.abort,
    hasPendingMessages: () => false,
    shutdown: () => undefined,
    getContextUsage: () => undefined,
    compact: () => undefined,
    getSystemPrompt: () => '',
  };
}

export class RuntimeManager {
  private readonly runtimes = new Map<string, RuntimeEntry>();
  private readonly workspacePaths = new Map<string, string>();
  private readonly shortLocks = new Map<string, Promise<void>>();
  private readonly keyBySession = new Map<string, string>();
  private globalTurns = 0;

  constructor(private readonly host: RuntimeManagerHost) {}

  // ---------------------------------------------------------------------------
  // 基础查询
  // ---------------------------------------------------------------------------

  private emit(entry: RuntimeEntry, event: Record<string, unknown>): void {
    entry.eventId += 1;
    const full = {
      ...event,
      serverEpoch: this.host.serverEpoch,
      sessionId: entry.sessionId,
      workspaceId: entry.workspaceId,
      epoch: entry.epoch,
      eventId: entry.eventId,
    } as SessionEvent;
    try {
      this.host.broadcast(full);
    } catch (error) {
      this.host.log?.(`broadcast failed: ${error instanceof Error ? error.name : 'unknown'}`);
    }
  }

  stats(): { readonly activeRuntimes: number; readonly globalTurns: number; readonly pendingDialogs: number } {
    let pendingDialogs = 0;
    for (const entry of this.runtimes.values()) {
      pendingDialogs += entry.pendingDialogs.length + entry.queuedDialogs.length;
    }
    return { activeRuntimes: this.runtimes.size, globalTurns: this.globalTurns, pendingDialogs };
  }

  snapshotSessions(): readonly SnapshotSession[] {
    const list: SnapshotSession[] = [];
    for (const entry of this.runtimes.values()) {
      const activeBlockIds: string[] = [];
      const turn = entry.activeTurn;
      if (turn !== undefined) {
        if (turn.userBlockId !== undefined) activeBlockIds.push(turn.userBlockId);
        if (turn.blockId !== undefined) activeBlockIds.push(turn.blockId);
        for (const block of turn.toolBlocks.values()) activeBlockIds.push(block.blockId);
      }
      list.push({
        sessionId: entry.sessionId,
        workspaceId: entry.workspaceId,
        epoch: entry.epoch,
        eventId: entry.eventId,
        activeBlockIds,
        turnState: turn?.state ?? entry.state,
        ...(turn === undefined ? {} : { turnId: turn.turnId }),
        pendingDialogs: entry.pendingDialogs.map((dialog) => dialog.view),
      });
    }
    return list;
  }

  pendingDialogs(): readonly DialogView[] {
    const views: DialogView[] = [];
    for (const entry of this.runtimes.values()) {
      for (const dialog of entry.pendingDialogs) views.push(dialog.view);
    }
    return views;
  }

  hasActivity(): boolean {
    for (const entry of this.runtimes.values()) {
      if (entry.activeTurn !== undefined || entry.commandBusy) return true;
      if (entry.pendingDialogs.length > 0 || entry.queuedDialogs.length > 0) return true;
      if (entry.state === 'starting' || entry.state === 'admitting' || entry.state === 'draining') return true;
    }
    return false;
  }

  getRuntime(sessionId: string): RuntimeEntry | undefined {
    const key = this.keyBySession.get(sessionId);
    return key === undefined ? undefined : this.runtimes.get(key);
  }

  /** 记录工作区路径索引（由 routes 在注册/扫描时调用）。 */
  registerWorkspacePath(workspaceId: string, workspacePath: string): void {
    this.workspacePaths.set(workspaceId, workspacePath);
  }

  /** 活跃 runtime 的公开状态摘要（routes 判断活跃/维护命令用）。 */
  runtimeSummary(): ReadonlyArray<{
    readonly sessionId: string;
    readonly workspaceId: string;
    readonly runtimeId: string;
    readonly state: RuntimeState;
    readonly turnId?: string;
    readonly commandId?: string;
  }> {
    return [...this.runtimes.values()].map((entry) => ({
      sessionId: entry.sessionId,
      workspaceId: entry.workspaceId,
      runtimeId: entry.runtimeId,
      state: entry.state,
      ...(entry.activeTurn === undefined ? {} : { turnId: entry.activeTurn.turnId }),
      ...(entry.commandId === undefined ? {} : { commandId: entry.commandId }),
    }));
  }

  isSessionBusy(sessionId: string): boolean {
    const entry = this.getRuntime(sessionId);
    if (entry === undefined) return false;
    return entry.activeTurn !== undefined || entry.commandBusy || entry.pendingDialogs.length > 0 || entry.queuedDialogs.length > 0;
  }

  /** 关闭/删除前目标匹配检查（D3：只停止原目标）。 */
  runtimeIdOf(sessionId: string): string | undefined {
    return this.getRuntime(sessionId)?.runtimeId;
  }

  // ---------------------------------------------------------------------------
  // 容量
  // ---------------------------------------------------------------------------

  private reserveTurnSlot(): { ok: true; release: () => void } | { ok: false; error: ApiError } {
    if (this.globalTurns >= LIMITS.GLOBAL_TURNS) {
      return { ok: false, error: new ApiError('global_busy', { activeSessions: this.busySessionIds() }) };
    }
    this.globalTurns += 1;
    let released = false;
    return {
      ok: true,
      release: () => {
        if (!released) {
          released = true;
          this.globalTurns = Math.max(0, this.globalTurns - 1);
        }
      },
    };
  }

  private busySessionIds(): string[] {
    return [...this.runtimes.values()]
      .filter((entry) => entry.activeTurn !== undefined || entry.commandBusy)
      .map((entry) => entry.sessionId);
  }

  private async withShortLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.shortLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.shortLocks.set(key, previous.then(() => gate));
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async unloadOneIdle(exceptKey: string): Promise<boolean> {
    const candidates = [...this.runtimes.values()]
      .filter(
        (entry) =>
          entry.key !== exceptKey &&
          entry.state === 'idle' &&
          entry.activeTurn === undefined &&
          !entry.commandBusy &&
          entry.pendingDialogs.length === 0 &&
          entry.queuedDialogs.length === 0,
      )
      .sort((a, b) => a.lastActivity - b.lastActivity);
    const victim = candidates[0];
    if (victim === undefined) return false;
    await this.closeRuntime(victim, 'evicted');
    return true;
  }

  private async ensureCapacity(exceptKey: string): Promise<void> {
    while (this.runtimes.size >= LIMITS.ACTIVE_RUNTIMES) {
      const unloaded = await this.unloadOneIdle(exceptKey);
      if (!unloaded) {
        throw new ApiError('capacity_busy', {
          activeSessions: [...this.runtimes.values()].map((entry) => entry.sessionId),
        });
      }
    }
  }

  /**
   * 关闭全部空闲 runtime（配置保存后调用）：下一次发消息将以新 ConfigSnapshot 重新创建，
   * 使模型/网关/密钥等配置变更对已有会话生效；进行中的 turn/命令/对话框不会被中断。
   */
  async closeAllIdleRuntimes(reason = 'config-changed'): Promise<number> {
    let count = 0;
    for (const entry of [...this.runtimes.values()]) {
      if (
        entry.state === 'idle' &&
        entry.activeTurn === undefined &&
        !entry.commandBusy &&
        entry.pendingDialogs.length === 0 &&
        entry.queuedDialogs.length === 0
      ) {
        await this.closeRuntime(entry, reason);
        count += 1;
      }
    }
    return count;
  }

  async unloadIdleRuntimes(now = Date.now()): Promise<number> {
    let count = 0;
    for (const entry of [...this.runtimes.values()]) {
      if (
        entry.state === 'idle' &&
        entry.activeTurn === undefined &&
        !entry.commandBusy &&
        entry.pendingDialogs.length === 0 &&
        now - entry.lastActivity > LIMITS.IDLE_UNLOAD_MS
      ) {
        await this.closeRuntime(entry, 'idle-unload');
        count += 1;
      }
    }
    return count;
  }

  // ---------------------------------------------------------------------------
  // Runtime 创建
  // ---------------------------------------------------------------------------

  private runtimeKey(workspaceId: string, sessionId: string): string {
    return `${workspaceId}/${sessionId}`;
  }

  /**
   * 打开（激活）会话：创建 runtime 并播种；查看 transcript 不需要调用本方法。
   *
   * 配置快照在会话短锁外取得（配置锁先取得先释放），再在短锁内复核状态（D3 / D8）。
   */
  async openSession(input: {
    readonly workspaceId: string;
    readonly sessionId: string;
    readonly model: { readonly provider: string; readonly modelId: string };
    readonly workspacePath: string;
    readonly modelHistory?: Array<{ from: string; to: string; at: string; reason: string }>;
    readonly expectedRuntimeId?: string;
  }): Promise<RuntimeEntry> {
    const key = this.runtimeKey(input.workspaceId, input.sessionId);
    const existing = this.runtimes.get(key);
    if (existing !== undefined) {
      existing.lastActivity = Date.now();
      return existing;
    }
    const snapshot = await this.host.readSnapshot();
    return this.withShortLock(key, async () => {
      const again = this.runtimes.get(key);
      if (again !== undefined) {
        again.lastActivity = Date.now();
        return again;
      }
      await this.ensureCapacity(key);

      let session: WebSession;
      try {
        session = await WebSession.open(this.host.webStateDir, input.workspaceId, input.sessionId);
      } catch (error) {
        if (error instanceof Error && error.name === 'SessionCorruptionError') {
          throw new ApiError('persistence_error', { reason: 'session_corrupt' });
        }
        throw new ApiError('not_found');
      }
      if (session.meta.truncated) {
        // 已标记截断：只读查看可用，激活按持久错误处理（拒绝新诊断）。
        throw new ApiError('transcript_limit');
      }

      const entry = await this.createRuntimeEntry(session, snapshot, input.model, input.workspacePath);
      this.runtimes.set(key, entry);
      this.keyBySession.set(input.sessionId, key);
      await this.applyInterruptedRecovery(entry);
      return entry;
    });
  }

  /** 为新建会话创建 runtime（会话 meta 由调用方先创建并传入）。 */
  async createRuntimeForSession(input: {
    readonly workspaceId: string;
    readonly sessionId: string;
    readonly model: { readonly provider: string; readonly modelId: string };
    readonly workspacePath: string;
    readonly snapshot: ConfigSnapshot;
  }): Promise<RuntimeEntry> {
    const key = this.runtimeKey(input.workspaceId, input.sessionId);
    return this.withShortLock(key, async () => {
      const existing = this.runtimes.get(key);
      if (existing !== undefined) {
        return existing;
      }
      await this.ensureCapacity(key);
      const session = await WebSession.open(this.host.webStateDir, input.workspaceId, input.sessionId);
      const entry = await this.createRuntimeEntry(session, input.snapshot, input.model, input.workspacePath);
      this.runtimes.set(key, entry);
      this.keyBySession.set(input.sessionId, key);
      return entry;
    });
  }

  private async createRuntimeEntry(
    session: WebSession,
    snapshot: ConfigSnapshot,
    model: { readonly provider: string; readonly modelId: string },
    workspacePath: string,
  ): Promise<RuntimeEntry> {
    const config = await this.buildConfigFromSnapshot(snapshot, workspacePath, model);
    const quota = new QueryQuota({
      maxQueries: session.meta.budget.maxQueries,
      initialUsed: Math.max(
        session.meta.budget.queriesUsed,
        ...session.turnRecords
          .filter((turn): turn is Extract<TurnRecord, { type: 'query.reserve' }> => turn.type === 'query.reserve')
          .map((turn) => turn.newQueriesUsed),
        0,
      ),
      port: {
        reserve: async (attempt) => {
          try {
            // grantGeneration 只是代次，不参与新次数计算；新次数由 QueryQuota 已递增的 used 决定。
            const used = quotaRef.current.usedCount;
            const result = await session.reserveQueryAttempt({
              attemptId: attempt.attemptId,
              turnId: activeTurnIdRef.current ?? attempt.turnId,
              newQueriesUsed: used,
            });
            return { ok: true, queriesUsed: result.queriesUsed };
          } catch {
            return { ok: false, message: '查询配额持久化失败，已拒绝本次远程查询' };
          }
        },
      },
    });
    const quotaRef = { current: quota };
    const activeTurnIdRef: { current: string | undefined } = { current: undefined };

    const modelLabel = `${model.provider}/${model.modelId}`;
    const entryRef: { current?: RuntimeEntry } = {};

    const capturedKickoffRef: { current: string | undefined } = { current: undefined };
    const uiHost: WebUiHost = {
      requestDialog: (request, options) => this.enqueueDialog(entryRef, request, options),
      notify: (message, level) => {
        const entry = entryRef.current;
        if (entry === undefined) return;
        const text = entry.core.redactor.redact(message);
        void this.appendNotice(entry, truncateUtf8(text, LIMITS.NOTICE_MAX), level);
      },
      setStatus: () => undefined,
      reconcile: () => {
        if (entryRef.current !== undefined) this.reconcileBudgetState(entryRef.current);
      },
    };
    const uiContext = createWebUiContext(uiHost);

    const core = await createSessionCore({
      config,
      paths: this.host.paths,
      sessionId: session.meta.sessionId,
      totalMs: session.meta.budget.totalMs,
      consumedMs: session.meta.budget.consumedMs,
      queryQuota: quota,
      canDispatchRemote: () => this.canDispatchRemote(entryRef.current),
      recorderStateDir: this.host.webStateDir,
      initialEventSeq: await session.nextEventSeq(),
    });

    const sessionManagerShim = {
      getEntries: () => [],
      buildSessionContext: () => ({ messages: [] }),
    };
    const extensionContext = buildExtensionContext({
      cwd: config.repoRoot,
      ui: uiContext,
      hasUI: true,
      sessionManager: sessionManagerShim,
      isIdle: () => entryRef.current?.activeTurn === undefined,
      abort: () => {
        const entry = entryRef.current;
        if (entry?.activeTurn !== undefined) {
          void this.abortTurn(entry, entry.activeTurn.turnId, entry.activeTurn.requestId);
        }
      },
    });

    // 在宿主侧装配同一扩展工厂以取得命令处理器（/remote、/remote-close、/knowledge、/audit）；
    // 这是同一份代码，不是重写：worker 内扩展仅负责输入钩子与消息出口复核。
    const commands = new Map<string, (args: string, ctx: ExtensionContext) => Promise<void>>();
    const piShim = {
      on: () => undefined,
      registerCommand: (
        name: string,
        definition: { handler: (args: string, ctx: ExtensionContext) => Promise<void> },
      ) => {
        commands.set(name, definition.handler);
      },
      sendUserMessage: (text: string): Promise<void> => {
        // kickoff 内嵌用户诉求：进入模型前经同一会话 Redactor 脱敏（与 CLI input 钩子等价）。
        capturedKickoffRef.current = entryRef.current?.core.redactor.redact(text) ?? '';
        return Promise.resolve();
      },
    };
    const extensionFactory = createDiagnosisExtension({
      paths: this.host.paths,
      remote: core.remoteSettings,
      remoteAccess: core.remoteAccess,
      remoteGate: core.remoteGate,
      knowledge: {
        dataDir: this.host.paths.dataDir,
        scopeId: session.meta.workspaceId,
        ...(await this.legacyScopesFor(session.meta.workspaceId)),
      },
      budget: core.budget,
      evidence: core.evidence,
      redactor: core.redactor,
      attachments: core.attachments,
      recorder: core.recorder,
      serviceId: config.serviceId,
      modelLabel,
      audit: core.audit,
      preparedInput: true,
    });
    extensionFactory(piShim as never);

    const entry: RuntimeEntry = {
      sessionId: session.meta.sessionId,
      workspaceId: session.meta.workspaceId,
      runtimeId: createUniqueId('rt'),
      epoch: createUniqueId('ep'),
      key: this.runtimeKey(session.meta.workspaceId, session.meta.sessionId),
      session,
      core,
      config,
      modelLabel,
      model,
      workspacePath,
      worker: undefined as unknown as WorkerClient,
      uiContext,
      extensionContext,
      commands,
      state: 'idle',
      activeTurn: undefined,
      commandId: undefined,
      commandRequestId: undefined,
      commandBusy: false,
      pendingDialogs: [],
      queuedDialogs: [],
      resolvedDialogIds: new Set(),
      transcript: [],
      eventId: 0,
      lastActivity: Date.now(),
      persistenceBroken: false,
      closing: false,
      cancelled: false,
      sdkTurnActive: false,
      aborting: false,
      stopping: undefined,
      capturedKickoff: undefined,
      frameTail: Promise.resolve(),
    };
    entryRef.current = entry;
    // 宿主捕获的 /remote kickoff：由 handleCommand 在命令处理器返回后读取。
    (entry as { capturedKickoffHolder?: { current: string | undefined } }).capturedKickoffHolder = capturedKickoffRef;

    const projection = buildProviderModelProjection(snapshot, model.provider, model.modelId);
    if (projection === undefined) {
      throw new ApiError('model_unavailable', {
        candidates: snapshot.candidates.map((candidate) => `${candidate.provider}/${candidate.modelId}`),
      });
    }

    // 历史播种（D4 / H6）：基于已持久 transcript + turns journal。
    const seed = buildHistorySeed({
      entries: session.transcriptEntries(),
      turns: session.turnRecords,
      modelLabel: session.meta.model === null ? null : `${session.meta.model.provider}/${session.meta.model.modelId}`,
      modelHistory: session.meta.modelHistory,
      consumedMs: session.meta.budget.consumedMs,
      queriesUsed: session.meta.budget.queriesUsed,
      ...(this.modelContextWindow(snapshot, model) === undefined
        ? {}
        : { contextWindow: this.modelContextWindow(snapshot, model) as number }),
    });
    const reserved = reservePlaceholders(core.redactor, [seed.text]);
    if (!reserved.ok) {
      throw new ApiError('persistence_error', { reason: 'placeholder_reserve_limit' });
    }

    const worker =
      this.host.spawnWorker?.({ cwd: config.repoRoot }) ??
      spawnWorkerClient({ cwd: config.repoRoot, env: { HOME: homedir() } });
    (entry as { worker: WorkerClient }).worker = worker;

    const ready = this.initWorker(entry, projection, seed.text);
    try {
      await ready;
    } catch (error) {
      worker.kill();
      await this.safeDisposeCore(entry);
      throw new ApiError('send_failed', { reason: error instanceof Error ? error.message : 'worker init failed' });
    }
    // 初始 transcript 缓存（仅当前窗口；按 blockId 补查走持久文件）。
    entry.transcript.push(...session.transcriptEntries());
    return entry;
  }

  private async legacyScopesFor(workspaceId: string): Promise<{ legacyScopes?: readonly string[] }> {
    try {
      const { readScopeMap, readableScopes } = await import('../knowledge/scope-map.js');
      const map = await readScopeMap(this.host.paths.dataDir);
      const scopes = readableScopes(map, workspaceId, workspaceId).filter((scope) => scope !== workspaceId);
      return scopes.length > 0 ? { legacyScopes: scopes } : {};
    } catch {
      return {};
    }
  }

  private modelContextWindow(
    snapshot: ConfigSnapshot,
    model: { provider: string; modelId: string },
  ): number | undefined {
    const providers = snapshot.modelsDocument['providers'] as
      | Record<string, { models?: Array<{ id?: string; contextWindow?: number }> }>
      | undefined;
    const definition = providers?.[model.provider]?.models?.find((item) => item.id === model.modelId);
    return typeof definition?.contextWindow === 'number' && definition.contextWindow > 0
      ? definition.contextWindow
      : undefined;
  }

  private async buildConfigFromSnapshot(
    snapshot: ConfigSnapshot,
    repoRoot: string,
    model: { provider: string; modelId: string },
  ): Promise<LoadedConfig> {
    const values = new Map(snapshot.values);
    values.set('REPO_ROOT', repoRoot);
    values.set('SERVICE_ID', path.basename(repoRoot) || 'unknown-service');
    const { parseLimits } = await import('../config/limits.js');
    const parsed = parseLimits(values);
    return {
      values,
      limits: parsed.limits,
      model,
      modelAutoSelected: false,
      repoRoot,
      serviceId: path.basename(repoRoot) || 'unknown-service',
      issues: [],
      warnings: [],
      pathChecks: snapshot.pathChecks,
      available: {
        base: snapshot.unsafeReasons.length === 0,
        local: true,
        remote: snapshot.values.get('JUMP_HOST') !== undefined,
      },
      snapshot,
    };
  }

  private initWorker(
    entry: RuntimeEntry,
    projection: NonNullable<ReturnType<typeof buildProviderModelProjection>>,
    seedText: string,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('worker 初始化超时'));
      }, LIMITS.STARTING_TIMEOUT_MS);
      timer.unref?.();
      let settled = false;
      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error === undefined) resolve();
        else reject(error);
      };
      entry.worker.onFrame((frame) => {
        if (frame.type === 'ready') {
          finish();
          return;
        }
        if (frame.type === 'init-failed') {
          finish(new Error(frame.reason));
          return;
        }
        // init 之后的事件帧按到达顺序串行处理：
        // message-start/update/end 的持久写入必须先于 agent-settled 结算完成，
        // 否则 meta 可能先变为 idle 而尾部 notice/终态块尚未落盘（读到的窗口不完整）。
        entry.frameTail = entry.frameTail
          .then(() => this.onWorkerFrame(entry, frame))
          .catch(() => undefined);
      });
      entry.worker.onExit(() => {
        finish(new Error('worker 提前退出'));
        if (settled) {
          this.onWorkerExit(entry);
        }
      });
      const initFrame: HostToWorkerFrame = {
        v: 1,
        type: 'init',
        paths: this.host.paths,
        repoRoot: entry.config.repoRoot,
        serviceId: entry.config.serviceId,
        sessionId: entry.sessionId,
        model: projection,
        modelLabel: entry.modelLabel,
        seedText,
        tools: entry.core.tools.map((tool) => ({
          name: tool.name,
          label: tool.label,
          description: tool.description,
          parametersSchema: tool.parameters as unknown as Record<string, unknown>,
        })),
        evidenceIds: entry.core.evidence.all().map((item) => ({ id: item.id, sourceKind: item.sourceKind })),
      };
      if (!entry.worker.send(initFrame)) {
        finish(new Error('无法发送初始化帧'));
      }
    });
  }

  private async safeDisposeCore(entry: RuntimeEntry): Promise<void> {
    try {
      await entry.core.remoteAccess.dispose();
    } catch {
      // 忽略。
    }
    try {
      entry.core.budget.cancel();
    } catch {
      // 忽略。
    }
    try {
      await entry.core.recorder.flush();
    } catch {
      // 忽略。
    }
  }

  private async applyInterruptedRecovery(entry: RuntimeEntry): Promise<void> {
    const turns = entry.session.turnRecords;
    const settled = new Set(turns.filter((turn) => turn.type === 'turn.settled').map((turn) => turn.turnId));
    const prepared = turns.filter(
      (turn): turn is Extract<TurnRecord, { type: 'turn.prepare' }> => turn.type === 'turn.prepare',
    );
    const dangling = prepared.filter((turn) => !settled.has(turn.turnId));
    if (dangling.length === 0) return;
    // 有无法确认结束的已启动 turn：保守消耗其全部剩余探查时间（只允许总结）。
    const remaining = entry.session.meta.budget.totalMs - entry.session.meta.budget.consumedMs;
    if (remaining > 0) {
      try {
        await entry.session.updateMeta((meta) => ({
          ...meta,
          budget: {
            ...meta.budget,
            consumedMs: Math.min(meta.budget.totalMs, meta.budget.consumedMs + remaining),
          },
        }));
      } catch {
        entry.persistenceBroken = true;
        this.markPersistenceError(entry);
        return;
      }
    }
    for (const turn of dangling) {
      try {
        await entry.session.appendTurn({
          schemaVersion: 1,
          type: 'turn.settled',
          at: new Date().toISOString(),
          turnId: turn.turnId,
          status: 'aborted',
          consumedMs: entry.session.meta.budget.consumedMs,
          queriesUsed: entry.session.meta.budget.queriesUsed,
        });
      } catch {
        entry.persistenceBroken = true;
        this.markPersistenceError(entry);
        return;
      }
    }
    try {
      const saved = await entry.session.appendTranscript((seq, at) => ({
        schemaVersion: 1,
        seq,
        at,
        workspaceId: entry.workspaceId,
        sessionId: entry.sessionId,
        epoch: entry.epoch,
        blockId: createBlockId(),
        type: 'notice',
        source: 'host',
        status: 'final',
        content: `服务上次退出时有 ${String(dangling.length)} 个未完成轮次，已标记为中断；其用户输入未获答复。`,
        level: 'warning',
      }));
      entry.transcript.push(saved);
      this.emit(entry, { type: 'entry.final', entry: saved });
    } catch {
      entry.persistenceBroken = true;
      this.markPersistenceError(entry);
    }
  }

  // ---------------------------------------------------------------------------
  // 关闭 / 释放
  // ---------------------------------------------------------------------------

  async closeRuntime(entry: RuntimeEntry, reason: string): Promise<void> {
    if (entry.stopping !== undefined) {
      return entry.stopping;
    }
    entry.closing = true;
    if (entry.state !== 'persistence_error') {
      entry.state = 'closing';
    }
    entry.stopping = (async () => {
      // 1. 拒绝所有 dialog
      this.rejectAllDialogs(entry);
      // 2. abort 当前 turn
      if (entry.activeTurn !== undefined) {
        await this.abortTurn(entry, entry.activeTurn.turnId, entry.activeTurn.requestId, 'close');
      }
      // 3. flush 持久写入（上限 3 秒）
      await withTimeout(
        entry.session
          .flush()
          .then(() => entry.core.recorder.flush())
          .catch(() => undefined),
        LIMITS.FLUSH_WAIT_MS,
      );
      // 4. 释放远程与 worker（单次上限 2 秒）
      try {
        entry.core.budget.cancel();
      } catch {
        // 忽略。
      }
      await withTimeout(
        (async () => {
          try {
            await entry.core.remoteAccess.dispose();
          } catch {
            // 忽略。
          }
        })(),
        LIMITS.DISPOSE_WAIT_MS,
      );
      await withTimeout(this.terminateWorker(entry), LIMITS.DISPOSE_WAIT_MS);
      // 5. 清理内存索引（记录保留）。
      this.runtimes.delete(entry.key);
      if (this.keyBySession.get(entry.sessionId) === entry.key) {
        this.keyBySession.delete(entry.sessionId);
      }
      entry.lastActivity = Date.now();
      void reason;
    })();
    return entry.stopping;
  }

  private async terminateWorker(entry: RuntimeEntry): Promise<void> {
    const worker = entry.worker;
    if (worker === undefined || worker.exited) return;
    const exited = new Promise<void>((resolve) => {
      worker.onExit(() => resolve());
    });
    try {
      worker.send({ v: 1, type: 'dispose' });
    } catch {
      // 忽略。
    }
    const done = await withTimeout(exited, LIMITS.DISPOSE_WAIT_MS);
    if (done === undefined) {
      worker.kill();
    }
  }

  private onWorkerExit(entry: RuntimeEntry): void {
    if (entry.closing) return;
    // worker 异常退出：未完成 turn 标记 interrupted 并释放资源。
    const turn = entry.activeTurn;
    if (turn !== undefined) {
      void this.finalizeTurn(entry, turn, 'error', 'worker 异常退出');
    }
    entry.state = 'error';
    entry.lastActivity = Date.now();
  }

  /** 全局关闭：对所有活跃 runtime 并行关闭（各自有界，总 deadline 由 server 控制）。 */
  async closeAll(reason: string): Promise<void> {
    const entries = [...this.runtimes.values()];
    await Promise.all(entries.map((entry) => this.closeRuntime(entry, reason).catch(() => undefined)));
  }

  // ---------------------------------------------------------------------------
  // 对话框与预算谓词
  // ---------------------------------------------------------------------------

  private rejectAllDialogs(entry: RuntimeEntry): void {
    for (const dialog of [...entry.pendingDialogs, ...entry.queuedDialogs]) {
      if (dialog.resolved) continue;
      dialog.resolved = true;
      if (dialog.timer !== undefined) clearTimeout(dialog.timer);
      if (dialog.signal !== undefined && dialog.onAbort !== undefined) {
        dialog.signal.removeEventListener('abort', dialog.onAbort);
      }
      entry.resolvedDialogIds.add(dialog.dialogId);
      dialog.resolve({ kind: 'cancelled' });
      this.emit(entry, { type: 'dialog.resolved', dialogId: dialog.dialogId, response: { kind: 'cancelled' } });
    }
    entry.pendingDialogs = [];
    entry.queuedDialogs = [];
    this.reconcileBudgetState(entry);
  }

  reconcileBudgetState(entry: RuntimeEntry): void {
    const pending = entry.pendingDialogs.length + entry.queuedDialogs.length;
    const shouldRun = shouldRunBudget({
      sdkTurnActive: entry.sdkTurnActive,
      pendingDialogs: pending,
      closing: entry.closing || this.host.isShuttingDown(),
      cancelled: entry.cancelled || entry.core.budget.snapshot().phase === 'cancelled',
      remainingMs: entry.core.budget.remainingMs(),
    });
    if (shouldRun) {
      entry.core.budget.start();
      entry.core.budget.resume();
    } else {
      entry.core.budget.pause();
    }
  }

  private enqueueDialog(
    entryRef: { current?: RuntimeEntry },
    request: WebDialogRequest,
    options: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ): Promise<WebDialogResult> {
    const entry = entryRef.current;
    const deny = (): WebDialogResult =>
      request.kind === 'confirm' ? { kind: 'confirm', confirmed: false } : { kind: 'cancelled' };
    if (entry === undefined || entry.closing || this.host.isShuttingDown() || entry.cancelled) {
      return Promise.resolve(deny());
    }
    const dialogId = createUniqueId('dlg');
    const timeoutMs = options.timeoutMs ?? LIMITS.DIALOG_MAX_TIMEOUT_MS;
    const expiresAt = Date.now() + timeoutMs;
    const turn = entry.activeTurn;
    return new Promise<WebDialogResult>((resolve) => {
      const dialog: PendingDialog = {
        dialogId,
        request,
        resolve,
        view: {
          dialogId,
          kind: request.kind,
          title: truncateUtf8(request.title, 4096),
          ...(request.message === undefined ? {} : { message: truncateUtf8(request.message, 16 * 1024) }),
          ...(request.options === undefined
            ? {}
            : { options: request.options.map((item) => truncateUtf8(item, 512)) }),
          ...(request.placeholder === undefined ? {} : { placeholder: truncateUtf8(request.placeholder, 512) }),
          ...(request.prefill === undefined ? {} : { prefill: truncateUtf8(request.prefill, 4096) }),
          expiresAt,
          sessionId: entry.sessionId,
          workspaceId: entry.workspaceId,
          epoch: entry.epoch,
          ...(turn === undefined ? {} : { turnId: turn.turnId }),
          ...(entry.commandId === undefined ? {} : { commandId: entry.commandId }),
        },
        resolved: false,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      };
      const timer = setTimeout(() => {
        this.resolveDialog(entry, dialogId, { kind: 'cancelled' });
      }, timeoutMs);
      timer.unref?.();
      dialog.timer = timer;
      if (options.signal !== undefined) {
        dialog.onAbort = () => {
          this.resolveDialog(entry, dialogId, { kind: 'cancelled' });
        };
        options.signal.addEventListener('abort', dialog.onAbort, { once: true });
      }
      if (entry.pendingDialogs.length === 0) {
        entry.pendingDialogs.push(dialog);
        this.emit(entry, { type: 'dialog.request', dialog: dialog.view });
      } else {
        // 同会话第二个排队；queued 也计入 pending（预算暂停）。
        entry.queuedDialogs.push(dialog);
      }
      this.reconcileBudgetState(entry);
    });
  }

  /** 在不指定会话的入口按 dialogId 定位并应答（D11 POST /api/ui-response）。 */
  resolveDialogGlobally(dialogId: string, body: Record<string, unknown>): DialogResponse & { readonly sessionId: string } {
    for (const entry of this.runtimes.values()) {
      const found = [...entry.pendingDialogs, ...entry.queuedDialogs].some((item) => item.dialogId === dialogId);
      if (found) {
        const response = this.resolveDialogById(entry.sessionId, dialogId, body);
        return { ...response, sessionId: entry.sessionId };
      }
      if (entry.resolvedDialogIds.has(dialogId)) {
        throw new ApiError('dialog_resolved');
      }
    }
    throw new ApiError('dialog_not_found');
  }

  /** 前端答复入口：首个答复生效，其余 409 dialog_resolved，未知/过期 404 dialog_not_found。 */
  resolveDialogById(sessionId: string, dialogId: string, body: Record<string, unknown>): DialogResponse {
    const entry = this.getRuntime(sessionId);
    if (entry === undefined) {
      throw new ApiError('dialog_not_found');
    }
    const dialog = [...entry.pendingDialogs, ...entry.queuedDialogs].find((item) => item.dialogId === dialogId);
    if (dialog === undefined) {
      if (entry.resolvedDialogIds.has(dialogId)) {
        throw new ApiError('dialog_resolved');
      }
      throw new ApiError('dialog_not_found');
    }
    if (dialog.resolved) {
      throw new ApiError('dialog_resolved');
    }
    const validated = validateDialogResponse(dialog.request, body);
    if ('error' in validated) {
      throw new ApiError('invalid_request', { field: 'value' });
    }
    this.resolveDialog(entry, dialogId, validated);
    return validated;
  }

  private resolveDialog(entry: RuntimeEntry, dialogId: string, response: WebDialogResult): void {
    let dialog: PendingDialog | undefined;
    const pendingIndex = entry.pendingDialogs.findIndex((item) => item.dialogId === dialogId);
    if (pendingIndex >= 0) {
      dialog = entry.pendingDialogs.splice(pendingIndex, 1)[0];
      // 下一个排队对话框进入待响应队列。
      const next = entry.queuedDialogs.shift();
      if (next !== undefined) {
        entry.pendingDialogs.push(next);
        this.emit(entry, { type: 'dialog.request', dialog: next.view });
      }
    } else {
      const queuedIndex = entry.queuedDialogs.findIndex((item) => item.dialogId === dialogId);
      if (queuedIndex >= 0) {
        dialog = entry.queuedDialogs.splice(queuedIndex, 1)[0];
      }
    }
    if (dialog === undefined || dialog.resolved) return;
    dialog.resolved = true;
    if (dialog.timer !== undefined) clearTimeout(dialog.timer);
    if (dialog.signal !== undefined && dialog.onAbort !== undefined) {
      dialog.signal.removeEventListener('abort', dialog.onAbort);
    }
    entry.resolvedDialogIds.add(dialogId);
    dialog.resolve(response);
    const wire: DialogResponse =
      response.kind === 'confirm'
        ? { kind: 'confirm', confirmed: response.confirmed }
        : response.kind === 'select'
          ? { kind: 'select', value: response.value }
          : response.kind === 'input'
            ? { kind: 'input', value: response.value }
            : response.kind === 'editor'
              ? { kind: 'editor', value: response.value }
              : { kind: 'cancelled' };
    this.emit(entry, { type: 'dialog.resolved', dialogId, response: wire });
    // 不在此处直接 resume 预算：统一由谓词求值（D6 / H16）。
    this.reconcileBudgetState(entry);
  }

  // ---------------------------------------------------------------------------
  // 消息受理
  // ---------------------------------------------------------------------------

  /** 判断文本是否斜杠命令（返回命令名）。 */
  static commandNameOf(text: string): string | undefined {
    const trimmed = text.trimStart();
    if (!trimmed.startsWith('/')) return undefined;
    const match = /^\/([A-Za-z0-9_-]+)/.exec(trimmed);
    return match?.[1];
  }

  /**
   * 受理普通消息（非命令）：同步预留容量 → 准备输入 → 持久写入 → 启动 worker → 等 preflight。
   * 返回 202 受理结果；真正执行在后台继续。
   */
  async admitMessage(input: {
    readonly workspaceId: string;
    readonly sessionId: string;
    readonly requestId: string;
    readonly text: string;
  }): Promise<AcceptedTurn> {
    const entry = this.getRuntime(input.sessionId);
    if (entry === undefined) {
      throw new ApiError('session_busy');
    }
    if (entry.persistenceBroken || entry.state === 'persistence_error') {
      throw new ApiError('persistence_error', { requestId: input.requestId });
    }
    if (entry.activeTurn !== undefined || entry.commandBusy) {
      throw new ApiError('session_busy', { sessionId: entry.sessionId });
    }
    if (entry.closing || this.host.isShuttingDown()) {
      throw new ApiError('server_shutting_down');
    }
    if (utf8Bytes(input.text) > LIMITS.USER_TEXT_BYTES) {
      throw new ApiError('payload_too_large');
    }

    // 容量先同步预留：在任何 await 之前（H1）。
    const reserved = this.reserveTurnSlot();
    if (!reserved.ok) {
      throw reserved.error;
    }

    const turnId = createUniqueId('turn');
    const accepted = deferred<AcceptedTurn>();
    // 立即挂一个无副作用 catch，避免 reject 早于等待方时产生未处理拒绝。
    accepted.promise.catch(() => undefined);

    const turn: ActiveTurn = {
      turnId,
      requestId: input.requestId,
      userBlockId: undefined,
      epoch: entry.epoch,
      state: 'admitting',
      startedAt: Date.now(),
      sdkStarted: false,
      cancelled: false,
      terminalBlocks: new Set(),
      assistantPhase: 'none',
      rawText: '',
      rawThinking: '',
      guardText: '',
      guardThinking: '',
      patchBytes: 0,
      lastPatchAt: 0,
      toolBlocks: new Map(),
      kickoff: false,
      accept: accepted.resolve,
      reject: accepted.reject,
      releaseSlot: reserved.release,
      userFinalized: false,
    };
    // 同步占位：在首个 await 之前让第二个并发请求看到 session_busy。（前面已确认无 activeTurn。）
    entry.activeTurn = turn;
    entry.lastActivity = Date.now();

    try {
      const prepared = await this.prepareInput(entry, input.text);
      if (!prepared.ok) {
        throw new ApiError('invalid_request', { reason: 'parse_failed' });
      }
      const userBlockId = createBlockId();
      turn.userBlockId = userBlockId;

      // 1) user transcript + turn.prepare 先持久化（SDK 启动之前，H4）。
      const userEntry = await entry.session.appendTranscript((seq, at) => ({
        schemaVersion: 1,
        seq,
        at,
        workspaceId: entry.workspaceId,
        sessionId: entry.sessionId,
        epoch: entry.epoch,
        requestId: input.requestId,
        blockId: userBlockId,
        type: 'user',
        source: 'user',
        status: 'final',
        content: prepared.display,
      }));
      entry.transcript.push(userEntry);
      this.emit(entry, {
        type: 'entry.append',
        turnId,
        entry: {
          blockId: userBlockId,
          type: 'user',
          status: 'pending',
          content: prepared.display,
          pending: true,
        },
      });

      await entry.session.appendTurn({
        schemaVersion: 1,
        type: 'turn.prepare',
        at: new Date().toISOString(),
        turnId,
        requestId: input.requestId,
        blockId: userBlockId,
        userSeq: userEntry.seq,
        budgetConsumedMs: entry.core.budget.snapshot().consumedMs,
        queriesUsed: entry.session.meta.budget.queriesUsed,
      });
      await entry.session.updateMeta((meta) => ({
        ...meta,
        status: 'running',
        ...(meta.titleSource === 'auto' ? { title: deriveTitle(prepared.display, meta.title) } : {}),
      }));
      this.emit(entry, { type: 'session.meta', meta: entry.session.toView() });

      // 2) 启动 worker 模型轮次；starting 计时从实际 kickoff 起算（H7）。
      entry.state = 'starting';
      turn.state = 'starting';
      this.emit(entry, { type: 'turn.state', turnId, state: 'starting', requestId: input.requestId });
      turn.startingTimer = setTimeout(() => {
        if (entry.activeTurn === turn && !turn.sdkStarted) {
          // 5 秒内未观察到 agent_start：fail-closed，终止旧 runtime，标记 interrupted。
          turn.cancelled = true;
          entry.worker.kill();
          void this.finalizeTurn(entry, turn, 'aborted', 'starting 超时', 'interrupted');
        }
      }, LIMITS.STARTING_TIMEOUT_MS);
      turn.startingTimer.unref?.();

      const sent = entry.worker.send({ v: 1, type: 'prompt', requestId: input.requestId, text: prepared.prompt });
      if (!sent) {
        throw new ApiError('send_failed', { requestId: input.requestId });
      }
    } catch (error) {
      this.emitUserFinal(entry, turn);
      if (entry.activeTurn === turn) {
        entry.activeTurn = undefined;
        entry.core.budget.pause();
        if (!entry.persistenceBroken) entry.state = 'idle';
      }
      reserved.release();
      if (error instanceof ApiError) {
        throw error;
      }
      entry.persistenceBroken = true;
      this.markPersistenceError(entry);
      throw new ApiError('persistence_error', { requestId: input.requestId });
    }

    // 等待 preflight（started / handled）；超时按已受理处理（worker-exit 兜底会结算）。
    const result = await new Promise<AcceptedTurn>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve({ disposition: 'started', requestId: input.requestId, turnId });
        }
      }, LIMITS.STARTING_TIMEOUT_MS + 2_000);
      timer.unref?.();
      accepted.promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(value);
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(error instanceof Error ? error : new ApiError('send_failed', { requestId: input.requestId }));
        },
      );
    });
    return result;
  }

  /** 准备输入：解析 @ 附件、登记、脱敏、生成展示文本与模型文本（H8）。 */
  private async prepareInput(
    entry: RuntimeEntry,
    text: string,
  ): Promise<
    | { readonly ok: true; readonly display: string; readonly prompt: string }
    | { readonly ok: false; readonly message: string }
  > {
    let parsed;
    try {
      parsed = parseUserInput(text, homedir(), entry.workspacePath);
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : '输入解析失败' };
    }
    for (const target of parsed.attachments) {
      const result = await entry.core.attachments.register(target);
      if (!result.ok) {
        await this.appendNotice(entry, `附件未授权：${path.basename(target)}（${result.error ?? '未知原因'}）`, 'warning');
      }
    }
    const instruction = entry.core.redactor.redact(parsed.instruction);
    const notes = [entry.core.attachments.renderNote(), entry.core.remoteAccess.renderNote()]
      .filter((note) => note !== '')
      .join('\n\n');
    const prompt = notes === '' ? instruction : `${instruction}\n\n${notes}`;
    return { ok: true, display: text.slice(0, LIMITS.TRANSCRIPT_USER_BYTES), prompt };
  }

  /**
   * 受理斜杠命令：只允许 /remote、/remote-close、/knowledge、/audit（D6）。
   * 命令拥有独立 command lock，不占 SDK turn 名额（纯 handled）；/remote 的 kickoff 另开 turn。
   */
  async handleCommand(input: {
    readonly sessionId: string;
    readonly requestId: string;
    readonly text: string;
  }): Promise<{ readonly status: number; readonly body: unknown }> {
    const entry = this.getRuntime(input.sessionId);
    if (entry === undefined) {
      throw new ApiError('session_busy');
    }
    const commandName = RuntimeManager.commandNameOf(input.text);
    if (commandName === undefined) {
      throw new ApiError('invalid_request');
    }
    if (entry.activeTurn !== undefined || entry.commandBusy) {
      throw new ApiError('session_busy', { sessionId: entry.sessionId });
    }
    if (entry.closing || this.host.isShuttingDown()) {
      throw new ApiError('server_shutting_down');
    }
    if (entry.persistenceBroken || entry.state === 'persistence_error') {
      throw new ApiError('persistence_error', { requestId: input.requestId });
    }
    const handler = entry.commands.get(commandName);
    if (handler === undefined) {
      throw new ApiError('unsupported_command');
    }
    const commandId = createUniqueId('cmd');
    entry.commandBusy = true;
    entry.commandId = commandId;
    entry.commandRequestId = input.requestId;
    if (entry.state === 'idle') entry.state = 'command';
    this.reconcileBudgetState(entry);

    const args = input.text.trimStart().slice(commandName.length + 1);
    const ctx = this.buildCommandContext(entry);
    const holder = (entry as { capturedKickoffHolder?: { current: string | undefined } }).capturedKickoffHolder;
    if (holder !== undefined) holder.current = undefined;
    try {
      await handler(args, ctx);
      // /remote 的 kickoff：与本次请求共用 requestId，另起 turn（不重复登记请求）。
      const kickoff = holder?.current;
      if (holder !== undefined) holder.current = undefined;
      if (kickoff !== undefined) {
        // 外层 command lock 先释放，再启动内部 turn（共用本 requestId）。
        entry.commandBusy = false;
        entry.commandId = undefined;
        entry.state = 'idle';
        this.reconcileBudgetState(entry);
        void this.startKickoffTurn(entry, input.requestId, kickoff);
        return { status: 200, body: { disposition: 'handled', requestId: input.requestId } };
      }
      return { status: 200, body: { disposition: 'handled', requestId: input.requestId } };
    } finally {
      if (entry.commandBusy) {
        entry.commandBusy = false;
        entry.commandId = undefined;
        entry.commandRequestId = undefined;
        if (entry.state === 'command') entry.state = 'idle';
        this.reconcileBudgetState(entry);
      }
    }
  }

  /** 与 CLI `user_bash` 钩子一致：Web 也禁止 `!`/`!!` 本地 Shell，不启动模型轮次。 */
  async rejectShellCommand(entry: RuntimeEntry, requestId: string): Promise<{ status: number; body: unknown }> {
    await this.appendNotice(
      entry,
      '本工具禁止执行本地 Shell。\n若需排查日志，请直接粘贴内容或使用 @文件；远程取证请使用 /remote。',
      'warning',
    );
    return { status: 200, body: { disposition: 'handled', requestId } };
  }

  private buildCommandContext(entry: RuntimeEntry): ExtensionContext {
    const base = entry.extensionContext;
    return {
      ...base,
      ui: entry.uiContext,
      // 命令处理器内的 notify 走同一条脱敏 + 持久 notice 路径。
      get sessionManager(): ExtensionContext['sessionManager'] {
        return {
          getEntries: () =>
            entry.transcript.map((item) => ({
              type: 'message',
              message: {
                role: item.type === 'assistant' ? 'assistant' : item.type === 'user' ? 'user' : 'toolResult',
                content: item.content,
              },
            })),
        } as unknown as ExtensionContext['sessionManager'];
      },
      isIdle: () => entry.activeTurn === undefined,
    } as ExtensionContext & { sendUserMessage?: unknown };
  }

  /** /remote 的 kickoff：与请求账本共用 requestId，绑定新 turn（source extension，不解析 @）。 */
  private async startKickoffTurn(entry: RuntimeEntry, requestId: string, kickoffText: string): Promise<void> {
    if (entry.activeTurn !== undefined || entry.commandBusy) {
      return;
    }
    const reserved = this.reserveTurnSlot();
    if (!reserved.ok) {
      await this.appendNotice(entry, '无法启动远程查询：全局并发轮次已满。', 'warning');
      return;
    }
    const turnId = createUniqueId('turn');
    const turn: ActiveTurn = {
      turnId,
      requestId,
      userBlockId: undefined,
      epoch: entry.epoch,
      state: 'starting',
      startedAt: Date.now(),
      sdkStarted: false,
      cancelled: false,
      terminalBlocks: new Set(),
      assistantPhase: 'none',
      rawText: '',
      rawThinking: '',
      guardText: '',
      guardThinking: '',
      patchBytes: 0,
      lastPatchAt: 0,
      toolBlocks: new Map(),
      kickoff: true,
      accept: () => undefined,
      reject: () => undefined,
      releaseSlot: reserved.release,
      userFinalized: false,
    };
    entry.activeTurn = turn;
    entry.state = 'starting';
    this.emit(entry, { type: 'turn.state', turnId, state: 'starting', requestId });
    try {
      await entry.session.appendTurn({
        schemaVersion: 1,
        type: 'turn.prepare',
        at: new Date().toISOString(),
        turnId,
        requestId,
        blockId: `kickoff-${turnId}`,
        userSeq: entry.session.meta.lastSeq,
        budgetConsumedMs: entry.core.budget.snapshot().consumedMs,
        queriesUsed: entry.session.meta.budget.queriesUsed,
      });
    } catch {
      entry.activeTurn = undefined;
      reserved.release();
      this.markPersistenceError(entry);
      return;
    }
    turn.startingTimer = setTimeout(() => {
      if (entry.activeTurn === turn && !turn.sdkStarted) {
        turn.cancelled = true;
        entry.worker.kill();
        void this.finalizeTurn(entry, turn, 'aborted', 'starting 超时', 'interrupted');
      }
    }, LIMITS.STARTING_TIMEOUT_MS);
    turn.startingTimer.unref?.();
    const redacted = entry.core.redactor.redact(kickoffText);
    const sent = entry.worker.send({ v: 1, type: 'prompt', requestId, text: redacted, source: 'extension' });
    if (!sent) {
      entry.activeTurn = undefined;
      reserved.release();
      await this.appendNotice(entry, '无法启动模型轮次：worker 不可用。', 'error');
    }
  }

  // ---------------------------------------------------------------------------
  // worker 帧处理
  // ---------------------------------------------------------------------------

  /** 线性化点复核（D4.1）：turn 执行中、无 pending dialog、未 closing/cancelled、grant 未撤销。 */
  private canDispatchRemote(entry: RuntimeEntry | undefined): boolean {
    if (entry === undefined) return false;
    if (entry.closing || entry.cancelled || this.host.isShuttingDown()) return false;
    const turn = entry.activeTurn;
    if (turn === undefined || turn.cancelled) return false;
    if (entry.pendingDialogs.length > 0 || entry.queuedDialogs.length > 0) return false;
    if (entry.state === 'closing' || entry.state === 'interrupted' || entry.state === 'persistence_error') {
      return false;
    }
    return entry.core.remoteAccess.active;
  }

  /**
   * 把用户条目的 pending 投影收敛为持久 final 事件（D5 生命周期）。
   *
   * WHY：用户的输入在 SDK 启动前已持久保存，但客户端在 entry.append(pending) 后要等服务端
   * 确认才停止显示“受理中…”。preflight started 或 turn 结算（含拒绝/失败）都必须发出
   * entry.final，否则气泡永远停在受理中。
   */
  private emitUserFinal(entry: RuntimeEntry, turn: ActiveTurn): void {
    if (turn.userFinalized || turn.userBlockId === undefined) return;
    const persisted = [...entry.transcript].reverse().find(
      (item) => item.blockId === turn.userBlockId && item.type === 'user',
    );
    if (persisted === undefined) return;
    turn.userFinalized = true;
    this.emit(entry, { type: 'entry.final', turnId: turn.turnId, entry: persisted });
  }

  private async onWorkerFrame(entry: RuntimeEntry, frame: WorkerToHostFrame): Promise<void> {
    switch (frame.type) {
      case 'prompt-preflight': {
        const turn = entry.activeTurn;
        if (turn === undefined || turn.requestId !== frame.requestId || turn.cancelled) return;
        if (frame.disposition === 'started') {
          try {
            await entry.session.appendTurn({
              schemaVersion: 1,
              type: 'turn.accepted',
              at: new Date().toISOString(),
              turnId: turn.turnId,
            });
          } catch {
            // ack 持久失败：中止 turn，返回固定失败，不宣称 202（D7.1）。
            turn.cancelled = true;
            entry.worker.send({ v: 1, type: 'abort' });
            this.markPersistenceError(entry);
            turn.reject(new ApiError('persistence_error', { requestId: turn.requestId }));
            return;
          }
          this.emitUserFinal(entry, turn);
          turn.accept({ disposition: 'started', requestId: turn.requestId, turnId: turn.turnId });
        } else if (frame.disposition === 'handled') {
          // 不应出现的纯命令（宿主已拦截）；按 handled 收尾。
          this.emitUserFinal(entry, turn);
          turn.accept({ disposition: 'started', requestId: turn.requestId, turnId: turn.turnId });
        }
        return;
      }
      case 'agent-start': {
        const turn = entry.activeTurn;
        if (turn === undefined || turn.cancelled) return;
        if (turn.startingTimer !== undefined) clearTimeout(turn.startingTimer);
        turn.sdkStarted = true;
        turn.state = 'running';
        entry.state = 'running';
        entry.sdkTurnActive = true;
        entry.lastActivity = Date.now();
        this.reconcileBudgetState(entry);
        this.emit(entry, { type: 'turn.state', turnId: turn.turnId, state: 'running', requestId: turn.requestId });
        return;
      }
      case 'message-start': {
        if (frame.role !== 'assistant') return;
        const turn = entry.activeTurn;
        if (turn === undefined || turn.cancelled) return;
        // 新 assistant 消息块（tool 循环内可多次）。
        turn.assistantPhase = 'active';
        turn.blockId = createBlockId();
        turn.guard = createStreamGuard(entry.core.redactor);
        turn.rawText = '';
        turn.rawThinking = '';
        turn.guardText = '';
        turn.guardThinking = '';
        turn.patchBytes = 0;
        turn.lastPatchAt = 0;
        this.emit(entry, {
          type: 'entry.append',
          turnId: turn.turnId,
          entry: {
            blockId: turn.blockId,
            type: 'assistant',
            status: 'streaming',
            content: '',
          } satisfies LiveEntry,
        });
        return;
      }
      case 'message-update': {
        const turn = entry.activeTurn;
        if (turn === undefined || turn.cancelled || turn.blockId === undefined) return;
        if (frame.truncated === true) {
          await this.terminateAssistantBlock(entry, turn, 'truncated', 'stream_truncated');
          turn.cancelled = true;
          entry.worker.send({ v: 1, type: 'abort' });
          return;
        }
        const nextText = frame.text ?? turn.rawText;
        const nextThinking = frame.thinking ?? turn.rawThinking;
        // 原始累计字节上限：复制/IPC 前已在 worker 检查；host 侧同样复核。
        if (
          utf8Bytes(nextText) > LIMITS.ASSISTANT_BLOCK_BYTES ||
          utf8Bytes(nextThinking) > LIMITS.ASSISTANT_BLOCK_BYTES
        ) {
          await this.terminateAssistantBlock(entry, turn, 'truncated', 'stream_truncated');
          turn.cancelled = true;
          entry.worker.send({ v: 1, type: 'abort' });
          return;
        }
        // 前缀单调检查：SDK 改写早先前缀 → stream_error 并中止（D5）。
        if (!nextText.startsWith(turn.rawText) || !nextThinking.startsWith(turn.rawThinking)) {
          await this.terminateAssistantBlock(entry, turn, 'error', 'stream_error');
          turn.cancelled = true;
          entry.worker.send({ v: 1, type: 'abort' });
          return;
        }
        const textDelta = nextText.slice(turn.rawText.length);
        const thinkingDelta = nextThinking.slice(turn.rawThinking.length);
        turn.rawText = nextText;
        turn.rawThinking = nextThinking;
        const guard = turn.guard;
        if (guard !== undefined) {
          if (thinkingDelta !== '') turn.guardThinking += guard.push(thinkingDelta);
          if (textDelta !== '') turn.guardText += guard.push(textDelta);
        }
        // 100ms 节流发送累计安全前缀替换。
        const now = Date.now();
        if (now - turn.lastPatchAt >= 100 || turn.patchBytes === 0) {
          await this.flushAssistantPatch(entry, turn);
        }
        return;
      }
      case 'message-end': {
        const turn = entry.activeTurn;
        if (turn === undefined || turn.cancelled) return;
        if (frame.role !== 'assistant') {
          return;
        }
        if (turn.blockId === undefined) {
          // 某些路径可能没有 message-start（例如空回复）：创建终态块。
          turn.blockId = createBlockId();
          turn.guard = createStreamGuard(entry.core.redactor);
        }
        if (turn.terminalBlocks.has(turn.blockId)) {
          // 已终止块（truncated/error）不得被迟到的 message_end 复活为普通 final（H11）。
          return;
        }
        const guard = turn.guard;
        const finalThinkingDelta = frame.thinking !== undefined ? '' : '';
        void finalThinkingDelta;
        if (guard !== undefined) {
          // 处理可能未在 update 中呈现的尾部（message_end 携带完整内容）。
          if (frame.thinking !== undefined && frame.thinking.length > turn.rawThinking.length && frame.thinking.startsWith(turn.rawThinking)) {
            turn.guardThinking += guard.push(frame.thinking.slice(turn.rawThinking.length));
            turn.rawThinking = frame.thinking;
          }
          if (frame.text.length > turn.rawText.length && frame.text.startsWith(turn.rawText)) {
            turn.guardText += guard.push(frame.text.slice(turn.rawText.length));
            turn.rawText = frame.text;
          }
          turn.guardText += guard.end();
        }
        const content = truncateUtf8(turn.guardText, LIMITS.ASSISTANT_BLOCK_BYTES);
        const thinking = turn.guardThinking === '' ? undefined : truncateUtf8(turn.guardThinking, LIMITS.ASSISTANT_BLOCK_BYTES);
        const status: TranscriptAssistantEntry['status'] = frame.errorMessage === undefined ? 'final' : 'error';
        turn.terminalBlocks.add(turn.blockId);
        turn.assistantPhase = 'done';
        try {
          const saved = await entry.session.appendTranscript((seq, at) => ({
            schemaVersion: 1,
            seq,
            at,
            workspaceId: entry.workspaceId,
            sessionId: entry.sessionId,
            epoch: entry.epoch,
            turnId: turn.turnId,
            requestId: turn.requestId,
            blockId: turn.blockId!,
            type: 'assistant',
            source: 'model',
            status,
            content,
            ...(thinking === undefined ? {} : { thinking }),
            ...(frame.model === undefined ? {} : { model: frame.model }),
          }));
          entry.transcript.push(saved);
          this.emit(entry, { type: 'entry.final', turnId: turn.turnId, entry: saved });
        } catch {
          entry.persistenceBroken = true;
          this.markPersistenceError(entry);
          return;
        }
        if (frame.errorMessage !== undefined && frame.errorMessage !== '') {
          await this.appendNotice(entry, `模型返回错误：${truncateUtf8(entry.core.redactor.redact(frame.errorMessage), 2048)}`, 'error');
        }
        return;
      }
      case 'tool-call': {
        const turn = entry.activeTurn;
        if (turn === undefined) {
          entry.worker.send({ v: 1, type: 'tool-failed', callId: frame.callId, message: '没有进行中的轮次' });
          return;
        }
        await this.handleToolCall(entry, turn, frame.callId, frame.name, frame.args);
        return;
      }
      case 'agent-settled': {
        const turn = entry.activeTurn;
        if (turn === undefined) return;
        entry.sdkTurnActive = false;
        this.reconcileBudgetState(entry);
        if (turn.cancelled) {
          // 已被 abort/中断的 turn 已有终态，不再重复结算。
          return;
        }
        await this.finalizeTurn(entry, turn, frame.aborted ? 'aborted' : 'completed');
        return;
      }
      case 'prompt-done': {
        // prompt() resolve 只表示 SDK 本轮结束；结算以 agent-settled 为准。
        // 但若 preflight 前即被拒绝（prompt reject），不会出现 agent-settled：
        // 此时由本帧兜底结算为失败，不能等一个永远不会出现的 settled（D3 / H7）。
        if (frame.error === true) {
          const turn = entry.activeTurn;
          if (turn !== undefined && turn.requestId === frame.requestId && entry.sdkTurnActive === false && !turn.sdkStarted) {
            turn.cancelled = true;
            await this.finalizeTurn(entry, turn, 'error', 'prompt_rejected');
          }
        }
        return;
      }
      case 'abort-done': {
        return;
      }
      case 'notice': {
        const turn = entry.activeTurn;
        const text = entry.core.redactor.redact(frame.message);
        await this.appendNotice(
          entry,
          truncateUtf8(text, LIMITS.NOTICE_MAX),
          frame.level === 'warning' ? 'warning' : frame.level === 'error' ? 'error' : 'info',
        );
        this.emit(entry, {
          type: 'warning',
          ...(turn === undefined ? {} : { turnId: turn.turnId }),
          code: frame.level === 'warning' ? 'model_warning' : 'notice',
          message: truncateUtf8(text, 2048),
        });
        return;
      }
      case 'recorder-event': {
        // worker 侧调试事件：转写进宿主会话目录 events.jsonl（不落正文）。
        try {
          const next = await entry.session.nextEventSeq();
          await entry.session.appendEvent(next + 1, frame.eventType, frame.payload);
        } catch {
          // 调试事件失败不影响主流程。
        }
        return;
      }
      case 'disposed':
      case 'init-failed':
      case 'ready':
        return;
      default:
        return;
    }
  }

  private async flushAssistantPatch(entry: RuntimeEntry, turn: ActiveTurn): Promise<void> {
    if (turn.blockId === undefined) return;
    const content = truncateUtf8(turn.guardText, LIMITS.ASSISTANT_BLOCK_BYTES);
    const thinking = turn.guardThinking === '' ? undefined : truncateUtf8(turn.guardThinking, LIMITS.ASSISTANT_BLOCK_BYTES);
    const bytes = utf8Bytes(content) + (thinking === undefined ? 0 : utf8Bytes(thinking));
    if (turn.patchBytes + bytes > LIMITS.PATCH_TURN_BYTES) {
      await this.terminateAssistantBlock(entry, turn, 'truncated', 'stream_truncated');
      turn.cancelled = true;
      entry.worker.send({ v: 1, type: 'abort' });
      return;
    }
    turn.patchBytes += bytes;
    turn.lastPatchAt = Date.now();
    this.emit(entry, {
      type: 'entry.patch',
      turnId: turn.turnId,
      blockId: turn.blockId,
      content,
      ...(thinking === undefined ? {} : { thinking }),
    });
  }

  /** 写入唯一的截断/错误终态块（H11）；失败则 persistence_error。 */
  private async terminateAssistantBlock(
    entry: RuntimeEntry,
    turn: ActiveTurn,
    status: 'truncated' | 'aborted' | 'error',
    reasonCode: string,
  ): Promise<void> {
    if (turn.blockId === undefined) {
      turn.blockId = createBlockId();
    }
    if (turn.terminalBlocks.has(turn.blockId)) return;
    turn.terminalBlocks.add(turn.blockId);
    const guard = turn.guard;
    let content: string;
    if (guard !== undefined) {
      // 已证明安全前缀 + 固定说明；流出过的不再改写。
      content = `${guard.safeText}\n\n[${reasonCode}]`;
    } else {
      content = `[${reasonCode}]`;
    }
    try {
      const saved = await entry.session.appendTranscript((seq, at) => ({
        schemaVersion: 1,
        seq,
        at,
        workspaceId: entry.workspaceId,
        sessionId: entry.sessionId,
        epoch: entry.epoch,
        turnId: turn.turnId,
        requestId: turn.requestId,
        blockId: turn.blockId!,
        type: 'assistant',
        source: 'model',
        status,
        content: truncateUtf8(content, LIMITS.ASSISTANT_BLOCK_BYTES),
      }));
      entry.transcript.push(saved);
      this.emit(entry, { type: 'entry.final', turnId: turn.turnId, entry: saved });
    } catch {
      entry.persistenceBroken = true;
      this.markPersistenceError(entry);
    }
  }

  /** 宿主执行工具：从 core.tools 按名调用（同一授权/脱敏/证据路径），结果以帧回传 worker。 */
  private async handleToolCall(
    entry: RuntimeEntry,
    turn: ActiveTurn,
    callId: string,
    name: string,
    args: unknown,
  ): Promise<void> {
    const tool = entry.core.tools.find((item) => item.name === name);
    if (tool === undefined) {
      entry.worker.send({ v: 1, type: 'tool-failed', callId, message: `未知工具：${name}` });
      return;
    }
    const blockId = createBlockId();
    const summary = toolSummaryOf(name, args, entry.core.remoteAccess.currentGrant?.target ?? '');
    turn.toolBlocks.set(callId, { blockId, toolName: name, summary, startedAt: Date.now() });
    this.emit(entry, {
      type: 'entry.append',
      turnId: turn.turnId,
      entry: {
        blockId,
        type: 'tool',
        status: 'streaming',
        content: '',
        toolName: name,
        summary: truncateUtf8(entry.core.redactor.redact(summary), LIMITS.TOOL_SUMMARY_BYTES),
      } satisfies LiveEntry,
    });

    const started = Date.now();
    let result: { content: Array<{ type: 'text'; text: string }>; details?: Record<string, unknown> } | undefined;
    let isError = false;
    try {
      const ctx = this.buildToolContext(entry);
      const exec = tool.execute as unknown as (
        id: string,
        params: unknown,
        signal: AbortSignal | undefined,
        onUpdate: undefined,
        ctx: ExtensionContext,
      ) => Promise<{ content: Array<{ type: 'text'; text: string }>; details?: Record<string, unknown> }>;
      result = await exec(callId, args, undefined, undefined, ctx);
    } catch (error) {
      isError = true;
      result = {
        content: [{ type: 'text', text: `工具执行失败：${error instanceof Error ? error.message : '未知错误'}` }],
        details: { error: 'exec_failed' },
      };
    }
    const durationMs = Date.now() - started;

    // 工具摘要与终态：只保存 name/status/durationMs/脱敏 summary，不发结果正文（D5）。
    const outcome = auditResultOf(result, isError);
    const finalSummary = truncateUtf8(
      entry.core.redactor.redact(`${summary} · ${outcome}`),
      LIMITS.TOOL_SUMMARY_BYTES,
    );
    try {
      const saved = await entry.session.appendTranscript((seq, at) => ({
        schemaVersion: 1,
        seq,
        at,
        workspaceId: entry.workspaceId,
        sessionId: entry.sessionId,
        epoch: entry.epoch,
        turnId: turn.turnId,
        requestId: turn.requestId,
        blockId,
        type: 'tool',
        source: 'tool',
        status: 'final',
        content: '',
        toolName: name,
        summary: finalSummary,
        durationMs,
      }) satisfies TranscriptToolEntry);
      entry.transcript.push(saved);
      this.emit(entry, { type: 'entry.final', turnId: turn.turnId, entry: saved });
    } catch {
      entry.persistenceBroken = true;
      this.markPersistenceError(entry);
    }

    // 证据缓存同步（让 worker 侧 evidence.findUnknownIds 知晓当前证据编号）。
    entry.worker.send({
      v: 1,
      type: 'evidence-sync',
      items: entry.core.evidence.all().map((item) => ({ id: item.id, sourceKind: item.sourceKind })),
    });

    if (isError) {
      entry.worker.send({ v: 1, type: 'tool-failed', callId, message: (result.details?.['error'] as string) ?? '工具执行失败' });
    } else {
      entry.worker.send({
        v: 1,
        type: 'tool-result',
        callId,
        result: {
          content: result.content ?? [{ type: 'text', text: '' }],
          ...(result.details === undefined ? {} : { details: result.details }),
        },
      });
    }
  }

  private buildToolContext(entry: RuntimeEntry): ExtensionContext {
    return {
      ...entry.extensionContext,
      ui: entry.uiContext,
      hasUI: true,
    };
  }

  /** 结束 turn：写 turn.settled、更新 meta、释放预留与预算、进入 idle（H1 / H5）。 */
  private async finalizeTurn(
    entry: RuntimeEntry,
    turn: ActiveTurn,
    status: 'completed' | 'aborted' | 'error',
    reason?: string,
    stateOverride?: RuntimeState,
  ): Promise<void> {
    if (entry.activeTurn !== turn) {
      return;
    }
    // 即使 preflight 未到或被拒绝，用户条目的 pending 投影也必须收敛，不留在“受理中”。
    this.emitUserFinal(entry, turn);
    if (turn.startingTimer !== undefined) clearTimeout(turn.startingTimer);
    entry.activeTurn = undefined;
    entry.sdkTurnActive = false;
    turn.cancelled = true;

    // 收尾任何未终止的 assistant 块。
    if (turn.blockId !== undefined && !turn.terminalBlocks.has(turn.blockId)) {
      await this.terminateAssistantBlock(entry, turn, status === 'completed' ? 'aborted' : status === 'error' ? 'error' : 'aborted', status === 'error' ? 'turn_error' : 'turn_aborted');
    }
    if (turn.patchTimer !== undefined) {
      clearTimeout(turn.patchTimer);
    }

    // 预算：settle 时快照一次消耗，写入 meta 高水位。
    this.reconcileBudgetState(entry);
    const budgetSnapshot = entry.core.budget.snapshot();
    const queriesUsed = Math.max(entry.session.meta.budget.queriesUsed, entry.core.remoteAccess.queriesUsed);

    try {
      await entry.session.appendTurn({
        schemaVersion: 1,
        type: 'turn.settled',
        at: new Date().toISOString(),
        turnId: turn.turnId,
        status,
        consumedMs: budgetSnapshot.consumedMs,
        queriesUsed,
      });
      await entry.session.updateMeta((meta) => ({
        ...meta,
        status: status === 'error' ? 'error' : 'idle',
        budget: {
          ...meta.budget,
          consumedMs: Math.max(meta.budget.consumedMs, budgetSnapshot.consumedMs),
          queriesUsed,
        },
        ...(reason === undefined ? {} : { lastError: reason }),
      }));
    } catch {
      entry.persistenceBroken = true;
      this.markPersistenceError(entry);
    }

    if (entry.state !== 'persistence_error') {
      entry.state = stateOverride ?? 'idle';
    }
    entry.lastActivity = Date.now();
    this.emit(entry, {
      type: 'turn.state',
      turnId: turn.turnId,
      state: entry.state === 'persistence_error' ? 'persistence_error' : status === 'completed' ? 'idle' : stateOverride === 'interrupted' ? 'interrupted' : 'idle',
      requestId: turn.requestId,
    });
    this.emit(entry, { type: 'session.meta', meta: entry.session.toView() });
    void this.host.recordOutcome?.(turn.requestId, { status });
    // 若 preflight 尚未 settle，以 started 结束等待（由后续 idle 事件收敛显示）。
    turn.accept({ disposition: 'started', requestId: turn.requestId, turnId: turn.turnId });
    // 全局 SDK turn 名额在 turn 结束时释放（只生效一次；预留时已递增）。
    turn.releaseSlot();
  }

  private async appendNotice(entry: RuntimeEntry, message: string, level: 'info' | 'warning' | 'error'): Promise<void> {
    if (entry.session.isClosed) return;
    try {
      const saved = await entry.session.appendTranscript((seq, at) => ({
        schemaVersion: 1,
        seq,
        at,
        workspaceId: entry.workspaceId,
        sessionId: entry.sessionId,
        epoch: entry.epoch,
        blockId: createBlockId(),
        type: 'notice',
        source: 'host',
        status: 'final',
        content: truncateUtf8(message, LIMITS.NOTICE_MAX),
        level,
      }));
      entry.transcript.push(saved);
      this.emit(entry, { type: 'entry.final', entry: saved });
    } catch {
      this.emit(entry, { type: 'warning', code: 'persistence_error', message: '持久化失败' });
    }
  }

  // ---------------------------------------------------------------------------
  // abort / close / delete 控制
  // ---------------------------------------------------------------------------

  /**
   * 停止指定 turn（D3：只停止原目标，不排队在 prompt 后）。
   * 持久/账本失败仍必须执行停止；不伪造 durable ack。
   */
  async abortTurn(
    entry: RuntimeEntry,
    turnId: string,
    requestId: string,
    reason = 'user',
  ): Promise<{ stopped: boolean; persisted: boolean }> {
    const turn = entry.activeTurn;
    if (turn === undefined || turn.turnId !== turnId) {
      return { stopped: false, persisted: true };
    }
    if (turn.cancelled) {
      return { stopped: true, persisted: true };
    }
    turn.cancelled = true;
    if (turn.startingTimer !== undefined) clearTimeout(turn.startingTimer);
    // 1. 先拒绝所有 dialog（abort 不被 dialog 卡住）
    this.rejectAllDialogs(entry);
    // 2. 通知 worker abort，10 秒 race；超时终止 worker
    try {
      entry.worker.send({ v: 1, type: 'abort' });
    } catch {
      // 忽略。
    }
    // 3. 立即结算（不等待 worker 的完整 agent-settled；迟到事件由 turn.cancelled 屏蔽）
    let persisted = true;
    try {
      await this.finalizeTurn(entry, turn, 'aborted', reason === 'user' ? undefined : reason);
    } catch {
      persisted = false;
    }
    if (entry.state === 'error' || entry.worker.exited) {
      // worker 状态不可信：关闭旧 runtime（fail-closed），下次走恢复。
      await this.closeRuntime(entry, 'aborted-worker');
    }
    return { stopped: true, persisted };
  }

  /** 关闭 runtime（仅当 runtimeId 匹配时）；只停原目标。 */
  async closeByRuntimeId(
    sessionId: string,
    runtimeId: string,
  ): Promise<{ stopped: boolean; persisted: boolean }> {
    const entry = this.getRuntime(sessionId);
    if (entry === undefined || entry.runtimeId !== runtimeId) {
      return { stopped: false, persisted: true };
    }
    let persisted = true;
    try {
      await this.closeRuntime(entry, 'close');
    } catch {
      persisted = false;
    }
    return { stopped: true, persisted };
  }

  /** 删除会话目录前释放资源；返回是否允许删除。 */
  async prepareDelete(sessionId: string): Promise<{ entry: RuntimeEntry | undefined }> {
    const entry = this.getRuntime(sessionId);
    if (entry !== undefined) {
      await this.closeRuntime(entry, 'delete');
    }
    return { entry };
  }

  private markPersistenceError(entry: RuntimeEntry): void {
    entry.persistenceBroken = true;
    this.rejectAllDialogs(entry);
    if (entry.state !== 'persistence_error') {
      entry.state = 'persistence_error';
    }
    entry.closing = true;
    if (entry.activeTurn !== undefined) {
      const turn = entry.activeTurn;
      turn.cancelled = true;
      try {
        entry.worker.send({ v: 1, type: 'abort' });
      } catch {
        // 忽略。
      }
      entry.activeTurn = undefined;
      turn.releaseSlot();
    }
    void entry.session
      .updateMeta((meta) => ({ ...meta, status: 'persistence_error', lastError: '持久化失败' }))
      .catch(() => undefined);
  }
}

/** 标题取首条已受理用户指令：去 @附件（已由 parseUserInput 去除）、脱敏、折叠空白、40 code point。 */
export function deriveTitle(text: string, fallback: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed === '') return fallback;
  const codePoints = [...collapsed];
  if (codePoints.length <= 40) return collapsed;
  return `${codePoints.slice(0, 39).join('')}…`;
}
