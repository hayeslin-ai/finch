/**
 * 受控 SDK worker 进程（D1 / H1 / H5）。
 *
 * 职责边界：
 * - 只有本进程创建 Pi AgentSession（SDK 仅允许出现在 src/agent 与 src/app）；
 * - 使用 `ModelRuntime.create({modelsPath:null})` + `registerProvider()` 接收宿主校验过的
 *   当前模型投影（含内存凭证）；不加载用户实时 models.json、不读通用 Pi 配置；
 * - 工具执行、授权、审批、脱敏、证据、预算、持久化全部在宿主：本进程只注册代理工具，
 *   把调用帧发给宿主并等待结果帧；
 * - 扩展以 prepared-input 模式加载：宿主已解析附件并脱敏，输入钩子不再重复副作用；
 *   命令（/remote、/knowledge 等）也由宿主处理，本进程只负责模型轮次；
 * - 环境由宿主以白名单传入（不继承 HOME 之外的凭据）；不接收 JUMP_* 登录配置。
 *
 * 帧协议见 worker-protocol.ts；版本不匹配或帧解析失败即退出（fail-closed）。
 */
import { createHash } from 'node:crypto';

import {
  ModelRuntime,
  SessionManager,
  SettingsManager,
  createAgentSessionFromServices,
  createAgentSessionServices,
  defineTool,
  type ExtensionUIContext,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';

import { createDiagnosisExtension } from './extension.js';
import { SYSTEM_PROMPT } from './system-prompt.js';
import {
  WORKER_BLOCK_LIMIT_BYTES,
  WORKER_PROTOCOL_VERSION,
  encodeFrame,
  type HostToWorkerFrame,
  type WorkerModelProjection,
  type WorkerToHostFrame,
} from './worker-protocol.js';
import type { AppPaths } from '../config/paths.js';
import type { LoadedConfig } from '../config/load.js';
import { parseLimits } from '../config/limits.js';
import { AttachmentRegistry } from '../logs/attachments.js';
import { RemoteAccess } from '../remote/access.js';
import { RemotePlanGate } from '../remote/plan-gate.js';
import { AuditLedger } from '../core/audit.js';
import { BudgetController } from '../core/budget.js';
import { EvidenceStore } from '../core/evidence.js';
import { Redactor } from '../security/redactor.js';
import { SessionRecorder } from '../storage/recorder.js';

function send(frame: WorkerToHostFrame): void {
  const text = encodeFrame(frame);
  if (text === undefined) {
    return;
  }
  try {
    process.send?.(text);
  } catch {
    // 通道已断开：宿主会处理退出。
  }
}

function sendOrTruncated(frame: WorkerToHostFrame): void {
  const text = encodeFrame(frame);
  if (text !== undefined) {
    try {
      process.send?.(text);
    } catch {
      // 忽略。
    }
    return;
  }
  // 帧超限：发送截断标志，不发送半份内容。
  if (frame.type === 'message-update') {
    send({ v: WORKER_PROTOCOL_VERSION, type: 'message-update', truncated: true });
  } else if (frame.type === 'message-end') {
    send({
      v: WORKER_PROTOCOL_VERSION,
      type: 'message-end',
      role: frame.role,
      text: frame.text.slice(0, 1024),
      ...(frame.model === undefined ? {} : { model: frame.model }),
      ...(frame.errorMessage === undefined ? {} : { errorMessage: frame.errorMessage }),
    });
  }
}

/** 提取消息中的文本/思考内容；只读脱敏前的累计快照，由宿主出口统一做安全投影。 */
function extractContent(message: unknown): { text: string; thinking: string } {
  const content = (message as { content?: unknown } | null)?.content;
  if (typeof content === 'string') {
    return { text: content, thinking: '' };
  }
  if (!Array.isArray(content)) {
    return { text: '', thinking: '' };
  }
  let text = '';
  let thinking = '';
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue;
    const item = block as { type?: string; text?: unknown; thinking?: unknown };
    if (item.type === 'thinking' && typeof item.thinking === 'string') {
      thinking += item.thinking;
    } else if (item.type === 'text' && typeof item.text === 'string') {
      text += item.text;
    }
  }
  return { text, thinking };
}

