/**
 * Web 配置、工作区与模型失效恢复集成测试（离线）。
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { startWebHost, type WebHost } from '../../src/app/web-host.js';
import { resolveAppPaths, type AppPaths } from '../../src/config/paths.js';
import type { WorkerClient } from '../../src/agent/worker-client.js';
import type { HostToWorkerFrame, WorkerToHostFrame } from '../../src/agent/worker-protocol.js';

class SilentWorker implements WorkerClient {
  exited = false;
  private handlers: Array<(frame: WorkerToHostFrame) => void> = [];
  private exitHandlers: Array<() => void> = [];
  send(frame: HostToWorkerFrame): boolean {
    if (this.exited) return false;
    if (frame.type === 'init') {
      setTimeout(() => this.emit({ v: 1, type: 'ready', diagnostics: [] }), 2);
    }
    if (frame.type === 'dispose') {
      this.emit({ v: 1, type: 'disposed' });
      this.exited = true;
      for (const handler of this.exitHandlers) handler();
    }
    return true;
  }
  private emit(frame: WorkerToHostFrame): void {
    for (const handler of [...this.handlers]) handler(frame);
  }
  onFrame(handler: (frame: WorkerToHostFrame) => void): void {
    this.handlers.push(handler);
  }
  onExit(handler: () => void): void {
    if (this.exited) handler();
    else this.exitHandlers.push(handler);
  }
  kill(): void {
    this.exited = true;
    for (const handler of this.exitHandlers) handler();
  }
}

async function fixture(): Promise<{ home: string; paths: AppPaths; repo: string; cleanup: () => Promise<void> }> {
  const home = await mkdtemp(path.join(tmpdir(), 'finch-web-cfg-'));
  const paths = resolveAppPaths(home);
  await mkdir(paths.configDir, { recursive: true, mode: 0o700 });
  await writeFile(
    paths.modelsFile,
    JSON.stringify({
      providers: {
        local: {
          baseUrl: 'https://gw.example/v1',
          api: 'openai-responses',
          apiKey: 'sk-literal-existing-key',
          headers: { 'X-Custom': 'keep-me' },
          models: [{ id: 'm1', name: 'm1', contextWindow: 128000, maxTokens: 8192 }],
        },
      },
    }),
    { mode: 0o600 },
  );
  await writeFile(paths.envFile, 'JUMP_HOST=198.51.100.10\nJUMP_PORT=22\n', { mode: 0o600 });
  const repoRaw = path.join(home, 'repo');
  await mkdir(repoRaw, { recursive: true });
  const repo = await realpath(repoRaw);
  return { home, paths, repo, cleanup: () => rm(home, { recursive: true, force: true }) };
}

function newKey(): string {
  const random = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${Date.now()}.${random}`;
}

test('工作区边界与多候选：重叠目录被拒、不存在 409、重复注册幂等', async () => {
  const f = await fixture();
  const host = await startWebHost({ paths: f.paths, port: 0, bootCwd: f.repo, log: () => undefined, spawnWorker: () => new SilentWorker() });
  try {
    const base = `http://127.0.0.1:${String(host.port)}`;
    const headers = {
      Authorization: `Bearer ${host.token}`,
      'Content-Type': 'application/json',
      'X-Finch-Request': '1',
      'Idempotency-Key': newKey(),
    };
    const write = (p: string, body: unknown): Promise<Response> =>
      fetch(`${base}${p}`, { method: 'POST', headers: { ...headers, 'Idempotency-Key': newKey() }, body: JSON.stringify(body) });
    const overlap = await write('/api/workspaces', { path: f.paths.configDir });
    assert.equal(overlap.status, 400);
    const missing = await write('/api/workspaces', { path: path.join(f.home, 'nope') });
    assert.equal(missing.status, 409);
    assert.equal(((await missing.json()) as { error: { code: string } }).error.code, 'workspace_unavailable');
    const boot = (await (await fetch(`${base}/api/bootstrap`, { headers: { Authorization: `Bearer ${host.token}` } })).json()) as {
      workspaces: Array<{ id: string; path: string }>;
    };
    const existing = boot.workspaces[0]!;
    const again = await write('/api/workspaces', { path: existing.path });
    assert.equal(again.status, 200);
    assert.equal(((await again.json()) as { created: boolean }).created, false);
    // 未知方法 / 未知路由。
    const unknown = await fetch(`${base}/api/unknown`, { headers: { Authorization: `Bearer ${host.token}` } });
    assert.equal(unknown.status, 404);
  } finally {
    await host.shutdown('test');
    await f.cleanup();
  }
});

test('配置 provider 保存保留字面量凭证；模型失效后 open{model} 重绑同 sessionId 并保留预算', async () => {
  const f = await fixture();
  const host = await startWebHost({ paths: f.paths, port: 0, bootCwd: f.repo, log: () => undefined, spawnWorker: () => new SilentWorker() });
  try {
    const base = `http://127.0.0.1:${String(host.port)}`;
    const auth = { Authorization: `Bearer ${host.token}` };
    const write = async (method: string, p: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
      const response = await fetch(`${base}${p}`, {
        method,
        headers: { ...auth, 'Content-Type': 'application/json', 'X-Finch-Request': '1', 'Idempotency-Key': newKey() },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    const boot = (await (await fetch(`${base}/api/bootstrap`, { headers: auth })).json()) as {
      config: { revision: string; providers: Array<{ providerId: string; credential: { kind: string } }> };
      workspaces: Array<{ id: string }>;
    };
    assert.equal(boot.config.providers[0]?.credential.kind, 'literal');
    const workspaceId = boot.workspaces[0]!.id;

    // 1) 更新已有 provider 元数据（省略模式 → keep）：字面量凭证与 headers 保留。
    const saved = await write('PUT', '/api/config/provider', {
      revision: boot.config.revision,
      providerDraft: {
        providerId: 'local',
        baseUrl: 'https://gw2.example/v1',
        api: 'openai-responses',
        modelId: 'm1',
        modelName: 'm1 renamed',
      },
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const savedConfig = saved.body['config'] as { revision: string };
    const afterText = await (await import('node:fs/promises')).readFile(f.paths.modelsFile, 'utf8');
    assert.match(afterText, /sk-literal-existing-key/);
    assert.match(afterText, /keep-me/);
    assert.match(afterText, /gw2\.example\/v1/);

    // 2) 创建会话（唯一候选 m1），激活。
    const created = (await write('POST', `/api/workspaces/${workspaceId}/sessions`, {})).body as { session: { sessionId: string } };
    const sessionId = created.session.sessionId;
    const opened = await write('POST', `/api/sessions/${sessionId}/open`, {});
    assert.equal(opened.status, 200, JSON.stringify(opened.body));

    // 3) 把 models.json 改为只保留 m2（m1 失效）：直接写文件模拟离线配置变更。
    await writeFile(
      f.paths.modelsFile,
      JSON.stringify({
        providers: {
          local: {
            baseUrl: 'https://gw2.example/v1',
            api: 'openai-responses',
            apiKey: 'sk-literal-existing-key',
            models: [{ id: 'm2', name: 'm2', contextWindow: 128000, maxTokens: 8192 }],
          },
        },
      }),
      { mode: 0o600 },
    );
    // 关闭当前 runtime 以符合“重绑仅在会话无 runtime/turn/command 时合法”。
    const runtimeId = host.runtimeManager.runtimeIdOf(sessionId);
    assert.ok(runtimeId !== undefined);
    await write('POST', `/api/sessions/${sessionId}/close`, { runtimeId });

    // 4) 普通 open 遇旧模型失效 → 409 model_unavailable + allowRebind。
    const blocked = await write('POST', `/api/sessions/${sessionId}/open`, {});
    assert.equal(blocked.status, 409);
    const blockedError = blocked.body['error'] as { code: string; details?: Record<string, unknown> };
    assert.equal(blockedError.code, 'model_unavailable');
    assert.equal(blockedError.details?.['allowRebind'], true);

    // 5) 显式 open{model} 重绑同一 sessionId：成功并记录 modelHistory，预算不重置。
    const rebound = await write('POST', `/api/sessions/${sessionId}/open`, { model: 'local/m2' });
    assert.equal(rebound.status, 200, JSON.stringify(rebound.body));
    const reboundBody = rebound.body as {
      session: { sessionId: string; model: { provider: string; modelId: string }; modelHistory: Array<{ reason: string; from: string; to: string }> };
      rebind: { from: string; to: string; reason: string };
    };
    assert.equal(reboundBody.session.sessionId, sessionId, '重绑必须保持同一 sessionId');
    assert.deepEqual(reboundBody.session.model, { provider: 'local', modelId: 'm2' });
    assert.equal(reboundBody.session.modelHistory.at(-1)?.reason, 'unavailable');
    assert.equal(reboundBody.rebind.from, 'local/m1');

    // 6) 旧模型仍有效时指定不同模型 → 409 model_rebind_forbidden（正常切模型需新建会话）。
    //    先写回含 m2 与 m3 的配置让二者都有效。
    await writeFile(
      f.paths.modelsFile,
      JSON.stringify({
        providers: {
          local: {
            baseUrl: 'https://gw2.example/v1',
            api: 'openai-responses',
            apiKey: 'sk-literal-existing-key',
            models: [
              { id: 'm2', name: 'm2', contextWindow: 128000, maxTokens: 8192 },
              { id: 'm3', name: 'm3', contextWindow: 128000, maxTokens: 8192 },
            ],
          },
        },
      }),
      { mode: 0o600 },
    );
    const runtimeId2 = host.runtimeManager.runtimeIdOf(sessionId);
    assert.ok(runtimeId2 !== undefined);
    await write('POST', `/api/sessions/${sessionId}/close`, { runtimeId: runtimeId2 });
    const forbidden = await write('POST', `/api/sessions/${sessionId}/open`, { model: 'local/m3' });
    assert.equal(forbidden.status, 409);
    assert.equal((forbidden.body['error'] as { code: string }).code, 'model_rebind_forbidden');
    // 会话 meta 仍为 m2（失败不改 meta）。
    const reopened = await write('POST', `/api/sessions/${sessionId}/open`, {});
    assert.equal(reopened.status, 200);
    assert.deepEqual((reopened.body['session'] as { model: unknown }).model, { provider: 'local', modelId: 'm2' });
  } finally {
    await host.shutdown('test');
    await f.cleanup();
  }
});


test('GET /api/config/source 返回脱敏源码；POST /api/config/fetch-models 拉取回环上游模型目录', async () => {
  const f = await fixture();
  const upstream = createServer((req, res) => {
    if (req.url === '/v1/models' && req.headers.authorization === 'Bearer sk-form-key') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'model-x' }, { id: 'model-y' }] }));
      return;
    }
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'unauthorized body must not leak' }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
  const address = upstream.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  const baseUrl = `http://127.0.0.1:${String(port)}/v1`;
  const host = await startWebHost({ paths: f.paths, port: 0, bootCwd: f.repo, log: () => undefined, spawnWorker: () => new SilentWorker() });
  try {
    const base = `http://127.0.0.1:${String(host.port)}`;
    const auth = { Authorization: `Bearer ${host.token}` };
    const write = async (p: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
      const response = await fetch(`${base}${p}`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json', 'X-Finch-Request': '1', 'Idempotency-Key': newKey() },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };

    // 源码视图：字面量密钥被脱敏，模型定义可见。
    const source = await fetch(`${base}/api/config/source`, { headers: auth });
    assert.equal(source.status, 200);
    const sourceBody = (await source.json()) as { text: string; redacted: boolean };
    assert.equal(sourceBody.redacted, true);
    assert.ok(!sourceBody.text.includes('sk-literal-existing-key'), '字面量密钥不得出现在源码视图');
    assert.ok(sourceBody.text.includes('m1'));

    // 用表单填入的新密钥拉取上游模型列表。
    const fetched = await write('/api/config/fetch-models', {
      baseUrl,
      api: 'openai-responses',
      credentialValue: 'sk-form-key',
    });
    assert.equal(fetched.status, 200, JSON.stringify(fetched.body));
    assert.equal(fetched.body['ok'], true);
    assert.deepEqual(fetched.body['models'], ['model-x', 'model-y']);

    // 密钥错误：返回固定 HTTP 401 错误，不回显上游响应体。
    const bad = await write('/api/config/fetch-models', {
      baseUrl,
      api: 'openai-responses',
      credentialValue: 'wrong-key',
    });
    assert.equal(bad.status, 200);
    assert.equal(bad.body['ok'], false);
    assert.equal(bad.body['status'], 401);
    assert.equal(bad.body['error'], 'HTTP 401');
    assert.ok(!JSON.stringify(bad.body).includes('must not leak'));

    // 缺密钥且无已保存凭证：400 invalid_request。
    const noKey = await write('/api/config/fetch-models', { baseUrl, api: 'openai-responses' });
    assert.equal(noKey.status, 400);
    assert.equal((noKey.body['error'] as { code: string }).code, 'invalid_request');

    // 非回环 http 网关：400。
    const badGateway = await write('/api/config/fetch-models', {
      baseUrl: 'http://example.com/v1',
      api: 'openai-responses',
      credentialValue: 'sk-form-key',
    });
    assert.equal(badGateway.status, 400);
  } finally {
    await host.shutdown('test');
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await f.cleanup();
  }
});


test('配置保存后关闭空闲 runtime：下一次打开使用新 ConfigSnapshot；失效模型重绑在 runtime 存在时仍被拒绝', async () => {
  const f = await fixture();
  const host = await startWebHost({ paths: f.paths, port: 0, bootCwd: f.repo, log: () => undefined, spawnWorker: () => new SilentWorker() });
  try {
    const base = `http://127.0.0.1:${String(host.port)}`;
    const auth = { Authorization: `Bearer ${host.token}` };
    const request = async (method: string, p: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
      const response = await fetch(`${base}${p}`, {
        method,
        headers: { ...auth, 'Content-Type': 'application/json', 'X-Finch-Request': '1', 'Idempotency-Key': newKey() },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    const boot = (await (await fetch(`${base}/api/bootstrap`, { headers: auth })).json()) as {
      config: { revision: string };
      workspaces: Array<{ id: string }>;
    };
    const workspaceId = boot.workspaces[0]!.id;
    const created = (await request('POST', `/api/workspaces/${workspaceId}/sessions`, {})).body as { session: { sessionId: string } };
    const sessionId = created.session.sessionId;
    const opened = await request('POST', `/api/sessions/${sessionId}/open`, {});
    assert.equal(opened.status, 200);
    // 打开后有活跃（空闲）runtime。
    let after = (await (await fetch(`${base}/api/bootstrap`, { headers: auth })).json()) as {
      activeRuntimes: Array<{ sessionId: string; state: string }>;
      config: { revision: string };
    };
    assert.equal(after.activeRuntimes.some((item) => item.sessionId === sessionId), true);

    // 保存配置（修改限额）→ 空闲 runtime 被关闭，下一次打开以新快照重建。
    const saved = await request('PUT', '/api/config/env', {
      revision: after.config.revision,
      values: { MAX_QUERY_COUNT: '9' },
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    after = (await (await fetch(`${base}/api/bootstrap`, { headers: auth })).json()) as typeof after;
    assert.equal(after.activeRuntimes.some((item) => item.sessionId === sessionId), false, '配置变更后应关闭空闲 runtime');
    const reopened = await request('POST', `/api/sessions/${sessionId}/open`, {});
    assert.equal(reopened.status, 200);

    // 让原模型失效：直接改写 models.json 为只含 m2。
    await writeFile(
      f.paths.modelsFile,
      JSON.stringify({
        providers: {
          local: {
            baseUrl: 'https://gw.example/v1',
            api: 'openai-responses',
            apiKey: 'sk-literal-existing-key',
            models: [{ id: 'm2', name: 'm2', contextWindow: 128000, maxTokens: 8192 }],
          },
        },
      }),
      { mode: 0o600 },
    );
    // runtime 仍存在时：普通 open 返回 model_unavailable(allowRebind)，open{model} 返回 model_rebind_forbidden。
    const unavailable = await request('POST', `/api/sessions/${sessionId}/open`, {});
    assert.equal(unavailable.status, 409);
    assert.equal((unavailable.body['error'] as { code: string }).code, 'model_unavailable');
    const blocked = await request('POST', `/api/sessions/${sessionId}/open`, { model: 'local/m2' });
    assert.equal(blocked.status, 409);
    assert.equal((blocked.body['error'] as { code: string }).code, 'model_rebind_forbidden');
    // 关闭 runtime 后重绑成功。
    const boot2 = (await (await fetch(`${base}/api/bootstrap`, { headers: auth })).json()) as {
      activeRuntimes: Array<{ sessionId: string; runtimeId: string }>;
    };
    const runtime = boot2.activeRuntimes.find((item) => item.sessionId === sessionId);
    assert.ok(runtime !== undefined);
    const closed = await request('POST', `/api/sessions/${sessionId}/close`, { runtimeId: runtime!.runtimeId });
    assert.equal(closed.status, 200);
    const rebound = await request('POST', `/api/sessions/${sessionId}/open`, { model: 'local/m2' });
    assert.equal(rebound.status, 200, JSON.stringify(rebound.body));
  } finally {
    await host.shutdown('test');
    await f.cleanup();
  }
});
