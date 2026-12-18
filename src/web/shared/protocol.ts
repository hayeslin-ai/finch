/**
 * Web 前端与服务端共享的协议类型与常量（D5 / D11）。
 *
 * 纯类型与纯函数，不导入 `node:`，可在浏览器与 Node 两端编译（tsconfig.web.json 与主 tsconfig）。
 */

/** 每次服务启动随机轮换的 epoch。 */
export type ServerEpoch = string;

export const TRANSCRIPT_SCHEMA_VERSION = 1 as const;

/** 转录条目类型。 */
export type TranscriptEntryType = 'user' | 'assistant' | 'tool' | 'notice';

/** 转录条目状态。 */
export type TranscriptEntryStatus = 'pending' | 'streaming' | 'final' | 'truncated' | 'aborted' | 'error';

export interface TranscriptUserEntry {
  readonly schemaVersion: number;
  readonly seq: number;
  readonly at: string;
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly epoch: string;
  readonly requestId?: string;
  readonly blockId: string;
  readonly type: 'user';
  readonly source: 'user';
  readonly status: 'final';
  readonly content: string;
  readonly pending?: boolean;
}

export interface TranscriptAssistantEntry {
  readonly schemaVersion: number;
  readonly seq: number;
  readonly at: string;
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly epoch: string;
  readonly turnId?: string;
  readonly requestId?: string;
  readonly blockId: string;
  readonly type: 'assistant';
  readonly source: 'model';
  readonly status: 'final' | 'truncated' | 'aborted' | 'error';
  readonly content: string;
  readonly thinking?: string;
  readonly model?: string;
}

export interface TranscriptToolEntry {
  readonly schemaVersion: number;
  readonly seq: number;
  readonly at: string;
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly epoch: string;
  readonly turnId?: string;
  readonly requestId?: string;
  readonly blockId: string;
  readonly type: 'tool';
  readonly source: 'tool';
  readonly status: 'final';
  readonly content: string;
  readonly toolName: string;
  readonly summary: string;
  readonly durationMs?: number;
}

export interface TranscriptNoticeEntry {
  readonly schemaVersion: number;
  readonly seq: number;
  readonly at: string;
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly epoch: string;
  readonly blockId: string;
  readonly type: 'notice';
  readonly source: 'host';
  readonly status: 'final';
  readonly content: string;
  readonly level?: 'info' | 'warning' | 'error';
}

export type TranscriptEntry =
  | TranscriptUserEntry
  | TranscriptAssistantEntry
  | TranscriptToolEntry
  | TranscriptNoticeEntry;

/** 实时条目投影（SSE entry.append / entry.patch 的负载）。 */
export interface LiveEntry {
  readonly blockId: string;
  readonly type: TranscriptEntryType;
  readonly status: TranscriptEntryStatus;
  readonly content: string;
  readonly thinking?: string;
  readonly seq?: number;
  readonly toolName?: string;
  readonly summary?: string;
  readonly durationMs?: number;
  readonly model?: string;
  readonly level?: 'info' | 'warning' | 'error';
  readonly pending?: boolean;
}

/** 会话级 SSE 事件；eventId 在 session/epoch 内单调。 */
export type SessionEvent =
  | {
      readonly type: 'entry.append';
      readonly serverEpoch: ServerEpoch;
      readonly sessionId: string;
      readonly workspaceId: string;
      readonly epoch: string;
      readonly turnId?: string;
      readonly eventId: number;
      readonly entry: LiveEntry;
    }
  | {
      readonly type: 'entry.patch';
      readonly serverEpoch: ServerEpoch;
      readonly sessionId: string;
      readonly workspaceId: string;
      readonly epoch: string;
      readonly turnId?: string;
      readonly eventId: number;
      readonly blockId: string;
      readonly content: string;
      readonly thinking?: string;
    }
  | {
      readonly type: 'entry.final';
      readonly serverEpoch: ServerEpoch;
      readonly sessionId: string;
      readonly workspaceId: string;
      readonly epoch: string;
      readonly turnId?: string;
      readonly eventId: number;
      readonly entry: TranscriptEntry;
    }
  | {
      readonly type: 'turn.state';
      readonly serverEpoch: ServerEpoch;
      readonly sessionId: string;
      readonly workspaceId: string;
      readonly epoch: string;
      readonly turnId?: string;
      readonly eventId: number;
      readonly state: 'admitting' | 'starting' | 'running' | 'waiting' | 'draining' | 'idle' | 'interrupted' | 'error' | 'persistence_error';
      readonly requestId?: string;
    }
  | {
      readonly type: 'dialog.request';
      readonly serverEpoch: ServerEpoch;
      readonly sessionId: string;
      readonly workspaceId: string;
      readonly epoch: string;
      readonly turnId?: string;
      readonly eventId: number;
      readonly dialog: DialogView;
    }
  | {
      readonly type: 'dialog.resolved';
      readonly serverEpoch: ServerEpoch;
      readonly sessionId: string;
      readonly workspaceId: string;
      readonly epoch: string;
      readonly turnId?: string;
      readonly eventId: number;
      readonly dialogId: string;
      readonly response: DialogResponse;
    }
  | {
      readonly type: 'session.meta';
      readonly serverEpoch: ServerEpoch;
      readonly sessionId: string;
      readonly workspaceId: string;
      readonly epoch: string;
      readonly eventId: number;
      readonly meta: SessionMetaView;
    }
  | {
      readonly type: 'warning';
      readonly serverEpoch: ServerEpoch;
      readonly sessionId: string;
      readonly workspaceId: string;
      readonly epoch: string;
      readonly eventId: number;
      readonly code: string;
      readonly message: string;
    };