function modelLabelOf(message: unknown): string | undefined {
  const item = message as { provider?: unknown; model?: unknown } | null;
  if (item === null || item === undefined) return undefined;
  if (typeof item.provider === 'string' && typeof item.model === 'string') {
    return `${item.provider}/${item.model}`;
  }
  if (typeof item.model === 'string') return item.model;
  return undefined;
}

/** 由模型投影构造 registerProvider 输入（模型字段补齐 SDK 需要的默认值）。 */
function buildRegistration(projection: WorkerModelProjection) {
  const model = projection.model;
  return {
    name: projection.provider,
    baseUrl: projection.baseUrl,
    api: projection.api,
    apiKey: projection.apiKey,
    ...(projection.headers === undefined ? {} : { headers: projection.headers }),
    models: [
      {
        id: model.id,
        name: model.name,
        api: projection.api,
        baseUrl: projection.baseUrl,
        input: model.input.length > 0 ? model.input : ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        reasoning: model.reasoning,
        contextWindow: model.contextWindow,
        maxTokens: model.maxTokens,
        ...(model.thinkingLevelMap === undefined ? {} : { thinkingLevelMap: model.thinkingLevelMap }),
      },
    ],
  } as unknown as Parameters<ModelRuntime['registerProvider']>[1];
}

/** 只服务当前 provider 的内存凭证存储；不读磁盘、不读环境。 */
function createCredentialStore(providerId: string, apiKey: string) {
  return {
    async read(target: string) {
      return target === providerId ? { type: 'api_key' as const, key: apiKey } : undefined;
    },
    async list() {
      return [{ providerId, type: 'api_key' as const }];
    },
    async modify() {
      return undefined;
    },
    async delete(): Promise<void> {
      // 运行期不修改凭证。
    },
  };
}

/** 无操作 UI 上下文：worker 内不直接面向用户；所有对话框与审批在宿主。 */
function createNoopUiContext(): ExtensionUIContext {
  const noop = (): void => undefined;
  const theme = {} as ExtensionUIContext['theme'];
  const context: ExtensionUIContext = {
    select: async () => undefined,
    confirm: async () => false,
    input: async () => undefined,
    notify: (message, type) => {
      send({ v: WORKER_PROTOCOL_VERSION, type: 'notice', level: type ?? 'info', message });
    },
    onTerminalInput: () => () => undefined,
    setStatus: noop,
    setWorkingMessage: noop,
    setWorkingVisible: noop,
    setWorkingIndicator: noop,
    setHiddenThinkingLabel: noop,
    setWidget: (() => undefined) as ExtensionUIContext['setWidget'],
    setFooter: noop,
    setHeader: noop,
    setTitle: noop,
    custom: (async () => ({ dispose: noop })) as ExtensionUIContext['custom'],
    pasteToEditor: noop,
    setEditorText: noop,
    getEditorText: () => '',
    editor: async () => undefined,
    addAutocompleteProvider: noop,
    setEditorComponent: noop,
    getEditorComponent: () => undefined,
    theme,
    getAllThemes: () => [],
    getTheme: () => undefined,
    setTheme: () => ({ success: false, error: 'not supported in worker' }),
    getToolsExpanded: () => false,
    setToolsExpanded: noop,
  };
  return context;
}

/** 等待宿主工具结果帧的 pending map。 */
const pendingToolCalls = new Map<string, { resolve: (value: unknown) => void }>();

