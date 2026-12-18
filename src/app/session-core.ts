/**
 * 会话核心组装（CLI compose 与 Web host 共用的唯一接线点）。
 *
 * WHY 抽出：CLI 的 `compose()` 与 Web 的宿主工具执行必须使用同一套
 * 证据、审计、预算、脱敏、附件、远程授权与工具白名单；各写一份必然漂移。
 * 这里只组装「与模型运行时无关」的核心：
 * - 仓库句柄、附件登记、Redactor、EvidenceStore、AuditLedger、BudgetController；
 * - RemoteAccess（含 QueryQuota 预留与线性化复核端口）、RemotePlanGate；
 * - 八个只读/计划工具的 ToolDefinition（执行时由调用方提供 ExtensionToolContext）。
 *
 * 模型运行时、SDK 会话与扩展加载由调用方（composition.ts / worker）负责。
 */
import { remoteBridgeEnv } from '../remote/connector.js';
import { loginRemote, type RemoteLoginRequest, type RemoteBridgeSettings } from '../remote/login-flow.js';
import { RemotePlanGate } from '../remote/plan-gate.js';
import { formatRemoteSettings } from './session-core-remote.js';
import { RemoteAccess } from '../remote/access.js';
import { createRemotePlanTool } from '../agent/remote-plan-tool.js';
import { createRemoteTools } from '../agent/remote-tools.js';
import { createReadOnlyTools } from '../agent/tools.js';
import type { LoadedConfig } from '../config/load.js';
import type { AppPaths } from '../config/paths.js';
import type { QueryQuota } from '../core/query-quota.js';
import { AuditLedger } from '../core/audit.js';
import { BudgetController } from '../core/budget.js';
import { EvidenceStore } from '../core/evidence.js';
import { AttachmentRegistry } from '../logs/attachments.js';
import { openRepository, type RepositoryHandle } from '../repository/read.js';
import { Redactor } from '../security/redactor.js';
import { SessionRecorder } from '../storage/recorder.js';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';

export interface SessionCoreOptions {
  readonly config: LoadedConfig;
  readonly paths: AppPaths;
  /** 会话标识；省略时由调用方生成。 */
  readonly sessionId: string;
  /** 恢复的时间预算总时长（创建时固定）；省略时取当前配置。 */
  readonly totalMs?: number;
  /** 恢复的时间预算已消耗高水位。 */
  readonly consumedMs?: number;
  readonly queryQuota?: QueryQuota;
  /** 远程授权的线性化点复核（Web 关闭/取消/turn 结束期间禁止发送）。 */
  readonly canDispatchRemote?: () => boolean;
  /** 会话事件记录根；省略时为 paths.stateDir。 */
  readonly recorderStateDir?: string;
  /** 续接 events.jsonl 的初始序号。 */
  readonly initialEventSeq?: number;
  /** 预算控制器可注入（测试用假时钟）。 */
  readonly budget?: BudgetController;
}

export interface SessionCore {
  readonly repository: RepositoryHandle;
  readonly evidence: EvidenceStore;
  readonly audit: AuditLedger;
  readonly budget: BudgetController;
  readonly redactor: Redactor;
  readonly attachments: AttachmentRegistry;
  readonly remoteAccess: RemoteAccess;
  readonly remoteGate: RemotePlanGate;
  readonly recorder: SessionRecorder;
  readonly remoteSettings: RemoteBridgeSettings;
  readonly tools: readonly ToolDefinition[];
  readonly nextGrantId: () => string;
}

/**
 * 组装会话核心。
 *
 * 失败时抛错并附明确原因；不静默降级到其他模型、其他仓库或默认配置。
 */
export async function createSessionCore(options: SessionCoreOptions): Promise<SessionCore> {
  const { config, paths, sessionId } = options;

  const repository = await openRepository(config.repoRoot);
  if ('error' in repository) {
    throw new Error(`仓库不可用：${repository.error}`);
  }

  const attachments = new AttachmentRegistry();
  const redactor = new Redactor();
  const evidence = new EvidenceStore();
  const audit = new AuditLedger();
  const budget =
    options.budget ??
    new BudgetController({ totalMs: options.totalMs ?? config.limits.DIAGNOSIS_TIMEOUT_MS });
  if (options.budget === undefined && options.consumedMs !== undefined && options.consumedMs > 0) {
    budget.restoreConsumed(options.consumedMs);
  }
  const recorder = new SessionRecorder(
    options.recorderStateDir ?? paths.stateDir,
    sessionId,
    options.initialEventSeq ?? 0,
  );

  // 远程登录参数在组装根一次性提取：白名单之外的值（如模型凭证）
  // 不会进入登录子进程环境，也不会进入扩展依赖。
  const remoteValues = remoteBridgeEnv(config.values);
  const remoteSettings = formatRemoteSettings(config, remoteValues);

  const remoteAccess = new RemoteAccess({
    audit,
    canWork: () => budget.canStartWork(),
    limits: config.limits,
    queryTimeoutMs: config.limits.QUERY_TIMEOUT_MS,
    ...(options.queryQuota === undefined
      ? {}
      : {
          reserveAttempt: async (context) => {
            const result = await options.queryQuota!.reserve({
              turnId: sessionId,
              runtimeId: sessionId,
              grantGeneration: context.grantGeneration,
            });
            return result.ok ? { ok: true } : { ok: false, message: result.message ?? '查询配额预留失败' };
          },
        }),
    ...(options.canDispatchRemote === undefined ? {} : { canDispatch: () => options.canDispatchRemote!() }),
  });

  // 待确认请求与授权编号在组装根内共享：/remote 命令登记，
  // remote_query_plan 工具消费；编号单调递增，便于审计对照。
  const remoteGate = new RemotePlanGate();
  let grantCounter = 0;
  const nextGrantId = (): string => {
    grantCounter += 1;
    return `grant-${String(grantCounter)}`;
  };

  const tools: ToolDefinition[] = [
    ...createReadOnlyTools({
      repository: repository as RepositoryHandle,
      evidence,
      redactor,
      // 返回的是实时视图：会话中新授权的 @文件 必须对工具立即可见。
      attachments: attachments.toolView,
      limits: config.limits,
      canWork: () => budget.canStartWork(),
    }),
    // 远程工具常驻注册，但只有 /remote 计划获确认并完成登录后才真正可用：
    // 未授权时它们返回可操作的拒绝原因，不会发送任何字节。
    ...createRemoteTools({
      access: remoteAccess,
      evidence,
      redactor,
      limits: config.limits,
      target: () => remoteAccess.currentGrant?.target ?? '',
    }),
    // 计划门禁工具：模型提交计划，宿主弹窗确认后才登录并建立授权。
    createRemotePlanTool({
      gate: remoteGate,
      access: remoteAccess,
      limits: {
        maxQueries: config.limits.MAX_QUERY_COUNT,
        maxFiles: config.limits.MAX_FILES,
        maxResultLines: config.limits.MAX_RESULT_LINES,
        maxResultBytes: config.limits.MAX_RESULT_BYTES,
      },
      login: (request: RemoteLoginRequest) =>
        loginRemote(request, {
          paths,
          settings: remoteSettings,
          access: remoteAccess,
          audit,
        }),
      nextGrantId,
    }),
  ];

  return {
    repository: repository as RepositoryHandle,
    evidence,
    audit,
    budget,
    redactor,
    attachments,
    remoteAccess,
    remoteGate,
    recorder,
    remoteSettings,
    tools,
    nextGrantId,
  };
}
