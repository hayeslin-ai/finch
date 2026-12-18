/**
 * Web 认证与 HTTP 安全工具（D9 / H20）。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { WebAuth, buildEntryUrl } from '../../src/web/auth.js';
import { ApiError, sendError, setSecurityHeaders } from '../../src/web/http-utils.js';
import { statusOfErrorCode, ERROR_MESSAGES, type ApiErrorCode } from '../../src/web/shared/protocol.js';
import type { ServerResponse } from 'node:http';

test('fragment 入口 URL 携带 token；无 token/错误 token 返回 missing/denied', () => {
  const auth = new WebAuth('a'.repeat(64));
  const url = buildEntryUrl(8317, auth.token);
  assert.equal(url, `http://127.0.0.1:8317/#token=${'a'.repeat(64)}`);
  assert.equal(auth.check(undefined), 'missing');
  assert.equal(auth.check('Bearer wrong'), 'denied');
  assert.equal(auth.check(`Bearer ${auth.token}`), 'ok');
  assert.equal(auth.check(`Bearer ${auth.token}`), 'ok');
});

test('错误 Bearer 10 次/分钟后限速；正确 token 不受错误计数影响', () => {
  const now = { value: 1_000_000 };
  const auth = new WebAuth('b'.repeat(64));
  for (let i = 0; i < 10; i += 1) {
    assert.equal(auth.check('Bearer wrong', now.value), 'denied');
  }
  // 第 11 次错误被限速。
  assert.equal(auth.check('Bearer wrong', now.value), 'rate_limited');
  assert.ok(auth.retryAfterMs(now.value) > 0);
  // 正确 token 始终通过。
  assert.equal(auth.check(`Bearer ${auth.token}`, now.value), 'ok');
  // 时间窗口过后恢复。
  now.value += 61_000;
  assert.equal(auth.check('Bearer wrong', now.value), 'denied');
});

test('错误码表覆盖所有 D9 码且有固定文案与非 200 状态', () => {
  const codes: ApiErrorCode[] = [
    'invalid_request', 'unsupported_command', 'credential_mode_required', 'unauthorized', 'origin_denied',
    'host_denied', 'not_found', 'dialog_not_found', 'method_not_allowed', 'payload_too_large',
    'unsupported_media_type', 'session_busy', 'global_busy', 'capacity_busy', 'workspace_active',
    'workspace_unavailable', 'session_id_conflict', 'workspace_id_conflict', 'model_unavailable',
    'model_rebind_forbidden', 'config_conflict', 'credential_var_conflict', 'knowledge_scope_conflict',
    'dialog_resolved', 'idempotency_conflict', 'request_interrupted', 'idempotency_expired', 'rate_limited',
    'send_failed', 'config_partial_write', 'server_shutting_down', 'persistence_error',
    'config_recovery_required', 'request_ledger_full', 'transcript_limit',
  ];
  for (const code of codes) {
    assert.ok(ERROR_MESSAGES[code].length > 0, `${code} 必须有固定文案`);
    assert.notEqual(statusOfErrorCode(code), 200);
  }
  assert.equal(statusOfErrorCode('idempotency_expired'), 410);
  assert.equal(statusOfErrorCode('payload_too_large'), 413);
  assert.equal(statusOfErrorCode('request_ledger_full'), 507);
  assert.equal(statusOfErrorCode('rate_limited'), 429);
  assert.equal(statusOfErrorCode('server_shutting_down'), 503);
});

test('安全头与错误响应：固定 code/message，不回显未知异常', () => {
  const headers: Record<string, string> = {};
  const response = {
    headersSent: false,
    setHeader: (key: string, value: string) => {
      headers[key] = value;
    },
    writeHead: (_status: number, hdrs?: Record<string, string>) => {
      Object.assign(headers, hdrs);
    },
    end: () => undefined,
  } as unknown as ServerResponse;
  setSecurityHeaders(response, true);
  assert.match(headers['Content-Security-Policy'] ?? '', /default-src 'self'/);
  assert.match(headers['Content-Security-Policy'] ?? '', /frame-ancestors 'none'/);
  assert.equal(headers['X-Content-Type-Options'], 'nosniff');
  assert.equal(headers['Referrer-Policy'], 'no-referrer');
  assert.equal(headers['Cache-Control'], 'no-store');

  const captured: { status?: number; body?: string } = {};
  const response2 = {
    headersSent: false,
    setHeader: () => undefined,
    writeHead: (status: number) => {
      captured.status = status;
    },
    end: (payload: string) => {
      captured.body = payload;
    },
  } as unknown as ServerResponse;
  sendError(response2, new ApiError('dialog_resolved', { dialogId: 'x' }));
  assert.equal(captured.status, 409);
  assert.match(captured.body ?? '', /dialog_resolved/);
  sendError(response2, new Error('secret internal /etc/passwd token'));
  assert.equal(captured.status, 500);
  assert.ok(!(captured.body ?? '').includes('/etc/passwd'));
  assert.ok(!(captured.body ?? '').includes('secret'));
});