/** 创建代理工具定义：参数 schema 由宿主在 init 帧中给出。 */
function buildProxyTools(
  descriptors: readonly { name: string; label: string; description: string; parametersSchema: Record<string, unknown> }[],
): ToolDefinition[] {
  return descriptors.map((descriptor) =>
    defineTool({
      name: descriptor.name,
      label: descriptor.label,
      description: descriptor.description,
      parameters: descriptor.parametersSchema as unknown as ReturnType<typeof Type.Object>,
      async execute(callId, params) {
        const frame: WorkerToHostFrame = {
          v: WORKER_PROTOCOL_VERSION,
          type: 'tool-call',
          callId,
          name: descriptor.name,
          args: params,
        };
        const result = await new Promise<unknown>((resolve) => {
          pendingToolCalls.set(callId, { resolve });
          send(frame);
        });
        if (result === undefined) {
          return { content: [{ type: 'text', text: '工具调用未返回结果' }], details: { error: 'no-result' } };
        }
        const typed = result as {
          content: Array<{ type: 'text'; text: string }>;
          details?: Record<string, unknown>;
        };
        return { content: typed.content, details: typed.details ?? {} };
      },
    }),
  );
}

interface InitFrame extends Extract<HostToWorkerFrame, { type: 'init' }> {}

