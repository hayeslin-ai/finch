/**
 * Finch Web 前端（原生 TS + DOM，零依赖；D10）。
 *
 * 安全约束：
 * - token 最先从入口 fragment 读取并移除，只存当前 origin 的 sessionStorage 与内存；
 *   不写 Cookie、不写 localStorage；
 * - 所有 API（含 SSE fetch）带显式 Authorization: Bearer；
 * - 动态文本一律 textContent / DOM 属性；仅终态 assistant 内容经安全 Markdown 渲染，
 *   流式阶段只展示 StreamGuard 已证明安全前缀的纯文本；
 * - 不加载任何外部静态资源（CSP self）。
 */
import { renderMarkdown } from '../shared/markdown.js';
import {
  decideCredentialDraft,
  matchFileMention,
  matchSlashCommands,
  SLASH_COMMAND_CANDIDATES,
  utf8Bytes,
  type FileCandidate,
  type DialogView,
  type LiveEntry,
  type ServerEvent,
  type SessionEvent,
  type SessionMetaView,
  type SnapshotSession,
  type TranscriptEntry,
} from '../shared/protocol.js';

// ---------------------------------------------------------------------------
// 认证状态（不落 Cookie / localStorage）
// ---------------------------------------------------------------------------

const STORAGE_KEY = 'finch.web.token';

function consumeFragmentToken(): string | undefined {
  if (location.hash.startsWith('#token=')) {
    const token = decodeURIComponent(location.hash.slice('#token='.length));
    // 最先移除 fragment：不留在地址栏与历史中。
    try {
      history.replaceState(null, '', `${location.pathname}${location.search}`);
    } catch {
      location.hash = '';
    }
    return token;
  }
  return undefined;
}

const initialToken = consumeFragmentToken();
if (initialToken !== undefined) {
  try {
    sessionStorage.setItem(STORAGE_KEY, initialToken);
  } catch {
    // 隐私模式下忽略；仍保留在内存。
  }
}

const authToken: string | undefined =
  initialToken ??
  (() => {
    try {
      return sessionStorage.getItem(STORAGE_KEY) ?? undefined;
    } catch {
      return undefined;
    }
  })();

let authFailures = 0;
let streamAbort: AbortController | undefined;

// ---------------------------------------------------------------------------
// 状态
// ---------------------------------------------------------------------------

interface WorkspaceView {
  readonly id: string;
  readonly path: string;
  readonly displayName: string;
  readonly available: boolean;
  readonly unavailableReason?: string;
  readonly sessions: SessionMetaView[];
}

interface BootstrapResponse {
  serverTime: number;
  serverEpoch: string;
  config: {
    revision: string;
    remote: Record<string, { configured: boolean; value?: string }>;
    remoteStatus: { available: boolean; missing: string[]; issues: Array<{ key: string; reason: string }> };
    limits: Record<string, number>;
    providers: Array<{
      providerId: string;
      baseUrl: string;
      api: string;
      credential: { kind: 'literal'; configured: boolean } | { kind: 'reference'; variable: string; configured: boolean } | { kind: 'missing' };
      models: Array<{ id: string; name?: string; contextWindow?: number; maxTokens?: number }>;
    }>;
    candidates: Array<{ provider: string; modelId: string }>;
    issues: Array<{ key: string; reason: string }>;
  };
  workspaces: WorkspaceView[];
  activeRuntimes: Array<{ sessionId: string; workspaceId: string; state: string; runtimeId: string; turnId?: string; commandId?: string }>;
  pendingDialogs: DialogView[];
  knowledgeScopes: Array<{ legacyScopeId: string; entryCount: number; bound?: { workspaceHash: string; revision: number } }>;
  limits: { activeRuntimes: number; globalTurns: number; dialogDefaultTimeoutMs: number; dialogMaxTimeoutMs: number };
  shuttingDown: boolean;
}

interface LiveBlock {
  blockId: string;
  type: LiveEntry['type'];
  status: LiveEntry['status'];
  content: string;
  thinking?: string;
  toolName?: string;
  summary?: string;
  durationMs?: number;
  model?: string;
  level?: 'info' | 'warning' | 'error';
  pending?: boolean;
  /** 已持久化终态时保留 seq。 */
  seq?: number;
}

interface DialogState {
  readonly view: DialogView;
  hidden: boolean;
}

const state = {
  bootstrap: undefined as BootstrapResponse | undefined,
  selectedWorkspaceId: undefined as string | undefined,
  selectedSessionId: undefined as string | undefined,
  /** 当前会话的持久条目（按 seq 去重）。 */
  entries: new Map<number, TranscriptEntry>(),
  /** 当前会话的实时块（blockId 唯一）。 */
  liveBlocks: new Map<string, LiveBlock>(),
  dialogs: new Map<string, DialogState>(),
  activeSessionIds: new Set<string>(),
  /** 当前会话进行中的 turnId（用于“停止生成”目标化 abort，D3）。 */
  currentTurnId: undefined as string | undefined,
  hint: '',
  inputBusy: false,
  /** 后端服务已停止/正在关闭：禁用输入框与发送按钮，提示重新启动。 */
  serverDown: false,
  /** 失效模型恢复例外（D4）：仅当会话原模型已不存在时，允许显式选择候选模型重绑。 */
  rebind: undefined as
    | {
        readonly sessionId: string;
        readonly fromLabel: string;
        readonly candidates: readonly string[];
        selected: string;
        pendingText?: string;
        busy: boolean;
        error: string | undefined;
      }
    | undefined,
  view: 'chat' as 'chat' | 'empty' | 'config' | 'knowledge' | 'workspace',
};

/** 行内提示：显示在输入区下方，不弹出横幅、不自动消失。 */
function showWarning(text: string): void {
  state.hint = text;
  renderHint();
}

