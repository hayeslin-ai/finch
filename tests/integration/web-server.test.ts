/**
 * Web HTTP 服务与运行时链路集成测试（离线）。
 *
 * 使用假 worker 与临时 HOME：验证认证/Host/Origin/幂等/SSE/snapshot/流式安全前缀/
 * 工具宿主执行/对话框/预算谓词/关闭语义。全程不启动真实模型、不访问外网。
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

import { startWebHost, type WebHost } from '../../src/app/web-host.js';
import { resolveAppPaths, type AppPaths } from '../../src/config/paths.js';
import type { WorkerClient } from '../../src/agent/worker-client.js';
import type { HostToWorkerFrame, WorkerToHostFrame } from '../../src/agent/worker-protocol.js';

class FakeWorker implements WorkerClient {
  exited = false;
  readonly sent: HostToWorkerFrame[] = [];
  private handlers: Array<(frame: WorkerToHostFrame) => void> = [];
  private exitHandlers: Array<() => void> = [];
  private pendingTool: ((result: { content: Array<{ type: 'text'; text: string }> }) => void) | undefined;
  private toolCallWaiters: Array<(frame: Extract<WorkerToHostFrame, { type: 'tool-call' }>) => void> = [];
  private turnCounter = 0;
  pendingAbort: (() => void) | undefined;

  send(frame: HostToWorkerFrame): boolean {
    if (this.exited) return false;
    this.sent.push(frame);
    if (frame.type === 'init') {
      setTimeout(() => this.emit({ v: 1, type: 'ready', diagnostics: [] }), 5);
      return true;
    }
    if (frame.type === 'prompt') {
      this.turnCounter += 1;
      this.runPrompt(frame.requestId, frame.text, frame.source ?? 'rpc', this.turnCounter);
      return true;
    }
    if (frame.type === 'tool-result') {
      this.pendingTool?.(frame.result);
      this.pendingTool = undefined;
      return true;
    }
    if (frame.type === 'tool-failed') {
      this.pendingTool?.({ content: [{ type: 'text', text: `失败：${frame.message}` }] });
      this.pendingTool = undefined;
      return true;
    }
    if (frame.type === 'abort') {
      if (this.pendingAbort !== undefined) {
        this.pendingAbort();
      }
      return true;
    }
    if (frame.type === 'dispose') {
      this.emit({ v: 1, type: 'disposed' });
      this.exited = true;
      for (const handler of this.exitHandlers) handler();
      return true;
    }
    return true;
  }

  private emit(frame: WorkerToHostFrame): void {
    for (const handler of [...this.handlers]) handler(frame);
  }

  private runPrompt(requestId: string, text: string, _source: string, turn: number): void {
    setTimeout(() => {
      this.emit({ v: 1, type: 'prompt-preflight', requestId, disposition: 'started' });
      this.emit({ v: 1, type: 'agent-start' });
      this.emit({ v: 1, type: 'message-start', role: 'assistant' });
      const part1 = '结果是 sk-ABCDEFGHIJKL';
      this.emit({ v: 1, type: 'message-update', text: part1 });
      setTimeout(() => {
        const piece2 = 'MNOP 以及结束。';
        this.emit({ v: 1, type: 'message-update', text: part1 + piece2 });
        const finish = (extra?: () => void): void => {
          setTimeout(() => {
            extra?.();
            this.emit({
              v: 1,
              type: 'message-end',
              role: 'assistant',
              text: part1 + piece2,
              model: 'local/m',
            });
            this.emit({ v: 1, type: 'agent-settled', aborted: false });
          }, 5);
        };
        const waitTool = (): void => {
          this.pendingTool = () => finish();
          this.toolCallWaiters.push(() => undefined);
          this.emit({
            v: 1,
            type: 'tool-call',
            callId: `call-${String(turn)}`,
            name: 'source_search',
            args: { terms: ['Service'] },
          });
        };
        if (text.includes('调用工具')) {
          waitTool();
        } else {
          finish();
        }
      }, 5);
    }, 5);
  }

  onFrame(handler: (frame: WorkerToHostFrame) => void): void {
    this.handlers.push(handler);
  }

  onExit(handler: () => void): void {
    if (this.exited) handler();
    else this.exitHandlers.push(handler);
  }

  kill(): void {
    if (this.exited) return;
    this.exited = true;
    for (const handler of this.exitHandlers) handler();
  }
}

async function createFixture(): Promise<{ home: string; paths: AppPaths; repo: string; cleanup: () => Promise<void> }> {
  const home = await mkdtemp(path.join(tmpdir(), 'finch-web-it-'));
  const paths = resolveAppPaths(home);
  await mkdir(paths.configDir, { recursive: true, mode: 0o700 });
  await writeFile(
    paths.modelsFile,
    JSON.stringify({
      providers: {
        local: {
          baseUrl: 'http://127.0.0.1:1/v1',
          api: 'openai-responses',
          apiKey: 'literal-key',
          models: [{ id: 'm', name: 'm', contextWindow: 128000, maxTokens: 8192 }],
        },
      },
    }),
    { mode: 0o600 },
  );
  await writeFile(
    paths.envFile,
    [
      'JUMP_HOST=198.51.100.10',
      'JUMP_PORT=22',
      'JUMP_USER=operator',
      'JUMP_PASSWORD=fake',
      'MFA_SECRET=fake',
      'APP_GROUP=appgroup',
      'APP_USER=app',
      'LOG_DIR=~/logs',
      '',
    ].join('\n'),
    { mode: 0o600 },
  );
  const repoRaw = path.join(home, 'repo');
  await mkdir(path.join(repoRaw, 'src'), { recursive: true });
  await writeFile(path.join(repoRaw, 'src', 'Service.java'), 'class Service { void run() {} }\n');
  const repo = await realpath(repoRaw);
  return { home, paths, repo, cleanup: () => rm(home, { recursive: true, force: true }) };
}

interface TestClient {
  readonly base: string;
  readonly token: string;
  get(path: string, headers?: Record<string, string>): Promise<Response>;
  write(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<Response>;
}

function newKey(): string {
  const random = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${Date.now()}.${random}`;
}

/** 从收集到的 SSE 文本帧解析出 JSON 事件。 */
function parseSseEvents(raw: string): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  for (const frame of raw.split('\n\n')) {
    const dataLines = frame
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart());
    if (dataLines.length === 0) continue;
    try {
      events.push(JSON.parse(dataLines.join('\n')) as Record<string, unknown>);
    } catch {
      // 半截帧忽略。
    }
  }
  return events;
}

