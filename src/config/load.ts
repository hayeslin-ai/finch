/**
 * 配置加载与能力分级。
 *
 * WHY：本地诊断与远程功能依赖不同字段。若一个缺失的 oathtool 或空的目标机
 * 就阻止整个 CLI，团队成员连粘贴日志都用不了。
 * 因此这里按能力校验：基础、本地诊断、远程功能分开判断，
 * 并明确哪些问题必须拒绝启动、哪些只需提示。
 */
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

import type { AppPaths, PathCheck } from './paths.js';
import { parseLimits, type LimitIssue, type Limits } from './limits.js';
import type { ModelCandidate } from './model-selection.js';
import { validateBastionHost } from './target.js';
import { readConfigSnapshot } from './transaction.js';
import { workspaceScopeId, workspaceHash } from '../core/service-id.js';

const execFileAsync = promisify(execFile);

/** 配置分组；缺失只影响对应能力。 */
export type ConfigGroup = 'base' | 'local' | 'remote';

export interface ConfigIssue {
  readonly group: ConfigGroup;
  /** 只写键名，不写值；凭证类问题尤其如此。 */
  readonly key: string;
  readonly reason: string;
}

export interface LoadedConfig {
  readonly values: ReadonlyMap<string, string>;
  readonly limits: Limits;
  /** 当前模型；由 models.json 唯一候选或 --model 决定。 */
  readonly model?: ModelCandidate;
  /** 是否由唯一候选自动采用；用于在界面如实标注。 */
  readonly modelAutoSelected: boolean;
  /** 诊断范围；由启动目录推导，不来自配置。 */
  readonly repoRoot: string;
  readonly serviceId: string;
  readonly issues: readonly ConfigIssue[];
  /** 非阻断提醒：不影响能力可用性，但用户应当知道。 */
  readonly warnings: readonly ConfigIssue[];
  readonly pathChecks: readonly PathCheck[];
  /** 组内无问题时视为该能力可用。 */
  readonly available: Readonly<Record<ConfigGroup, boolean>>;
  /** 同一事务版本的配置快照（D8）：compose、凭证解析与远程环境只消费它，不重读实时文件。 */
  readonly snapshot?: import('./transaction.js').ConfigSnapshot;
  /** 工作区 realpath 哈希，用于 Web 的 wsId 与知识 scope。 */
  readonly workspaceHash?: string;
  /** 知识逻辑作用域（ws-<hash>）；CLI 与 Web 共用。 */
  readonly scopeId?: string;
}

/**
 * 各能力依赖的必填键（仅指 `.env` 中的键）。
 *
 * 变动说明：
 * - 模型定义（MODEL_PROVIDER / MODEL_ID）已移出 .env：模型定义在 models.json，
 *   当前模型由唯一候选自动采用，或由 --model / 会话内 /model 指定；
 *   MODEL_API_KEY 仅作为 models.json `apiKey: "$MODEL_API_KEY"` 的被引用变量，
 *   不是任何能力的必填键。
 * - EXPECT_PATH / OATH_TOOL 仅作为 PATH 查找的显式覆盖，不再是必填项；
 *   LOGIN_SCRIPT 已移除，登录脚本由程序自动生成到固定位置。
 * - TARGET_HOST 已移除：目标机由 /remote 的用户输入显式指定。
 * - JUMP_HOST / JUMP_PORT 是堡垒机 SSH 入口，属于环境事实而非机密；
 *   仓库与 Release 公开，因此只由使用者写入本地 .env，不随包分发。
 */
const REQUIRED_KEYS: Readonly<Record<ConfigGroup, readonly string[]>> = {
  base: [],
  local: [],
  remote: [
    'JUMP_HOST',
    'JUMP_PORT',
    'JUMP_USER',
    'JUMP_PASSWORD',
    'MFA_SECRET',
    'APP_GROUP',
    'APP_USER',
    'LOG_DIR',
  ],
};

function collectLimitIssues(issues: readonly LimitIssue[]): ConfigIssue[] {
  return issues.map((issue) => ({
    group: 'base' as const,
    key: issue.key,
    reason: issue.reason,
  }));
}

function collectMissingKeys(group: ConfigGroup, values: ReadonlyMap<string, string>): ConfigIssue[] {
  return REQUIRED_KEYS[group]
    .filter((key) => {
      const value = values.get(key);
      return value === undefined || value.trim() === '';
    })
    .map((key) => ({ group, key, reason: '缺少必填配置' }));
}

