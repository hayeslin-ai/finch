/**
 * 组装根。
 *
 * WHY：Spec 4.2 要求具体适配器只在这里接线，核心与 CLI 不直接依赖 SDK。
 * 本文件是唯一允许同时引用 Pi 与各适配器的位置。
 *
 * 组装方式（使用 Pi 官方接口，不自造 UI）：
 *   createAgentSessionServices  → 构造 cwd 绑定的服务（含资源加载与扩展）
 *   createAgentSessionFromServices → 用我们的只读工具创建会话
 *   createAgentSessionRuntime   → 包装出可被 InteractiveMode 使用的运行时
 *
 * Web 受控 worker 复用同一组装逻辑，区别只在：
 * - 模型运行时使用 `modelsPath: null` + 公开 `registerProvider()` 接收已校验快照（D8）；
 * - 凭证解析只读 ConfigSnapshot，不重新读取实时 `.env` / `models.json`；
 * - 会话记录器根与初始序号、预算高水位、会话累计查询配额由宿主注入；
 * - 输入为宿主 prepared-input（扩展不重复解析 `@`）；升级检查关闭。
 *
 * 安全约束在这里收口：
 * - 资源加载只启用我们自己的扩展，关闭技能、提示模板、主题与项目上下文文件；
 * - 系统提示词固定为本产品版本，不读取仓库中的 AGENTS/SYSTEM 文件；
 * - 工具集只注册只读工具，不继承任何内置工具；
 * - 本地 Shell 由扩展钩子额外拦截（见 agent/extension.ts）。
 */
import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { promisify } from 'node:util';

