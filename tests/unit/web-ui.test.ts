/**
 * Web UI 适配器与预算谓词（D6 / H16）。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  createWebUiContext,
  dialogTimeoutMs,
  normalizeDialogResult,
  shouldRunBudget,
  validateDialogResponse,
  type WebDialogRequest,
  type WebUiHost,
} from '../../src/app/web-ui.js';
import { LIMITS } from '../../src/web/shared/protocol.js';

test('editor 超时由宿主施加：默认 10 分钟、上限 30 分钟', () => {
  assert.equal(dialogTimeoutMs('editor', undefined), LIMITS.DIALOG_DEFAULT_TIMEOUT_MS);
  assert.equal(dialogTimeoutMs('editor', 60 * 60 * 1000), LIMITS.DIALOG_MAX_TIMEOUT_MS);
  assert.equal(dialogTimeoutMs('confirm', 5000), 5000);
  assert.equal(dialogTimeoutMs('confirm', 60 * 60 * 1000), LIMITS.DIALOG_MAX_TIMEOUT_MS);
});

test('确认对话框默认结算 false；取消结算 undefined（除 confirm）', () => {
  assert.equal(normalizeDialogResult('confirm', { kind: 'confirm', confirmed: true }), true);
  assert.equal(normalizeDialogResult('confirm', { kind: 'cancelled' }), false);
  assert.equal(normalizeDialogResult('select', { kind: 'cancelled' }), undefined);
  assert.equal(normalizeDialogResult('input', { kind: 'input', value: 'x' }), 'x');
  assert.equal(normalizeDialogResult('editor', { kind: 'cancelled' }), undefined);
});

test('答复校验：kind、选项成员、长度上限、取消', () => {
  const confirm: WebDialogRequest = { kind: 'confirm', title: 't', message: 'm' };
  assert.deepEqual(validateDialogResponse(confirm, { confirmed: false }), { kind: 'confirm', confirmed: false });
  assert.ok('error' in validateDialogResponse(confirm, { value: 'x' }));
  const select: WebDialogRequest = { kind: 'select', title: 't', options: ['a', 'b'] };
  assert.deepEqual(validateDialogResponse(select, { value: 'a' }), { kind: 'select', value: 'a' });
  assert.ok('error' in validateDialogResponse(select, { value: 'c' }));
  const input: WebDialogRequest = { kind: 'input', title: 't' };
  assert.ok('error' in validateDialogResponse(input, { value: 'x'.repeat(LIMITS.DIALOG_VALUE_BYTES + 1) }));
  assert.deepEqual(validateDialogResponse(input, { cancelled: true }), { kind: 'cancelled' });
});

test('预算谓词：只有活跃 SDK turn 且无 pending dialog 时才计时（handled 命令不启动）', () => {
  const base = { sdkTurnActive: true, pendingDialogs: 0, closing: false, cancelled: false, remainingMs: 1000 };
  assert.equal(shouldRunBudget(base), true);
  assert.equal(shouldRunBudget({ ...base, pendingDialogs: 1 }), false);
  assert.equal(shouldRunBudget({ ...base, sdkTurnActive: false }), false, 'handled 命令或空闲时不启动');
  assert.equal(shouldRunBudget({ ...base, closing: true }), false);
  assert.equal(shouldRunBudget({ ...base, cancelled: true }), false);
  assert.equal(shouldRunBudget({ ...base, remainingMs: 0 }), false);
});

test('WebUiContext.confirm 透传 timeout 与 signal；已 abort 的 signal 立即结算取消', async () => {
  const calls: Array<{ request: WebDialogRequest; timeoutMs?: number }> = [];
  const host: WebUiHost = {
    requestDialog: async (request, options) => {
      calls.push({ request, ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }) });
      return { kind: 'confirm', confirmed: true };
    },
    notify: () => undefined,
    setStatus: () => undefined,
    reconcile: () => undefined,
  };
  const ui = createWebUiContext(host);
  const ok = await ui.confirm('标题', '内容', { timeout: 1234 });
  assert.equal(ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.timeoutMs, 1234);

  const aborted = new AbortController();
  aborted.abort();
  const denied = await ui.confirm('标题', '内容', { signal: aborted.signal });
  assert.equal(denied, false, '已 abort 的 signal 立即按确认取消结算');
  assert.equal(calls.length, 1, '已 abort 时不再登记对话框');
});

test('WebUiContext 实现完整接口：theme/no-op 成员可用且 notify 走宿主', async () => {
  const notices: Array<{ message: string; level: string }> = [];
  const host: WebUiHost = {
    requestDialog: async () => ({ kind: 'cancelled' }),
    notify: (message, level) => notices.push({ message, level }),
    setStatus: () => undefined,
    reconcile: () => undefined,
  };
  const ui = createWebUiContext(host);
  ui.notify('提示', 'warning');
  assert.deepEqual(notices, [{ message: '提示', level: 'warning' }]);
  assert.ok(ui.theme !== undefined);
  assert.deepEqual([...ui.getAllThemes()], []);
  assert.equal(ui.setTheme('dark').success, false);
  assert.equal(ui.getEditorText(), '');
  assert.equal(await ui.select('t', ['a']), undefined);
});
