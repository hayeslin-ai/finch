/**
 * Web 配置服务（D8 / H12 / H13）。
 *
 * WHY 单独一层：Web 是继 CLI 向导与人工编辑之后的第二个受信写入入口。
 * 它必须：
 * - 只接受白名单键与字段（远程八键、限额七键、模型凭证变量）；
 * - 不返回任何密钥明文（只返回 configured 布尔或变量引用名）；
 * - 通过 config.transaction 的共同锁与两文件状态机提交；
 * - 凭证按 keep / reference / literal 联合类型处理，不静默覆盖字面量密钥。
 *
 * CLI 的 wizard 仍保留“只改 models.json”的功能边界，但底层同样经过 transaction。
 */
import { parseDotenv } from './dotenv.js';
import { updateDotenv } from './env-update.js';
import { LIMIT_SPECS, parseLimits } from './limits.js';
import {
  defaultCredentialVar,
  parseModelsContent,
  resolveCredentialMode,
  serializeModels,
  upsertProvider,
  validateProviderDraft,
  type CredentialMode,
  type ModelsDocument,
  type ProviderDraft,
} from './models-update.js';
import type { ConfigSnapshot } from './transaction.js';
import { validateBastionHost } from './target.js';

/** 远程登录配置键（八个）；其值来源只能是用户 `.env`。 */
export const REMOTE_ENV_KEYS = [
  'JUMP_HOST',
  'JUMP_PORT',
  'JUMP_USER',
  'JUMP_PASSWORD',
  'MFA_SECRET',
  'APP_GROUP',
  'APP_USER',
  'LOG_DIR',
] as const;

/** 只在安全视图中返回 configured 的敏感键。 */
export const SECRET_ENV_KEYS: ReadonlySet<string> = new Set(['JUMP_PASSWORD', 'MFA_SECRET']);

/** 登录凭证命名空间：模型凭证变量不得占用这些键。 */
const LOGIN_NAMESPACE = new Set<string>([...REMOTE_ENV_KEYS]);

const ACCOUNT_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const LOG_DIR_PATTERN = /^[A-Za-z0-9_./~-]+$/;
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_CREDENTIAL_LENGTH = 8 * 1024;

export type ConfigErrorCode =
  | 'invalid_request'
  | 'credential_mode_required'
  | 'credential_var_conflict'
  | 'config_conflict';

export class ConfigServiceError extends Error {
  constructor(
    readonly code: ConfigErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ConfigServiceError';
  }
}

/** 安全配置视图：可返回给浏览器，不含任何密钥值。 */
export interface RemoteStatusView {
  readonly available: boolean;
  readonly missing: readonly string[];
  readonly issues: readonly { readonly key: string; readonly reason: string }[];
}

export interface ConfigView {
  readonly revision: string;
  readonly remote: Record<string, { readonly configured: boolean; readonly value?: string }>;
  readonly remoteStatus: RemoteStatusView;
  readonly limits: Record<string, number>;
  readonly providers: ReadonlyArray<{
    readonly providerId: string;
    readonly baseUrl: string;
    readonly api: string;
    readonly credential:
      | { readonly kind: 'literal'; readonly configured: boolean }
      | { readonly kind: 'reference'; readonly variable: string; readonly configured: boolean }
      | { readonly kind: 'missing' };
    readonly models: ReadonlyArray<{
      readonly id: string;
      readonly name?: string;
      readonly contextWindow?: number;
      readonly maxTokens?: number;
    }>;
  }>;
  readonly candidates: ReadonlyArray<{ readonly provider: string; readonly modelId: string }>;
  readonly issues: ReadonlyArray<{ readonly key: string; readonly reason: string }>;
}

function credentialRefOf(apiKey: unknown): string | undefined {
  if (typeof apiKey !== 'string') return undefined;
  const match = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(apiKey);
  return match?.[1];
}