/**
 * 推导当前诊断范围。
 *
 * WHY 不再放进 .env：绝大多数排障就是在业务仓库里启动 CLI，
 * 让用户把绝对路径抄进配置既容易写错，也会让同一份配置换台机器就失效。
 *
 * 规则：
 * - 在 Git 仓库内运行时，仓库根取 `git rev-parse --show-toplevel`，
 *   这样在子目录启动也能指向整个项目；
 * - 非 Git 目录回退到当前工作目录；
 * - 服务标识取仓库目录名，用于证据与知识库的作用域。
 */
export async function deriveScope(cwd: string): Promise<{ repoRoot: string; serviceId: string }> {
  let repoRoot = path.resolve(cwd);
  try {
    const { stdout } = await execFileAsync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], {
      timeout: 5_000,
    });
    const detected = stdout.trim();
    if (detected !== '') {
      repoRoot = detected;
    }
  } catch {
    // 非 Git 目录或 git 不可用：回退当前目录，不报错。
  }

  return { repoRoot, serviceId: path.basename(repoRoot) || 'unknown-service' };
}

/** 账户名白名单：进入 ssh/sudo 的字符串不允许空白与 Shell 组合字符。 */
const ACCOUNT_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;

/** 日志目录白名单：脚本按单个词发送，空白与注入字符会破坏命令边界。 */
const LOG_DIR_PATTERN = /^[A-Za-z0-9_./~-]+$/;

/**
 * 校验堡垒机连接字段。
 *
 * 只影响远程能力，不影响本地诊断；缺失由 REQUIRED_KEYS 统一报告，
 * 这里只检查已填写但格式非法的值，避免同一问题报两遍。
 */
function collectBastionIssues(values: ReadonlyMap<string, string>): ConfigIssue[] {
  const issues: ConfigIssue[] = [];

  const host = values.get('JUMP_HOST')?.trim() ?? '';
  if (host !== '') {
    const result = validateBastionHost(host);
    if (!result.ok) {
      issues.push({ group: 'remote', key: 'JUMP_HOST', reason: result.reason ?? '地址不合法' });
    }
  }

  const port = values.get('JUMP_PORT')?.trim() ?? '';
  if (port !== '') {
    const value = Number(port);
    if (!/^[1-9]\d{0,4}$/.test(port) || value > 65535) {
      issues.push({ group: 'remote', key: 'JUMP_PORT', reason: '必须是 1 到 65535 的十进制整数' });
    }
  }

  for (const key of ['JUMP_USER', 'APP_USER', 'APP_GROUP'] as const) {
    const value = values.get(key)?.trim() ?? '';
    if (value !== '' && !ACCOUNT_PATTERN.test(value)) {
      issues.push({
        group: 'remote',
        key,
        reason: '只能包含字母、数字与 _ . -，且不能以符号开头',
      });
    }
  }

  const logDir = values.get('LOG_DIR')?.trim() ?? '';
  if (logDir !== '' && !LOG_DIR_PATTERN.test(logDir)) {
    issues.push({ group: 'remote', key: 'LOG_DIR', reason: '只能是普通路径，不能含空白或 Shell 字符' });
  }

  return issues;
}

/** 从磁盘加载配置。
 *
 * 文件不存在不算错误：`init` 尚未执行时应给出可操作提示，
 * 而不是让用户面对一个异常堆栈。
 *
 * D8：所有读取都经 config.transaction 的共同锁与快照接口，
 * 未决配置事务会先恢复；快照随 LoadedConfig 返回供同一会话消费。
 */
