/**
 * 模型目录拉取与源码脱敏（Web 配置界面）。
 *
 * 用本机回环 HTTP 测试服务器模拟上游 `/models`，不访问外网、不使用真实凭证。
 */
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { resolveAppPaths } from '../../src/config/paths.js';
import { redactModelsSource, resolveProviderApiKey } from '../../src/config/config-service.js';
import {
  extractModelIds,
  fetchProviderModels,
  resolveFetchApiKey,
} from '../../src/config/model-catalog.js';
import { readConfigSnapshot } from '../../src/config/transaction.js';

const servers: Server[] = [];
after(async () => {
  for (const server of servers) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function startUpstream(handler: (path: string, headers: Record<string, string | string[] | undefined>) => { status: number; body: unknown }) {
  const server = createServer((req, res) => {
    const result = handler(req.url ?? '/', req.headers);
    const payload = typeof result.body === 'string' ? result.body : JSON.stringify(result.body);
    res.writeHead(result.status, { 'Content-Type': 'application/json' });
    res.end(payload);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return `http://127.0.0.1:${String(port)}/v1`;
}

test('extractModelIds 兼容三种常见响应形态', () => {
  assert.deepEqual(extractModelIds({ data: [{ id: 'b' }, { id: 'a' }] }), ['a', 'b']);
  assert.deepEqual(extractModelIds({ models: [{ id: 'm1' }] }), ['m1']);
  assert.deepEqual(extractModelIds(['x', 'y', 'x']), ['x', 'y']);
  assert.deepEqual(extractModelIds({ unexpected: true }), []);
});

test('fetchProviderModels：OpenAI 兼容接口用 Bearer 拉取并解析模型列表', async () => {
  let seenAuth = '';
  let seenPath = '';
  const baseUrl = await startUpstream((reqPath, headers) => {
    seenPath = reqPath;
    seenAuth = String(headers['authorization'] ?? '');
    return { status: 200, body: { data: [{ id: 'model-b' }, { id: 'model-a' }] } };
  });
  const result = await fetchProviderModels({ baseUrl, api: 'openai-responses' }, 'sk-test-key-123456');
  assert.equal(result.ok, true);
  assert.deepEqual(result.models, ['model-a', 'model-b']);
  assert.equal(seenPath, '/v1/models');
  assert.equal(seenAuth, 'Bearer sk-test-key-123456');
});

test('fetchProviderModels：anthropic 协议用 x-api-key；非 2xx 返回固定错误不回显响应体', async () => {
  let seenKey = '';
  const okBase = await startUpstream((_p, headers) => {
    seenKey = String(headers['x-api-key'] ?? '');
    return { status: 200, body: { data: [{ id: 'claude-x' }] } };
  });
  const anthropic = await fetchProviderModels({ baseUrl: okBase, api: 'anthropic-messages' }, 'sk-ant-key');
  assert.equal(anthropic.ok, true);
  assert.equal(seenKey, 'sk-ant-key');
  assert.deepEqual(anthropic.models, ['claude-x']);

  const failBase = await startUpstream(() => ({ status: 401, body: { error: 'secret body text' } }));
  const failed = await fetchProviderModels({ baseUrl: failBase, api: 'openai-responses' }, 'bad');
  assert.equal(failed.ok, false);
  assert.equal(failed.status, 401);
  assert.equal(failed.error, 'HTTP 401');
  assert.ok(!JSON.stringify(failed).includes('secret body text'));
});

test('fetchProviderModels：非回环 http 网关被拒绝，不发起请求', async () => {
  const result = await fetchProviderModels({ baseUrl: 'http://example.com/v1', api: 'openai-responses' }, 'key');
  assert.equal(result.ok, false);
  assert.equal(result.error, 'gateway_not_allowed');
});

test('redactModelsSource 隐藏字面量 apiKey 与敏感 header，保留 $VAR 引用', () => {
  const source = JSON.stringify({
    providers: {
      p: {
        baseUrl: 'https://gw.example/v1',
        api: 'openai-responses',
        apiKey: 'sk-literal-secret',
        headers: { Authorization: 'Bearer secret-header', 'X-Custom': 'visible' },
        models: [{ id: 'm' }],
      },
      q: { baseUrl: 'https://gw.example/v1', api: 'openai-responses', apiKey: '$MODEL_API_KEY', models: [] },
    },
  });
  const result = redactModelsSource(source);
  assert.equal(result.redacted, true);
  assert.ok(!result.text.includes('sk-literal-secret'));
  assert.ok(!result.text.includes('secret-header'));
  assert.ok(result.text.includes('$MODEL_API_KEY'));
  assert.ok(result.text.includes('visible'));
  // 解析失败时不返回原文本。
  const broken = redactModelsSource('{ "apiKey": "sk-leak"');
  assert.ok(!broken.text.includes('sk-leak'));
});

test('resolveFetchApiKey 优先表单新密钥，其次已保存 provider / .env 变量', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'finch-cat-'));
  try {
    const paths = resolveAppPaths(home);
    await mkdir(paths.configDir, { recursive: true, mode: 0o700 });
    await writeFile(
      paths.modelsFile,
      JSON.stringify({
        providers: {
          literal: { baseUrl: 'https://g/v1', api: 'openai-responses', apiKey: 'sk-saved-literal', models: [{ id: 'm' }] },
          ref: { baseUrl: 'https://g/v1', api: 'openai-responses', apiKey: '$MODEL_API_KEY', models: [{ id: 'm' }] },
        },
      }),
      { mode: 0o600 },
    );
    await writeFile(paths.envFile, 'MODEL_API_KEY=sk-from-env\n', { mode: 0o600 });
    const snapshot = await readConfigSnapshot(paths);
    assert.equal(resolveFetchApiKey(snapshot, { baseUrl: 'https://g/v1', api: 'x', credentialValue: 'sk-form' }), 'sk-form');
    assert.equal(resolveFetchApiKey(snapshot, { baseUrl: 'https://g/v1', api: 'x', providerId: 'literal' }), 'sk-saved-literal');
    assert.equal(resolveFetchApiKey(snapshot, { baseUrl: 'https://g/v1', api: 'x', providerId: 'ref' }), 'sk-from-env');
    assert.equal(resolveFetchApiKey(snapshot, { baseUrl: 'https://g/v1', api: 'x', credentialVar: 'MODEL_API_KEY' }), 'sk-from-env');
    assert.equal(resolveFetchApiKey(snapshot, { baseUrl: 'https://g/v1', api: 'x' }), undefined);
    assert.equal(resolveProviderApiKey(snapshot, 'literal'), 'sk-saved-literal');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