function clearHint(): void {
  if (state.hint === '') return;
  state.hint = '';
  renderHint();
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props?: Partial<Record<string, unknown>>,
  ...children: Array<Node | string | undefined | null>
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (props !== undefined) {
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null) continue;
      if (key === 'text') {
        node.textContent = String(value);
      } else if (key === 'className') {
        node.className = String(value);
      } else if (key === 'dataset') {
        Object.assign(node.dataset, value as Record<string, string>);
      } else if (key.startsWith('on') && typeof value === 'function') {
        node.addEventListener(key.slice(2).toLowerCase(), value as EventListener);
      } else if (key === 'disabled' || key === 'hidden' || key === 'checked' || key === 'selected') {
        (node as unknown as Record<string, unknown>)[key] = Boolean(value);
      } else {
        node.setAttribute(key, String(value));
      }
    }
  }
  for (const child of children) {
    if (child === undefined || child === null) continue;
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

function clear(node: Element): void {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function formatTime(iso: string | number | undefined): string {
  if (iso === undefined) return '';
  const date = typeof iso === 'number' ? new Date(iso) : new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

// ---------------------------------------------------------------------------
// API 客户端
// ---------------------------------------------------------------------------

function newIdempotencyKey(): string {
  const random = new Uint8Array(16);
  crypto.getRandomValues(random);
  const hex = [...random].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${Date.now()}.${hex}`;
}

function authHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { ...(extra ?? {}) };
  if (authToken !== undefined) {
    headers['Authorization'] = `Bearer ${authToken}`;
  }
  return headers;
}

async function apiGet<T>(path: string): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, { headers: authHeaders(), cache: 'no-store' });
  } catch {
    markServerDown('无法连接 finch web 服务，服务可能已停止。');
    throw new ApiError(0, { code: 'network_error', message: '服务已停止' });
  }
  return handleResponse<T>(response);
}

async function apiWrite<T>(
  method: string,
  path: string,
  body: unknown,
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      headers: authHeaders({
        'Content-Type': 'application/json',
        'X-Finch-Request': '1',
        'Idempotency-Key': newIdempotencyKey(),
      }),
      body: JSON.stringify(body ?? {}),
    });
  } catch {
    markServerDown('无法连接 finch web 服务，服务可能已停止。');
    throw new ApiError(0, { code: 'network_error', message: '服务已停止' });
  }
  return handleResponse<T>(response);
}

async function handleResponse<T>(response: Response): Promise<T> {
  if (response.status === 401 || response.status === 403) {
    authFailures += 1;
    if (authFailures >= 3) {
      showAuthError();
    }
    throw new ApiError(response.status, await safeError(response));
  }
  authFailures = 0;
  if (!response.ok) {
    const payload = await safeError(response);
    if (response.status === 503 && (payload.code === 'server_shutting_down' || payload.code === 'server_down')) {
      markServerDown('finch web 服务正在关闭或已停止。');
    }
    throw new ApiError(response.status, payload);
  }
  return (await response.json()) as T;
}

/** 标记后端已停止：禁用输入框/发送按钮并在输入区下方显示行内提示。 */
function markServerDown(reason: string): void {
  if (state.serverDown) return;
  state.serverDown = true;
  streamAbort?.abort();
  state.hint = reason;
  renderHint();
  renderComposer();
  renderHeader();
}

/** 后端重新可用（收到新的 snapshot）时恢复输入。 */
function markServerUp(): void {
  if (!state.serverDown) return;
  state.serverDown = false;
  if (state.hint.includes('finch web 服务')) state.hint = '';
  renderHint();
  renderComposer();
  renderHeader();
}

class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly payload: { code: string; message: string; details?: Record<string, unknown> },
  ) {
    super(payload.message);
  }
}

async function safeError(response: Response): Promise<{ code: string; message: string; details?: Record<string, unknown> }> {
  try {
    const body = (await response.json()) as { error?: { code?: string; message?: string; details?: Record<string, unknown> } };
    if (body.error !== undefined) {
      return {
        code: body.error.code ?? 'unknown',
        message: body.error.message ?? '请求失败',
        ...(body.error.details === undefined ? {} : { details: body.error.details }),
      };
    }
  } catch {
    // 非法响应体。
  }
  return { code: 'unknown', message: `请求失败（HTTP ${String(response.status)}）` };
}

// ---------------------------------------------------------------------------
// SSE（fetch + ReadableStream；显式 Authorization）
// ---------------------------------------------------------------------------

let connectFailures = 0;

async function connectEvents(): Promise<void> {
  if (authToken === undefined) {
    showAuthError();
    return;
  }
  streamAbort?.abort();
  streamAbort = new AbortController();
  try {
    const response = await fetch('/api/events', {
      headers: authHeaders({ Accept: 'text/event-stream' }),
      signal: streamAbort.signal,
      cache: 'no-store',
    });
    if (response.status === 503 || response.status === 404) {
      // 后端正在关闭（503）或进程已停止后连接被拒（404 属于其他情况）——视为服务已停止。
      if (response.status === 503) {
        markServerDown('finch web 服务正在关闭或已停止。');
        return;
      }
    }
    if (!response.ok || response.body === null) {
      throw new Error('SSE 连接失败');
    }
    connectFailures = 0;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf('\n\n');
      while (boundary >= 0) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        boundary = buffer.indexOf('\n\n');
        handleSseFrame(frame);
      }
    }
    if (!state.bootstrap?.shuttingDown && !state.serverDown) {
      scheduleReconnect();
    }
  } catch {
    if (streamAbort.signal.aborted) {
      // 主动 abort（服务已停止标记或页面状态切换）：不再重连。
      return;
    }
    // fetch 抛错通常意味着连接被拒绝（服务进程已退出）。
    connectFailures += 1;
    if (connectFailures >= 2) {
      markServerDown('无法连接 finch web 服务，服务已停止。');
      return;
    }
    scheduleReconnect();
  }
}

let reconnectDelay = 500;

function scheduleReconnect(): void {
  if (authFailures >= 3 || state.serverDown) return;
  setTimeout(() => {
    if (state.serverDown) return;
    reconnectDelay = Math.min(reconnectDelay * 2, 5000);
    void connectEvents().then(() => reconcileAfterReconnect());
  }, reconnectDelay);
}

function handleSseFrame(frame: string): void {
  let eventName = 'message';
  const dataLines: string[] = [];
  for (const line of frame.split('\n')) {
    if (line.startsWith('event:')) eventName = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
  }
  if (dataLines.length === 0) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(dataLines.join('\n'));
  } catch {
    return;
  }
  if (eventName === 'snapshot') {
    handleSnapshot(parsed as ServerEvent & { type: 'snapshot' });
  } else if (eventName === 'ping') {
    // 心跳。
  } else if (eventName === 'server.shutdown') {
    markServerDown('finch web 服务正在关闭，输入已禁用。');
  } else {
    applySessionEvent(parsed as SessionEvent);
  }
}

function handleSnapshot(snapshot: Extract<ServerEvent, { type: 'snapshot' }>): void {
  if (state.bootstrap !== undefined) {
    state.bootstrap.serverEpoch = snapshot.serverEpoch;
  }
  markServerUp();
  const active = new Set<string>();
  for (const item of snapshot.sessions as SnapshotSession[]) {
    active.add(item.sessionId);
    for (const dialog of item.pendingDialogs) {
      state.dialogs.set(dialog.dialogId, { view: dialog, hidden: state.dialogs.get(dialog.dialogId)?.hidden ?? false });
    }
  }
  state.activeSessionIds = active;
  // 本会话断线期间可能结束的 streaming 块：按 snapshot.activeBlockIds 与 block 补查收敛。
  const current = state.selectedSessionId;
  const activeIds = new Set<string>();
  for (const item of snapshot.sessions as SnapshotSession[]) {
    if (item.sessionId === current) {
      for (const blockId of item.activeBlockIds) activeIds.add(blockId);
    }
  }
  for (const [blockId, block] of [...state.liveBlocks]) {
    if (block.status === 'streaming' && block.type === 'assistant' && !activeIds.has(blockId)) {
      void reconcileBlock(current, blockId);
    }
  }
  void reconcileAfterReconnect();
  renderAll();
}

async function reconcileAfterReconnect(): Promise<void> {
  if (state.selectedSessionId === undefined) return;
  try {
    const transcript = await apiGet<{
      entries: TranscriptEntry[];
      live: LiveBlock[];
      meta: SessionMetaView;
    }>(`/api/sessions/${encodeURIComponent(state.selectedSessionId)}/transcript`);
    for (const entry of transcript.entries) {
      state.entries.set(entry.seq, entry);
      if (entry.type === 'assistant' || entry.type === 'tool' || entry.type === 'user') {
        const live = state.liveBlocks.get(entry.blockId);
        if (live !== undefined && live.status === 'streaming') {
          state.liveBlocks.delete(entry.blockId);
        }
      }
    }
    for (const live of transcript.live) {
      state.liveBlocks.set(live.blockId, { ...live });
    }
    // 本地仍未终态且不在 active 中的块：补查持久终态（block 接口），失败显示 resync_error。
    for (const [blockId, block] of [...state.liveBlocks]) {
      if (block.status === 'streaming') {
        const persistence = transcript.entries.some((entry) => entry.blockId === blockId);
        if (!persistence) {
          void reconcileBlock(state.selectedSessionId, blockId);
        }
      }
    }
    renderAll();
  } catch {
    // 会话可能已删除：忽略。
  }
}

async function reconcileBlock(sessionId: string | undefined, blockId: string): Promise<void> {
  if (sessionId === undefined) return;
  try {
    const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/blocks/${encodeURIComponent(blockId)}`, {
      headers: authHeaders(),
      cache: 'no-store',
    });
    if (response.status === 404) {
      state.liveBlocks.delete(blockId);
      showWarning('resync_error：块已不可用');
      renderAll();
      return;
    }
    if (!response.ok) {
      state.liveBlocks.delete(blockId);
      showWarning('resync_error：补查失败');
      renderAll();
      return;
    }
    const payload = (await response.json()) as { state: string; entry?: TranscriptEntry };
    if (payload.state === 'final' && payload.entry !== undefined) {
      state.entries.set(payload.entry.seq, payload.entry);
      state.liveBlocks.delete(blockId);
      renderThread();
    }
  } catch {
    state.liveBlocks.delete(blockId);
    showWarning('resync_error');
    renderAll();
  }
}

function isForSelected(event: SessionEvent): boolean {
  return state.selectedSessionId !== undefined && event.sessionId === state.selectedSessionId;
}

function applySessionEvent(event: SessionEvent): void {
  switch (event.type) {
    case 'entry.append': {
      if (!isForSelected(event)) return;
      const { seq: _ignoredSeq, ...entryRest } = event.entry;
      void _ignoredSeq;
      const live: LiveBlock = { ...entryRest };
      // user 条目在持久后由 entry.final 补 seq；此处展示 pending。
      if (live.type === 'user') {
        state.liveBlocks.set(live.blockId, { ...live, status: 'streaming', pending: true });
      } else {
        state.liveBlocks.set(live.blockId, live);
      }
      renderThread();
      return;
    }
    case 'entry.patch': {
      if (!isForSelected(event)) return;
      const block = state.liveBlocks.get(event.blockId);
      if (block === undefined) return;
      block.content = event.content;
      if (event.thinking !== undefined) block.thinking = event.thinking;
      renderThread();
      return;
    }
    case 'entry.final': {
      if (!isForSelected(event)) return;
      const entry = event.entry;
      const existing = state.liveBlocks.get(entry.blockId);
      // block 终态唯一：已经终止的 streaming 投影以持久终态替换。
      state.entries.set(entry.seq, entry);
      state.liveBlocks.delete(entry.blockId);
      if (existing?.type === 'user' || entry.type === 'user') {
        renderSidebar();
      }
      renderThread();
      return;
    }
    case 'turn.state': {
      if (!isForSelected(event)) return;
      state.inputBusy = event.state !== 'idle' && event.state !== 'interrupted' && event.state !== 'error' && event.state !== 'persistence_error';
      state.currentTurnId = state.inputBusy ? event.turnId : undefined;
      renderComposer();
      renderHeader();
      return;
    }
    case 'dialog.request': {
      state.dialogs.set(event.dialog.dialogId, { view: event.dialog, hidden: false });
      renderDialogs();
      renderSidebar();
      return;
    }
    case 'dialog.resolved': {
      state.dialogs.delete(event.dialogId);
      renderDialogs();
      return;
    }
    case 'session.meta': {
      const workspace = state.bootstrap?.workspaces.find((item) => item.id === event.sessionId);
      void workspace;
      if (state.bootstrap !== undefined) {
        for (const item of state.bootstrap.workspaces) {
          const index = item.sessions.findIndex((session) => session.sessionId === event.meta.sessionId);
          if (index >= 0) {
            item.sessions[index] = event.meta;
          }
        }
      }
      if (isForSelected(event)) {
        renderHeader();
      }
      renderSidebar();
      return;
    }
    case 'warning': {
      if (isForSelected(event)) {
        showWarning(event.message);
        renderHint();
      }
      return;
    }
    default:
      return;
  }
}

// ---------------------------------------------------------------------------
// 渲染
// ---------------------------------------------------------------------------

function showAuthError(): void {
  const root = document.getElementById('app');
  if (root === null) return;
  clear(root);
  root.append(
    el(
      'div',
      { className: 'auth-error' },
      el('h1', { text: '需要重新打开 Finch Web' }),
      el('p', { text: '认证已失效。请运行 finch web open，或在终端复制新的入口地址。' }),
    ),
  );
}

function renderAll(): void {
  renderHint();
  renderSidebar();
  renderHeader();
  renderThread();
  renderComposer();
  renderDialogs();
}

/** 服务端 model_unavailable 的固定文案（与 ERROR_MESSAGES 一致）。 */
const MODEL_UNAVAILABLE_HINT = '当前模型不可用';

/** 当前会话选中的模型是否在 models.json 候选列表中可用。 */
function isSelectedModelAvailable(): boolean {
  const meta = currentSessionMeta();
  if (meta === undefined || meta.model === null) return false;
  const candidates = state.bootstrap?.config.candidates ?? [];
  return candidates.some(
    (item) => item.provider === meta.model!.provider && item.modelId === meta.model!.modelId,
  );
}

function renderHint(): void {
  const container = document.getElementById('composer-hint');
  if (container === null) return;
  clear(container);
  // 模型已可用时隐藏“当前模型不可用”的旧提示，避免配置修复后残留。
  const hint =
    state.hint === MODEL_UNAVAILABLE_HINT && isSelectedModelAvailable() ? '' : state.hint;
  const text = state.serverDown
    ? 'finch web 服务已停止：输入框已禁用。重新运行 finch web start，再执行 finch web open 获取新入口。'
    : hint;
  container.hidden = text === '';
  if (text !== '') {
    container.textContent = text;
  }
}

function renderSidebar(): void {
  const sidebar = document.getElementById('sidebar');
  if (sidebar === null) return;
  clear(sidebar);
  const bootstrap = state.bootstrap;
  sidebar.append(
    el(
      'div',
      { className: 'brand-row' },
      el('span', { className: 'brand', text: 'Finch' }),
      el('span', { className: 'spacer' }),
      el('button', { className: 'icon-btn', title: '配置', text: '⚙', onClick: () => openConfig() }),
      el('button', { className: 'icon-btn', title: '添加工作区', text: '＋', onClick: () => openWorkspacePicker() }),
    ),
  );
  sidebar.append(
    el('button', {
      className: 'new-session',
      text: '＋ 新建会话',
      onClick: () => {
        void createNewSession();
      },
    }),
  );
  const list = el('div', { className: 'ws-list' });
  if (bootstrap === undefined) {
    list.append(el('div', { className: 'muted', text: '加载中…' }));
  } else if (bootstrap.workspaces.length === 0) {
    list.append(el('div', { className: 'muted', text: '尚无工作区。点击 ＋ 添加本地仓库目录。' }));
  }
  for (const workspace of bootstrap?.workspaces ?? []) {
    const section = el('section', { className: 'ws' });
    const head = el(
      'button',
      {
        className: 'ws-head',
        onClick: () => {
          state.selectedWorkspaceId = workspace.id;
          renderSidebar();
        },
      },
      el('span', { className: 'ws-name', text: workspace.displayName }),
      el('span', { className: 'ws-path', text: workspace.path, title: workspace.path }),
      workspace.available ? undefined : el('span', { className: 'tag', text: '不可用' }),
    );
    section.append(head);
    if (workspace.id === state.selectedWorkspaceId || state.selectedWorkspaceId === undefined) {
      const sessions = el('ul', { className: 'sessions' });
      if (workspace.sessions.length === 0) {
        sessions.append(el('li', { className: 'muted small', text: '暂无会话' }));
      }
      for (const session of workspace.sessions) {
        const running = state.activeSessionIds.has(session.sessionId);
        const item = el(
          'li',
          {
            className: `session${session.sessionId === state.selectedSessionId ? ' active' : ''}`,
            onClick: () => {
              void selectSession(workspace.id, session.sessionId);
            },
          },
          el('span', { className: `dot ${running ? 'running' : 'done'}` }),
          el('span', { className: 's-title', text: session.title || '新会话', title: session.title }),
          el('span', { className: 's-meta', text: formatTime(session.updatedAt) }),
        );
        sessions.append(item);
      }
      section.append(sessions);
    }
    list.append(section);
  }
  sidebar.append(list);
}

function currentSessionMeta(): SessionMetaView | undefined {
  for (const workspace of state.bootstrap?.workspaces ?? []) {
    const found = workspace.sessions.find((session) => session.sessionId === state.selectedSessionId);
    if (found !== undefined) return found;
  }
  return undefined;
}

function renderHeader(): void {
  const header = document.getElementById('chat-header');
  if (header === null) return;
  clear(header);
  const meta = currentSessionMeta();
  if (meta === undefined) {
    header.append(el('div', { className: 'chat-title', text: '选择或新建会话' }));
    return;
  }
  const modelLabel = meta.model === null ? '未选择模型' : `${meta.model.provider}/${meta.model.modelId}`;
  const budget = meta.budget;
  const consumedPct = Math.min(100, Math.round((budget.consumedMs / Math.max(1, budget.totalMs)) * 100));
  header.append(
    el(
      'div',
      { className: 'head-main' },
      el('div', { className: 'chat-title', text: meta.title || '新会话' }),
      el(
        'div',
        { className: 'head-meta' },
        (() => {
          if (meta.model === null) return el('span', { className: 'chip', text: modelLabel });
          const available = isSelectedModelAvailable();
          if (available) return el('span', { className: 'chip', text: modelLabel });
          return el('span', {
            className: 'chip warn',
            text: `模型不可用：${modelLabel}`,
            title: '该会话创建时的模型已不在 models.json 中；可重新选择模型继续本会话',
          });
        })(),
        el('span', { className: 'chip', text: `查询 ${String(budget.queriesUsed)}/${String(budget.maxQueries)}` }),
        el('span', { className: 'chip', text: `预算已用 ${String(consumedPct)}%` }),
        (() => {
          const remote = state.bootstrap?.config.remoteStatus;
          if (remote === undefined) return undefined;
          if (remote.available) {
            return el('span', {
              className: 'chip',
              text: '远程 可用',
              title: '远程配置完整（每次远程查询仍需计划确认）',
            });
          }
          const reasons = [
            ...(remote.missing.length > 0 ? [`缺少：${remote.missing.join('、')}`] : []),
            ...remote.issues.map((issue) => `${issue.key}：${issue.reason}`),
          ];
          return el('span', {
            className: 'chip warn',
            text: '远程 不可用',
            title: reasons.join('；') || '远程配置不完整',
          });
        })(),
        meta.truncated ? el('span', { className: 'chip warn', text: '已截断' }) : undefined,
        (() => {
          const runtime = state.bootstrap?.activeRuntimes.find((item) => item.sessionId === meta.sessionId);
          return runtime === undefined
            ? undefined
            : el('span', { className: 'chip', text: runtime.state });
        })(),
        state.serverDown ? el('span', { className: 'chip warn', text: '服务已停止' }) : undefined,
      ),
    ),
    el(
      'div',
      { className: 'head-actions' },
      (() => {
        if (meta.model === null || isSelectedModelAvailable()) return undefined;
        return el('button', {
          className: 'ghost-btn',
          text: '重新选择模型',
          title: '原模型已不可用：选择候选模型重绑本会话（保留历史与预算）',
          onClick: () => openRebindDialog(meta.sessionId, modelLabel, candidateLabels(), undefined),
        });
      })(),
      el('button', { className: 'ghost-btn', text: '重命名', onClick: () => void renameCurrent() }),
      el('button', { className: 'ghost-btn danger', text: '删除', onClick: () => void deleteCurrent() }),
    ),
  );
}

/** 可用候选模型列表（provider/modelId）。 */
function candidateLabels(): string[] {
  return (state.bootstrap?.config.candidates ?? []).map((item) => `${item.provider}/${item.modelId}`);
}

/** 打开“失效模型重新选择”对话框（D4）。 */
function openRebindDialog(
  sessionId: string,
  fromLabel: string,
  candidates: readonly string[],
  pendingText: string | undefined,
): void {
  if (candidates.length === 0) {
    showWarning('models.json 中没有可用模型；请先在配置中新增模型');
    renderHint();
    return;
  }
  state.rebind = {
    sessionId,
    fromLabel,
    candidates,
    selected: candidates[0]!,
    ...(pendingText === undefined ? {} : { pendingText }),
    busy: false,
    error: undefined,
  };
  renderDialogs();
}

/** 确认重绑：先关闭该会话现有 runtime（失效模型恢复要求无 runtime），再 open{model}。 */
async function confirmRebind(): Promise<void> {
  const rebind = state.rebind;
  if (rebind === undefined || rebind.busy) return;
  rebind.busy = true;
  rebind.error = undefined;
  renderDialogs();
  try {
    const runtime = state.bootstrap?.activeRuntimes.find((item) => item.sessionId === rebind.sessionId);
    if (runtime !== undefined) {
      await apiWrite('POST', `/api/sessions/${encodeURIComponent(rebind.sessionId)}/close`, {
        runtimeId: runtime.runtimeId,
      });
    }
    await apiWrite('POST', `/api/sessions/${encodeURIComponent(rebind.sessionId)}/open`, {
      model: rebind.selected,
    });
    const pendingText = rebind.pendingText;
    state.rebind = undefined;
    if (state.hint === MODEL_UNAVAILABLE_HINT) state.hint = '';
    await refreshBootstrap();
    showWarning(`已切换会话模型为 ${rebind.selected}`);
    if (pendingText !== undefined) {
      setInputValue(pendingText);
      await sendMessage();
    }
  } catch (error) {
    const current = state.rebind;
    if (current === undefined) return;
    current.busy = false;
    current.error = error instanceof ApiError && error.payload.code === 'model_rebind_forbidden'
      ? '原模型仍有效：正常切换模型请新建会话'
      : error instanceof Error
        ? error.message
        : '重新选择模型失败';
    renderDialogs();
  }
}

/** 取消重绑：保留 pending 文本回输入框，不改变会话模型。 */
function cancelRebind(): void {
  const rebind = state.rebind;
  state.rebind = undefined;
  if (rebind?.pendingText !== undefined) {
    setInputValue(rebind.pendingText);
  }
  renderDialogs();
}

/** 设置输入框文本内容。 */
function setInputValue(text: string): void {
  if (composerEls === undefined) return;
  composerEls.textarea.value = text;
  composerEls.menuOpen = false;
  renderCommandMenu();
  composerEls.textarea.focus();
}

function renderThread(): void {
  const thread = document.getElementById('thread');
  if (thread === null) return;
  clear(thread);
  const metas = currentSessionMeta();
  if (metas === undefined) {
    thread.append(renderEmptyState());
    return;
  }
  // 合并持久条目（按 seq）与实时块（未终态的 streaming/pending）。
  type Item = { kind: 'entry'; entry: TranscriptEntry } | { kind: 'live'; block: LiveBlock };
  const items: Item[] = [];
  for (const entry of [...state.entries.values()].sort((a, b) => a.seq - b.seq)) {
    // live 投影存在时以它为准（pending user / streaming assistant），避免同一 blockId 重复渲染。
    if (state.liveBlocks.has(entry.blockId)) continue;
    items.push({ kind: 'entry', entry });
  }
  for (const block of state.liveBlocks.values()) {
    if (block.status === 'streaming') {
      items.push({ kind: 'live', block });
    }
  }
  if (items.length === 0) {
    thread.append(
      el(
        'div',
        { className: 'empty' },
        el('h2', { text: '开始一次诊断' }),
        el('p', { text: '粘贴日志、使用 @文件 授权本地日志，或输入 /remote <目标IP> <诉求> 发起远程只读查询。' }),
      ),
    );
    return;
  }
  for (const item of items) {
    if (item.kind === 'entry') {
      thread.append(renderEntry(item.entry));
    } else {
      thread.append(renderLiveBlock(item.block));
    }
  }
  thread.scrollTop = thread.scrollHeight;
}

function renderEmptyState(): HTMLElement {
  return el(
    'div',
    { className: 'empty' },
    el('h2', { text: '开始一次诊断' }),
    el('p', { text: '先在左侧选择工作区并新建会话。' }),
  );
}

function renderEntry(entry: TranscriptEntry): HTMLElement {
  if (entry.type === 'user') {
    return el('div', { className: 'msg user' }, el('div', { className: 'bubble', text: entry.content }));
  }
  if (entry.type === 'assistant') {
    return renderAssistant(entry.blockId, entry.content, entry.status, entry.thinking, entry.model);
  }
  if (entry.type === 'tool') {
    return renderTool(entry.blockId, entry.toolName, entry.summary, entry.durationMs, 'final', entry.content);
  }
  return el('div', { className: `msg notice ${entry.level ?? 'info'}` }, el('span', { text: entry.content }));
}

function renderLiveBlock(block: LiveBlock): HTMLElement {
  if (block.type === 'user') {
    return el(
      'div',
      { className: 'msg user' },
      el('div', { className: 'bubble pending' }, el('span', { text: block.content }), el('span', { className: 'pending-tag', text: '受理中…' })),
    );
  }
  if (block.type === 'assistant') {
    return renderAssistant(block.blockId, block.content, block.status, block.thinking, block.model);
  }
  if (block.type === 'tool') {
    return renderTool(block.blockId, block.toolName ?? 'tool', block.summary ?? '', block.durationMs, block.status, block.content);
  }
  return el('div', { className: `msg notice ${block.level ?? 'info'}` }, el('span', { text: block.content }));
}

function renderAssistant(
  blockId: string,
  content: string,
  status: string,
  thinking: string | undefined,
  model: string | undefined,
): HTMLElement {
  const wrapper = el('div', { className: 'msg assistant', dataset: { blockId } });
  if (thinking !== undefined && thinking !== '') {
    wrapper.append(
      el('details', { className: 'thinking', open: true }, el('summary', { text: '思考' }), el('pre', { text: thinking })),
    );
  }
  if (status === 'streaming') {
    // 流式：只展示已证明安全前缀的纯文本，不做 Markdown 解析。
    wrapper.append(el('div', { className: 'stream-text', text: content === '' ? '…' : content }));
    return wrapper;
  }
  if (status === 'final') {
    // 终态再渲染安全 Markdown（renderMarkdown 先转义后生成固定标签）。
    const body = el('div', { className: 'markdown' });
    body.innerHTML = renderMarkdown(content);
    wrapper.append(body);
    if (model !== undefined) wrapper.append(el('div', { className: 'msg-model', text: model }));
    return wrapper;
  }
  wrapper.append(el('div', { className: 'stream-text terminal' }, el('span', { text: content }), el('span', { className: 'tag', text: status })));
  return wrapper;
}

function renderTool(
  blockId: string,
  toolName: string,
  summary: string,
  durationMs: number | undefined,
  status: string,
  content: string,
): HTMLElement {
  const details = el('details', { className: 'tool', dataset: { blockId } });
  details.append(
    el(
      'summary',
      {},
      el('span', { className: 'tool-name', text: toolName }),
      el('span', { className: 'tool-summary', text: summary }),
      el('span', { className: 'tool-status', text: status === 'streaming' ? '执行中…' : durationMs === undefined ? '' : `${String(durationMs)}ms` }),
    ),
  );
  if (content !== '') {
    details.append(el('pre', { text: content }));
  }
  return details;
}

/** 输入框候选菜单项（斜杠命令与 @ 文件共用同一菜单与键盘导航）。 */
interface ComposerMenuItem {
  readonly label: string;
  readonly description: string;
  readonly unsupported?: boolean;
  readonly choose: () => void;
}

/** 输入框候选菜单（只创建一次，避免重渲染清空用户正在输入的内容）。 */
interface ComposerElements {
  readonly root: HTMLElement;
  readonly textarea: HTMLTextAreaElement;
  readonly menu: HTMLElement;
  readonly send: HTMLButtonElement;
  menuOpen: boolean;
  items: ComposerMenuItem[];
  activeIndex: number;
  /** @ 文件补全的请求序号与防抖计时器。 */
  fileRequestSeq: number;
  fileTimer: number | undefined;
  /** 最近一次 @ 补全的 token 起点（用于替换）。 */
  fileTokenStart: number;
}

let composerEls: ComposerElements | undefined;

function initComposer(): void {
  const composer = document.getElementById('composer');
  if (composer === null) return;
  clear(composer);
  const menu = el('div', { className: 'cmd-menu', hidden: true, role: 'listbox', 'aria-label': '候选' });
  const textarea = el('textarea', {
    id: 'composer-input',
    placeholder: '输入日志、@ 附件或 / 命令…',
    rows: 3,
  }) as HTMLTextAreaElement;
  const send = el('button', {
    className: 'send-btn',
    text: '发送',
    onClick: () => {
      if (state.inputBusy) {
        void stopGeneration();
      } else {
        void sendMessage();
      }
    },
  }) as HTMLButtonElement;
  const wrap = el('div', { className: 'composer-input-wrap' }, menu, textarea);
  composer.append(wrap, send);

  textarea.addEventListener('input', () => updateComposerMenu());
  textarea.addEventListener('keydown', (event) => {
    const ke = event as KeyboardEvent;
    if (composerEls === undefined) return;
    if (composerEls.menuOpen && composerEls.items.length > 0) {
      if (ke.key === 'ArrowDown') {
        ke.preventDefault();
        composerEls.activeIndex = (composerEls.activeIndex + 1) % composerEls.items.length;
        renderCommandMenu();
        return;
      }
      if (ke.key === 'ArrowUp') {
        ke.preventDefault();
        composerEls.activeIndex =
          (composerEls.activeIndex - 1 + composerEls.items.length) % composerEls.items.length;
        renderCommandMenu();
        return;
      }
      if (ke.key === 'Tab' || (ke.key === 'Enter' && !ke.shiftKey)) {
        const chosen = composerEls.items[composerEls.activeIndex];
        if (chosen !== undefined) {
          ke.preventDefault();
          // 候选菜单打开时 Enter 只做补全，不直接发送。
          chosen.choose();
          return;
        }
      }
      if (ke.key === 'Escape') {
        ke.preventDefault();
        ke.stopPropagation();
        closeComposerMenu();
        return;
      }
    }
    if (ke.key === 'Enter' && !ke.shiftKey) {
      ke.preventDefault();
      void sendMessage();
    }
  });

  composerEls = {
    root: wrap,
    textarea,
    menu,
    send,
    menuOpen: false,
    items: [],
    activeIndex: 0,
    fileRequestSeq: 0,
    fileTimer: undefined,
    fileTokenStart: 0,
  };
  renderComposer();
}

/** 把选中的命令填入输入框：替换首个 token，保留其后参数（若有），并聚焦。 */
function insertCommand(name: string): void {
  if (composerEls === undefined) return;
  const value = composerEls.textarea.value;
  const trimmedStart = value.trimStart();
  const rest = trimmedStart.replace(/^\/[A-Za-z0-9_-]*/, '').trimStart();
  composerEls.textarea.value = rest === '' ? `/${name} ` : `/${name} ${rest}`;
  closeComposerMenu();
  composerEls.textarea.focus();
  const length = composerEls.textarea.value.length;
  try {
    composerEls.textarea.setSelectionRange(length, length);
  } catch {
    // 某些环境不支持 setSelectionRange：忽略。
  }
}

/** 把选中的文件路径填入当前 `@` token（替换 `@query` 为 `@相对路径 `）。 */
function insertFileMention(relativePath: string): void {
  if (composerEls === undefined) return;
  const value = composerEls.textarea.value;
  const start = composerEls.fileTokenStart;
  const before = value.slice(0, start);
  composerEls.textarea.value = `${before}@${relativePath} `;
  closeComposerMenu();
  composerEls.textarea.focus();
  const length = composerEls.textarea.value.length;
  try {
    composerEls.textarea.setSelectionRange(length, length);
  } catch {
    // 忽略。
  }
}

function closeComposerMenu(): void {
  if (composerEls === undefined) return;
  composerEls.menuOpen = false;
  composerEls.items = [];
  composerEls.activeIndex = 0;
  renderCommandMenu();
}

/** 根据输入框当前内容刷新候选：优先 `/` 命令，其次末尾 `@` 文件引用补全。 */
function updateComposerMenu(): void {
  if (composerEls === undefined) return;
  const value = composerEls.textarea.value;
  const slash = matchSlashCommands(value);
  if (slash.candidates.length > 0) {
    composerEls.items = slash.candidates.map((candidate) => ({
      label: candidate.usage,
      description: candidate.description,
      unsupported: !candidate.supported,
      choose: () => insertCommand(candidate.name),
    }));
    composerEls.activeIndex = 0;
    composerEls.menuOpen = true;
    renderCommandMenu();
    return;
  }
  const mention = matchFileMention(value);
  if (mention === undefined || state.selectedSessionId === undefined || state.serverDown) {
    if (composerEls.fileTimer !== undefined) clearTimeout(composerEls.fileTimer);
    composerEls.fileTimer = undefined;
    composerEls.fileRequestSeq += 1;
    closeComposerMenu();
    return;
  }
  // 防抖查询：@ 后的内容变化时重新拉取候选（只读接口，有界返回）。
  const seq = ++composerEls.fileRequestSeq;
  composerEls.fileTokenStart = mention.start;
  if (composerEls.fileTimer !== undefined) clearTimeout(composerEls.fileTimer);
  composerEls.fileTimer = window.setTimeout(() => {
    void loadFileCandidates(mention.query, seq);
  }, 120);
}

async function loadFileCandidates(query: string, seq: number): Promise<void> {
  const sessionId = state.selectedSessionId;
  if (sessionId === undefined || composerEls === undefined || seq !== composerEls.fileRequestSeq) return;
  try {
    const result = await apiGet<{ items: FileCandidate[]; truncated: boolean }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/files?query=${encodeURIComponent(query)}`,
    );
    if (composerEls === undefined || seq !== composerEls.fileRequestSeq) return;
    composerEls.items = result.items.map((item) => ({
      label: `@${item.path}`,
      description: result.truncated ? '候选已截断（仅显示前 200 项，可继续输入缩小范围）' : '',
      choose: () => insertFileMention(item.path),
    }));
    composerEls.activeIndex = 0;
    composerEls.menuOpen = composerEls.items.length > 0;
    renderCommandMenu();
  } catch {
    if (composerEls === undefined || seq !== composerEls.fileRequestSeq) return;
    // 拉取失败（例如服务停止）：静默关闭候选菜单，不打断输入。
    composerEls.items = [];
    composerEls.menuOpen = false;
    renderCommandMenu();
  }
}

function renderCommandMenu(): void {
  if (composerEls === undefined) return;
  const { menu, items, activeIndex, menuOpen } = composerEls;
  clear(menu);
  menu.hidden = !menuOpen || items.length === 0;
  if (menu.hidden) return;
  items.forEach((item, index) => {
    const node = el(
      'div',
      {
        className: `cmd-item${index === activeIndex ? ' active' : ''}${item.unsupported ? ' unsupported' : ''}`,
        role: 'option',
        'aria-selected': index === activeIndex ? 'true' : 'false',
        onMousedown: (event: Event) => {
          // mousedown 而非 click：避免 textarea 先失焦导致选择丢失。
          event.preventDefault();
          item.choose();
        },
        onMouseenter: () => {
          if (composerEls !== undefined && composerEls.activeIndex !== index) {
            composerEls.activeIndex = index;
            renderCommandMenu();
          }
        },
      },
      el('span', { className: 'cmd-name', text: item.label }),
      item.description === '' ? undefined : el('span', { className: 'cmd-desc', text: item.description }),
    );
    menu.append(node);
  });
  const active = menu.children[activeIndex] as HTMLElement | undefined;
  active?.scrollIntoView({ block: 'nearest' });
}

function renderComposer(): void {
  if (composerEls === undefined) {
    initComposer();
    if (composerEls === undefined) return;
  }
  const disabled = state.selectedSessionId === undefined || state.serverDown;
  composerEls.textarea.disabled = disabled;
  composerEls.textarea.placeholder = state.serverDown
    ? '服务已停止：请重新运行 finch web start 后执行 finch web open'
    : disabled
      ? '先选择或新建会话…'
      : '输入日志、@ 附件或 / 命令…';
  composerEls.send.textContent = state.inputBusy ? '停止生成' : '发送';
  composerEls.send.disabled = disabled;
  if (disabled) {
    closeComposerMenu();
  }
}

function currentInputValue(): string {
  const input = document.getElementById('composer-input') as HTMLTextAreaElement | null;
  return input?.value ?? '';
}

function clearInput(): void {
  if (composerEls !== undefined) {
    composerEls.textarea.value = '';
    closeComposerMenu();
    return;
  }
  const input = document.getElementById('composer-input') as HTMLTextAreaElement | null;
  if (input !== null) input.value = '';
}

function renderDialogs(): void {
  const container = document.getElementById('dialog-layer');
  if (container === null) return;
  clear(container);
  const visible = [...state.dialogs.values()].filter((dialog) => !dialog.hidden);
  for (const { view } of visible) {
    const modal = el('div', { className: 'modal-backdrop', onClick: (event: Event) => {
      // 点击遮罩不结算：Esc/关闭按钮仅隐藏。
      event.stopPropagation();
    } });
    const card = el('div', { className: 'modal-card', role: 'dialog', 'aria-modal': 'true' });
    card.append(el('div', { className: 'modal-title', text: view.title }));
    if (view.message !== undefined) {
      card.append(el('pre', { className: 'modal-message', text: view.message }));
    }
    const actions = el('div', { className: 'modal-actions' });
    if (view.kind === 'confirm') {
      // 默认焦点“取消”：不可逆操作安全默认。
      const cancelBtn = el('button', { className: 'btn', text: '取消', 'data-focus': 'true', onClick: () => void respondDialog(view.dialogId, { cancelled: true }) });
      const okBtn = el('button', { className: 'btn primary', text: '确认', onClick: () => void respondDialog(view.dialogId, { confirmed: true }) });
      actions.append(cancelBtn, okBtn);
      card.append(actions);
    } else if (view.kind === 'select') {
      for (const option of view.options ?? []) {
        actions.append(el('button', { className: 'btn', text: option, onClick: () => void respondDialog(view.dialogId, { value: option }) }));
      }
      actions.append(el('button', { className: 'btn', text: '取消', 'data-focus': 'true', onClick: () => void respondDialog(view.dialogId, { cancelled: true }) }));
      card.append(actions);
    } else if (view.kind === 'input' || view.kind === 'editor') {
      const field = view.kind === 'editor'
        ? el('textarea', { className: 'modal-input', rows: 5, placeholder: view.placeholder ?? '' })
        : el('input', { className: 'modal-input', type: 'text', placeholder: view.placeholder ?? '' });
      if (view.prefill !== undefined) (field as HTMLInputElement | HTMLTextAreaElement).value = view.prefill;
      actions.append(
        el('button', {
          className: 'btn primary',
          text: '提交',
          onClick: () => void respondDialog(view.dialogId, { value: (field as HTMLInputElement).value }),
        }),
        el('button', { className: 'btn', text: '取消', onClick: () => void respondDialog(view.dialogId, { cancelled: true }) }),
      );
      card.append(field, actions);
    }
    // 隐藏按钮：Esc 等价（只隐藏，不结算）。
    card.append(
      el('button', {
        className: 'modal-hide',
        text: '稍后处理（Esc）',
        onClick: () => {
          const stateDialog = state.dialogs.get(view.dialogId);
          if (stateDialog !== undefined) stateDialog.hidden = true;
          renderDialogs();
        },
      }),
    );
    modal.append(card);
    container.append(modal);
  }
  // 显示待确认条（隐藏后仍可重开）。
  const reopen = el('div', { className: 'dialog-banner' });
  for (const [dialogId, stateDialog] of state.dialogs) {
    if (!stateDialog.hidden) continue;
    reopen.append(
      el('button', {
        className: 'banner-btn',
        text: `待确认：${stateDialog.view.title.slice(0, 40)}`,
        onClick: () => {
          stateDialog.hidden = false;
          renderDialogs();
        },
      }),
    );
  }
  if (reopen.childElementCount > 0) container.append(reopen);
  renderRebindModal(container);
  // 默认焦点“取消”按钮。
  const focusTarget = container.querySelector<HTMLElement>('[data-focus="true"]');
  focusTarget?.focus();
}

/** 渲染失效模型重新选择对话框（模态，位于 dialog-layer 最上层）。 */
function renderRebindModal(container: HTMLElement): void {
  const rebind = state.rebind;
  if (rebind === undefined) return;
  const modal = el('div', { className: 'modal-backdrop' });
  const card = el('div', { className: 'modal-card', role: 'dialog', 'aria-modal': 'true' });
  card.append(el('div', { className: 'modal-title', text: '原模型已不可用 — 重新选择模型' }));
  card.append(
    el(
      'pre',
      { className: 'modal-message' },
      `该会话创建时使用的模型 ${rebind.fromLabel} 已不在 models.json 中。\n` +
        '可选择一个候选模型重新绑定本会话（保留历史记录与已用预算）；'
      +
        '此操作仅在原模型失效时可用，正常切换模型请新建会话。',
    ),
  );
  const select = el('select', { className: 'modal-input', 'aria-label': '选择模型' }) as HTMLSelectElement;
  for (const candidate of rebind.candidates) {
    select.append(el('option', { value: candidate, text: candidate }));
  }
  select.value = rebind.selected;
  select.addEventListener('change', () => {
    rebind.selected = select.value;
  });
  if (rebind.candidates.length === 1) select.disabled = true;
  card.append(select);
  if (rebind.error !== undefined) {
    card.append(el('div', { className: 'banner warning', text: rebind.error }));
  }
  const actions = el('div', { className: 'modal-actions' });
  actions.append(
    el('button', {
      className: 'btn primary',
      text: rebind.busy ? '处理中…' : '确认切换模型',
      disabled: rebind.busy,
      onClick: () => void confirmRebind(),
    }),
    el('button', {
      className: 'btn',
      text: '取消',
      disabled: rebind.busy,
      'data-focus': 'true',
      onClick: () => cancelRebind(),
    }),
  );
  card.append(actions);
  modal.append(card);
  container.append(modal);
}

async function respondDialog(dialogId: string, payload: Record<string, unknown>): Promise<void> {
  try {
    await apiWrite('POST', '/api/ui-response', { dialogId, ...payload });
    state.dialogs.delete(dialogId);
    renderDialogs();
  } catch (error) {
    showWarning(error instanceof Error ? error.message : '提交失败');
    renderHint();
  }
}

// ---------------------------------------------------------------------------
// 动作
// ---------------------------------------------------------------------------

async function refreshBootstrap(): Promise<void> {
  state.bootstrap = await apiGet<BootstrapResponse>('/api/bootstrap');
  for (const dialog of state.bootstrap.pendingDialogs) {
    if (!state.dialogs.has(dialog.dialogId)) {
      state.dialogs.set(dialog.dialogId, { view: dialog, hidden: false });
    }
  }
  // 配置修复后模型恢复可用：清除残留的“当前模型不可用”提示。
  if (state.hint === MODEL_UNAVAILABLE_HINT && isSelectedModelAvailable()) {
    state.hint = '';
  }
  renderAll();
}

async function createNewSession(): Promise<void> {
  const workspaceId = state.selectedWorkspaceId ?? state.bootstrap?.workspaces[0]?.id;
  if (workspaceId === undefined) {
    openWorkspacePicker();
    return;
  }
  try {
    const created = await apiWrite<{ session: SessionMetaView }>(
      'POST',
      `/api/workspaces/${encodeURIComponent(workspaceId)}/sessions`,
      {},
    );
    await refreshBootstrap();
    state.selectedWorkspaceId = workspaceId;
    state.selectedSessionId = created.session.sessionId;
    state.entries.clear();
    state.liveBlocks.clear();
    renderAll();
  } catch (error) {
    showWarning(error instanceof Error ? error.message : '创建会话失败');
    renderHint();
  }
}

async function selectSession(workspaceId: string, sessionId: string): Promise<void> {
  state.selectedWorkspaceId = workspaceId;
  state.selectedSessionId = sessionId;
  state.entries.clear();
  state.liveBlocks.clear();
  try {
    const transcript = await apiGet<{ entries: TranscriptEntry[]; live: LiveBlock[] }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/transcript`,
    );
    for (const entry of transcript.entries) state.entries.set(entry.seq, entry);
    for (const live of transcript.live) state.liveBlocks.set(live.blockId, live);
  } catch {
    // 会话可能损坏：保留空视图并显示 warning。
    showWarning('读取转录失败');
  }
  renderAll();
}