/** 收集 models.json 明确引用的凭证变量名（不含登录命名空间）。 */
export function referencedCredentialVars(snapshot: ConfigSnapshot): readonly string[] {
  const providers = snapshot.modelsDocument['providers'];
  if (typeof providers !== 'object' || providers === null || Array.isArray(providers)) return [];
  const vars = new Set<string>();
  for (const raw of Object.values(providers as Record<string, unknown>)) {
    if (typeof raw !== 'object' || raw === null) continue;
    const variable = credentialRefOf((raw as { apiKey?: unknown }).apiKey);
    if (variable !== undefined && !LOGIN_NAMESPACE.has(variable)) {
      vars.add(variable);
    }
  }
  return [...vars];
}

/** 构造安全配置视图。 */
export function buildConfigView(snapshot: ConfigSnapshot): ConfigView {
  const remote: Record<string, { configured: boolean; value?: string }> = {};
  for (const key of REMOTE_ENV_KEYS) {
    const value = snapshot.values.get(key)?.trim() ?? '';
    if (SECRET_ENV_KEYS.has(key)) {
      remote[key] = { configured: value !== '' };
    } else {
      remote[key] = { configured: value !== '', value };
    }
  }

  const missingRemote: string[] = [];
  const remoteIssues: Array<{ key: string; reason: string }> = [];
  for (const key of REMOTE_ENV_KEYS) {
    const value = snapshot.values.get(key)?.trim() ?? '';
    if (value === '') {
      missingRemote.push(key);
      continue;
    }
    const problem = validateEnvEntry(key, value);
    if (problem !== undefined) {
      remoteIssues.push({ key, reason: problem });
    }
  }
  const baseOk =
    snapshot.envErrors.length === 0 &&
    snapshot.limitIssues.length === 0 &&
    snapshot.unsafeReasons.length === 0 &&
    snapshot.modelsError === undefined;
  const remoteStatus: RemoteStatusView = {
    available: baseOk && missingRemote.length === 0 && remoteIssues.length === 0,
    missing: missingRemote,
    issues: remoteIssues,
  };

  const limits: Record<string, number> = {};
  for (const key of Object.keys(LIMIT_SPECS)) {
    limits[key] = snapshot.limits[key as keyof typeof snapshot.limits];
  }

  const providers: Array<ConfigView['providers'][number]> = [];
  const rawProviders = snapshot.modelsDocument['providers'];
  if (typeof rawProviders === 'object' && rawProviders !== null && !Array.isArray(rawProviders)) {
    for (const [providerId, raw] of Object.entries(rawProviders as Record<string, unknown>)) {
      if (typeof raw !== 'object' || raw === null) continue;
      const provider = raw as Record<string, unknown>;
      const apiKey = provider['apiKey'];
      let credential: ConfigView['providers'][number]['credential'];
      const reference = credentialRefOf(apiKey);
      if (typeof apiKey !== 'string' || apiKey === '') {
        credential = { kind: 'missing' };
      } else if (reference !== undefined) {
        const value = snapshot.values.get(reference)?.trim() ?? '';
        credential = { kind: 'reference', variable: reference, configured: value !== '' };
      } else {
        credential = { kind: 'literal', configured: true };
      }
      const models = Array.isArray(provider['models'])
        ? (provider['models'] as unknown[])
            .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
            .filter((item) => typeof item['id'] === 'string')
            .map((item) => ({
              id: item['id'] as string,
              ...(typeof item['name'] === 'string' ? { name: item['name'] } : {}),
              ...(typeof item['contextWindow'] === 'number' ? { contextWindow: item['contextWindow'] } : {}),
              ...(typeof item['maxTokens'] === 'number' ? { maxTokens: item['maxTokens'] } : {}),
            }))
        : [];
      providers.push({
        providerId,
        baseUrl: typeof provider['baseUrl'] === 'string' ? provider['baseUrl'] : '',
        api: typeof provider['api'] === 'string' ? provider['api'] : '',
        credential,
        models,
      });
    }
  }

  const issues: Array<{ key: string; reason: string }> = [];
  for (const parseError of snapshot.envErrors) {
    issues.push({ key: `line:${String(parseError.line)}`, reason: parseError.reason });
  }
  if (snapshot.modelsError !== undefined) {
    issues.push({ key: 'models.json', reason: snapshot.modelsError });
  }
  for (const limitIssue of snapshot.limitIssues) {
    issues.push({ key: limitIssue.key, reason: limitIssue.reason });
  }
  for (const reason of snapshot.unsafeReasons) {
    issues.push({ key: 'security', reason });
  }

  return {
    revision: snapshot.revision,
    remote,
    remoteStatus,
    limits,
    providers,
    candidates: snapshot.candidates,
    issues,
  };
}

