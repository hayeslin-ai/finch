/**
 * 模型目录拉取与连通性测试（Web 配置界面用）。
 *
 * 约束：
 * - 网关白名单与 provider 保存一致：https，或回环地址上的 http；
 * - 凭证只用于本次请求头，不落盘、不写日志、不进入响应；
 * - 8 秒超时；错误只返回固定类别/HTTP 状态，不回显响应体（可能含敏感信息）。
 */
import { isAllowedGateway, resolveProviderApiKey } from './config-service.js';
import type { ConfigSnapshot } from './transaction.js';

export interface FetchModelsRequest {
  readonly baseUrl: string;
  readonly api: string;
  /** 用户表单中输入的新密钥（优先于已保存凭证）。 */
  readonly credentialValue?: string;
  /** 已保存 provider 名称：未填新密钥时用其凭证。 */
  readonly providerId?: string;
  /** 凭证变量名：从 .env 快照值解析。 */
  readonly credentialVar?: string;
}

export interface FetchModelsResult {
  readonly ok: boolean;
  readonly models: readonly string[];
  readonly status?: number;
  readonly error?: string;
  readonly latencyMs: number;
}

const CATALOG_TIMEOUT_MS = 8_000;

/** 解析本次测试/拉取要用的 apiKey；缺省或不存在返回 undefined。 */
export function resolveFetchApiKey(snapshot: ConfigSnapshot, request: FetchModelsRequest): string | undefined {
  if (request.credentialValue !== undefined && request.credentialValue !== '') {
    return request.credentialValue;
  }
  if (request.providerId !== undefined && request.providerId !== '') {
    const saved = resolveProviderApiKey(snapshot, request.providerId);
    if (saved !== undefined) return saved;
  }
  if (request.credentialVar !== undefined && request.credentialVar !== '') {
    const value = (snapshot.values.get(request.credentialVar) ?? '').trim();
    if (value !== '') return value;
  }
  return undefined;
}

/** 由响应体提取模型 ID 列表；兼容 OpenAI `data[].id`、`models[].id` 与字符串数组。 */
export function extractModelIds(payload: unknown): string[] {
  const ids = new Set<string>();
  const pushId = (value: unknown): void => {
    if (typeof value === 'string' && value.trim() !== '') ids.add(value.trim());
  };
  const pushItem = (item: unknown): void => {
    if (typeof item === 'string') {
      pushId(item);
      return;
    }
    if (typeof item === 'object' && item !== null) {
      const record = item as Record<string, unknown>;
      pushId(record['id']);
      pushId(record['name']);
    }
  };
  if (Array.isArray(payload)) {
    payload.forEach(pushItem);
  } else if (typeof payload === 'object' && payload !== null) {
    const record = payload as Record<string, unknown>;
    if (Array.isArray(record['data'])) record['data'].forEach(pushItem);
    if (Array.isArray(record['models'])) record['models'].forEach(pushItem);
  }
  return [...ids].sort((a, b) => a.localeCompare(b));
}

/** 拉取模型目录；失败返回固定类别错误而非抛异常。 */
export async function fetchProviderModels(
  request: FetchModelsRequest,
  apiKey: string,
): Promise<FetchModelsResult> {
  const started = Date.now();
  if (!isAllowedGateway(request.baseUrl)) {
    return { ok: false, models: [], error: 'gateway_not_allowed', latencyMs: Date.now() - started };
  }
  const url = `${request.baseUrl.replace(/\/+$/, '')}/models`;
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (/anthropic/i.test(request.api)) {
    headers['x-api-key'] = apiKey;
    headers['anthropic-version'] = '2023-06-01';
  } else {
    headers['Authorization'] = `Bearer ${apiKey}`;
  }
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
    });
    if (!response.ok) {
      // 不读取/回显响应体：可能包含供应商错误细节。
      return { ok: false, models: [], status: response.status, error: `HTTP ${String(response.status)}`, latencyMs: Date.now() - started };
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      return { ok: false, models: [], status: response.status, error: 'invalid_json', latencyMs: Date.now() - started };
    }
    return { ok: true, models: extractModelIds(payload), status: response.status, latencyMs: Date.now() - started };
  } catch (error) {
    const name = error instanceof Error ? error.name : 'Error';
    const message = name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network_error';
    return { ok: false, models: [], error: message, latencyMs: Date.now() - started };
  }
}