async function sendMessage(): Promise<void> {
  const sessionId = state.selectedSessionId;
  if (sessionId === undefined || state.serverDown) return;
  const text = currentInputValue().trim();
  if (text === '') return;
  if (utf8Bytes(text) > 1024 * 1024) {
    showWarning('消息超过 1 MiB 上限');
    renderHint();
    return;
  }
  // 客户端先提示：已知的内置命令在 Web 不可用，需在 CLI 中使用（服务端仍强制 400）。
  const cmd = /^\/([A-Za-z0-9_-]+)/.exec(text.trimStart());
  if (cmd !== null) {
    const name = cmd[1] ?? '';
    const candidate = SLASH_COMMAND_CANDIDATES.find((item) => item.name === name);
    if (candidate !== undefined && !candidate.supported) {
      showWarning(`/${name} 请在 CLI 中使用（Web 仅支持 /remote、/remote-close、/knowledge、/audit）`);
      renderHint();
      return;
    }
  }
  clearInput();
  try {
    await apiWrite('POST', `/api/sessions/${encodeURIComponent(sessionId)}/message`, { text });
  } catch (error) {
    if (
      error instanceof ApiError &&
      error.payload.code === 'model_unavailable' &&
      error.payload.details?.['allowRebind'] === true
    ) {
      // 原模型失效（D4 唯一恢复例外）：弹窗让用户显式选择候选模型，选择后自动重发本条消息。
      const meta = currentSessionMeta();
      const fromLabel = meta?.model == null ? '未记录' : `${meta.model.provider}/${meta.model.modelId}`;
      const detailsCandidates = error.payload.details['candidates'];
      const candidates = Array.isArray(detailsCandidates)
        ? detailsCandidates.filter((item): item is string => typeof item === 'string')
        : candidateLabels();
      openRebindDialog(sessionId, fromLabel, candidates, text);
      renderHint();
      return;
    }
    showWarning(error instanceof Error ? error.message : '发送失败');
    renderHint();
  }
}