/** 校验单个 `.env` 白名单键的新值；返回错误说明或 undefined。 */
export function validateEnvEntry(key: string, value: string): string | undefined {
  if (value.length > MAX_CREDENTIAL_LENGTH) return '值过长';
  if (/[\u0000\r\n]/.test(value)) return '值不得包含 NUL 或换行';
  const trimmed = value.trim();
  if (key === 'JUMP_HOST') {
    const result = validateBastionHost(trimmed);
    return result.ok ? undefined : (result.reason ?? '堡垒机地址必须是 IPv4 字面量');
  }
  if (key === 'JUMP_PORT') {
    if (!/^[1-9]\d{0,4}$/.test(trimmed) || Number(trimmed) > 65535) {
      return '必须是 1 到 65535 的十进制整数';
    }
    return undefined;
  }
  if (key === 'JUMP_USER' || key === 'APP_USER' || key === 'APP_GROUP') {
    return trimmed !== '' && !ACCOUNT_PATTERN.test(trimmed)
      ? '只能包含字母、数字与 _ . -，且不能以符号开头'
      : undefined;
  }
  if (key === 'LOG_DIR') {
    return trimmed !== '' && !LOG_DIR_PATTERN.test(trimmed)
      ? '只能是普通路径，不能含空白或 Shell 字符'
      : undefined;
  }
  return undefined;
}

/** 判断键是否允许通过 Web 修改。 */
export function isAllowedEnvKey(snapshot: ConfigSnapshot, key: string): boolean {
  if (!ENV_KEY_PATTERN.test(key)) return false;
  if ((REMOTE_ENV_KEYS as readonly string[]).includes(key)) return true;
  if (key in LIMIT_SPECS) return true;
  if (key === 'MODEL_API_KEY') return true;
  return referencedCredentialVars(snapshot).includes(key);
}

export interface EnvUpdatePlan {
  readonly envText: string;
}

/**
 * 计算 `.env` 更新后的内容（不落盘）。
 * 只接受白名单键；未知键返回 invalid_request（不静默忽略）。
 * 值为 `null` 表示删除（仅允许凭证类变量）。
 */
export function planEnvUpdate(
  snapshot: ConfigSnapshot,
  values: Readonly<Record<string, string | null>>,
): EnvUpdatePlan {
  const updates: Record<string, string | undefined> = {};
  for (const [key, rawValue] of Object.entries(values)) {
    if (!isAllowedEnvKey(snapshot, key)) {
      throw new ConfigServiceError('invalid_request', `不允许修改的配置键：${key}`, { field: key });
    }
    if (rawValue === null) {
      if (!referencedCredentialVars(snapshot).includes(key) && !SECRET_ENV_KEYS.has(key) && key !== 'MODEL_API_KEY') {
        throw new ConfigServiceError('invalid_request', `该配置键不能删除：${key}`, { field: key });
      }
      updates[key] = undefined;
      continue;
    }
    if (typeof rawValue !== 'string') {
      throw new ConfigServiceError('invalid_request', `配置值必须是字符串：${key}`, { field: key });
    }
    const problem = validateEnvEntry(key, rawValue);
    if (problem !== undefined) {
      throw new ConfigServiceError('invalid_request', `${key} ${problem}`, { field: key });
    }
    // 限额键必须通过 parseLimits 的区间校验：用候选值模拟解析。
    if (key in LIMIT_SPECS) {
      const merged = new Map(snapshot.values);
      merged.set(key, rawValue);
      const parsed = parseLimits(merged);
      const issue = parsed.issues.find((item) => item.key === key);
      if (issue !== undefined) {
        throw new ConfigServiceError('invalid_request', `${key} ${issue.reason}`, { field: key });
      }
    }
    updates[key] = rawValue;
  }
  try {
    return { envText: updateDotenv(snapshot.envText, updates).text };
  } catch (error) {
    throw new ConfigServiceError('invalid_request', error instanceof Error ? error.message : '配置更新失败');
  }
}