export async function loadConfig(
  paths: AppPaths,
  options?: { readonly model?: string; readonly cwd?: string },
): Promise<LoadedConfig> {
  const snapshot = await readConfigSnapshot(paths);
  const pathChecks = snapshot.pathChecks;
  const issues: ConfigIssue[] = [];
  const warnings: ConfigIssue[] = [];

  const [configDirCheck, envCheck, modelsCheck] = pathChecks;
  for (const check of [configDirCheck, envCheck, modelsCheck]) {
    if (check !== undefined && check.exists && check.unsafe) {
      issues.push({ group: 'base', key: check.path, reason: check.reason ?? '路径不安全' });
    }
  }
  if (!configDirCheck?.exists) {
    issues.push({ group: 'base', key: paths.configDir, reason: '配置目录不存在' });
  }

  const values = new Map(snapshot.values);
  if (envCheck?.exists && envCheck.unsafe) {
    issues.push({ group: 'base', key: paths.envFile, reason: '拒绝读取不安全的配置文件' });
  }
  for (const error of snapshot.envErrors) {
    issues.push({ group: 'base', key: `line:${String(error.line)}`, reason: error.reason });
  }

  // 诊断范围由启动目录推导；显式遗留值也不会被采用，避免两处来源不一致。
  const scope = await deriveScope(options?.cwd ?? process.cwd());
  values.set('REPO_ROOT', scope.repoRoot);
  values.set('SERVICE_ID', scope.serviceId);

  const { limits, issues: limitIssues } = parseLimits(values);
  issues.push(...collectLimitIssues(limitIssues));

  for (const group of ['local', 'remote'] as const) {
    issues.push(...collectMissingKeys(group, values));
  }
  issues.push(...collectBastionIssues(values));

  // 当前模型：唯一候选自动采用，多候选必须显式 --model。
  const candidates = snapshot.candidates;
  let model: ModelCandidate | undefined;
  let modelAutoSelected = false;
  if (envCheck?.exists && !envCheck.unsafe) {
    const selection = selectFromCandidates(candidates, options?.model);
    if (selection.ok) {
      model = selection.selected;
      modelAutoSelected = selection.autoSelected;
    } else {
      issues.push({ group: 'local', key: 'model', reason: selection.reason });
    }
  } else {
    issues.push({ group: 'local', key: 'model', reason: 'models.json 中没有可用模型；请先运行 finch provider 配置' });
  }

  // 外部程序默认从 PATH 查找，环境变量只是可选覆盖；
  // 因此工具缺失不属于“配置缺失”，由 doctor --remote 与 /remote 在需要时报告。

  // TARGET_HOST 已移除；若配置中仍有旧值，仅作提示，不再参与任何逻辑。
  if (values.has('TARGET_HOST')) {
    issues.push({
      group: 'remote',
      key: 'TARGET_HOST',
      reason: '已废弃：目标机由 /remote 指定，该配置不再生效',
    });
  }

  const available: Record<ConfigGroup, boolean> = {
    base: !issues.some((issue) => issue.group === 'base'),
    local: !issues.some((issue) => issue.group === 'local') && !issues.some((issue) => issue.group === 'base'),
    remote: !issues.some((issue) => issue.group === 'remote') && !issues.some((issue) => issue.group === 'base'),
  };

  return {
    values,
    limits,
    ...(model === undefined ? {} : { model }),
    modelAutoSelected,
    repoRoot: scope.repoRoot,
    serviceId: scope.serviceId,
    issues,
    warnings,
    pathChecks,
    available,
    snapshot,
    workspaceHash: workspaceHash(scope.repoRoot),
    scopeId: workspaceScopeId(scope.repoRoot),
  };
}

/** 从候选列表选择模型（与 resolveModelSelection 同一规则：显式不存在不回退）。 */
function selectFromCandidates(
  candidates: readonly ModelCandidate[],
  requested?: string,
): { ok: true; selected: ModelCandidate; autoSelected: boolean } | { ok: false; reason: string } {
  if (requested !== undefined && requested.trim() !== '') {
    const value = requested.trim();
    const slash = value.indexOf('/');
    if (slash <= 0 || slash === value.length - 1) {
      return { ok: false, reason: '模型格式应为 <provider>/<modelId>，例如 Magpie/group/md-default' };
    }
    const parsed: ModelCandidate = { provider: value.slice(0, slash), modelId: value.slice(slash + 1) };
    const exists = candidates.some(
      (item) => item.provider === parsed.provider && item.modelId === parsed.modelId,
    );
    if (!exists) {
      return { ok: false, reason: `models.json 中不存在该模型：${parsed.provider}/${parsed.modelId}` };
    }
    return { ok: true, selected: parsed, autoSelected: false };
  }
  if (candidates.length === 1) {
    return { ok: true, selected: candidates[0] as ModelCandidate, autoSelected: true };
  }
  if (candidates.length === 0) {
    return { ok: false, reason: 'models.json 中没有可用模型；请先运行 finch provider 配置' };
  }
  return {
    ok: false,
    reason: `models.json 中有 ${String(candidates.length)} 个模型，请用 --model 指定其中一个`,
  };
}