async function stopGeneration(): Promise<void> {
  const sessionId = state.selectedSessionId;
  if (sessionId === undefined || state.serverDown) return;
  const runtime = state.bootstrap?.activeRuntimes.find((item) => item.sessionId === sessionId);
  const turnId = state.currentTurnId ?? runtime?.turnId;
  if (turnId === undefined) return;
  try {
    await apiWrite('POST', `/api/sessions/${encodeURIComponent(sessionId)}/abort`, { turnId });
  } catch (error) {
    showWarning(error instanceof Error ? error.message : '停止失败');
    renderHint();
  }
}

async function renameCurrent(): Promise<void> {
  const sessionId = state.selectedSessionId;
  if (sessionId === undefined) return;
  const title = prompt('新的会话标题');
  if (title === null || title.trim() === '') return;
  try {
    await apiWrite('PATCH', `/api/sessions/${encodeURIComponent(sessionId)}`, { title: title.trim() });
    await refreshBootstrap();
  } catch (error) {
    showWarning(error instanceof Error ? error.message : '重命名失败');
    renderHint();
  }
}

async function deleteCurrent(): Promise<void> {
  const sessionId = state.selectedSessionId;
  if (sessionId === undefined) return;
  const confirmed = confirm('确认删除该会话？此操作不可撤销。');
  if (!confirmed) return;
  try {
    await apiWrite('DELETE', `/api/sessions/${encodeURIComponent(sessionId)}`, { confirm: true });
    state.selectedSessionId = undefined;
    state.entries.clear();
    state.liveBlocks.clear();
    await refreshBootstrap();
  } catch (error) {
    showWarning(error instanceof Error ? error.message : '删除失败');
    renderHint();
  }
}

