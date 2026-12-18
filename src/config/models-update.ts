/**
 * `models.json` 的增量更新。
 *
 * WHY：模型文件可能有多个 provider 与用户自定义字段。
 * 向导只应修改目标 provider 与当前选择，其余内容必须原样保留。
 * 因此这里按对象合并，而不是整文件替换；未知字段不删除。
 *
 * 凭证不进本文件：API Key 只写 `.env`，此处只保存 `$变量引用`。
 */

/**
 * 凭证模式联合类型（D8 / H13）。
 * - keep：保留原 apiKey 字段存在/缺失状态与既有 headers（仅已存在 provider 合法）；
 * - reference：写 `$VAR`（新 provider 的默认）；
 * - literal：显式提交新值，仅写 models.json。
 */
export type CredentialMode = 'keep' | 'reference' | 'literal';

/** 单个 provider 的非敏感字段。 */
export interface ProviderDraft {
  readonly providerId: string;
  readonly baseUrl: string;
  readonly api: string;
  readonly modelId: string;
  readonly modelName: string;
  /**
   * 正在编辑的已有模型 ID（覆盖修改目标）。
   * 提供时在该 provider 的 models 中按此 ID 定位原有模型条目并原地覆盖 id/name 等字段，
   * 不新增模型对象；未提供时按 modelId 匹配（已有则合并、不存在则追加）。
   */
  readonly originalModelId?: string;
  /** 凭证变量名，例如 MODEL_API_KEY；写入为 `$NAME`。keep/literal 模式可省略。 */
  readonly credentialVar?: string;
  /** 凭证模式；省略按 D8 规则推导。 */
  readonly credentialMode?: CredentialMode;
  /** literal 模式的新凭证值；或 reference 模式下同时写入 .env 的新值。永不返回给客户端。 */
  readonly credentialValue?: string;
  /** 显式更换已有引用变量时的确认标记。 */
  readonly confirmCredentialVarChange?: boolean;
  readonly contextWindow?: number;
  readonly maxTokens?: number;
}

export interface ModelsDocument {
  providers: Record<string, unknown>;
  [key: string]: unknown;
}

/** 解析现有模型文件；空内容视为新文档。 */
export function parseModelsContent(content: string): ModelsDocument {
  if (content.trim() === '') {
    return { providers: {} };
  }
  const parsed: unknown = JSON.parse(content);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('models.json 顶层必须是对象');
  }
  const document = parsed as ModelsDocument;
  if (typeof document.providers !== 'object' || document.providers === null) {
    document.providers = {};
  }
  return document;
}

/** 把 provider 名称规范化为默认凭证变量名：FINCH_<PROVIDER>_API_KEY。 */
export function defaultCredentialVar(providerId: string): string {
  const normalized = providerId
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return `FINCH_${normalized === '' ? 'PROVIDER' : normalized}_API_KEY`;
}

/** 推导凭证模式（D8）：省略时更新已有 provider 默认 keep，新 provider 默认 reference。 */
export function resolveCredentialMode(
  document: ModelsDocument,
  draft: ProviderDraft,
): { readonly mode: CredentialMode } | { readonly error: 'credential_mode_required' } {
  if (draft.credentialMode !== undefined) {
    return { mode: draft.credentialMode };
  }
  const existing = document.providers[draft.providerId];
  const exists = typeof existing === 'object' && existing !== null && !Array.isArray(existing);
  if (!exists) {
    return { mode: 'reference' };
  }
  // 已是 keep 语义；但显式提交了凭证变更字段必须要求显式模式。
  const submittedChange =
    (draft.credentialValue !== undefined && draft.credentialValue !== '') ||
    (draft.credentialVar !== undefined &&
      draft.credentialVar !== '' &&
      !isExistingReference(existing as Record<string, unknown>, draft.credentialVar));
  if (submittedChange) {
    return { error: 'credential_mode_required' };
  }
  return { mode: 'keep' };
}

function isExistingReference(provider: Record<string, unknown>, variable: string): boolean {
  const apiKey = provider['apiKey'];
  return typeof apiKey === 'string' && apiKey === `$${variable}`;
}

/**
 * 合并 provider 配置。
 *
 * 只覆盖本向导负责的字段；同 provider 下用户自定义的其他字段与
 * 其他模型条目保持不动。
 *
 * 凭证按 D8 联合类型处理：
 * - keep：保留原 apiKey 字段的存在/缺失状态与既有 headers；不要求 credentialVar；
 * - reference：写 `$VAR`；
 * - literal：写显式新值，仅进入 models.json。
 */