export interface ProviderUpdatePlan {
  readonly envText: string;
  readonly modelsText: string;
  readonly warning?: string;
}

/** 拒绝非回环 HTTP 网关：本地回环之外必须是 https。 */
export function isAllowedGateway(baseUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return false;
  }
  if (url.protocol === 'https:') return true;
  if (url.protocol !== 'http:') return false;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

function validateLiteralValue(value: string): string | undefined {
  if (value === '') return 'literal 模式必须提供非空凭证值';
  if (value.startsWith('!')) return '凭证值不得以 ! 开头（禁止命令执行语法）';
  if (/\$\{?[A-Za-z_][A-Za-z0-9_]*\}?/.test(value) && /^\$/.test(value)) {
    return '凭证值不得是变量模板';
  }
  if (/[\u0000\r\n]/.test(value)) return '凭证值不得包含 NUL 或换行';
  if (value.length > MAX_CREDENTIAL_LENGTH) return '凭证值过长';
  return undefined;
}

/** 去掉模型组前缀，只保留模型名（最后一个斜杠之后的部分）；为空时回退原值。 */
function modelDisplayName(value: string): string {
  const trimmed = value.trim();
  const slash = trimmed.lastIndexOf('/');
  const tail = slash >= 0 ? trimmed.slice(slash + 1).trim() : trimmed;
  return tail === '' ? trimmed : tail;
}

/** 递归检查 models 文档中任何字段是否含有 `!command`。 */
function containsCommandSyntax(value: unknown): boolean {
  if (typeof value === 'string') return value.trimStart().startsWith('!');
  if (Array.isArray(value)) return value.some(containsCommandSyntax);
  if (typeof value === 'object' && value !== null) {
    return Object.values(value as Record<string, unknown>).some(containsCommandSyntax);
  }
  return false;
}

/**
 * 计算 provider 更新（不落盘）。
 * 返回新的两文件文本；凭证值只进入 envText/modelsText，不回传给调用方以外。
 */