import {
  AgentSessionRuntime,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  type CreateAgentSessionRuntimeFactory,
  type CreateModelRuntimeOptions,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';

import { buildProviderRegistration } from './snapshot-provider.js';
import { createDiagnosisExtension } from '../agent/extension.js';
import { checkForUpdate } from '../update/check.js';
import { VERSION } from '../version.js';
import { SYSTEM_PROMPT } from '../agent/system-prompt.js';
import type { LoadedConfig } from '../config/load.js';
import type { ModelCandidate } from '../config/model-selection.js';
import type { AppPaths } from '../config/paths.js';
import type { ConfigSnapshot } from '../config/transaction.js';
import type { AuditLedger } from '../core/audit.js';
import type { BudgetController } from '../core/budget.js';
import type { QueryQuota } from '../core/query-quota.js';
import type { EvidenceStore } from '../core/evidence.js';
import type { AttachmentRegistry } from '../logs/attachments.js';
import type { RemoteAccess } from '../remote/access.js';
import type { Redactor } from '../security/redactor.js';
import { createSessionId } from '../storage/session.js';
import type { SessionRecorder } from '../storage/recorder.js';
import type { KnowledgeContext } from '../cli/knowledge-commands.js';
import { createSessionCore } from './session-core.js';

const execFileAsync = promisify(execFile);


/** 组装结果。 */
export interface Composition {
  readonly runtime: AgentSessionRuntime;
  readonly evidence: EvidenceStore;
  readonly audit: AuditLedger;
  readonly budget: BudgetController;
  readonly redactor: Redactor;
  readonly attachments: AttachmentRegistry;
  readonly remoteAccess: RemoteAccess;
  readonly recorder: SessionRecorder;
  readonly currentModel: ModelCandidate;
  readonly serviceId: string;
  /** 本次会话标识；恢复时为原会话，新建时为本次生成。 */
  readonly sessionId: string;
  /** 取消预算、清空脱敏映射并等待会话事件落盘。 */
  dispose(): Promise<void>;
}

export interface ComposeOptions {
  readonly config: LoadedConfig;
  readonly paths: AppPaths;
  /** 已授权的本地附件路径；由输入解析产生。 */
  readonly attachmentPaths?: readonly string[];
  /** 知识库上下文。 */
  readonly knowledge: KnowledgeContext;
  /** 恢复的会话标识；省略时新建。 */
  readonly sessionId?: string;
  /**
   * 同一事务版本的配置快照（Web worker 注入）。
   * 提供时 compose 不重新读取实时 `.env` / `models.json`，且模型运行时使用
   * `modelsPath: null` + `registerProvider` 只加载当前 provider。
   */
  readonly snapshot?: ConfigSnapshot;
  /** 会话事件记录根目录；省略时为 paths.stateDir（CLI 行为）。 */
  readonly recorderStateDir?: string;
  /** 续接既有 events.jsonl 的序号高水位；省略时从 0 开始。 */
  readonly initialEventSeq?: number;
  /** 恢复的时间预算高水位（会话累计；totalMs 创建时固定）。 */
  readonly budgetState?: { readonly totalMs: number; readonly consumedMs: number };
  /** 会话累计查询配额（D4.1）；省略时只受授权内配额约束（CLI 旧行为）。 */
  readonly queryQuota?: QueryQuota;
  /** 宿主已解析输入（Web prepared-input，H8）：扩展 rpc 输入钩子不重复解析 `@`。 */
  readonly preparedInput?: boolean;
  /** 关闭升级检查（Web 省略 updateCheck）。 */
  readonly disableUpdateCheck?: boolean;
  /** 远程授权执行点复核（D4.1 线性化点）：宿主注入的“仍可发送”判断。 */
  readonly canDispatchRemote?: () => boolean;
}

/** 只使用当前 provider 的内存凭证存储；不读磁盘、不读环境。 */
function createCredentialStore(providerId: string, apiKey: string) {
  return {
    async read(target: string) {
      return target === providerId ? { type: 'api_key' as const, key: apiKey } : undefined;
    },
    async list() {
      return [{ providerId, type: 'api_key' as const }];
    },
    async modify() {
      // 运行期不修改凭证：写入由用户手工编辑 models.json 或受信配置入口完成。
      return undefined;
    },
    async delete(): Promise<void> {
      // 同上。
    },
  };
}

/** 从 `.env` 文本读取凭证变量值；只在内存中使用。 */
function resolveApiKeyFromValues(values: ReadonlyMap<string, string>, variable: string): string {
  return (values.get(variable) ?? '').trim();
}

/** 从 `.env` 文件读取凭证变量值（无快照时的兼容路径）。 */
async function resolveApiKeyFromFile(paths: AppPaths, variable: string): Promise<string> {
  const text = await readFile(paths.envFile, 'utf8');
  const pattern = new RegExp(`^\\s*(?:export\\s+)?${variable}\\s*=\\s*(.*)$`, 'm');
  const match = pattern.exec(text);
  if (match === null) {
    return '';
  }
  return (match[1] ?? '').trim().replace(/^(['"])(.*)\1$/, '$2');
}

/** 解析模型凭证：只有 `$VAR` 形式才去 .env 查找，其余按字面量处理。 */
async function resolveCredentials(
  paths: AppPaths,
  providerId: string,
  modelId: string,
  snapshot: ConfigSnapshot | undefined,
): Promise<{ apiKey: string }> {
  let provider: { apiKey?: string; models?: Array<{ id?: string }> } | undefined;
  if (snapshot !== undefined) {
    const providers = snapshot.modelsDocument['providers'] as
      | Record<string, { apiKey?: string; models?: Array<{ id?: string }> }>
      | undefined;
    provider = providers?.[providerId];
  } else {
    const raw = await readFile(paths.modelsFile, 'utf8');
    const document = JSON.parse(raw) as {
      providers?: Record<string, { apiKey?: string; models?: Array<{ id?: string }> }>;
    };
    provider = document.providers?.[providerId];
  }
  if (provider === undefined) {
    throw new Error(`模型中不存在 provider：${providerId}`);
  }
  if (!provider.models?.some((model) => model.id === modelId)) {
    throw new Error(`provider ${providerId} 中不存在模型：${modelId}`);
  }

  const apiKey = provider.apiKey ?? '';
  const reference = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(apiKey);
  if (reference === null) {
    return { apiKey };
  }
  const variable = reference[1] ?? '';
  return {
    apiKey:
      snapshot === undefined
        ? await resolveApiKeyFromFile(paths, variable)
        : resolveApiKeyFromValues(snapshot.values, variable),
  };
}

/** 读取仓库版本信息；不可用时返回 unknown，不阻断诊断。 */
export async function readRepositoryVersion(repoRoot: string): Promise<{
  commit: string;
  branch?: string;
  dirty: boolean;
}> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', repoRoot, 'rev-parse', '--short', 'HEAD'], {
      timeout: 5_000,
    });
    let branch: string | undefined;
    try {
      const branchResult = await execFileAsync('git', ['-C', repoRoot, 'rev-parse', '--abbrev-ref', 'HEAD'], {
        timeout: 5_000,
      });
      const name = branchResult.stdout.trim();
      if (name !== '' && name !== 'HEAD') {
        branch = name;
      }
    } catch {
      branch = undefined;
    }
    const { stdout: statusOut } = await execFileAsync('git', ['-C', repoRoot, 'status', '--porcelain'], {
      timeout: 5_000,
    });
    return {
      commit: stdout.trim(),
      ...(branch === undefined ? {} : { branch }),
      dirty: statusOut.trim() !== '',
    };
  } catch {
    return { commit: 'unknown', dirty: false };
  }
}