/** 去掉模型组前缀，只保留模型名（最后一个斜杠之后的部分）。 */
function stripModelGroup(value: string): string {
  const trimmed = value.trim();
  const slash = trimmed.lastIndexOf('/');
  const tail = slash >= 0 ? trimmed.slice(slash + 1).trim() : trimmed;
  return tail === '' ? trimmed : tail;
}

function openConfig(): void {
  const drawer = document.getElementById('drawer');
  if (drawer === null) return;
  clear(drawer);
  drawer.classList.add('open');
  const bootstrap = state.bootstrap;
  if (bootstrap === undefined) return;
  const config = bootstrap.config;

  const tabBar = el('div', { className: 'tabs' });
  const panels = el('div', { className: 'panels' });
  const makeTab = (label: string, render: () => HTMLElement): void => {
    const panel = render();
    panel.hidden = true;
    const tab = el('button', { className: 'tab', text: label, onClick: () => {
      for (const child of panels.children) (child as HTMLElement).hidden = true;
      for (const child of tabBar.children) child.classList.remove('active');
      panel.hidden = false;
      tab.classList.add('active');
    } });
    tab.classList.add('tab');
    tabBar.append(tab);
    panels.append(panel);
    if (panels.childElementCount === 1) {
      panel.hidden = false;
      tab.classList.add('active');
    }
  };

  // 模型面板：数据直接来自本地 models.json（经 /api/bootstrap 的配置快照视图）。
  makeTab('模型', () => {
    const panel = el('div', { className: 'panel' });
    panel.append(el('h3', { text: '模型配置（models.json）' }));
    const hasExisting = config.providers.length > 0;
    if (!hasExisting) {
      panel.append(el('div', { className: 'muted small', text: 'models.json 为空：可新建第一个 provider 与模型。' }));
    } else {
      panel.append(
        el('div', { className: 'muted small', text: 'models.json 中已存在模型配置：只能修改已有 provider/模型，不能新建。' }),
      );
    }
    for (const provider of config.providers) {
      const cred =
        provider.credential.kind === 'reference'
          ? `引用 ${provider.credential.variable}（${provider.credential.configured ? '已配置' : '未设置'}）`
          : provider.credential.kind === 'literal'
            ? '字面量已配置'
            : '未配置';
      const modelLines = provider.models
        .map((model) => {
          const parts = [`${model.id}${model.name && model.name !== model.id ? `（${model.name}）` : ''}`];
          if (model.contextWindow !== undefined) parts.push(`context ${String(model.contextWindow)}`);
          if (model.maxTokens !== undefined) parts.push(`maxTokens ${String(model.maxTokens)}`);
          return parts.join(' · ');
        })
        .join('；');
      panel.append(
        el(
          'div',
          { className: 'config-item' },
          el('b', { text: provider.providerId }),
          el('span', { text: ` · ${provider.api} · ${provider.baseUrl}` }),
          el('div', { className: 'muted small', text: `凭证：${cred}` }),
          provider.models.length > 0
            ? el('div', { className: 'muted small', text: `模型：${modelLines}` })
            : el('div', { className: 'muted small', text: '模型：无' }),
        ),
      );
    }
    panel.append(el('h4', { text: hasExisting ? '修改已有提供商 / 模型' : '新建提供商 / 模型' }));

    const form = el('div', { className: 'config-form' });
    const fields: Record<string, HTMLInputElement | HTMLSelectElement> = {};

    // 1) 提供商（已有配置时直接显示 provider 名称且只读；无配置时填写新名称）
    const providerInput = el('input', {
      type: 'text',
      placeholder: 'myprovider',
      'aria-label': '提供商',
    }) as HTMLInputElement;
    fields['providerId'] = providerInput;
    form.append(el('label', { className: 'field' }, el('span', { text: '提供商名称' }), providerInput));

    // 2) API 协议（下拉，三种最常见协议）+ baseUrl（同一行）
    const API_OPTIONS: ReadonlyArray<readonly [string, string]> = [
      ['openai-responses', 'openai-responses（OpenAI Responses）'],
      ['openai-completions', 'openai-completions（OpenAI Completions）'],
      ['anthropic-messages', 'anthropic-messages（Anthropic Messages）'],
    ];
    const apiSelect = el('select', { 'aria-label': 'API 协议' }) as HTMLSelectElement;
    for (const [value, label] of API_OPTIONS) {
      apiSelect.append(el('option', { value, text: label }));
    }
    const baseUrlInput = el('input', { type: 'text', placeholder: 'https://…/v1', 'aria-label': 'baseUrl' }) as HTMLInputElement;
    fields['api'] = apiSelect;
    fields['baseUrl'] = baseUrlInput;
    form.append(
      el(
        'div',
        { className: 'field-row' },
        el('label', { className: 'field grow-1' }, el('span', { text: 'API 协议' }), apiSelect),
        el('label', { className: 'field grow-2' }, el('span', { text: 'baseUrl' }), baseUrlInput),
      ),
    );

    // 3) 密钥（直接保存到 models.json）
    const credentialValueInput = el('input', {
      type: 'password',
      placeholder: '输入密钥（直接保存到 models.json）',
      'aria-label': '密钥',
      autocomplete: 'off',
    }) as HTMLInputElement;
    fields['credentialValue'] = credentialValueInput;
    form.append(el('label', { className: 'field' }, el('span', { text: '密钥' }), credentialValueInput));

    // 5) 模型 ID + 获取模型按钮 + 模型下拉框
    const modelIdInput = el('input', {
      type: 'text',
      placeholder: 'group/model',
      'aria-label': '模型 ID',
    }) as HTMLInputElement;
    fields['modelId'] = modelIdInput;
    const modelSelect = el('select', { 'aria-label': '选择模型' }) as HTMLSelectElement;
    /** 正在编辑的已有模型 ID（覆盖修改目标）；新建场景为空。 */
    let editingModelId: string | undefined;
    const statusLine = el('div', { className: 'muted small', text: '' });
    const fetchButton = el('button', {
      className: 'btn',
      text: '获取模型',
      onClick: () => {
        void fetchModelsForForm();
      },
    });
    form.append(
      el(
        'label',
        { className: 'field' },
        el('span', { text: '模型 ID' }),
        el('div', { className: 'field-row' }, el('div', { className: 'grow-2' }, modelIdInput), fetchButton),
      ),
      el('label', { className: 'field' }, el('span', { text: '模型（下拉选择，选中后回填模型 ID）' }), modelSelect),
      statusLine,
    );

    // 6) 上下文窗口 / 7) 单次输出上限
    const contextWindowInput = el('input', { type: 'number', placeholder: '128000', 'aria-label': '上下文窗口' }) as HTMLInputElement;
    const maxTokensInput = el('input', { type: 'number', placeholder: '16384', 'aria-label': '单次输出上限' }) as HTMLInputElement;
    fields['contextWindow'] = contextWindowInput;
    fields['maxTokens'] = maxTokensInput;
    form.append(
      el(
        'div',
        { className: 'field-row' },
        el('label', { className: 'field grow-1' }, el('span', { text: '上下文窗口' }), contextWindowInput),
        el('label', { className: 'field grow-1' }, el('span', { text: '单次输出上限' }), maxTokensInput),
      ),
    );

    // 模型显示名（保存时去掉模型组前缀，只保留模型名）。
    const modelNameInput = el('input', {
      type: 'text',
      placeholder: '模型显示名（留空或填 ID 时自动取模型名）',
      'aria-label': '模型显示名',
    }) as HTMLInputElement;
    fields['modelName'] = modelNameInput;
    form.append(el('label', { className: 'field' }, el('span', { text: '模型显示名（可选，保存时去掉模型组前缀）' }), modelNameInput));

    /** 写入 API 下拉：已有 provider 的非标准协议追加为额外选项，避免编辑时被覆盖。 */
    const setApiSelect = (value: string): void => {
      const extra = Array.from(apiSelect.options).find(
        (option) => option.value !== '' && !API_OPTIONS.some(([known]) => known === option.value),
      );
      if (extra !== undefined) extra.remove();
      if (value !== '' && !Array.from(apiSelect.options).some((option) => option.value === value)) {
        apiSelect.append(el('option', { value, text: `${value}（当前配置）` }));
      }
      apiSelect.value = value !== '' ? value : API_OPTIONS[0]![0];
    };

    const fillFromModel = (providerId: string, modelId: string): void => {
      const provider = config.providers.find((item) => item.providerId === providerId);
      const model = provider?.models.find((item) => item.id === modelId);
      if (model === undefined) return;
      editingModelId = model.id;
      modelIdInput.value = model.id;
      modelNameInput.value = model.name ?? '';
      contextWindowInput.value = model.contextWindow === undefined ? '' : String(model.contextWindow);
      maxTokensInput.value = model.maxTokens === undefined ? '' : String(model.maxTokens);
    };

    const replaceModelOptions = (ids: readonly string[], selected?: string): void => {
      clear(modelSelect);
      for (const id of ids) {
        modelSelect.append(el('option', { value: id, text: id }));
      }
      modelSelect.disabled = ids.length === 0;
      if (selected !== undefined && ids.includes(selected)) {
        modelSelect.value = selected;
      }
    };

    /**
     * 模型下拉选项：已存在模型时只允许选择 models.json 中已有的模型（可修改）；
     * 上游返回的其它模型灰显并标注“不可新建”，防止绕过“只允许修改”的约束。
     */
    const replaceModelOptionsForExisting = (
      providerId: string,
      existingIds: readonly string[],
      fetched: readonly string[],
      selected?: string,
    ): void => {
      const existing = new Set(existingIds);
      const seen = new Set<string>();
      clear(modelSelect);
      for (const id of fetched) {
        if (seen.has(id)) continue;
        seen.add(id);
        modelSelect.append(
          el('option', {
            value: id,
            text: existing.has(id) ? `${id}（已有，可修改）` : `${id}（上游模型，选择后可修改并保存）`,
          }),
        );
      }
      for (const id of existingIds) {
        if (seen.has(id)) continue;
        seen.add(id);
        modelSelect.append(el('option', { value: id, text: `${id}（已有，可修改）` }));
      }
      modelSelect.disabled = fetched.length === 0 && existingIds.length === 0;
      if (selected !== undefined && seen.has(selected)) {
        modelSelect.value = selected;
      }
      void providerId;
    };

    const fillFromProvider = (providerId: string): void => {
      const provider = config.providers.find((item) => item.providerId === providerId);
      for (const input of Object.values(fields)) input.value = '';
      if (provider === undefined) {
        setApiSelect('');
        replaceModelOptions([]);
        modelSelect.append(el('option', { value: '', text: '（获取模型后在此选择）' }));
        modelIdInput.readOnly = false;
        providerInput.readOnly = false;
        editingModelId = undefined;
        statusLine.textContent = '';
        return;
      }
      providerInput.value = provider.providerId;
      providerInput.readOnly = true;
      baseUrlInput.value = provider.baseUrl;
      setApiSelect(provider.api);
      // 已存在模型：只允许从现有模型中选择并修改，不允许新建。
      modelIdInput.readOnly = true;
      if (provider.models.length > 0) {
        const existingIds = provider.models.map((model) => model.id);
        const auto = existingIds[0]!;
        replaceModelOptionsForExisting(provider.providerId, existingIds, [], auto);
        fillFromModel(provider.providerId, auto);
      } else {
        editingModelId = undefined;
        replaceModelOptions([]);
        modelSelect.append(el('option', { value: '', text: '（无模型）' }));
      }
      statusLine.textContent = '';
    };

    modelSelect.addEventListener('change', () => {
      const value = modelSelect.value;
      if (value === '' || value.startsWith('__disabled__')) return;
      modelIdInput.value = value;
      const activeProviderId = providerInput.value.trim();
      const provider = config.providers.find((item) => item.providerId === activeProviderId);
      const model = provider?.models.find((item) => item.id === value);
      if (model !== undefined) {
        // 已有模型：回填其参数供修改。
        fillFromModel(activeProviderId, value);
      } else {
        // 上游新模型：覆盖修改当前编辑目标的 id/name（不新增模型对象）；
        // 清空名称/上下文窗口/输出上限由用户填写。
        modelNameInput.value = stripModelGroup(value);
        contextWindowInput.value = '';
        maxTokensInput.value = '';
        if (hasExisting) {
          const target = editingModelId === undefined ? '已有模型' : editingModelId;
          statusLine.textContent = `已选择上游模型 ${value}：保存将把已有模型 ${target} 覆盖修改为该 ID（不新增模型对象）`;
        }
      }
    });

    const buildDraft = (): Record<string, unknown> => {
      const providerDraft: Record<string, unknown> = {};
      for (const [key, input] of Object.entries(fields)) {
        if (input.value !== '') providerDraft[key] = input.value;
      }
      // 根据表单填写自动推导凭证模式：填了新密钥 → 直接写入 models.json（literal）；
      // 未填密钥 → 省略，由服务端保留已有凭证（keep）或新建默认引用（reference）。
      const providerId = typeof providerDraft['providerId'] === 'string' ? providerDraft['providerId'] : '';
      const existingProvider = config.providers.find((item) => item.providerId === providerId);
      const decision = decideCredentialDraft({
        explicitMode: '',
        credentialValue: credentialValueInput.value,
        credentialVar: '',
        existing: existingProvider === undefined ? undefined : existingProvider.credential,
      });
      if (decision.credentialMode !== undefined) providerDraft['credentialMode'] = decision.credentialMode;
      if (decision.credentialMode === 'literal') {
        // literal 模式密钥直接写入 models.json，不接受 credentialVar。
        delete providerDraft['credentialVar'];
        delete providerDraft['confirmCredentialVarChange'];
      }
      // 模型显示名去掉模型组前缀（例如 group/md-default → md-default）。
      if (typeof providerDraft['modelName'] === 'string' && providerDraft['modelName'] !== '') {
        providerDraft['modelName'] = stripModelGroup(providerDraft['modelName'] as string);
      }
      if (existingProvider !== undefined && editingModelId !== undefined) {
        // 修改已有模型：指定覆盖目标，服务端原地覆盖该模型对象的 id/name 等字段，不新增模型对象。
        providerDraft['originalModelId'] = editingModelId;
      }
      return providerDraft;
    };

    const fetchModelsForForm = async (): Promise<void> => {
      const baseUrl = baseUrlInput.value.trim();
      const api = apiSelect.value.trim();
      if (baseUrl === '' || api === '') {
        statusLine.textContent = '请先填写 API 协议与 baseUrl';
        return;
      }
      statusLine.textContent = '正在获取模型列表…';
      try {
        const result = await apiWrite<{ ok: boolean; models: string[]; error?: string; status?: number; latencyMs: number }>(
          'POST',
          '/api/config/fetch-models',
          {
            baseUrl,
            api,
            ...(providerInput.value.trim() === '' ? {} : { providerId: providerInput.value.trim() }),
            ...(credentialValueInput.value === '' ? {} : { credentialValue: credentialValueInput.value }),
          },
        );
        if (result.ok) {
          if (hasExisting) {
            // 已存在模型：上游列表全部放进下拉框供选择；已有模型回填参数，上游新模型可选中后
            // 填写参数并保存（修改该 provider 的模型配置）。
            const activeProviderId = providerInput.value.trim();
            const provider = config.providers.find((item) => item.providerId === activeProviderId);
            const existingIds = provider === undefined ? [] : provider.models.map((model) => model.id);
            replaceModelOptionsForExisting(
              activeProviderId,
              existingIds,
              result.models,
              modelIdInput.value.trim(),
            );
          } else if (result.models.length > 0) {
            // models.json 为空（新建场景）：把获取到的模型列表放进下拉框供选择。
            replaceModelOptions(
              result.models,
              modelIdInput.value.trim() !== '' ? modelIdInput.value.trim() : result.models[0],
            );
            if (modelIdInput.value.trim() === '') modelIdInput.value = result.models[0]!;
          } else {
            replaceModelOptions([]);
            modelSelect.append(el('option', { value: '', text: '（上游未返回模型）' }));
          }
          statusLine.textContent =
            result.models.length === 0
              ? `连接成功（${String(result.latencyMs)}ms），但上游未返回模型列表`
              : hasExisting
                ? `连接成功（${String(result.latencyMs)}ms），上游共 ${String(result.models.length)} 个模型，已填入下拉框（可选择修改）`
                : `连接成功（${String(result.latencyMs)}ms），获取到 ${String(result.models.length)} 个模型，已填入下拉框`;
        } else {
          statusLine.textContent = `获取失败：${result.error ?? '未知错误'}`;
        }
      } catch (error) {
        statusLine.textContent = `获取失败：${error instanceof Error ? error.message : '请求失败'}`;
      }
    };

    form.append(
      el(
        'div',
        { className: 'modal-actions' },
        el('button', {
          className: 'btn primary',
          text: '保存提供商',
          onClick: () => {
            void saveConfig('PUT', '/api/config/provider', {
              revision: config.revision,
              providerDraft: buildDraft(),
            });
          },
        }),
        el('button', {
          className: 'btn',
          text: '测试',
          onClick: () => {
            void fetchModelsForForm().then(() => {
              statusLine.textContent = statusLine.textContent.startsWith('连接成功')
                ? `测试通过 · ${statusLine.textContent}`
                : statusLine.textContent;
            });
          },
        }),
      ),
    );

    if (hasExisting) {
      fillFromProvider(config.providers[0]!.providerId);
    } else {
      fillFromProvider('');
    }
    panel.append(form);

    // 本地 models.json 源码（字面量密钥脱敏后展示）。
    const sourceBlock = el('pre', { className: 'source-view', text: '加载中…' });
    const refreshSource = async (): Promise<void> => {
      try {
        const result = await apiGet<{ text: string; redacted: boolean }>('/api/config/source');
        sourceBlock.textContent = result.text;
      } catch {
        sourceBlock.textContent = 'models.json 读取失败';
      }
    };
    panel.append(
      el(
        'div',
        { className: 'source-head' },
        el('h4', { text: 'models.json 源码（密钥已脱敏）' }),
        el('button', { className: 'ghost-btn', text: '刷新', onClick: () => void refreshSource() }),
      ),
    );
    panel.append(sourceBlock);
    void refreshSource();
    return panel;
  });

  // 远程面板
  makeTab('远程', () => {
    const panel = el('div', { className: 'panel' });
    panel.append(el('h3', { text: '堡垒机与远程配置（.env）' }));
    const remoteStatus = config.remoteStatus;
    panel.append(
      el(
        'div',
        { className: `config-item ${remoteStatus.available ? '' : 'remote-unavailable'}` },
        el('b', { text: remoteStatus.available ? '远程：可用' : '远程：不可用' }),
        remoteStatus.available
          ? el('div', { className: 'muted small', text: '远程配置完整；每次查询仍需计划确认。' })
          : el('div', { className: 'muted small', text: [
              ...(remoteStatus.missing.length > 0 ? [`缺少：${remoteStatus.missing.join('、')}`] : []),
              ...remoteStatus.issues.map((issue) => `${issue.key}：${issue.reason}`),
            ].join('；') || '远程配置不完整' }),
      ),
    );
    const inputs: Record<string, HTMLInputElement> = {};
    for (const key of ['JUMP_HOST', 'JUMP_PORT', 'JUMP_USER', 'APP_GROUP', 'APP_USER', 'LOG_DIR', 'JUMP_PASSWORD', 'MFA_SECRET']) {
      const current = config.remote[key];
      const isSecret = key === 'JUMP_PASSWORD' || key === 'MFA_SECRET';
      const input = el('input', {
        type: isSecret ? 'password' : 'text',
        placeholder: isSecret ? (current?.configured ? '已配置（输入新值替换）' : '未配置') : (current?.value ?? ''),
      });
      inputs[key] = input;
      panel.append(el('label', { className: 'field' }, el('span', { text: key }), input));
    }
    panel.append(
      el('button', {
        className: 'btn primary',
        text: '保存远程配置',
        onClick: () => {
          const values: Record<string, string> = {};
          for (const [key, input] of Object.entries(inputs)) {
            if (input.value !== '') values[key] = input.value;
          }
          void saveConfig('PUT', '/api/config/env', { revision: config.revision, values });
        },
      }),
    );
    return panel;
  });

  // 限额面板
  makeTab('限额', () => {
    const panel = el('div', { className: 'panel' });
    panel.append(el('h3', { text: '探查限额' }));
    const inputs: Record<string, HTMLInputElement> = {};
    for (const [key, value] of Object.entries(config.limits)) {
      const input = el('input', { type: 'text', value: String(value) });
      inputs[key] = input;
      panel.append(el('label', { className: 'field' }, el('span', { text: key }), input));
    }
    panel.append(
      el('button', {
        className: 'btn primary',
        text: '保存限额',
        onClick: () => {
          const values: Record<string, string> = {};
          for (const [key, input] of Object.entries(inputs)) {
            values[key] = input.value;
          }
          void saveConfig('PUT', '/api/config/env', { revision: config.revision, values });
        },
      }),
    );
    return panel;
  });

  // 旧知识作用域关联面板（D2）。
  makeTab('旧知识', () => {
    const panel = el('div', { className: 'panel' });
    panel.append(el('h3', { text: '旧知识作用域关联' }));
    const wsId = state.selectedWorkspaceId ?? bootstrap.workspaces[0]?.id;
    const scopes = bootstrap.knowledgeScopes;
    if (scopes.length === 0) {
      panel.append(el('div', { className: 'muted small', text: '未发现旧 basename 作用域的知识条目。' }));
      return panel;
    }
    for (const scope of scopes) {
      const bound = scope.bound;
      const line = el('div', { className: 'config-item' });
      line.append(
        el('b', { text: scope.legacyScopeId }),
        el('span', { text: ` · ${String(scope.entryCount)} 条` }),
        el('div', { className: 'muted small', text: bound === undefined ? '尚未关联' : bound.workspaceHash === wsId ? '已关联当前工作区' : `已关联其他工作区（${bound.workspaceHash.slice(0, 8)}…）` }),
      );
      if (wsId !== undefined) {
        if (bound === undefined) {
          line.append(
            el('button', {
              className: 'btn',
              text: '关联当前工作区',
              onClick: () => {
                void apiWrite('POST', `/api/workspaces/${encodeURIComponent(wsId)}/knowledge-scope`, {
                  legacyScopeId: scope.legacyScopeId,
                  revision: 0,
                }).then(refreshBootstrap).catch((error: unknown) => {
                  showWarning(error instanceof Error ? error.message : '关联失败');
                  renderHint();
                });
              },
            }),
          );
        } else if (bound.workspaceHash === wsId) {
          line.append(
            el('button', {
              className: 'btn',
              text: '解除关联',
              onClick: () => {
                void apiWrite('DELETE', `/api/workspaces/${encodeURIComponent(wsId)}/knowledge-scope`, {
                  legacyScopeId: scope.legacyScopeId,
                  revision: bound.revision,
                }).then(refreshBootstrap).catch((error: unknown) => {
                  showWarning(error instanceof Error ? error.message : '解除失败');
                  renderHint();
                });
              },
            }),
          );
        }
      }
      panel.append(line);
    }
    return panel;
  });

  drawer.append(
    el('div', { className: 'drawer-head' }, el('b', { text: '配置' }), el('button', { className: 'icon-btn', text: '×', onClick: () => drawer.classList.remove('open') })),
    tabBar,
    panels,
  );
  // 问题列表
  if (config.issues.length > 0) {
    drawer.append(
      el(
        'div',
        { className: 'config-issues' },
        el('h4', { text: '配置问题' }),
        ...config.issues.map((issue) => el('div', { className: 'muted small', text: `${issue.key}：${issue.reason}` })),
      ),
    );
  }
}