export function planProviderUpdate(snapshot: ConfigSnapshot, rawDraft: unknown): ProviderUpdatePlan {
  if (typeof rawDraft !== 'object' || rawDraft === null || Array.isArray(rawDraft)) {
    throw new ConfigServiceError('invalid_request', 'providerDraft 必须是对象');
  }
  const input = rawDraft as Record<string, unknown>;
  const str = (key: string): string => (typeof input[key] === 'string' ? (input[key] as string) : '');
  const providerId = str('providerId').trim();
  const baseUrl = str('baseUrl').trim();
  const api = str('api').trim();
  const modelId = str('modelId').trim();
  // 模型名称去掉模型组前缀，只保存模型名（例如 group/md-default → md-default）。
  const modelNameRaw = str('modelName').trim();
  const modelName = modelDisplayName(modelNameRaw === '' ? modelId : modelNameRaw);
  const originalModelIdRaw = str('originalModelId').trim();
  const credentialVarRaw = str('credentialVar').trim();
  const credentialModeRaw = input['credentialMode'];
  if (
    credentialModeRaw !== undefined &&
    credentialModeRaw !== 'keep' &&
    credentialModeRaw !== 'reference' &&
    credentialModeRaw !== 'literal'
  ) {
    throw new ConfigServiceError('invalid_request', 'credentialMode 只能是 keep / reference / literal');
  }
  const credentialMode = credentialModeRaw as CredentialMode | undefined;
  const credentialValue =
    typeof input['credentialValue'] === 'string' ? (input['credentialValue'] as string) : undefined;
  if (input['credentialValue'] !== undefined && typeof input['credentialValue'] !== 'string') {
    throw new ConfigServiceError('invalid_request', 'credentialValue 必须是字符串');
  }

  let document: ModelsDocument;
  try {
    document = parseModelsContent(snapshot.modelsText);
  } catch (error) {
    throw new ConfigServiceError('invalid_request', error instanceof Error ? error.message : 'models.json 解析失败');
  }

  if (containsCommandSyntax(document)) {
    throw new ConfigServiceError('invalid_request', 'models.json 中不得包含 ! 开头的命令式取值');
  }
  if (!isAllowedGateway(baseUrl)) {
    throw new ConfigServiceError('invalid_request', 'baseUrl 必须是 https 地址，或回环地址上的 http');
  }

  const existingRaw = document.providers[providerId];
  const exists = typeof existingRaw === 'object' && existingRaw !== null && !Array.isArray(existingRaw);
  const existing = exists ? (existingRaw as Record<string, unknown>) : {};

  // 编辑已有模型：originalModelId 必须指向该 provider 下真实存在的模型条目；
  // 覆盖修改其 id/name 等字段，不新增模型对象。
  const existingModels = exists && Array.isArray(existing['models']) ? (existing['models'] as unknown[]) : [];
  const modelIdOf = (item: unknown): string | undefined =>
    typeof item === 'object' && item !== null ? (item as { id?: unknown }).id as string | undefined : undefined;
  if (originalModelIdRaw !== '') {
    if (!exists) {
      throw new ConfigServiceError('invalid_request', 'originalModelId 只能用于已存在的 provider', {
        field: 'originalModelId',
      });
    }
    if (!existingModels.some((item) => modelIdOf(item) === originalModelIdRaw)) {
      throw new ConfigServiceError('invalid_request', `待修改的模型不存在：${originalModelIdRaw}`, {
        field: 'originalModelId',
      });
    }
    if (
      modelId !== originalModelIdRaw &&
      existingModels.some((item) => modelIdOf(item) === modelId)
    ) {
      throw new ConfigServiceError('invalid_request', `模型 ID 已存在：${modelId}`, { field: 'modelId' });
    }
  }

  let mode: CredentialMode;
  if (credentialMode !== undefined) {
    mode = credentialMode;
  } else {
    const resolved = resolveCredentialMode(document, {
      providerId,
      baseUrl,
      api,
      modelId,
      modelName,
      ...(credentialVarRaw === '' ? {} : { credentialVar: credentialVarRaw }),
      ...(credentialValue === undefined ? {} : { credentialValue }),
    });
    if ('error' in resolved) {
      throw new ConfigServiceError('credential_mode_required', '提交了凭证变更时必须显式指定 credentialMode');
    }
    mode = resolved.mode;
  }

  let credentialVar = credentialVarRaw;
  let warning: string | undefined;

  if (mode === 'keep') {
    if (!exists) {
      throw new ConfigServiceError('invalid_request', 'keep 模式仅对已存在的 provider 合法');
    }
    if (credentialValue !== undefined && credentialValue !== '') {
      throw new ConfigServiceError('invalid_request', 'keep 模式不得同时提交新的凭证值');
    }
    if (credentialVarRaw !== '' && !isExistingReference(existing, credentialVarRaw)) {
      throw new ConfigServiceError('invalid_request', 'keep 模式不得更换凭证变量');
    }
  } else if (mode === 'literal') {
    if (credentialVarRaw !== '') {
      throw new ConfigServiceError('invalid_request', 'literal 模式不接受 credentialVar');
    }
    const problem = validateLiteralValue(credentialValue ?? '');
    if (problem !== undefined) {
      throw new ConfigServiceError('invalid_request', problem);
    }
    if ((credentialValue ?? '').trimStart().startsWith('$')) {
      throw new ConfigServiceError('invalid_request', 'literal 凭证值不得以 $ 开头（变量模板）');
    }
  } else {
    // reference
    const existingRef = credentialRefOf(existing['apiKey']);
    if (credentialVar === '') {
      credentialVar = existingRef ?? defaultCredentialVar(providerId);
    }
    if (!ENV_KEY_PATTERN.test(credentialVar)) {
      throw new ConfigServiceError('invalid_request', 'credentialVar 必须以字母或下划线开头');
    }
    if (LOGIN_NAMESPACE.has(credentialVar)) {
      throw new ConfigServiceError('invalid_request', '模型凭证不得引用登录配置变量');
    }
    if (credentialValue !== undefined && credentialValue !== '') {
      // 模型密钥直接保存到 models.json（literal），不再写入 .env。
      throw new ConfigServiceError(
        'invalid_request',
        'reference 模式不写入 .env；如需保存密钥，请选择 literal 模式（直接写入 models.json）',
      );
    }
    if (existingRef !== undefined && existingRef !== credentialVar && input['confirmCredentialVarChange'] !== true) {
      throw new ConfigServiceError('invalid_request', '更换已有凭证变量必须显式确认', {
        field: 'confirmCredentialVarChange',
      });
    }
    // 变量碰撞：其他 provider 已经引用同名变量且不是当前 provider。
    for (const [otherId, otherRaw] of Object.entries(document.providers)) {
      if (otherId === providerId || typeof otherRaw !== 'object' || otherRaw === null) continue;
      if (credentialRefOf((otherRaw as { apiKey?: unknown }).apiKey) === credentialVar) {
        throw new ConfigServiceError('credential_var_conflict', '凭证变量已被其他 provider 引用', {
          field: credentialVar,
        });
      }
    }
    // 变量已在 .env 中定义但值不同？不覆盖，除非显式提供新值。
    if (credentialValue === undefined || credentialValue === '') {
      const current = snapshot.values.get(credentialVar)?.trim() ?? '';
      if (current === '') {
        warning = `凭证变量 ${credentialVar} 尚未设置`;
      }
    }
  }

  const contextWindow = asPositiveInt(input['contextWindow']);
  const maxTokens = asPositiveInt(input['maxTokens']);
  if (input['contextWindow'] !== undefined && input['contextWindow'] !== '' && contextWindow === undefined) {
    throw new ConfigServiceError('invalid_request', 'contextWindow 必须是正整数');
  }
  if (input['maxTokens'] !== undefined && input['maxTokens'] !== '' && maxTokens === undefined) {
    throw new ConfigServiceError('invalid_request', 'maxTokens 必须是正整数');
  }

  const draft: ProviderDraft = {
    providerId,
    baseUrl,
    api,
    modelId,
    modelName,
    ...(originalModelIdRaw === '' ? {} : { originalModelId: originalModelIdRaw }),
    credentialMode: mode,
    ...(credentialVar === '' ? {} : { credentialVar }),
    ...(credentialValue === undefined ? {} : { credentialValue }),
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(maxTokens === undefined ? {} : { maxTokens }),
  };

  const problems = validateProviderDraft(draft);
  if (problems.length > 0) {
    throw new ConfigServiceError('invalid_request', `配置有误：${problems.join('；')}`);
  }

  let nextDocument: ModelsDocument;
  try {
    nextDocument = upsertProvider(document, draft);
  } catch (error) {
    throw new ConfigServiceError('invalid_request', error instanceof Error ? error.message : 'provider 合并失败');
  }

  // 模型引用登录变量：拒绝（任何 apiKey $JUMP_* 等）。
  const nextProviders = nextDocument.providers;
  for (const [id, raw] of Object.entries(nextProviders)) {
    if (typeof raw !== 'object' || raw === null) continue;
    const ref = credentialRefOf((raw as { apiKey?: unknown }).apiKey);
    if (ref !== undefined && LOGIN_NAMESPACE.has(ref)) {
      throw new ConfigServiceError('invalid_request', `provider ${id} 引用了登录配置变量`);
    }
  }
  if (containsCommandSyntax(nextDocument)) {
    throw new ConfigServiceError('invalid_request', 'models.json 不得包含 ! 开头的命令式取值');
  }

  const envText = snapshot.envText;
  // 验证 .env 可解析
  const parsed = parseDotenv(envText);
  if (parsed.errors.length > 0) {
    const first = parsed.errors[0]!;
    throw new ConfigServiceError('invalid_request', `.env 第 ${String(first.line)} 行：${first.reason}`);
  }

  return {
    envText,
    modelsText: serializeModels(nextDocument),
    ...(warning === undefined ? {} : { warning }),
  };
}

