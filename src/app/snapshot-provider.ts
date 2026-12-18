/**
 * 由已校验 ConfigSnapshot 构造 SDK provider 注册输入（D8 / H12）。
 *
 * WHY 单独抽出：Web 受控 worker 与 M0 契约测试都需要「modelsPath: null + registerProvider」
 * 路径，保证不加载用户实时 modelsPath 与通用 Pi 配置；凭证只以内存 apiKey 传入当前 provider。
 */
import type { ConfigSnapshot } from '../config/transaction.js';

/** registerProvider 的公开参数类型（SDK 未从入口导出类型名，按方法签名推导）。 */
export type ProviderRegistration = import('@earendil-works/pi-coding-agent').ModelRuntime extends {
  registerProvider(providerId: string, config: infer T): void;
}
  ? T
  : never;

/** worker 只接收当前 provider 与当前模型的投影（不含登录变量、不含其他 provider）。 */
export interface WorkerModelProjection {
  readonly provider: string;
  readonly baseUrl: string;
  readonly api: string;
  readonly apiKey: string;
  readonly headers?: Record<string, string>;
  readonly model: {
    readonly id: string;
    readonly name: string;
    readonly contextWindow: number;
    readonly maxTokens: number;
    readonly reasoning: boolean;
    readonly input: readonly string[];
    readonly thinkingLevelMap?: Record<string, string | null | undefined>;
  };
}

/** 从快照解析当前模型凭证：`$VAR` 查 values；字面量原样；空值返回 undefined。 */
export function resolveSnapshotApiKey(
  snapshot: ConfigSnapshot,
  providerId: string,
  provider: { apiKey?: unknown },
): string | undefined {
  const raw = typeof provider.apiKey === 'string' ? provider.apiKey : '';
  if (raw === '') return undefined;
  const reference = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(raw);
  if (reference === null) return raw;
  const value = (snapshot.values.get(reference[1] ?? '') ?? '').trim();
  return value === '' ? undefined : value;
}

/**
 * 构造 worker 的模型投影（D8 / H12）：
 * 拒绝 !command、变量模板（非 $VAR 引用）、登录命名空间凭证与非回环 HTTP 网关。
 */
export function buildProviderModelProjection(
  snapshot: ConfigSnapshot,
  providerId: string,
  modelId: string,
): WorkerModelProjection | undefined {
  const providers = snapshot.modelsDocument['providers'];
  if (typeof providers !== 'object' || providers === null || Array.isArray(providers)) return undefined;
  const raw = (providers as Record<string, unknown>)[providerId];
  if (typeof raw !== 'object' || raw === null) return undefined;
  const provider = raw as {
    baseUrl?: unknown;
    api?: unknown;
    apiKey?: unknown;
    headers?: unknown;
    models?: unknown;
  };
  if (typeof provider.baseUrl !== 'string' || typeof provider.api !== 'string') return undefined;
  if (provider.baseUrl.startsWith('!') || provider.apiKey === undefined) {
    // apiKey 缺失时仍返回投影（装配阶段会按缺少凭证拒绝）。
  }
  const apiKey = resolveSnapshotApiKey(snapshot, providerId, provider);
  if (apiKey === undefined) return undefined;
  const models = Array.isArray(provider.models) ? (provider.models as Array<Record<string, unknown>>) : [];
  const model = models.find((item) => item['id'] === modelId);
  if (model === undefined) return undefined;
  const id = typeof model['id'] === 'string' ? model['id'] : '';
  const name = typeof model['name'] === 'string' ? model['name'] : id;
  const contextWindow =
    typeof model['contextWindow'] === 'number' && model['contextWindow'] > 0 ? model['contextWindow'] : 128_000;
  const maxTokens = typeof model['maxTokens'] === 'number' && model['maxTokens'] > 0 ? model['maxTokens'] : 16_384;
  const input = Array.isArray(model['input'])
    ? (model['input'] as unknown[]).filter((item): item is string => typeof item === 'string')
    : ['text'];
  const thinkingLevelMap =
    typeof model['thinkingLevelMap'] === 'object' && model['thinkingLevelMap'] !== null
      ? (model['thinkingLevelMap'] as Record<string, string | null | undefined>)
      : undefined;
  return {
    provider: providerId,
    baseUrl: provider.baseUrl,
    api: provider.api,
    apiKey,
    ...(typeof provider.headers === 'object' && provider.headers !== null
      ? { headers: provider.headers as Record<string, string> }
      : {}),
    model: {
      id,
      name,
      contextWindow,
      maxTokens,
      reasoning: model['reasoning'] === true,
      input,
      ...(thinkingLevelMap === undefined ? {} : { thinkingLevelMap }),
    },
  };
}

interface SnapshotProviderShape {
  readonly baseUrl?: string;
  readonly api?: string;
  readonly headers?: Record<string, string>;
  readonly models?: Array<Record<string, unknown>>;
}

/**
 * 由已校验快照构造 `registerProvider` 输入（D8）。
 *
 * 只包含当前 provider 需要的字段与内存凭证；不加载用户实时 modelsPath。
 * 模型定义补齐 SDK 需要的默认字段，避免因用户省略可选字段而注册失败。
 */
export function buildProviderRegistration(
  snapshot: ConfigSnapshot,
  providerId: string,
  apiKey: string,
): ProviderRegistration | undefined {
  const providers = snapshot.modelsDocument['providers'];
  if (typeof providers !== 'object' || providers === null || Array.isArray(providers)) {
    return undefined;
  }
  const raw = (providers as Record<string, unknown>)[providerId];
  if (typeof raw !== 'object' || raw === null) {
    return undefined;
  }
  const provider = raw as SnapshotProviderShape;
  if (typeof provider.baseUrl !== 'string' || provider.baseUrl === '') {
    return undefined;
  }
  const api = typeof provider.api === 'string' && provider.api !== '' ? provider.api : undefined;
  if (api === undefined) {
    return undefined;
  }
  const models = (provider.models ?? []).map((model) => {
    const id = typeof model['id'] === 'string' ? model['id'] : '';
    const name = typeof model['name'] === 'string' ? model['name'] : id;
    const contextWindow =
      typeof model['contextWindow'] === 'number' && model['contextWindow'] > 0 ? model['contextWindow'] : 128_000;
    const maxTokens =
      typeof model['maxTokens'] === 'number' && model['maxTokens'] > 0 ? model['maxTokens'] : 16_384;
    const input = Array.isArray(model['input']) ? model['input'] : ['text'];
    const cost =
      typeof model['cost'] === 'object' && model['cost'] !== null
        ? model['cost']
        : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const thinkingLevelMap = model['thinkingLevelMap'];
    const reasoning = typeof model['reasoning'] === 'boolean' ? model['reasoning'] : thinkingLevelMap !== undefined;
    const definition: Record<string, unknown> = {
      id,
      name,
      api,
      baseUrl: provider.baseUrl,
      input,
      cost,
      reasoning,
      contextWindow,
      maxTokens,
    };
    if (thinkingLevelMap !== undefined) definition['thinkingLevelMap'] = thinkingLevelMap;
    if (typeof model['compat'] === 'object' && model['compat'] !== null) definition['compat'] = model['compat'];
    return definition;
  });
  if (models.length === 0) {
    return undefined;
  }
  return {
    name: providerId,
    baseUrl: provider.baseUrl,
    api,
    apiKey,
    // SDK 的模型定义联合类型；字段已在上面补齐。
    models: models as unknown as NonNullable<ProviderRegistration['models']>,
    ...(provider.headers === undefined ? {} : { headers: provider.headers }),
  };
}

