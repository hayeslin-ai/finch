/**
 * Web HTTP 服务层（D1 / D9 / H19 / H20）。
 *
 * 负责：
 * - 仅绑定 127.0.0.1；Host 校验；显式 Authorization: Bearer（含 SSE），不使用 Cookie；
 * - 静态启动壳白名单（/、/assets/app.css、/static/client|shared/*.js），全部 no-cache；
 * - /api/* 路由分派、JSON 响应、固定错误码与安全 details；
 * - SSE 入口（GET /api/events）；
 * - 优雅关闭：停止接收新连接 → 只关闭 SSE → 等待普通 HTTP drain（≤10s，受总 deadline 约束）→
 *   到 deadline 才 closeAllConnections()。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { WebAuth, buildEntryUrl } from './auth.js';
import {
  ApiError,
  checkHost,
  checkOrigin,
  checkWriteHeaders,
  readJsonObject,
  safeLogLine,
  sendError,
  sendJson,
  setSecurityHeaders,
} from './http-utils.js';
import { SseHub, type SnapshotPayload } from './sse.js';
import type { WebRoutes } from './routes.js';
import type { RequestStore } from './request-store.js';
import { isSafeId, LIMITS } from './shared/protocol.js';

const STATIC_FILES: Readonly<Record<string, { readonly file: 'asset' | 'dist'; readonly relative: string; readonly mime: string }>> = {
  '/': { file: 'asset', relative: 'index.html', mime: 'text/html; charset=utf-8' },
  '/assets/app.css': { file: 'asset', relative: 'app.css', mime: 'text/css; charset=utf-8' },
  '/static/client/main.js': { file: 'dist', relative: 'client/main.js', mime: 'text/javascript; charset=utf-8' },
  '/static/shared/protocol.js': { file: 'dist', relative: 'shared/protocol.js', mime: 'text/javascript; charset=utf-8' },
  '/static/shared/markdown.js': { file: 'dist', relative: 'shared/markdown.js', mime: 'text/javascript; charset=utf-8' },
};

export interface WebServerOptions {
  readonly port: number;
  readonly auth: WebAuth;
  readonly sse: SseHub;
  readonly routes: WebRoutes;
  readonly requestStore: RequestStore;
  readonly isShuttingDown: () => boolean;
  readonly log?: (line: string) => void;
  readonly staticRoot?: { readonly assets: string; readonly distWeb: string };
}

export interface WebServerHandle {
  readonly server: Server;
  readonly port: number;
  readonly url: string;
  readonly auth: WebAuth;
  readonly sse: SseHub;
  ipcPath?: string;
  /** 当前在途普通 HTTP 请求数（SSE 不计入）。 */
  activeRequests(): number;
  /** 有界优雅关闭：入口计算单调 deadline。 */
  close(deadlineAt: number): Promise<void>;
}

function defaultStaticRoot(): { assets: string; distWeb: string } {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  // 运行布局：dist/src/web/server.js → ../../../assets/web 与 ../../web（dist/web）。
  const packageRoot = path.resolve(moduleDir, '../../..');
  return {
    assets: path.join(packageRoot, 'assets', 'web'),
    distWeb: path.resolve(moduleDir, '..', '..', 'web'),
  };
}

/** 解析请求 URL 的 pathname；不包含 query（query 只用于 fs/list 的 path 参数）。 */
function parseUrl(rawUrl: string | undefined, port: number): URL {
  try {
    return new URL(rawUrl ?? '/', `http://127.0.0.1:${String(port)}`);
  } catch {
    throw new ApiError('invalid_request');
  }
}

