/**
 * Web 的 SDK UI 适配器（D6 / H16）。
 *
 * 实现完整 `ExtensionUIContext`（参照 RPC 适配器，包含 readonly theme）：
 * - confirm/select/input 透传 opts.signal/timeout；editor 在 SDK 1.5.0 不接受 opts，
 *   由宿主施加默认 10 分钟、上限 30 分钟超时；
 * - 超时 / 显式取消 / signal abort：confirm=false，其余 undefined；
 * - Esc 仅隐藏模态（由前端处理），不发送响应、不结束 pending；
 * - TUI-only widget/footer/header/editorComponent 等为安全 no-op；
 * - 所有动态字符串先脱敏，再交给宿主（宿主按安全 DOM 渲染）。
 *
 * 预算计时由宿主按统一执行谓词驱动：
 *   sdkTurnActive && pendingDialogs === 0 && !closing && !cancelled && remainingMs > 0
 * 而不是在 dialog.resolve 中直接 resume。
 */
import type {
  ExtensionUIDialogOptions,
  ExtensionUIContext,
  Theme,
} from '@earendil-works/pi-coding-agent';

import { LIMITS } from '../web/shared/protocol.js';

export type WebDialogKind = 'confirm' | 'select' | 'input' | 'editor';

export interface WebDialogRequest {
  readonly kind: WebDialogKind;
  readonly title: string;
  readonly message?: string;
  readonly options?: readonly string[];
  readonly placeholder?: string;
  readonly prefill?: string;
}

export type WebDialogResult =
  | { readonly kind: 'confirm'; readonly confirmed: boolean }
  | { readonly kind: 'select'; readonly value: string | undefined }
  | { readonly kind: 'input'; readonly value: string | undefined }
  | { readonly kind: 'editor'; readonly value: string | undefined }
  | { readonly kind: 'cancelled' };

export interface WebUiHost {
  /** 登记一次待响应对话框；返回的 Promise 在答复/取消/超时/abort 时结算。 */
  requestDialog(
    request: WebDialogRequest,
    options: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ): Promise<WebDialogResult>;
  notify(message: string, level: 'info' | 'warning' | 'error'): void;
  setStatus(key: string, text: string | undefined): void;
  /** 对话框结算前/后通知宿主重新求值预算谓词。 */
  reconcile(): void;
}

/** 计算对话框超时：confirm/select/input 透传 opts.timeout；editor 由宿主施加默认与上限。 */
export function dialogTimeoutMs(kind: WebDialogKind, requested?: number): number {
  if (kind === 'editor') {
    const value = requested ?? LIMITS.DIALOG_DEFAULT_TIMEOUT_MS;
    return Math.min(Math.max(value, 1), LIMITS.DIALOG_MAX_TIMEOUT_MS);
  }
  if (requested === undefined) {
    return LIMITS.DIALOG_MAX_TIMEOUT_MS;
  }
  return Math.min(Math.max(requested, 1), LIMITS.DIALOG_MAX_TIMEOUT_MS);
}

/** 结算响应：按 kind 归一化为 SDK 期望的返回值。 */
export function normalizeDialogResult(
  kind: WebDialogKind,
  response: WebDialogResult,
): boolean | string | undefined {
  if (response.kind === 'cancelled') {
    return kind === 'confirm' ? false : undefined;
  }
  if (kind === 'confirm') {
    return response.kind === 'confirm' ? response.confirmed : false;
  }
  if (response.kind === 'select' || response.kind === 'input' || response.kind === 'editor') {
    return response.value;
  }
  return undefined;
}