/** 对话框类型。 */
export type DialogKind = 'confirm' | 'select' | 'input' | 'editor';

export interface DialogView {
  readonly dialogId: string;
  readonly kind: DialogKind;
  readonly title: string;
  readonly message?: string;
  readonly options?: readonly string[];
  readonly placeholder?: string;
  readonly prefill?: string;
  readonly expiresAt: number;
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly epoch: string;
  readonly turnId?: string;
  readonly commandId?: string;
}

export type DialogResponse =
  | { readonly kind: 'confirm'; readonly confirmed: boolean }
  | { readonly kind: 'select'; readonly value: string | undefined }
  | { readonly kind: 'input'; readonly value: string | undefined }
  | { readonly kind: 'editor'; readonly value: string | undefined }
  | { readonly kind: 'cancelled' };

/** 服务端级 SSE 事件联合（不伪造 sessionId/turnId）。 */
export type ServerEvent =
  | {
      readonly type: 'snapshot';
      readonly serverEpoch: ServerEpoch;
      readonly sessions: readonly SnapshotSession[];
    }
  | { readonly type: 'ping'; readonly at: string; readonly serverEpoch: ServerEpoch }
  | { readonly type: 'server.shutdown'; readonly reason: string; readonly serverEpoch: ServerEpoch };

/** snapshot 中单个会话的水位与活跃块。 */
export interface SnapshotSession {
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly epoch: string;
  readonly eventId: number;
  readonly activeBlockIds: readonly string[];
  readonly turnState: string;
  readonly turnId?: string;
  readonly pendingDialogs: readonly DialogView[];
}

/** SSE 事件里带 sessionId 的那一类。 */
export type SseEvent = SessionEvent | ServerEvent;

export interface SessionMetaView {
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly title: string;
  readonly titleSource: 'auto' | 'manual';
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly model: { readonly provider: string; readonly modelId: string } | null;
  readonly modelHistory: readonly { readonly from: string; readonly to: string; readonly at: string; readonly reason: string }[];
  readonly status: 'idle' | 'running' | 'interrupted' | 'error' | 'persistence_error';
  readonly entryCount: number;
  readonly lastSeq: number;
  readonly truncated: boolean;
  readonly budget: { readonly totalMs: number; readonly consumedMs: number; readonly maxQueries: number; readonly queriesUsed: number };
  readonly lastError?: string;
  readonly warning?: string;
}