export async function createWebServer(options: WebServerOptions): Promise<WebServerHandle> {
  const root = options.staticRoot ?? defaultStaticRoot();
  let activeRequests = 0;
  let closing = false;
  const requestFinished: Array<() => void> = [];

  const staticCache = new Map<string, { content: Buffer; mime: string }>();

  async function serveStatic(pathname: string, response: ServerResponse): Promise<boolean> {
    const entry = STATIC_FILES[pathname];
    if (entry === undefined) return false;
    let cached = staticCache.get(pathname);
    if (cached === undefined) {
      const file =
        entry.file === 'asset'
          ? path.join(root.assets, entry.relative)
          : path.join(root.distWeb, entry.relative);
      try {
        cached = { content: await readFile(file), mime: entry.mime };
      } catch {
        throw new ApiError('not_found');
      }
      staticCache.set(pathname, cached);
    }
    setSecurityHeaders(response, false);
    response.writeHead(200, {
      'Content-Type': cached.mime,
      'Content-Length': cached.content.length,
      'Cache-Control': 'no-cache',
    });
    response.end(cached.content);
    return true;
  }

  async function withIdempotency(
    request: IncomingMessage,
    input: { method: string; route: string; resourceId: string },
    handler: (requestId: string, body: Record<string, unknown>) => Promise<{ status: number; body: unknown }>,
  ): Promise<{ status: number; body: unknown }> {
    const key = request.headers['idempotency-key'];
    if (typeof key !== 'string' || key === '') {
      throw new ApiError('invalid_request', { field: 'Idempotency-Key' });
    }
    const body = await readJsonObject(request);
    const result = await options.requestStore.execute(
      {
        method: input.method,
        route: input.route,
        resourceId: input.resourceId,
        key,
        body: JSON.stringify(body),
      },
      async (requestId) => {
        const outcome = await handler(requestId, body);
        // 只有 202 视为 accepted（turn 仍在后台执行）；其余写操作为 completed。
        return {
          status: outcome.status,
          body: outcome.body,
          phase: outcome.status === 202 ? 'accepted' : 'completed',
        };
      },
    );
    return { status: result.status, body: result.body };
  }


  let handlePort = options.port;
  const server = createServer((request, response) => {
    activeRequests += 1;
    const started = Date.now();
    let released = false;
    const finish = (): void => {
      if (released) return;
      released = true;
      activeRequests = Math.max(0, activeRequests - 1);
      for (const listener of [...requestFinished]) listener();
    };
    response.on('close', finish);
    response.on('finish', finish);

    const handle = async (): Promise<void> => {
      const method = (request.method ?? 'GET').toUpperCase();
      const url = parseUrl(request.url, handlePort);
      const pathname = url.pathname;
      const port = handlePort;

      if (!checkHost(request, port)) {
        setSecurityHeaders(response, true);
        throw new ApiError('host_denied');
      }

      // 静态启动壳（无业务数据，可匿名加载）。
      if (method === 'GET' && (pathname === '/' || pathname === '/assets/app.css' || pathname.startsWith('/static/'))) {
        if (await serveStatic(pathname, response)) {
          return;
        }
        throw new ApiError('not_found');
      }

      if (!pathname.startsWith('/api/')) {
        throw new ApiError('not_found');
      }

      // API 只接受显式 Authorization: Bearer（Cookie 永不授予 API 权限）。
      const auth = options.auth.check(request.headers.authorization);
      if (auth === 'missing') {
        throw new ApiError('unauthorized');
      }
      if (auth === 'rate_limited') {
        throw new ApiError('rate_limited', { retryAfterMs: options.auth.retryAfterMs() });
      }
      if (auth === 'denied') {
        throw new ApiError('unauthorized');
      }

      if (method !== 'GET' && method !== 'DELETE') {
        checkWriteHeaders(request);
      }
      if (method !== 'GET' && !checkOrigin(request, port)) {
        throw new ApiError('origin_denied');
      }

      // ---- SSE ----
      if (method === 'GET' && pathname === '/api/events') {
        if (options.isShuttingDown()) {
          throw new ApiError('server_shutting_down');
        }
        options.sse.attach(request, response);
        return;
      }

      // ---- GET 路由 ----
      if (method === 'GET') {
        if (pathname === '/api/bootstrap') {
          sendJson(response, 200, await options.routes.bootstrap());
          return;
        }
        if (pathname === '/api/fs/list') {
          sendJson(response, 200, await options.routes.fsList(url.searchParams.get('path') ?? undefined));
          return;
        }
        if (pathname === '/api/knowledge-scopes') {
          sendJson(response, 200, await options.routes.knowledgeScopes());
          return;
        }
        if (pathname === '/api/config/source') {
          sendJson(response, 200, await options.routes.modelsSource());
          return;
        }
        const workspaceSessions = /^\/api\/workspaces\/([^/]+)\/sessions$/.exec(pathname);
        if (workspaceSessions !== null) {
          sendJson(response, 200, await options.routes.listWorkspaceSessions(decodeURIComponent(workspaceSessions[1]!)));
          return;
        }
        const requestView = /^\/api\/requests\/([^/]+)$/.exec(pathname);
        if (requestView !== null) {
          sendJson(response, 200, options.routes.requestView(decodeURIComponent(requestView[1]!)));
          return;
        }
        const files = /^\/api\/sessions\/([^/]+)\/files$/.exec(pathname);
        if (files !== null) {
          sendJson(
            response,
            200,
            await options.routes.suggestFiles(
              decodeURIComponent(files[1]!),
              url.searchParams.get('query') ?? '',
            ),
          );
          return;
        }
        const transcript = /^\/api\/sessions\/([^/]+)\/transcript$/.exec(pathname);
        if (transcript !== null) {
          sendJson(response, 200, await options.routes.transcript(decodeURIComponent(transcript[1]!)));
          return;
        }
        const block = /^\/api\/sessions\/([^/]+)\/blocks\/([^/]+)$/.exec(pathname);
        if (block !== null) {
          sendJson(
            response,
            200,
            await options.routes.blockLookup(decodeURIComponent(block[1]!), decodeURIComponent(block[2]!)),
          );
          return;
        }
        throw new ApiError('not_found');
      }

      if (options.isShuttingDown()) {
        // 新业务写请求 503；已持久登记的写请求仍由账本结算（stops 例外另行处理）。
        throw new ApiError('server_shutting_down');
      }

      // ---- 写路由（均需 X-Finch-Request + Idempotency-Key）----
      if (method === 'POST' && pathname === '/api/workspaces') {
        const result = await withIdempotency(request, { method, route: '/api/workspaces', resourceId: '-' }, async (_rid, body) => {
          const outcome = await options.routes.registerWorkspace(body['path']);
          return { status: 200, body: outcome };
        });
        sendJson(response, result.status, result.body);
        return;
      }

      const workspaceScope = /^\/api\/workspaces\/([^/]+)\/knowledge-scope$/.exec(pathname);
      if (workspaceScope !== null) {
        const workspaceId = decodeURIComponent(workspaceScope[1]!);
        if (method === 'POST') {
          const result = await withIdempotency(
            request,
            { method, route: '/api/workspaces/:id/knowledge-scope', resourceId: workspaceId },
            async (_rid, body) => options.routes.bindKnowledgeScope(workspaceId, body),
          );
          sendJson(response, result.status, result.body);
          return;
        }
        if (method === 'DELETE') {
          const result = await withIdempotency(
            request,
            { method, route: '/api/workspaces/:id/knowledge-scope', resourceId: workspaceId },
            async (_rid, body) => options.routes.unbindKnowledgeScope(workspaceId, body),
          );
          sendJson(response, result.status, result.body);
          return;
        }
        throw new ApiError('method_not_allowed');
      }

      const workspaceSessionsPost = /^\/api\/workspaces\/([^/]+)\/sessions$/.exec(pathname);
      if (workspaceSessionsPost !== null && method === 'POST') {
        const workspaceId = decodeURIComponent(workspaceSessionsPost[1]!);
        const result = await withIdempotency(
          request,
          { method, route: '/api/workspaces/:id/sessions', resourceId: workspaceId },
          async (_rid, body) => options.routes.createSession(workspaceId, body),
        );
        sendJson(response, result.status, result.body);
        return;
      }

      const workspaceDelete = /^\/api\/workspaces\/([^/]+)$/.exec(pathname);
      if (workspaceDelete !== null && method === 'DELETE') {
        const workspaceId = decodeURIComponent(workspaceDelete[1]!);
        if (!isSafeId(workspaceId)) throw new ApiError('not_found');
        const result = await withIdempotency(
          request,
          { method, route: '/api/workspaces/:id', resourceId: workspaceId },
          async () => {
            const outcome = await options.routes.removeWorkspace(workspaceId);
            return { status: 200, body: outcome };
          },
        );
        sendJson(response, result.status, result.body);
        return;
      }

      const sessionAction = /^\/api\/sessions\/([^/]+)\/(open|message|abort|close)$/.exec(pathname);
      if (sessionAction !== null && method === 'POST') {
        const sessionId = decodeURIComponent(sessionAction[1]!);
        if (!isSafeId(sessionId)) throw new ApiError('not_found');
        const action = sessionAction[2]!;
        if (action === 'abort' || action === 'close') {
          // 安全停止（D3）：先完成 schema/幂等键校验；账本/磁盘失败不阻断停止，
          // 失败时仍执行停止并返回 503 + stopped/persisted，不伪造 durable ack。
          const key = request.headers['idempotency-key'];
          if (typeof key !== 'string' || key === '') {
            throw new ApiError('invalid_request', { field: 'Idempotency-Key' });
          }
          const body = await readJsonObject(request);
          const targetField = action === 'abort' ? 'turnId' : 'runtimeId';
          const hasTarget =
            action === 'abort'
              ? typeof body['turnId'] === 'string' || typeof body['commandId'] === 'string'
              : typeof body['runtimeId'] === 'string';
          if (!hasTarget) {
            throw new ApiError('invalid_request', { field: targetField });
          }
          const executeStop = async (): Promise<{ status: number; body: unknown }> =>
            action === 'abort'
              ? options.routes.abortSession(sessionId, body)
              : options.routes.closeSession(sessionId, body);
          try {
            const executed = await options.requestStore.execute(
              {
                method,
                route: `/api/sessions/:id/${action}`,
                resourceId: sessionId,
                key,
                body: JSON.stringify(body),
              },
              async () => {
                const outcome = await executeStop();
                return { status: outcome.status, body: outcome.body, phase: 'completed' };
              },
            );
            sendJson(response, executed.status, executed.body);
          } catch (error) {
            // 账本/幂等失败：仍执行停止原目标，不伪造 durable ack。
            if (error instanceof ApiError && error.code === 'invalid_request') {
              throw error;
            }
            let stopped = true;
            try {
              const outcome = await executeStop();
              stopped = (outcome.body as { stopped?: boolean } | undefined)?.stopped !== false;
            } catch {
              stopped = false;
            }
            sendJson(response, 503, {
              error: {
                code: error instanceof ApiError ? error.code : 'persistence_error',
                message: '停止请求未能持久登记',
                details: { stopped, persisted: false },
              },
            });
          }
          return;
        }
        const result = await withIdempotency(
          request,
          { method, route: `/api/sessions/:id/${action}`, resourceId: sessionId },
          async (requestId, body) => {
            if (action === 'open') return options.routes.openSession(sessionId, body);
            return options.routes.postMessage(sessionId, body, requestId);
          },
        );
        sendJson(response, result.status, result.body);
        return;
      }

      const sessionDelete = /^\/api\/sessions\/([^/]+)$/.exec(pathname);
      if (sessionDelete !== null && (method === 'PATCH' || method === 'DELETE')) {
        const sessionId = decodeURIComponent(sessionDelete[1]!);
        if (!isSafeId(sessionId)) throw new ApiError('not_found');
        const result = await withIdempotency(
          request,
          { method, route: '/api/sessions/:id', resourceId: sessionId },
          async (_rid, body) =>
            method === 'PATCH'
              ? options.routes.renameSession(sessionId, body)
              : options.routes.deleteSession(sessionId, body),
        );
        sendJson(response, result.status, result.body);
        return;
      }

      if (pathname === '/api/config/env' && method === 'PUT') {
        const result = await withIdempotency(
          request,
          { method, route: '/api/config/env', resourceId: '-' },
          async (requestId, body) => options.routes.updateEnv(body, requestId),
        );
        sendJson(response, result.status, result.body);
        return;
      }
      if (pathname === '/api/config/provider' && method === 'PUT') {
        const result = await withIdempotency(
          request,
          { method, route: '/api/config/provider', resourceId: '-' },
          async (requestId, body) => options.routes.updateProvider(body, requestId),
        );
        sendJson(response, result.status, result.body);
        return;
      }
      if (pathname === '/api/config/fetch-models' && method === 'POST') {
        const result = await withIdempotency(
          request,
          { method, route: '/api/config/fetch-models', resourceId: '-' },
          async (_requestId, body) => options.routes.fetchModels(body),
        );
        sendJson(response, result.status, result.body);
        return;
      }
      if (pathname === '/api/ui-response' && method === 'POST') {
        const result = await withIdempotency(
          request,
          { method, route: '/api/ui-response', resourceId: '-' },
          async (_rid, body) => {
            const dialogId = body['dialogId'];
            if (typeof dialogId !== 'string' || !isSafeId(dialogId)) {
              throw new ApiError('invalid_request', { field: 'dialogId' });
            }
            return { status: 200, body: options.routes.respondDialogGlobal(body) };
          },
        );
        sendJson(response, result.status, result.body);
        return;
      }

      throw new ApiError('not_found');
    };

    handle()
      .catch((error: unknown) => {
        if (!response.headersSent) {
          setSecurityHeaders(response, true);
          sendError(response, error);
        } else {
          try {
            response.end();
          } catch {
            // 忽略。
          }
        }
      })
      .finally(() => {
        options.log?.(
          safeLogLine(
            (request.method ?? 'GET').toUpperCase(),
            request.url?.split('?')[0] ?? '/',
            response.statusCode,
            Date.now() - started,
          ),
        );
      });
  });


  // 超时设置（D9）：限制请求体接收，不误伤正常等待 UI 的响应。
  server.headersTimeout = 30_000;
  server.requestTimeout = 120_000;
  server.keepAliveTimeout = 65_000;

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, '127.0.0.1', () => {
      server.off('error', reject);
      const address = server.address();
      if (address !== null && typeof address === 'object') {
        handlePort = address.port;
      }
      resolve();
    });
  });

  const port = handlePort;

  return {
    server,
    port,
    url: buildEntryUrl(port, options.auth.token),
    auth: options.auth,
    sse: options.sse,
    activeRequests: () => activeRequests,
    async close(deadlineAt: number): Promise<void> {
      if (closing) return;
      closing = true;
      const remaining = Math.max(0, deadlineAt - Date.now());
      // 1. 停止接收新连接。
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      // 2. 只关闭已登记 SSE（发 server.shutdown 后 end），不触碰普通 HTTP 连接。
      options.sse.closeAll('server_shutting_down');
      // 3. 等待普通 HTTP drain，上限 min(10s, 剩余 deadline)。
      const drainMs = Math.min(LIMITS.HTTP_DRAIN_MS, Math.max(0, deadlineAt - Date.now()));
      await new Promise<void>((resolve) => {
        if (activeRequests === 0) {
          resolve();
          return;
        }
        const timer = setTimeout(resolve, drainMs);
        timer.unref?.();
        requestFinished.push(() => {
          if (activeRequests === 0) {
            clearTimeout(timer);
            resolve();
          }
        });
      });
      // 4. 空闲 keep-alive 连接关闭（不影响在途请求）；deadline 到达才强制关闭剩余连接。
      try {
        server.closeIdleConnections();
      } catch {
        // 旧 Node 无此方法：忽略。
      }
      const wait = Math.max(0, deadlineAt - Date.now());
      if (wait > 0 && activeRequests > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, Math.min(wait, 50)));
      }
      if (activeRequests > 0) {
        server.closeAllConnections();
      }
      // 等待 server.close 回调，但不超过剩余 deadline。
      // WHY 不用 Promise.race + 裸 setTimeout：按时完成的路径上该定时器仍挂着，
      // 会以完整剩余期限（最长 15 秒）阻止进程事件循环退出，使 finch web stop 变慢。
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.max(0, deadlineAt - Date.now()));
        timer.unref();
        void closed.then(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      void remaining;
    },
  };
}