/** 校验前端答复的负载是否符合登记的对话框 kind 与选项成员、长度上限。 */
export function validateDialogResponse(
  request: WebDialogRequest,
  body: Record<string, unknown>,
): WebDialogResult | { readonly error: string } {
  if (body['cancelled'] === true) {
    return { kind: 'cancelled' };
  }
  if (request.kind === 'confirm') {
    if (typeof body['confirmed'] !== 'boolean') {
      return { error: 'confirmed 必须是布尔值' };
    }
    return { kind: 'confirm', confirmed: body['confirmed'] };
  }
  if (body['value'] !== undefined && typeof body['value'] !== 'string') {
    return { error: 'value 必须是字符串' };
  }
  const value = body['value'] as string | undefined;
  if (value !== undefined && Buffer.byteLength(value, 'utf8') > LIMITS.DIALOG_VALUE_BYTES) {
    return { error: 'value 超过长度上限' };
  }
  if (request.kind === 'select') {
    if (value !== undefined && !(request.options ?? []).includes(value)) {
      return { error: 'value 不在候选项中' };
    }
    return { kind: 'select', value };
  }
  if (request.kind === 'input') {
    return { kind: 'input', value };
  }
  return { kind: 'editor', value };
}

/** 无操作占位主题：worker/RPC 模式没有真实 TUI 主题。 */
function createPlaceholderTheme(): Theme {
  return {} as Theme;
}

/**
 * 构造完整 ExtensionUIContext。
 *
 * 所有交互经 WebUiHost（会话级），保证多会话路由、超时与排队语义统一在宿主实现。
 */
export function createWebUiContext(host: WebUiHost): ExtensionUIContext {
  const runDialog = async (
    request: WebDialogRequest,
    opts?: ExtensionUIDialogOptions,
  ): Promise<WebDialogResult> => {
    if (opts?.signal?.aborted) {
      return request.kind === 'confirm' ? { kind: 'confirm', confirmed: false } : { kind: 'cancelled' };
    }
    host.reconcile();
    const result = await host.requestDialog(request, {
      ...(opts?.signal === undefined ? {} : { signal: opts.signal }),
      timeoutMs: dialogTimeoutMs(request.kind, opts?.timeout),
    });
    host.reconcile();
    return result;
  };

  const noop = (): void => undefined;

  const context: ExtensionUIContext = {
    select: async (title, options, opts) => {
      const result = await runDialog({ kind: 'select', title, options }, opts);
      const value = normalizeDialogResult('select', result);
      return typeof value === 'string' ? value : undefined;
    },
    confirm: async (title, message, opts) => {
      const result = await runDialog({ kind: 'confirm', title, message }, opts);
      return normalizeDialogResult('confirm', result) === true;
    },
    input: async (title, placeholder, opts) => {
      const result = await runDialog(
        { kind: 'input', title, ...(placeholder === undefined ? {} : { placeholder }) },
        opts,
      );
      const value = normalizeDialogResult('input', result);
      return typeof value === 'string' ? value : undefined;
    },
    notify: (message, type) => {
      host.notify(message, type ?? 'info');
    },
    onTerminalInput: () => () => undefined,
    setStatus: (key, text) => {
      host.setStatus(key, text);
    },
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
    editor: async (title, prefill) => {
      // SDK 1.5.0 的 editor 不接受 opts；超时由宿主施加（dialogTimeoutMs 默认 10 分钟）。
      const result = await runDialog(
        { kind: 'editor', title, ...(prefill === undefined ? {} : { prefill }) },
        {} as ExtensionUIDialogOptions,
      );
      const value = normalizeDialogResult('editor', result);
      return typeof value === 'string' ? value : undefined;
    },
    addAutocompleteProvider: noop,
    setEditorComponent: noop,
    getEditorComponent: () => undefined,
    theme: createPlaceholderTheme(),
    getAllThemes: () => [],
    getTheme: () => undefined,
    setTheme: () => ({ success: false, error: 'Web 模式不支持切换终端主题' }),
    getToolsExpanded: () => false,
    setToolsExpanded: noop,
  };
  return context;
}

/** 预算执行谓词输入（统一求值点，不在 dialog.resolve 中直接 resume）。 */
export interface BudgetPredicateInput {
  readonly sdkTurnActive: boolean;
  readonly pendingDialogs: number;
  readonly closing: boolean;
  readonly cancelled: boolean;
  readonly remainingMs: number;
}

/** 预算是否应处于运行态（D6 / H16）。 */
export function shouldRunBudget(input: BudgetPredicateInput): boolean {
  return (
    input.sdkTurnActive &&
    input.pendingDialogs === 0 &&
    !input.closing &&
    !input.cancelled &&
    input.remainingMs > 0
  );
}