function isExistingReference(provider: Record<string, unknown>, variable: string): boolean {
  return provider['apiKey'] === `$${variable}`;
}

function asPositiveInt(value: unknown): number | undefined {
  if (value === undefined || value === '' || value === null) return undefined;
  const numberValue = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(numberValue) || numberValue <= 0) return undefined;
  return numberValue;
}

/**
 * 生成用于界面展示的 models.json 源码（密钥字段脱敏）。
 *
 * WHY：界面需要查看本地 models.json 原文便于核对模型定义；但字面量 apiKey 与
 * Authorization 类 headers 属于密钥，不能进入浏览器响应（D8/D9）。
 * `$VAR` 引用名可以展示；字面量值与敏感头值替换为 `***`。
 * 解析失败时不返回原文本（避免泄露），只返回固定提示。
 */
export function redactModelsSource(text: string): { readonly text: string; readonly redacted: boolean } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { text: 'models.json 无法解析为 JSON（内容未展示）', redacted: true };
  }
  let redacted = false;
  const walkProvider = (provider: unknown): void => {
    if (typeof provider !== 'object' || provider === null || Array.isArray(provider)) return;
    const record = provider as Record<string, unknown>;
    const apiKey = record['apiKey'];
    if (typeof apiKey === 'string' && apiKey !== '' && !/^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(apiKey)) {
      record['apiKey'] = '***';
      redacted = true;
    }
    const headers = record['headers'];
    if (typeof headers === 'object' && headers !== null && !Array.isArray(headers)) {
      for (const key of Object.keys(headers as Record<string, unknown>)) {
        if (/(auth|key|token|secret|password)/i.test(key)) {
          (headers as Record<string, unknown>)[key] = '***';
          redacted = true;
        }
      }
    }
  };
  if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
    const providers = (parsed as Record<string, unknown>)['providers'];
    if (typeof providers === 'object' && providers !== null && !Array.isArray(providers)) {
      for (const raw of Object.values(providers as Record<string, unknown>)) {
        walkProvider(raw);
      }
    }
  }
  return { text: `${JSON.stringify(parsed, null, 2)}\n`, redacted };
}

/** 从 models.json 快照解析指定 provider 的凭证值（`$VAR` 查 .env 快照值；字面量原样）。 */
export function resolveProviderApiKey(snapshot: ConfigSnapshot, providerId: string): string | undefined {
  const providers = snapshot.modelsDocument['providers'];
  if (typeof providers !== 'object' || providers === null || Array.isArray(providers)) return undefined;
  const raw = (providers as Record<string, unknown>)[providerId];
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const apiKey = (raw as { apiKey?: unknown }).apiKey;
  if (typeof apiKey !== 'string' || apiKey === '') return undefined;
  const reference = credentialRefOf(apiKey);
  if (reference === undefined) {
    return apiKey.startsWith('!') ? undefined : apiKey;
  }
  const value = (snapshot.values.get(reference) ?? '').trim();
  return value === '' ? undefined : value;
}