/** UI/资源上限（D5.1）。 */
export const LIMITS = {
  HTTP_BODY_BYTES: 2 * 1024 * 1024,
  USER_TEXT_BYTES: 1024 * 1024,
  ASSISTANT_BLOCK_BYTES: 256 * 1024,
  TRANSCRIPT_USER_BYTES: 1024 * 1024,
  TRANSCRIPT_ASSISTANT_BYTES: 512 * 1024,
  TRANSCRIPT_TOOL_BYTES: 8 * 1024,
  TOOL_SUMMARY_BYTES: 4 * 1024,
  NOTICE_MAX: 200,
  PATCH_TURN_BYTES: 8 * 1024 * 1024,
  SNAPSHOT_BYTES: 2 * 1024 * 1024,
  SSE_QUEUE_EVENTS: 500,
  SSE_QUEUE_BYTES: 4 * 1024 * 1024,
  TRANSCRIPT_MAX_BYTES: 5 * 1024 * 1024,
  TRANSCRIPT_MAX_ENTRIES: 1000,
  REQUEST_LEDGER_MAX_ENTRIES: 10000,
  REQUEST_LEDGER_MAX_BYTES: 16 * 1024 * 1024,
  TRANSCRIPT_WINDOW_ENTRIES: 200,
  TRANSCRIPT_WINDOW_BYTES: 2 * 1024 * 1024,
  BLOCK_LOOKUP_BYTES: 1024 * 1024 + 4 * 1024,
  DIALOG_DEFAULT_TIMEOUT_MS: 10 * 60 * 1000,
  DIALOG_MAX_TIMEOUT_MS: 30 * 60 * 1000,
  DIALOG_VALUE_BYTES: 100 * 1024,
  ACTIVE_RUNTIMES: 4,
  GLOBAL_TURNS: 2,
  STARTING_TIMEOUT_MS: 5_000,
  IDLE_UNLOAD_MS: 30 * 60 * 1000,
  DAEMON_IDLE_DEFAULT_MINUTES: 30,
  SSE_PING_MS: 25_000,
  SHUTDOWN_DEADLINE_MS: 15_000,
  HTTP_DRAIN_MS: 10_000,
  ABORT_RACE_MS: 10_000,
  FLUSH_WAIT_MS: 3_000,
  DISPOSE_WAIT_MS: 2_000,
  STOP_WAIT_MS: 20_000,
} as const;

/** 允许的斜杠命令（其余内置命令服务端 400 unsupported_command）。 */
export const ALLOWED_COMMANDS = new Set(['remote', 'remote-close', 'knowledge', 'audit']);

/** 斜杠命令候选（前端自动补全 + 客户端提示；supported=false 的内置命令需在 CLI 使用）。 */
export interface SlashCommandCandidate {
  readonly name: string;
  readonly usage: string;
  readonly description: string;
  readonly supported: boolean;
}

export const SLASH_COMMAND_CANDIDATES: readonly SlashCommandCandidate[] = [
  { name: 'remote', usage: '/remote <目标IP> <自然语言诉求>', description: '发起远程只读日志查询（先确认计划再登录）', supported: true },
  { name: 'remote-close', usage: '/remote-close', description: '结束远程授权并断开连接', supported: true },
  { name: 'audit', usage: '/audit [条数]', description: '查看最近工具操作摘要', supported: true },
  { name: 'knowledge', usage: '/knowledge [search|save|invalidate]', description: '查看、检索或保存故障经验', supported: true },
  { name: 'new', usage: '/new', description: '新建会话（请在 CLI 中使用）', supported: false },
  { name: 'model', usage: '/model', description: '切换模型（请在 CLI 中使用）', supported: false },
  { name: 'help', usage: '/help', description: '帮助（请在 CLI 中使用）', supported: false },
  { name: 'exit', usage: '/exit', description: '退出（请在 CLI 中使用）', supported: false },
  { name: 'resume', usage: '/resume', description: '恢复会话（请在 CLI 中使用）', supported: false },
  { name: 'reload', usage: '/reload', description: '重新加载（请在 CLI 中使用）', supported: false },
  { name: 'fork', usage: '/fork', description: '分叉会话（请在 CLI 中使用）', supported: false },
];

/**
 * 判断输入是否处于“正在输入斜杠命令名”状态并返回候选。
 * 仅当首个 token 形如 `/name` 且后面没有空白（尚未输入参数）时展示候选菜单。
 */
export function matchSlashCommands(input: string): {
  readonly prefix: string;
  readonly candidates: readonly SlashCommandCandidate[];
} {
  const trimmed = input.trimStart();
  const match = /^\/([A-Za-z0-9_-]*)$/.exec(trimmed);
  if (match === null) {
    return { prefix: '', candidates: [] };
  }
  const prefix = (match[1] ?? '').toLowerCase();
  const candidates = SLASH_COMMAND_CANDIDATES.filter((item) =>
    item.name.toLowerCase().startsWith(prefix),
  ).sort((a, b) => {
    // 精确匹配优先，其次 supported 在前，再按名称长度
    if (a.name.toLowerCase() === prefix && b.name.toLowerCase() !== prefix) return -1;
    if (b.name.toLowerCase() === prefix && a.name.toLowerCase() !== prefix) return 1;
    if (a.supported !== b.supported) return a.supported ? -1 : 1;
    return a.name.length - b.name.length || a.name.localeCompare(b.name);
  });
  return { prefix, candidates };
}