/** 检查路径是否为目录。 */
export async function isDirectory(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 组装一次会话。
 *
 * 失败时抛错并附明确原因，由调用方转成用户可读提示；
 * 不静默降级到其他模型、其他仓库或默认配置。
 */
export async function compose(options: ComposeOptions): Promise<Composition> {
  const { config, paths } = options;

  const selected = config.model;
  if (selected === undefined) {
    throw new Error('尚未确定模型：models.json 中有多个候选时请用 --model 指定');
  }

  const { apiKey } = await resolveCredentials(paths, selected.provider, selected.modelId, options.snapshot);
  if (apiKey === '') {
    throw new Error('缺少模型凭证：请检查 models.json 中的 apiKey');
  }

  const sessionId = options.sessionId ?? createSessionId();
  const core = await createSessionCore({
    config,
    paths,
    sessionId,
    ...(options.budgetState === undefined ? {} : { totalMs: options.budgetState.totalMs, consumedMs: options.budgetState.consumedMs }),
    ...(options.queryQuota === undefined ? {} : { queryQuota: options.queryQuota }),
    ...(options.canDispatchRemote === undefined ? {} : { canDispatchRemote: options.canDispatchRemote }),
    ...(options.recorderStateDir === undefined ? {} : { recorderStateDir: options.recorderStateDir }),
    ...(options.initialEventSeq === undefined ? {} : { initialEventSeq: options.initialEventSeq }),
  });

  // 附件授权在组装阶段完成；单个附件失败只跳过该附件，不阻断整体。
  const attachments = core.attachments;
  for (const target of options.attachmentPaths ?? []) {
    await attachments.register(target);
  }

  let modelRuntime: ModelRuntime;
  if (options.snapshot === undefined) {
    const runtimeOptions: CreateModelRuntimeOptions = {
      modelsPath: paths.modelsFile,
      credentials: createCredentialStore(selected.provider, apiKey),
      refreshOnCreate: false,
      allowModelNetwork: false,
    };
    modelRuntime = await ModelRuntime.create(runtimeOptions);
  } else {
    // Web 受控 worker：不读实时 models.json / 通用 Pi 配置，只注册已校验的当前 provider。
    const runtimeOptions: CreateModelRuntimeOptions = {
      modelsPath: null,
      credentials: createCredentialStore(selected.provider, apiKey),
      refreshOnCreate: false,
      allowModelNetwork: false,
    };
    modelRuntime = await ModelRuntime.create(runtimeOptions);
    const registration = buildProviderRegistration(options.snapshot, selected.provider, apiKey);
    if (registration !== undefined) {
      modelRuntime.registerProvider(selected.provider, registration);
    }
  }
  const model = modelRuntime.getModel(selected.provider, selected.modelId);
  if (model === undefined) {
    throw new Error(`模型不存在：${selected.provider}/${selected.modelId}`);
  }

  // 关闭自动压缩、SDK 重试与缓存预热：重试与预算由宿主控制。
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false },
    retry: { enabled: false, provider: { maxRetries: 0 } },
    cacheWarming: 'off',
  });

  const extension = createDiagnosisExtension({
    paths,
    remote: core.remoteSettings,
    remoteAccess: core.remoteAccess,
    remoteGate: core.remoteGate,
    knowledge: options.knowledge,
    budget: core.budget,
    evidence: core.evidence,
    redactor: core.redactor,
    attachments,
    recorder: core.recorder,
    serviceId: config.serviceId,
    modelLabel: `${selected.provider}/${selected.modelId}`,
    audit: core.audit,
    ...(options.preparedInput === true ? { preparedInput: true } : {}),
    // 升级检查接在这里，而不是扩展内部直接实现：
    // 扩展属于适配层，不应该知道缓存路径与版本号来源。Web 省略 updateCheck。
    ...(options.disableUpdateCheck === true
      ? {}
      : { updateCheck: () => checkForUpdate({ stateDir: paths.stateDir, currentVersion: VERSION }) }),
  });

  /** 构造服务与会话；/new、/resume 时会再次调用。 */
  const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, agentDir, sessionManager }) => {
    const services = await createAgentSessionServices({
      cwd,
      agentDir,
      settingsManager,
      modelRuntime,
      // resourceLoaderOptions 不接受 cwd/agentDir/settingsManager：
      // 那三项由 services 统一注入，避免两处来源不一致。
      resourceLoaderOptions: {
        // 只加载我们的扩展；不发现项目或用户目录中的任何扩展。
        extensionFactories: [{ name: 'finch', factory: extension, hidden: true }],
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        systemPrompt: SYSTEM_PROMPT,
        // 内置 MCP / codemode / 工具检索属于旁路执行能力，一律不加载。
        disabledBuiltinExtensions: ['mcp', 'codemode', 'tool-search'],
      },
    });

    const tools = core.tools;
    const result = await createAgentSessionFromServices({
      services,
      sessionManager,
      model,
      // 白名单只列我们的工具：SDK 的 tools 是启用白名单，
      // 传空数组会把自定义工具一并禁用。
      tools: tools.map((tool) => tool.name),
      customTools: [...tools],
    });

    return { ...result, services, diagnostics: services.diagnostics };
  };

  const runtime = await createAgentSessionRuntime(createRuntime, {
    cwd: config.repoRoot,
    agentDir: paths.configDir,
    sessionManager: SessionManager.inMemory(config.repoRoot),
  });

  return {
    runtime,
    evidence: core.evidence,
    audit: core.audit,
    budget: core.budget,
    redactor: core.redactor,
    attachments,
    remoteAccess: core.remoteAccess,
    recorder: core.recorder,
    currentModel: selected,
    serviceId: config.serviceId,
    sessionId: core.recorder.sessionId,
    dispose: async () => {
      // 先释放远程连接：它可能带着一个正在等待响应的查询。
      await core.remoteAccess.dispose();
      // 取消预算：会话结束后不再发放任何执行许可。
      // 计时本身由扩展在 agent_start / agent_settled 上驱动（见 agent/extension.ts）。
      core.budget.cancel();
      // 先落盘再清空：会话记录要在退出前写完，脱敏映射则不应留在内存里。
      core.recorder.record('session.close', { evidence: core.evidence.summary().count });
      await core.recorder.flush();
      core.redactor.clear();
      core.evidence.clear();
      attachments.clear();
    },
  };
}