async function saveConfig(method: string, path: string, body: Record<string, unknown>): Promise<void> {
  try {
    await apiWrite(method, path, body);
    await refreshBootstrap();
    // 配置抽屉仍打开时重渲染，确保 revision 与表单状态是最新的（避免下一次保存 config_conflict）。
    const drawer = document.getElementById('drawer');
    if (drawer?.classList.contains('open')) openConfig();
    showWarning('配置已保存（新会话生效）');
    renderHint();
  } catch (error) {
    const message = error instanceof ApiError ? error.message : '保存失败';
    showWarning(message);
    renderHint();
  }
}

function openWorkspacePicker(): void {
  const drawer = document.getElementById('drawer');
  if (drawer === null) return;
  clear(drawer);
  drawer.classList.add('open');
  let currentPath: string | undefined;
  const pathLabel = el('div', { className: 'muted small', text: '…' });
  const list = el('div', { className: 'ws-list' });

  const registerPath = (target: string): void => {
    const trimmed = target.trim();
    if (trimmed === '') {
      showWarning('请输入工作区目录路径');
      return;
    }
    void apiWrite('POST', '/api/workspaces', { path: trimmed }).then(async () => {
      await refreshBootstrap();
      drawer.classList.remove('open');
    }).catch((error: unknown) => {
      showWarning(error instanceof Error ? error.message : '注册失败');
    });
  };

  // 直接输入路径：支持绝对路径与 `~/...`。
  const pathInput = el('input', {
    type: 'text',
    className: 'modal-input',
    placeholder: '输入目录路径，例如 /Users/you/workspace/repo 或 ~/workspace/repo',
    'aria-label': '工作区目录路径',
    spellcheck: 'false',
    autocomplete: 'off',
  }) as HTMLInputElement;
  pathInput.addEventListener('keydown', (event) => {
    const ke = event as KeyboardEvent;
    if (ke.key === 'Enter') {
      ke.preventDefault();
      registerPath(pathInput.value);
    }
  });

  const load = async (target?: string): Promise<void> => {
    try {
      const result = await apiGet<{ path: string; parent: string | null; entries: Array<{ name: string; path: string }>; truncated: boolean }>(
        `/api/fs/list${target === undefined ? '' : `?path=${encodeURIComponent(target)}`}`,
      );
      currentPath = result.path;
      pathLabel.textContent = result.path;
      clear(list);
      if (result.parent !== null) {
        list.append(el('button', { className: 'ws-head', text: '..', onClick: () => void load(result.parent ?? undefined) }));
      }
      for (const entry of result.entries) {
        list.append(el('button', { className: 'ws-head', text: entry.name, onClick: () => void load(entry.path) }));
      }
      if (result.truncated) list.append(el('div', { className: 'muted small', text: '目录项过多，已截断显示' }));
    } catch {
      pathLabel.textContent = '目录不可读';
    }
  };

  drawer.append(
    el(
      'div',
      { className: 'drawer-head' },
      el('b', { text: '添加工作区' }),
      el('button', { className: 'icon-btn', text: '×', onClick: () => drawer.classList.remove('open') }),
    ),
    el(
      'div',
      { className: 'config-form' },
      el('label', { className: 'field' }, el('span', { text: '直接输入路径' }), pathInput),
      el(
        'div',
        { className: 'modal-actions' },
        el('button', { className: 'btn primary', text: '添加该路径', onClick: () => registerPath(pathInput.value) }),
        el('button', {
          className: 'btn',
          text: '浏览该路径',
          onClick: () => {
            if (pathInput.value.trim() !== '') void load(pathInput.value);
          },
        }),
      ),
    ),
    el('h4', { text: '或浏览目录' }),
    pathLabel,
    el('div', { className: 'modal-actions' }, el('button', { className: 'btn primary', text: '选择当前目录', onClick: () => {
      if (currentPath === undefined) return;
      registerPath(currentPath);
    } })),
    list,
  );
  void load(undefined);
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

function mountShell(): void {
  const app = document.getElementById('app');
  if (app === null) return;
  clear(app);
  app.append(
    el('div', { className: 'app' },
      el('aside', { className: 'sidebar', id: 'sidebar' }),
      el('main', { className: 'main' },
        el('header', { className: 'chat-header', id: 'chat-header' }),
        el('div', { className: 'thread', id: 'thread' }),
        el('footer', { className: 'composer', id: 'composer' }),
        el('div', { className: 'composer-hint', id: 'composer-hint', hidden: true }),
      ),
      el('div', { className: 'drawer', id: 'drawer' }),
      el('div', { className: 'dialog-layer', id: 'dialog-layer' }),
    ),
  );
  initComposer();
}

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    // Esc 只隐藏模态与关闭抽屉，不发送响应、不结束 pending。
    let changed = false;
    for (const dialog of state.dialogs.values()) {
      if (!dialog.hidden) {
        dialog.hidden = true;
        changed = true;
      }
    }
    if (changed) renderDialogs();
    document.getElementById('drawer')?.classList.remove('open');
  }
});

async function main(): Promise<void> {
  mountShell();
  if (authToken === undefined) {
    showAuthError();
    return;
  }
  try {
    await refreshBootstrap();
  } catch (error) {
    if (error instanceof ApiError && error.payload.code === 'network_error') {
      // 后端已停止：保留界面并禁用输入，提示重新启动（不误报认证失效）。
      renderAll();
      return;
    }
    showAuthError();
    return;
  }
  if (state.serverDown) {
    renderAll();
    return;
  }
  await connectEvents();
  // 自动选择最近会话。
  const first = state.bootstrap?.workspaces[0];
  if (first !== undefined) {
    state.selectedWorkspaceId ??= first.id;
    if (first.sessions.length > 0 && state.selectedSessionId === undefined) {
      void selectSession(first.id, first.sessions[0]!.sessionId);
    }
    renderAll();
  }
}

void main();