async function runSession(init: InitFrame): Promise<void> {
  const paths: AppPaths = init.paths;
  const config: LoadedConfig = {
    values: new Map(),
    limits: parseLimits(new Map()).limits,
    model: { provider: init.model.provider, modelId: init.model.model.id },
    modelAutoSelected: false,
    repoRoot: init.repoRoot,
    serviceId: init.serviceId,
    issues: [],
    warnings: [],
    pathChecks: [],
    available: { base: true, local: true, remote: false },
  };

  const modelRuntime = await ModelRuntime.create({
    modelsPath: null,
    credentials: createCredentialStore(init.model.provider, init.model.apiKey),
    refreshOnCreate: false,
    allowModelNetwork: false,
  });
  modelRuntime.registerProvider(init.model.provider, buildRegistration(init.model));
  const model = modelRuntime.getModel(init.model.provider, init.model.model.id);
  if (model === undefined) {
    send({ v: WORKER_PROTOCOL_VERSION, type: 'init-failed', reason: '模型解析失败' });
    return;
  }

  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false },
    retry: { enabled: false, provider: { maxRetries: 0 } },
    cacheWarming: 'off',
  });

  // 代理状态：证据缓存由宿主推送；预算/远程/审计在宿主侧真实执行，这里只是占位。
  const evidenceCache = new Map<string, { id: string; sourceKind: string }>();
  for (const item of init.evidenceIds) {
    evidenceCache.set(item.id, { ...item });
  }
  const evidence = {
    findUnknownIds(text: string): string[] {
      const referenced = new Set(text.match(/EV-\d{3,}/g) ?? []);
      return [...referenced].filter((id) => !evidenceCache.has(id));
    },
    all: () => [...evidenceCache.values()],
    summary: () => ({ count: evidenceCache.size, bySource: {} }),
    add: () => {
      throw new Error('worker 不登记证据');
    },
    clear: () => undefined,
  } as unknown as EvidenceStore;

  const redactor = {
    redact: (text: string) => text,
    placeholderCount: 0,
    clear: () => undefined,
    reserve: () => ({ ok: true as const }),
  } as unknown as Redactor;

  const budget = {
    start: () => undefined,
    pause: () => undefined,
    resume: () => undefined,
    cancel: () => undefined,
    canStartWork: () => true,
    remainingMs: () => 1,
    snapshot: () => ({ phase: 'idle', totalMs: 1, consumedMs: 0, remainingMs: 1, remainingRatio: 1 }),
    restoreConsumed: () => undefined,
  } as unknown as BudgetController;

  const attachments = new AttachmentRegistry();
  const audit = new AuditLedger();
  const remoteAccess = new RemoteAccess({
    audit,
    canWork: () => true,
    limits: config.limits,
    queryTimeoutMs: config.limits.QUERY_TIMEOUT_MS,
  });
  const remoteGate = new RemotePlanGate();
  const recorder = new SessionRecorder(paths.stateDir, init.sessionId, 0);
  const originalRecord = recorder.record.bind(recorder);
  recorder.record = (type, payload = {}) => {
    void originalRecord;
    send({ v: WORKER_PROTOCOL_VERSION, type: 'recorder-event', eventType: type, payload });
  };

  const extension = createDiagnosisExtension({
    paths,
    knowledge: { dataDir: paths.dataDir, scopeId: init.sessionId },
    budget,
    evidence,
    redactor,
    attachments,
    recorder,
    serviceId: init.serviceId,
    modelLabel: init.modelLabel,
    audit,
    remoteAccess,
    remoteGate,
    preparedInput: true,
  });

  const tools = buildProxyTools(init.tools);

  const createRuntime = async ({
    cwd,
    agentDir,
    sessionManager,
  }: {
    cwd: string;
    agentDir: string;
    sessionManager: SessionManager;
  }) => {
    const services = await createAgentSessionServices({
      cwd,
      agentDir,
      settingsManager,
      modelRuntime,
      resourceLoaderOptions: {
        extensionFactories: [{ name: 'finch', factory: extension, hidden: true }],
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        systemPrompt: SYSTEM_PROMPT,
        disabledBuiltinExtensions: ['mcp', 'codemode', 'tool-search'],
      },
    });
    const result = await createAgentSessionFromServices({
      services,
      sessionManager,
      model,
      tools: tools.map((tool) => tool.name),
      customTools: tools,
    });
    return { ...result, services, diagnostics: services.diagnostics };
  };

  const sessionManager = SessionManager.inMemory(init.repoRoot);
  const result = await createRuntime({
    cwd: init.repoRoot,
    agentDir: paths.configDir,
    sessionManager,
  });
  const session = result.session;

  // 播种在 bindExtensions 之前：appendCustomMessageEntry + refreshContext（D4 / H6）。
  if (init.seedText.trim() !== '') {
    session.sessionManager.appendCustomMessageEntry('finch-history', init.seedText, false);
    session.refreshContext();
  }

  // 订阅 SDK 事件并转发（先于 bindExtensions 订阅，保证不丢 session_start 之后的事件）。
  session.subscribe((event) => {
    const record = event as unknown as { type: string; [key: string]: unknown };
    switch (record['type']) {
      case 'agent_start':
        send({ v: WORKER_PROTOCOL_VERSION, type: 'agent-start' });
        break;
      case 'agent_settled':
        send({
          v: WORKER_PROTOCOL_VERSION,
          type: 'agent-settled',
          aborted: record['aborted'] === true,
        });
        break;
      case 'message_start': {
        const message = record['message'] as { role?: string };
        send({ v: WORKER_PROTOCOL_VERSION, type: 'message-start', role: message?.role ?? 'unknown' });
        break;
      }
      case 'message_update': {
        const message = record['message'] as { role?: string };
        if (message?.role !== 'assistant') break;
        const { text, thinking } = extractContent(message);
        if (
          Buffer.byteLength(text, 'utf8') > WORKER_BLOCK_LIMIT_BYTES ||
          Buffer.byteLength(thinking, 'utf8') > WORKER_BLOCK_LIMIT_BYTES
        ) {
          send({ v: WORKER_PROTOCOL_VERSION, type: 'message-update', truncated: true });
          break;
        }
        sendOrTruncated({
          v: WORKER_PROTOCOL_VERSION,
          type: 'message-update',
          ...(text === '' ? {} : { text }),
          ...(thinking === '' ? {} : { thinking }),
        });
        break;
      }
      case 'message_end': {
        const message = record['message'] as {
          role?: string;
          content?: unknown;
          errorMessage?: unknown;
        };
        const { text, thinking } = extractContent(message);
        const modelLabel = modelLabelOf(message);
        sendOrTruncated({
          v: WORKER_PROTOCOL_VERSION,
          type: 'message-end',
          role: message?.role ?? 'unknown',
          text,
          ...(thinking === '' ? {} : { thinking }),
          ...(modelLabel === undefined ? {} : { model: modelLabel }),
          ...(typeof message?.errorMessage === 'string' ? { errorMessage: message.errorMessage } : {}),
        });
        break;
      }
      default:
        break;
    }
  });

  await session.bindExtensions({ uiContext: createNoopUiContext(), mode: 'rpc' });

  const diagnostics = result.diagnostics.map((item) => `${item.type}:${item.message}`);
  send({ v: WORKER_PROTOCOL_VERSION, type: 'ready', diagnostics });

  process.on('message', (raw: unknown) => {
    if (typeof raw !== 'string') return;
    let frame: HostToWorkerFrame | undefined;
    try {
      const parsed = JSON.parse(raw) as { v?: unknown; type?: unknown };
      if (parsed.v !== WORKER_PROTOCOL_VERSION || typeof parsed.type !== 'string') {
        process.exit(1);
        return;
      }
      frame = parsed as HostToWorkerFrame;
    } catch {
      process.exit(1);
      return;
    }

    switch (frame.type) {
      case 'prompt': {
        const requestId = frame.requestId;
        void session
          .prompt(frame.text, {
            source: frame.source ?? 'rpc',
            preflightResult: (disposition) => {
              send({ v: WORKER_PROTOCOL_VERSION, type: 'prompt-preflight', requestId, disposition });
            },
          })
          .then(
            () => {
              send({ v: WORKER_PROTOCOL_VERSION, type: 'prompt-done', requestId });
            },
            () => {
              send({ v: WORKER_PROTOCOL_VERSION, type: 'prompt-done', requestId, error: true });
            },
          );
        break;
      }
      case 'abort': {
        void session.abort().then(
          () => {
            send({ v: WORKER_PROTOCOL_VERSION, type: 'abort-done' });
          },
          () => {
            send({ v: WORKER_PROTOCOL_VERSION, type: 'abort-done' });
          },
        );
        break;
      }
      case 'tool-result': {
        const pending = pendingToolCalls.get(frame.callId);
        pendingToolCalls.delete(frame.callId);
        pending?.resolve(frame.result);
        break;
      }
      case 'tool-failed': {
        const pending = pendingToolCalls.get(frame.callId);
        pendingToolCalls.delete(frame.callId);
        pending?.resolve({
          content: [{ type: 'text', text: `拒绝或失败：${frame.message}` }],
          details: { error: frame.message },
        });
        break;
      }
      case 'evidence-sync': {
        evidenceCache.clear();
        for (const item of frame.items) {
          evidenceCache.set(item.id, { ...item });
        }
        break;
      }
      case 'dispose': {
        try {
          session.dispose();
        } catch {
          // 忽略卸载异常。
        }
        send({ v: WORKER_PROTOCOL_VERSION, type: 'disposed' });
        setTimeout(() => process.exit(0), 50);
        break;
      }
      default:
        break;
    }
  });

  // 未捕获异常：只报告类别，不输出可能含敏感值的堆栈。
  process.on('uncaughtException', () => {
    send({ v: WORKER_PROTOCOL_VERSION, type: 'init-failed', reason: 'worker 内部异常' });
    process.exit(1);
  });
  process.on('unhandledRejection', () => {
    send({ v: WORKER_PROTOCOL_VERSION, type: 'init-failed', reason: 'worker 内部异常' });
    process.exit(1);
  });

  void createHash;
}

// 等待宿主 init 帧（只处理第一条 init；之后的消息交由 runSession 内的处理器）。
let initHandled = false;
process.on('message', (raw: unknown) => {
  if (initHandled || typeof raw !== 'string') return;
  try {
    const frame = JSON.parse(raw) as HostToWorkerFrame;
    if (frame.v !== WORKER_PROTOCOL_VERSION || frame.type !== 'init') {
      process.exit(1);
      return;
    }
    initHandled = true;
    void runSession(frame).catch(() => {
      send({ v: WORKER_PROTOCOL_VERSION, type: 'init-failed', reason: '初始化失败' });
      process.exit(1);
    });
  } catch {
    process.exit(1);
  }
});

// 父进程关闭通道即退出，避免孤儿进程。
process.on('disconnect', () => {
  process.exit(0);
});

// 引用 encodeFrame 以保持导出结构稳定。
void encodeFrame;