/** 命令结果摘要。 */
export interface CommandResult {
  readonly disposition: 'handled';
  readonly requestId: string;
}

/** SSE 握手事件（fetch ReadableStream 解析用）。 */
export const SSE_HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
} as const;

/** 文本的 UTF-8 字节数（Node 与浏览器共用；两端都有全局 TextEncoder）。 */
export function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** 按字节上限截断文本（不切坏多字节字符）。 */
export function truncateUtf8(text: string, maxBytes: number): string {
  if (utf8Bytes(text) <= maxBytes) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.floor((low + high + 1) / 2);
    if (utf8Bytes(text.slice(0, mid)) <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return text.slice(0, low);
}

/** 安全路径段校验（:id / blockId）。 */
export function isSafeId(value: string): boolean {
  return /^[A-Za-z0-9._-]{1,128}$/.test(value) && !value.includes('..');
}

/** 错误码表（D9）。 */
export type ApiErrorCode =
  | 'invalid_request'
  | 'unsupported_command'
  | 'credential_mode_required'
  | 'unauthorized'
  | 'origin_denied'
  | 'host_denied'
  | 'not_found'
  | 'dialog_not_found'
  | 'method_not_allowed'
  | 'payload_too_large'
  | 'unsupported_media_type'
  | 'session_busy'
  | 'global_busy'
  | 'capacity_busy'
  | 'workspace_active'
  | 'workspace_unavailable'
  | 'session_id_conflict'
  | 'workspace_id_conflict'
  | 'model_unavailable'
  | 'model_rebind_forbidden'
  | 'config_conflict'
  | 'credential_var_conflict'
  | 'knowledge_scope_conflict'
  | 'dialog_resolved'
  | 'idempotency_conflict'
  | 'request_interrupted'
  | 'idempotency_expired'
  | 'rate_limited'
  | 'send_failed'
  | 'config_partial_write'
  | 'server_shutting_down'
  | 'persistence_error'
  | 'config_recovery_required'
  | 'request_ledger_full'
  | 'transcript_limit';

const ERROR_STATUS: Readonly<Record<ApiErrorCode, number>> = {
  invalid_request: 400,
  unsupported_command: 400,
  credential_mode_required: 400,
  unauthorized: 401,
  origin_denied: 403,
  host_denied: 403,
  not_found: 404,
  dialog_not_found: 404,
  method_not_allowed: 405,
  payload_too_large: 413,
  unsupported_media_type: 415,
  session_busy: 409,
  global_busy: 409,
  capacity_busy: 409,
  workspace_active: 409,
  workspace_unavailable: 409,
  session_id_conflict: 409,
  workspace_id_conflict: 409,
  model_unavailable: 409,
  model_rebind_forbidden: 409,
  config_conflict: 409,
  credential_var_conflict: 409,
  knowledge_scope_conflict: 409,
  dialog_resolved: 409,
  idempotency_conflict: 409,
  request_interrupted: 409,
  idempotency_expired: 410,
  rate_limited: 429,
  send_failed: 500,
  config_partial_write: 500,
  server_shutting_down: 503,
  persistence_error: 503,
  config_recovery_required: 503,
  request_ledger_full: 507,
  transcript_limit: 507,
};

export function statusOfErrorCode(code: ApiErrorCode): number {
  return ERROR_STATUS[code] ?? 500;
}

/** 固定错误文案（服务端只返回这些安全文案，不回显异常或路径）。 */
export const ERROR_MESSAGES: Readonly<Record<ApiErrorCode, string>> = {
  invalid_request: '请求参数不合法',
  unsupported_command: '该命令请在 CLI 中使用',
  credential_mode_required: '检测到凭证变更：请在“更多选项 → 凭证模式”中选择 keep / reference / literal 后重试',
  unauthorized: '未认证',
  origin_denied: '请求来源不被允许',
  host_denied: '请求主机不被允许',
  not_found: '资源不存在',
  dialog_not_found: '对话框不存在或已过期',
  method_not_allowed: '请求方法不被允许',
  payload_too_large: '请求体超过上限',
  unsupported_media_type: '请求内容类型不被支持',
  session_busy: '该会话正在处理另一条指令',
  global_busy: '全局并发轮次已满',
  capacity_busy: '活跃运行时已满且没有可卸载的空闲会话',
  workspace_active: '工作区仍有活跃会话',
  workspace_unavailable: '工作区目录不可用',
  session_id_conflict: '会话标识在多个工作区冲突',
  workspace_id_conflict: '工作区标识冲突',
  model_unavailable: '当前模型不可用',
  model_rebind_forbidden: '旧模型仍有效，不能通过恢复接口切换模型',
  config_conflict: '配置已被其他进程修改，请刷新后重试',
  credential_var_conflict: '凭证变量已被其他 provider 引用',
  knowledge_scope_conflict: '旧知识绑定冲突',
  dialog_resolved: '该对话框已被处理',
  idempotency_conflict: '同一幂等键对应不同的请求内容',
  request_interrupted: '该请求因服务中断状态未知，请重新发起',
  idempotency_expired: '该幂等键已过期',
  rate_limited: '认证失败次数过多，请稍后重试',
  send_failed: '消息发送失败',
  config_partial_write: '配置写入中途失败，需要恢复',
  server_shutting_down: '服务正在关闭',
  persistence_error: '持久化失败，会话已停止写入',
  config_recovery_required: '配置事务恢复需要人工处理',
  request_ledger_full: '请求账本已满，暂不接受新的写入操作',
  transcript_limit: '会话转录已达上限',
};

/** `@` 本地文件候选。 */
export interface FileCandidate {
  readonly path: string;
  readonly name: string;
}

/** 判断输入末尾是否处于 `@文件` 引用中（非代码围栏内、`@` 前为空白或开头）。 */
export function matchFileMention(input: string): { readonly query: string; readonly start: number } | undefined {
  const match = /(^|\s)@([^\s]*)$/.exec(input);
  if (match === null) return undefined;
  const prefixLength = match[1]?.length ?? 0;
  const start = (match.index ?? 0) + prefixLength;
  // 代码围栏内的 @ 不构成附件引用（与 parseUserInput 的围栏规则一致）。
  const before = input.slice(0, start);
  const fenceLines = before.split('\n').slice(0, -1).filter((line) => line.trimStart().startsWith('```'));
  if (fenceLines.length % 2 === 1) return undefined;
  const currentLine = before.slice(before.lastIndexOf('\n') + 1);
  if (currentLine.trimStart().startsWith('```')) return undefined;
  return { query: match[2] ?? '', start };
}

/** 已有 provider 的凭证状态（来自 bootstrap 的安全配置视图）。 */
export interface ExistingProviderCredential {
  readonly kind: 'literal' | 'reference' | 'missing';
  readonly variable?: string;
}

/**
 * 客户端根据表单内容推导凭证保存方式（与 D8 的凭证联合类型对齐）。
 *
 * WHY：用户填写“密钥”或修改“凭证变量名”时，服务端要求显式 credentialMode，
 * 否则会返回 credential_mode_required 让用户困惑。这里根据表单实际填写情况
 * 自动给出明确模式；用户未改动凭证时省略模式，由服务端对已有 provider 推导 keep、
 * 对新建 provider 推导 reference。
 *
 * 规则：
 * - 显式选择（keep/reference/literal）优先；
 * - 填了新密钥：有凭证变量名 → reference（写 $VAR + .env 新值）；否则 literal（仅写 models.json）；
 * - 未填密钥但改了凭证变量名 → reference（并显式确认更换变量）；
 * - 均未变化 → 省略。
 */
export function decideCredentialDraft(input: {
  readonly explicitMode: '' | 'keep' | 'reference' | 'literal';
  readonly credentialValue: string;
  readonly credentialVar: string;
  readonly existing: ExistingProviderCredential | undefined;
}): { readonly credentialMode?: 'keep' | 'reference' | 'literal'; readonly confirmCredentialVarChange?: boolean } {
  if (input.explicitMode !== '') {
    return { credentialMode: input.explicitMode };
  }
  const value = input.credentialValue;
  const variable = input.credentialVar.trim();
  const existingRef = input.existing?.kind === 'reference' ? input.existing.variable : undefined;
  if (value !== '') {
    if (variable !== '') {
      return {
        credentialMode: 'reference',
        ...(existingRef !== undefined && existingRef !== variable ? { confirmCredentialVarChange: true } : {}),
      };
    }
    return { credentialMode: 'literal' };
  }
  if (variable !== '' && variable !== existingRef) {
    return {
      credentialMode: 'reference',
      ...(existingRef !== undefined ? { confirmCredentialVarChange: true } : {}),
    };
  }
  return {};
}