function makeClient(host: WebHost): TestClient {
  const base = `http://127.0.0.1:${String(host.port)}`;
  const auth = { Authorization: `Bearer ${host.token}` };
  return {
    base,
    token: host.token,
    get: (p, headers = {}) => fetch(`${base}${p}`, { headers: { ...auth, ...headers } }),
    write: (method, p, body = {}, headers = {}) =>
      fetch(`${base}${p}`, {
        method,
        headers: {
          ...auth,
          'Content-Type': 'application/json',
          'X-Finch-Request': '1',
          'Idempotency-Key': newKey(),
          ...headers,
        },
        body: JSON.stringify(body),
      }),
  };
}

test('认证、Host、静态壳与错误码契约', async () => {
  const fixture = await createFixture();
  const host = await startWebHost({
    paths: fixture.paths,
    port: 0,
    bootCwd: fixture.repo,
    log: () => undefined,
    spawnWorker: () => new FakeWorker(),
  });
  try {
    const client = makeClient(host);
    // 无认证 → 401；Cookie 不授予 API 权限。
    assert.equal((await fetch(`${client.base}/api/bootstrap`)).status, 401);
    assert.equal(
      (await fetch(`${client.base}/api/bootstrap`, { headers: { Cookie: `token=${client.token}` } })).status,
      401,
    );
    // 错误 Bearer 连续 10 次后限速 429。
    for (let i = 0; i < 10; i += 1) {
      assert.equal((await fetch(`${client.base}/api/bootstrap`, { headers: { Authorization: 'Bearer wrong' } })).status, 401);
    }
    const limited = await fetch(`${client.base}/api/bootstrap`, { headers: { Authorization: 'Bearer wrong' } });
    assert.equal(limited.status, 429);
    // 正确 token 不受错误计数影响。
    assert.equal((await client.get('/api/bootstrap')).status, 200);
    // 静态壳可匿名加载，带 CSP 与 no-cache。
    const shell = await fetch(`${client.base}/`);
    assert.equal(shell.status, 200);
    assert.match(shell.headers.get('content-security-policy') ?? '', /default-src 'self'/);
    assert.equal(shell.headers.get('cache-control'), 'no-cache');
    assert.equal(shell.headers.get('content-type'), 'text/html; charset=utf-8');
    const css = await fetch(`${client.base}/assets/app.css`);
    assert.equal(css.status, 200);
    assert.equal(css.headers.get('content-type'), 'text/css; charset=utf-8');
    // Host 校验（用 node:http 才能自定义 Host 头）。
    const { request: httpRequest } = await import('node:http');
    const wrongHostStatus = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port: host.port,
          path: '/api/bootstrap',
          method: 'GET',
          headers: { Authorization: `Bearer ${client.token}`, Host: 'evil.example' },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(wrongHostStatus, 403);
    // 写请求：缺 X-Finch-Request → 400；非 JSON → 415；Origin 不匹配 → 403。
    const noHeader = await fetch(`${client.base}/api/workspaces`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${client.token}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(noHeader.status, 400);
    const badType = await fetch(`${client.base}/api/workspaces`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${client.token}`, 'Content-Type': 'text/plain', 'X-Finch-Request': '1' },
      body: '{}',
    });
    assert.equal(badType.status, 415);
    const badOrigin = await client.write('POST', '/api/workspaces', { path: fixture.repo }, { Origin: 'http://evil.example' });
    assert.equal(badOrigin.status, 403);
    assert.equal((await client.get('/api/not-exists')).status, 404);
    // 未知方法（无路由）→ 404/405。
    const wrongMethod = await client.write('PUT', '/api/bootstrap', {});
    assert.ok([404, 405].includes(wrongMethod.status));
    // 目录导航。
    const fsList = (await (await client.get(`/api/fs/list?path=${encodeURIComponent(fixture.repo)}`)).json()) as {
      path: string;
      entries: Array<{ name: string }>;
    };
    assert.equal(fsList.path, fixture.repo);
    assert.equal(fsList.entries[0]?.name, 'src');
  } finally {
    await host.shutdown('test');
    await fixture.cleanup();
  }
});

test('消息受理：202、流式安全前缀、最终脱敏、工具宿主执行、幂等重放与 SSE snapshot', async () => {
  const fixture = await createFixture();
  const workers: FakeWorker[] = [];
  const host = await startWebHost({
    paths: fixture.paths,
    port: 0,
    bootCwd: fixture.repo,
    log: () => undefined,
    spawnWorker: () => {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker;
    },
  });
  try {
    const client = makeClient(host);
    const bootstrap = (await (await client.get('/api/bootstrap')).json()) as {
      workspaces: Array<{ id: string; sessions: Array<{ sessionId: string }> }>;
    };
    const workspaceId = bootstrap.workspaces[0]!.id;
    // SSE 订阅：读取 snapshot 帧。
    const sseAbort = new AbortController();
    const sseResponse = await fetch(`${client.base}/api/events`, {
      headers: { Authorization: `Bearer ${client.token}` },
      signal: sseAbort.signal,
    });
    assert.equal(sseResponse.status, 200);
    assert.equal(sseResponse.headers.get('content-type'), 'text/event-stream; charset=utf-8');
    const reader = sseResponse.body!.getReader();
    const decoder = new TextDecoder();
    const sseFrames: string[] = [];
    const firstChunk = decoder.decode((await reader.read()).value);
    sseFrames.push(firstChunk);
    assert.match(firstChunk, /event: snapshot/);
    assert.ok(!firstChunk.includes(client.token), 'SSE 帧不得回显 token');
    // 后台持续收集 SSE 帧用于流式安全前缀校验。
    const collect = (async (): Promise<void> => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          sseFrames.push(decoder.decode(value));
        }
      } catch {
        // 测试结束时中止读取。
      }
    })();

    // 创建会话（同 key 重放返回同一 session）。
    const createKey = newKey();
    const createdResponse = await client.write('POST', `/api/workspaces/${workspaceId}/sessions`, {}, { 'Idempotency-Key': createKey });
    assert.equal(createdResponse.status, 201);
    const createdBody = await createdResponse.json();
    const replay = await client.write('POST', `/api/workspaces/${workspaceId}/sessions`, {}, { 'Idempotency-Key': createKey });
    assert.equal(replay.status, 201);
    assert.deepEqual(await replay.json(), createdBody, '同 key 重放返回原 ack');
    const conflict = await client.write('POST', `/api/workspaces/${workspaceId}/sessions`, { extra: 1 }, { 'Idempotency-Key': createKey });
    assert.equal(conflict.status, 409);
    const sessionId = (createdBody as { session: { sessionId: string } }).session.sessionId;
    // 不同 key 新建第二个会话。
    const second = await client.write('POST', `/api/workspaces/${workspaceId}/sessions`, {});
    assert.equal(second.status, 201);
    assert.notEqual((await second.json() as { session: { sessionId: string } }).session.sessionId, sessionId);

    // 激活会话。
    const opened = await client.write('POST', `/api/sessions/${sessionId}/open`, {});
    assert.equal(opened.status, 200);
    const openedBody = (await opened.json()) as { runtimeId: string };
    assert.ok(typeof openedBody.runtimeId === 'string');

    // 发送普通消息 → 202。
    const messageKey = newKey();
    const msgResponse = await client.write('POST', `/api/sessions/${sessionId}/message`, { text: '请调用工具 source_search 查一下' }, { 'Idempotency-Key': messageKey });
    assert.equal(msgResponse.status, 202);
    const msgBody = (await msgResponse.json()) as { disposition: string; requestId: string; turnId: string };
    assert.equal(msgBody.disposition, 'started');
    assert.ok(msgBody.turnId.length > 0);
    // 同 key 重放：返回同一 202 ack，不启动第二个 turn。
    const msgReplay = await client.write('POST', `/api/sessions/${sessionId}/message`, { text: '请调用工具 source_search 查一下' }, { 'Idempotency-Key': messageKey });
    assert.equal(msgReplay.status, 202);
    assert.deepEqual(await msgReplay.json(), msgBody);

    // 等待流完成（fake worker 两次 update + 工具回环 + settled）。
    await new Promise((resolve) => setTimeout(resolve, 500));

    const transcript = (await (await client.get(`/api/sessions/${sessionId}/transcript`)).json()) as {
      entries: Array<{ type: string; status: string; content: string; summary?: string; toolName?: string; blockId: string }>;
      meta: { title: string; status: string; budget: { consumedMs: number } };
      lastSeq: number;
    };
    const userEntry = transcript.entries.find((entry) => entry.type === 'user');
    assert.equal(userEntry?.content, '请调用工具 source_search 查一下');
    const assistant = transcript.entries.find((entry) => entry.type === 'assistant');
    assert.ok(assistant !== undefined);
    assert.equal(assistant.status, 'final');
    assert.ok(assistant.content.includes('<API_KEY_1>'), `最终内容必须已脱敏：${assistant.content}`);
    assert.ok(!assistant.content.includes('sk-ABCDEFGHIJKLMNOP'), '最终内容不得包含原始密钥');
    const toolEntry = transcript.entries.find((entry) => entry.type === 'tool');
    assert.equal(toolEntry?.toolName, 'source_search');
    assert.ok((toolEntry?.summary ?? '').includes('repo'), '工具摘要只记录安全目标与规模');
    assert.equal(transcript.meta.title.slice(0, 2), '请调', '标题取首条已受理用户指令');
    assert.ok(transcript.meta.budget.consumedMs >= 0);

    // 假 worker 收到了宿主执行后的 tool-result 帧（工具在宿主侧真实执行）。
    assert.ok(workers[0]!.sent.some((frame) => frame.type === 'tool-result'), '宿主必须回传工具结果帧');
    // 请求账本可查询。
    const requestView = (await (await client.get(`/api/requests/${msgBody.requestId}`)).json()) as {
      request: { phase: string; ack: { status: number } };
    };
    assert.equal(requestView.request.phase, 'completed');
    assert.equal(requestView.request.ack.status, 202);
    assert.ok(!JSON.stringify(requestView).includes('请调用工具'), '请求账本视图不得包含请求正文');

    // 流式安全前缀：SSE 已发送的任何帧（entry.patch / entry.append / entry.final）都不包含完整或部分密钥。
    sseAbort.abort();
    await reader.cancel().catch(() => undefined);
    await collect;
    const joined = sseFrames.join('');
    for (const secret of ['sk-ABCDEFGHIJKLMNOP', 'sk-ABCDEFGHIJKL', 'sk-ABCDEFGH']) {
      assert.ok(!joined.includes(secret), `SSE 帧泄漏了敏感前缀 "${secret}"`);
    }
    assert.ok(joined.includes('event: entry.patch'), '应发送过流式安全前缀 patch');
    // 用户条目的 pending 投影必须收敛为持久 final 事件（不再停留在“受理中…”）。
    const events = parseSseEvents(joined);
    const userFinal = events.find(
      (event) =>
        event['type'] === 'entry.final' &&
        typeof event['entry'] === 'object' &&
        event['entry'] !== null &&
        (event['entry'] as { type?: string }).type === 'user',
    );
    assert.ok(userFinal !== undefined, '必须发送 user 条目的 entry.final 事件');
    const userBlockId = (userFinal!['entry'] as { blockId?: string }).blockId;
    assert.equal(userBlockId, transcript.entries.find((entry) => entry.type === 'user')?.blockId);
  } finally {
    await host.shutdown('test');
    await fixture.cleanup();
  }
});

test('handled 命令 /knowledge 列表不启动空闲预算；未知内置命令 400 unsupported_command', async () => {
  const fixture = await createFixture();
  const host = await startWebHost({
    paths: fixture.paths,
    port: 0,
    bootCwd: fixture.repo,
    log: () => undefined,
    spawnWorker: () => new FakeWorker(),
  });
  try {
    const client = makeClient(host);
    const bootstrap = (await (await client.get('/api/bootstrap')).json()) as { workspaces: Array<{ id: string }> };
    const workspaceId = bootstrap.workspaces[0]!.id;
    const created = (await (await client.write('POST', `/api/workspaces/${workspaceId}/sessions`, {})).json()) as {
      session: { sessionId: string };
    };
    const sessionId = created.session.sessionId;
    await client.write('POST', `/api/sessions/${sessionId}/open`, {});
    // 内置命令服务端拒绝。
    const unsupported = await client.write('POST', `/api/sessions/${sessionId}/message`, { text: '/new' });
    assert.equal(unsupported.status, 400);
    assert.equal(((await unsupported.json()) as { error: { code: string } }).error.code, 'unsupported_command');
    // /audit 为允许命令（handled），返回 200。
    const audit = await client.write('POST', `/api/sessions/${sessionId}/message`, { text: '/audit' });
    assert.equal(audit.status, 200);
    assert.equal(((await audit.json()) as { disposition: string }).disposition, 'handled');
    // handled 命令不启动预算：meta.budget.consumedMs 保持 0；随后普通消息才驱动计时。
    await new Promise((resolve) => setTimeout(resolve, 50));
    const transcript = (await (await client.get(`/api/sessions/${sessionId}/transcript`)).json()) as {
      meta: { budget: { consumedMs: number } };
    };
    assert.equal(transcript.meta.budget.consumedMs, 0, 'handled 命令不得启动空闲预算');

    // 对话框：/knowledge save 需要已完成的诊断结论 → 先跑一轮消息（fake worker）。
    await client.write('POST', `/api/sessions/${sessionId}/message`, { text: '开始诊断' });
    await new Promise((resolve) => setTimeout(resolve, 300));
    // 发起 /knowledge save：该命令通过 dialog 询问标题（input）。响应在 HTTP 之外轮询 pendingDialogs。
    const commandPromise = client.write('POST', `/api/sessions/${sessionId}/message`, { text: '/knowledge save' });
    let dialog;
    for (let i = 0; i < 50; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      const boot = (await (await client.get('/api/bootstrap')).json()) as {
        pendingDialogs: Array<{ dialogId: string; kind: string; title: string }>;
      };
      if (boot.pendingDialogs.length > 0) {
        dialog = boot.pendingDialogs[0];
        break;
      }
    }
    assert.ok(dialog !== undefined, '应出现待响应对话框');
    assert.equal(dialog!.kind, 'input');
    // 答案提交：首个答复生效，重复答复 409 dialog_resolved。
    const answered = await client.write('POST', '/api/ui-response', { dialogId: dialog!.dialogId, value: '测试标题' });
    assert.equal(answered.status, 200);
    const again = await client.write('POST', '/api/ui-response', { dialogId: dialog!.dialogId, value: '重复' });
    assert.equal(again.status, 409);
    assert.equal(((await again.json()) as { error: { code: string } }).error.code, 'dialog_resolved');
    const unknown = await client.write('POST', '/api/ui-response', { dialogId: 'dlg-unknown', value: 'x' });
    assert.equal(unknown.status, 404);
    // 回答其余对话框直到命令结束（标题、错误特征、版本、确认、保存确认）。
    for (let i = 0; i < 6; i += 1) {
      const boot = (await (await client.get('/api/bootstrap')).json()) as {
        pendingDialogs: Array<{ dialogId: string; kind: string }>;
      };
      if (boot.pendingDialogs.length === 0) break;
      const next = boot.pendingDialogs[0]!;
      const payload = next.kind === 'confirm' ? { confirmed: false } : { value: 'x' };
      await client.write('POST', '/api/ui-response', { dialogId: next.dialogId, ...payload });
    }
    const commandResponse = await commandPromise;
    assert.equal(commandResponse.status, 200);
  } finally {
    await host.shutdown('test');
    await fixture.cleanup();
  }
});

test('关闭：SSE 收到 server.shutdown；关闭后写请求 503', async () => {
  const fixture = await createFixture();
  const host = await startWebHost({
    paths: fixture.paths,
    port: 0,
    bootCwd: fixture.repo,
    log: () => undefined,
    spawnWorker: () => new FakeWorker(),
  });
  try {
    const client = makeClient(host);
    const sseResponse = await fetch(`${client.base}/api/events`, {
      headers: { Authorization: `Bearer ${client.token}` },
    });
    const reader = sseResponse.body!.getReader();
    const decoder = new TextDecoder();
    const snapshotChunk = decoder.decode((await reader.read()).value);
    assert.match(snapshotChunk, /event: snapshot/);
    const shutdownPromise = host.shutdown('test');
    const shutdownChunk = decoder.decode((await reader.read()).value);
    assert.match(shutdownChunk, /server\.shutdown/);
    await shutdownPromise;
    // 关闭后写请求被拒绝（连接已被关闭或返回 503）。
    try {
      const after = await client.write('POST', '/api/workspaces', { path: fixture.repo });
      assert.ok(after.status === 503 || after.status >= 500);
    } catch {
      // 连接被关闭同样符合预期。
    }
  } finally {
    await fixture.cleanup();
  }
});


test('abort 只停止目标 turn；旧目标重试不影响随后新 turn', async () => {
  const fixture = await createFixture();
  const host = await startWebHost({
    paths: fixture.paths,
    port: 0,
    bootCwd: fixture.repo,
    log: () => undefined,
    spawnWorker: () => new FakeWorker(),
  });
  try {
    const client = makeClient(host);
    const bootstrap = (await (await client.get('/api/bootstrap')).json()) as { workspaces: Array<{ id: string }> };
    const workspaceId = bootstrap.workspaces[0]!.id;
    const created = (await (await client.write('POST', `/api/workspaces/${workspaceId}/sessions`, {})).json()) as { session: { sessionId: string } };
    const sessionId = created.session.sessionId;
    await client.write('POST', `/api/sessions/${sessionId}/open`, {});
    // 先发一条并等待完成（fake worker 正常结算）。
    const first = (await (await client.write('POST', `/api/sessions/${sessionId}/message`, { text: '第一条消息' })).json()) as { turnId: string };
    await new Promise((resolve) => setTimeout(resolve, 300));
    // 对已结束的旧 turnId 重试 abort：stopped=false，不影响后续新 turn。
    const staleAbort = await client.write('POST', `/api/sessions/${sessionId}/abort`, { turnId: first.turnId });
    assert.equal(staleAbort.status, 200);
    const staleBody = (await staleAbort.json()) as { stopped: boolean };
    assert.equal(staleBody.stopped, false, '旧目标重试不得停止新工作');
    // 新消息照常受理。
    const second = await client.write('POST', `/api/sessions/${sessionId}/message`, { text: '第二条消息' });
    assert.equal(second.status, 202);
    // abort 缺 turnId/commandId：400。
    const badAbort = await client.write('POST', `/api/sessions/${sessionId}/abort`, {});
    assert.equal(badAbort.status, 400);
    // close 缺 runtimeId：400；未知 runtimeId：stopped=false。
    const badClose = await client.write('POST', `/api/sessions/${sessionId}/close`, {});
    assert.equal(badClose.status, 400);
    const unknownClose = await client.write('POST', `/api/sessions/${sessionId}/close`, { runtimeId: 'rt-unknown' });
    assert.equal(unknownClose.status, 200);
    assert.equal(((await unknownClose.json()) as { stopped: boolean }).stopped, false);
    await new Promise((resolve) => setTimeout(resolve, 300));
  } finally {
    await host.shutdown('test');
    await fixture.cleanup();
  }
});


test('!pwd 本地 Shell 命令被禁止：handled 提示、不启动模型轮次、不消耗预算', async () => {
  const fixture = await createFixture();
  const workers: FakeWorker[] = [];
  const host = await startWebHost({
    paths: fixture.paths,
    port: 0,
    bootCwd: fixture.repo,
    log: () => undefined,
    spawnWorker: () => {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker;
    },
  });
  try {
    const client = makeClient(host);
    const bootstrap = (await (await client.get('/api/bootstrap')).json()) as { workspaces: Array<{ id: string }> };
    const workspaceId = bootstrap.workspaces[0]!.id;
    const created = (await (await client.write('POST', `/api/workspaces/${workspaceId}/sessions`, {})).json()) as {
      session: { sessionId: string };
    };
    const sessionId = created.session.sessionId;
    await client.write('POST', `/api/sessions/${sessionId}/open`, {});
    const sent = await client.write('POST', `/api/sessions/${sessionId}/message`, { text: '!pwd' });
    assert.equal(sent.status, 200);
    const body = (await sent.json()) as { disposition: string; requestId: string };
    assert.equal(body.disposition, 'handled');
    await new Promise((resolve) => setTimeout(resolve, 50));
    const transcript = (await (await client.get(`/api/sessions/${sessionId}/transcript`)).json()) as {
      entries: Array<{ type: string; content: string; status: string }>;
      meta: { budget: { consumedMs: number }; title: string };
    };
    assert.equal(transcript.entries.some((entry) => entry.type === 'user'), false, '禁止的命令不产生用户转录条目');
    assert.equal(transcript.entries.some((entry) => entry.type === 'assistant'), false);
    const notice = transcript.entries.find((entry) => entry.type === 'notice');
    assert.ok(notice !== undefined && notice.content.includes('禁止执行本地 Shell'));
    assert.equal(transcript.meta.budget.consumedMs, 0, '禁止的命令不消耗预算');
    assert.ok(
      !workers[0]!.sent.some((frame) => frame.type === 'prompt'),
      '禁止的命令不得启动 SDK 模型轮次',
    );
    // `!!` 同样禁止。
    const doubleBang = await client.write('POST', `/api/sessions/${sessionId}/message`, { text: '!! ls' });
    assert.equal(doubleBang.status, 200);
    assert.equal(((await doubleBang.json()) as { disposition: string }).disposition, 'handled');
  } finally {
    await host.shutdown('test');
    await fixture.cleanup();
  }
});


test('GET /api/sessions/:id/files 返回工作区内有界的 @ 文件候选', async () => {
  const fixture = await createFixture();
  const host = await startWebHost({
    paths: fixture.paths,
    port: 0,
    bootCwd: fixture.repo,
    log: () => undefined,
    spawnWorker: () => new FakeWorker(),
  });
  try {
    const client = makeClient(host);
    const bootstrap = (await (await client.get('/api/bootstrap')).json()) as { workspaces: Array<{ id: string }> };
    const workspaceId = bootstrap.workspaces[0]!.id;
    const created = (await (await client.write('POST', `/api/workspaces/${workspaceId}/sessions`, {})).json()) as {
      session: { sessionId: string };
    };
    const sessionId = created.session.sessionId;

    const all = (await (await client.get(`/api/sessions/${sessionId}/files`)).json()) as {
      items: Array<{ path: string; name: string }>;
      truncated: boolean;
    };
    assert.deepEqual(all.items.map((item) => item.path), ['src/Service.java']);
    assert.equal(all.truncated, false);

    const filtered = (await (await client.get(`/api/sessions/${sessionId}/files?query=serv`)).json()) as {
      items: Array<{ path: string }>;
    };
    assert.deepEqual(filtered.items.map((item) => item.path), ['src/Service.java']);
    const none = (await (await client.get(`/api/sessions/${sessionId}/files?query=zzz`)).json()) as { items: unknown[] };
    assert.deepEqual(none.items, []);
    // 未认证 401；未知会话 404。
    assert.equal((await fetch(`${client.base}/api/sessions/${sessionId}/files`)).status, 401);
    assert.equal((await client.get('/api/sessions/not-exists/files')).status, 404);
  } finally {
    await host.shutdown('test');
    await fixture.cleanup();
  }
});


test('shutdown 完成后进程不因悬挂的 deadline 定时器而滞留（子进程须在数秒内自然退出）', async () => {
  const fixture = await createFixture();
  try {
    const distRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
    const webHostUrl = pathToFileURL(path.join(distRoot, 'src/app/web-host.js')).href;
    const pathsUrl = pathToFileURL(path.join(distRoot, 'src/config/paths.js')).href;
    const script = [
      `import { startWebHost } from ${JSON.stringify(webHostUrl)};`,
      `import { resolveAppPaths } from ${JSON.stringify(pathsUrl)};`,
      'const paths = resolveAppPaths();',
      `const host = await startWebHost({ paths, port: 0, bootCwd: ${JSON.stringify(fixture.repo)}, log: () => {} });`,
      'await host.shutdown("test");',
      'console.log("shutdown-done");',
      'process.exitCode = 0;',
    ].join('\n');
    const started = Date.now();
    const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', script], {
      timeout: 4_000,
      env: { ...process.env, HOME: fixture.home },
    });
    assert.match(stdout, /shutdown-done/);
    assert.ok(Date.now() - started < 3_500, `子进程应在关闭后立即退出，实际耗时 ${String(Date.now() - started)}ms`);
  } finally {
    await fixture.cleanup();
  }
});