export function upsertProvider(document: ModelsDocument, draft: ProviderDraft): ModelsDocument {
  const existing = document.providers[draft.providerId];
  const provider =
    typeof existing === 'object' && existing !== null && !Array.isArray(existing)
      ? (existing as Record<string, unknown>)
      : {};

  const mode: CredentialMode =
    draft.credentialMode ?? (typeof existing === 'undefined' ? 'reference' : 'keep');

  const models = Array.isArray(provider['models']) ? [...(provider['models'] as unknown[])] : [];
  const modelEntry: Record<string, unknown> = {
    id: draft.modelId,
    name: draft.modelName,
  };
  if (draft.contextWindow !== undefined) {
    modelEntry['contextWindow'] = draft.contextWindow;
  }
  if (draft.maxTokens !== undefined) {
    modelEntry['maxTokens'] = draft.maxTokens;
  }

  // 覆盖修改目标：优先按 originalModelId 定位原有模型条目并原地覆盖其 id/name 等字段，
  // 不新增模型对象（保留 input/reasoning/thinkingLevelMap 等用户额外字段）。
  const originalId =
    draft.originalModelId !== undefined && draft.originalModelId !== '' ? draft.originalModelId : undefined;
  let modelIndex = -1;
  if (originalId !== undefined) {
    modelIndex = models.findIndex(
      (item) => typeof item === 'object' && item !== null && (item as { id?: unknown }).id === originalId,
    );
  }
  if (modelIndex < 0) {
    modelIndex = models.findIndex(
      (item) => typeof item === 'object' && item !== null && (item as { id?: unknown }).id === draft.modelId,
    );
  }
  if (modelIndex >= 0) {
    // 已存在同一模型（或指定了覆盖目标）：原地合并 id/name 等字段，保留用户额外配置
    // （input/reasoning/thinkingLevelMap 及未提交的 contextWindow/maxTokens）。
    const current = models[modelIndex] as Record<string, unknown>;
    models[modelIndex] = { ...current, ...modelEntry };
  } else {
    models.push(modelEntry);
  }

  const nextProvider: Record<string, unknown> = {
    ...provider,
    baseUrl: draft.baseUrl,
    api: draft.api,
    models,
  };

  if (mode === 'reference') {
    // 只存变量引用，绝不写真实密钥。
    nextProvider['apiKey'] = `$${draft.credentialVar ?? defaultCredentialVar(draft.providerId)}`;
  } else if (mode === 'literal') {
    if (draft.credentialValue === undefined || draft.credentialValue === '') {
      throw new Error('literal 模式必须显式提交非空的新凭证值');
    }
    nextProvider['apiKey'] = draft.credentialValue;
  }
  // keep：不触碰 apiKey 与 headers，保留字段存在/缺失状态。

  return {
    ...document,
    providers: { ...document.providers, [draft.providerId]: nextProvider },
  };
}

/** 序列化为带缩进的稳定文本；末尾保留换行便于版本控制。 */
export function serializeModels(document: ModelsDocument): string {
  return `${JSON.stringify(document, null, 2)}\n`;
}

/** 校验 provider 与模型标识等基本格式，避免写入明显错误的结构。 */
export function validateProviderDraft(draft: ProviderDraft): readonly string[] {
  const problems: string[] = [];
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(draft.providerId)) {
    problems.push('provider 名称只能包含字母、数字、点、下划线与连字符');
  }
  if (!/^https?:\/\/\S+$/.test(draft.baseUrl)) {
    problems.push('baseUrl 必须是 http(s) 地址');
  }
  if (draft.api.trim() === '') {
    problems.push('api 协议不能为空');
  }
  if (draft.modelId.trim() === '') {
    problems.push('模型 ID 不能为空');
  }
  if (draft.credentialMode !== 'keep' && draft.credentialMode !== 'literal') {
    const variable = draft.credentialVar ?? '';
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(variable)) {
      problems.push('凭证变量名必须以字母或下划线开头');
    }
  }
  for (const [label, value] of [
    ['contextWindow', draft.contextWindow],
    ['maxTokens', draft.maxTokens],
  ] as const) {
    if (value !== undefined && (!Number.isInteger(value) || value <= 0)) {
      problems.push(`${label} 必须是正整数`);
    }
  }
  return problems;
}
