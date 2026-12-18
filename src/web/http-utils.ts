/**
 * HTTP 工具：安全响应、请求体读取、Host/Origin 校验与错误编码（D9）。
 *
 * 约束：
 * - 错误只用固定 code/message 与声明的安全 details，不回显异常、配置值、token 或路径；
 * - 写请求要求 application/json、X-Finch-Request: 1；Origin 存在时必须与 http://Host 精确一致；
 * - 不返回 Access-Control-Allow-*；
 * - 所有响应带 nosniff/no-referrer/DENY 等安全头；API 响应 no-store。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import {
  ERROR_MESSAGES,
  LIMITS,
  statusOfErrorCode,
  type ApiErrorCode,
} from './shared/protocol.js';

export class ApiError extends Error {
  constructor(
    readonly code: ApiErrorCode,
    readonly details?: Record<string, unknown>,
    readonly extraMessage?: string,
  ) {
    super(extraMessage ?? ERROR_MESSAGES[code]);
    this.name = 'ApiError';
  }
}

/** 设置通用安全响应头。 */
export function setSecurityHeaders(response: ServerResponse, api: boolean): void {
  response.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; " +
      "object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  );
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('X-Frame-Options', 'DENY');
  response.setHeader('Cache-Control', api ? 'no-store' : 'no-cache');
}

/** 发送 JSON 响应。 */
export function sendJson(
  response: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (response.headersSent) {
    return;
  }
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    ...(extraHeaders ?? {}),
  });
  response.end(payload);
}

/** 发送错误响应：固定文案与声明的安全 details。 */
export function sendError(response: ServerResponse, error: unknown): void {
  if (error instanceof ApiError) {
    const status = statusOfErrorCode(error.code);
    const headers = error.code === 'rate_limited' && typeof error.details?.['retryAfterMs'] === 'number'
      ? { 'Retry-After': String(Math.ceil((error.details['retryAfterMs'] as number) / 1000)) }
      : undefined;
    sendJson(
      response,
      status,
      {
        error: {
          code: error.code,
          message: error.message,
          ...(error.details === undefined ? {} : { details: error.details }),
        },
      },
      headers,
    );
    return;
  }
  // 未知异常：不暴露内部信息。
  sendJson(response, 500, { error: { code: 'send_failed', message: '服务内部错误' } });
}

/** Host 校验：仅允许本次端口的 127.0.0.1/localhost。 */
export function checkHost(request: IncomingMessage, port: number): boolean {
  const host = request.headers.host;
  if (typeof host !== 'string') {
    return false;
  }
  const allowed = [`127.0.0.1:${String(port)}`, `localhost:${String(port)}`];
  if (port === 80) {
    allowed.push('127.0.0.1', 'localhost');
  }
  return allowed.includes(host.toLowerCase());
}

/** 写请求 Origin 校验：存在时必须与 http://Host 精确一致。 */
export function checkOrigin(request: IncomingMessage, port: number): boolean {
  const origin = request.headers.origin;
  if (origin === undefined) {
    // 缺失仅在 Bearer 已验证的 curl/CLI 路径允许（由调用方在认证之后调用）。
    return true;
  }
  const expected = `http://${(request.headers.host ?? '').toLowerCase()}`;
  if (origin.toLowerCase() !== expected) {
    return false;
  }
  return checkHost(request, port);
}

/** 写请求前置校验：Content-Type 与 X-Finch-Request。 */
export function checkWriteHeaders(request: IncomingMessage): void {
  const contentType = request.headers['content-type'] ?? '';
  if (!contentType.toLowerCase().startsWith('application/json')) {
    throw new ApiError('unsupported_media_type');
  }
  if (request.headers['x-finch-request'] !== '1') {
    throw new ApiError('invalid_request', { field: 'X-Finch-Request' });
  }
}

/** 读取请求体；超过上限抛 payload_too_large。 */
export async function readBody(request: IncomingMessage, maxBytes = LIMITS.HTTP_BODY_BYTES): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    request.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        reject(new ApiError('payload_too_large'));
        request.resume();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    request.on('error', () => {
      if (settled) return;
      settled = true;
      reject(new ApiError('invalid_request'));
    });
  });
}

/** 读取并解析 JSON 对象；非法 JSON 抛 invalid_request。 */
export async function readJsonObject(
  request: IncomingMessage,
  maxBytes = LIMITS.HTTP_BODY_BYTES,
): Promise<Record<string, unknown>> {
  const raw = await readBody(request, maxBytes);
  if (raw.trim() === '') {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ApiError('invalid_request');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ApiError('invalid_request');
  }
  return parsed as Record<string, unknown>;
}

/** 生成请求日志用的安全摘要：不记录 token、认证头、fragment 或 query 值。 */
export function safeLogLine(method: string, pathOnly: string, status: number, ms: number): string {
  return `${new Date().toISOString()} ${method} ${pathOnly} ${String(status)} ${String(ms)}ms`;
}
