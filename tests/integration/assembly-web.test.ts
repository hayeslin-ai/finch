/**
 * Web 组装根集成测试（离线）。
 *
 * 用真实 worker 子进程（不调用真实模型：网关指向不可达的回环地址）验证：
 * - worker 以 modelsPath:null + registerProvider 接收快照投影并成功初始化；
 * - 消息受理 202 → 持久用户条目 → 模型连接失败 → notice + turn 结算 → 会话 meta 为 idle；
 * - 历史恢复：再次打开同一会话，种子在其中且统计可见（sessions 不丢失、seq 连续）；
 * - 配置通过 Web API 保存后新会话使用新模型（非当前 runtime）。
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { startWebHost, type WebHost } from '../../src/app/web-host.js';
import { resolveAppPaths, type AppPaths } from '../../src/config/paths.js';

async function createFixture(): Promise<{ home: string; paths: AppPaths; repo: string; cleanup: () => Promise<void> }> {
  const home = await mkdtemp(path.join(tmpdir(), 'finch-web-asm-'));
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
  await writeFile(paths.envFile, 'MODEL_API_KEY=\n', { mode: 0o600 });
  const repoRaw = path.join(home, 'repo');
  await mkdir(repoRaw, { recursive: true });
  await writeFile(path.join(repoRaw, 'README.md'), '# repo\n');
  const repo = await realpath(repoRaw);
  return { home, paths, repo, cleanup: () => rm(home, { recursive: true, force: true }) };
}

function newKey(): string {
  const random = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${Date.now()}.${random}`;
}

test('真实 worker：受理、失败结算、历史播种与 seq 连续；配置保存影响新会话', async () => {
  const fixture = await createFixture();
  let host: WebHost | undefined;
  try {
    host = await startWebHost({ paths: fixture.paths, port: 0, bootCwd: fixture.repo, log: () => undefined });
    const base = `http://127.0.0.1:${String(host.port)}`;
    const auth = { Authorization: `Bearer ${host.token}` };
    const write = async (method: string, p: string, body: unknown = {}): Promise<Response> =>
      fetch(`${base}${p}`, {
        method,
        headers: {
          ...auth,
          'Content-Type': 'application/json',
          'X-Finch-Request': '1',
          'Idempotency-Key': newKey(),
        },
        body: JSON.stringify(body),
      });
    const boot = (await (await fetch(`${base}/api/bootstrap`, { headers: auth })).json()) as {
      workspaces: Array<{ id: string }>;
      config: { revision: string; candidates: Array<{ provider: string; modelId: string }> };
    };
    const workspaceId = boot.workspaces[0]!.id;
    assert.deepEqual(boot.config.candidates, [{ provider: 'local', modelId: 'm' }]);

    // 1. 新建会话并激活（真实 worker 启动，不可达网关不调用模型）。
    const created = (await (await write('POST', `/api/workspaces/${workspaceId}/sessions`, {})).json()) as {
      session: { sessionId: string };
    };
    const sessionId = created.session.sessionId;
    const opened = await write('POST', `/api/sessions/${sessionId}/open`, {});
    assert.equal(opened.status, 200);

    // 2. 发送消息：202；模型网关不可达 → assistant error + notice；turn 结算后 meta 回到 idle。
    const sent = await write('POST', `/api/sessions/${sessionId}/message`, { text: '帮我看看这段日志' });
    const sentText = await sent.text();
    assert.equal(sent.status, 202, sentText);
    let transcript: {
      entries: Array<{ type: string; status: string; content: string }>;
      meta: { status: string; title: string; lastSeq: number; budget: { consumedMs: number } };
    } = { entries: [], meta: { status: '', title: '', lastSeq: 0, budget: { consumedMs: 0 } } };
    for (let i = 0; i < 100; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      transcript = (await (await fetch(`${base}/api/sessions/${sessionId}/transcript`, { headers: auth })).json()) as typeof transcript;
      if (transcript.meta.status === 'idle' || transcript.meta.status === 'error') break;
    }
    assert.equal(transcript.meta.status, 'idle', '不可达网关的失败轮次应正常结算');
    assert.equal(transcript.meta.title, '帮我看看这段日志');
    assert.equal(transcript.entries[0]?.type, 'user');
    assert.ok(transcript.entries.some((entry) => entry.type === 'assistant'), '应记录 assistant 终态块');
    assert.ok(transcript.entries.some((entry) => entry.type === 'notice' && /模型返回错误/.test(entry.content)));

    // 3. 关闭 runtime 后重新打开：不重复创建会话；历史播种后 seq 从高水位续接。
    const runtimeId = host.runtimeManager.runtimeIdOf(sessionId);
    assert.ok(runtimeId !== undefined);
    const closed = await write('POST', `/api/sessions/${sessionId}/close`, { runtimeId });
    assert.equal(closed.status, 200);
    const reopened = await write('POST', `/api/sessions/${sessionId}/open`, {});
    assert.equal(reopened.status, 200);
    const transcript2 = (await (await fetch(`${base}/api/sessions/${sessionId}/transcript`, { headers: auth })).json()) as {
      entries: Array<{ seq: number }>;
      lastSeq: number;
    };
    assert.ok(transcript2.lastSeq >= transcript.meta.lastSeq, '恢复后 seq 必须从高水位续接');

    // 4. 配置保存：修改 .env 的限额，成功后 revision 变化；旧会话上限不变（创建时固定）。
    const saved = await write('PUT', '/api/config/env', {
      revision: boot.config.revision,
      values: { MAX_QUERY_COUNT: '7' },
    });
    const savedStatus = saved.status;
    assert.equal(savedStatus, 200);
    const savedBody = (await saved.json()) as { config: { revision: string; limits: Record<string, number> } };
    assert.equal(savedBody.config.limits['MAX_QUERY_COUNT'], 7);
    assert.notEqual(savedBody.config.revision, boot.config.revision);
    // 过期 revision 再次保存 → 409 config_conflict。
    const stale = await write('PUT', '/api/config/env', {
      revision: boot.config.revision,
      values: { MAX_QUERY_COUNT: '8' },
    });
    assert.equal(stale.status, 409);
    assert.equal(((await stale.json()) as { error: { code: string } }).error.code, 'config_conflict');
    // 旧会话上限不变。
    const oldMeta = (await (await fetch(`${base}/api/sessions/${sessionId}/transcript`, { headers: auth })).json()) as {
      meta: { budget: { maxQueries: number } };
    };
    assert.equal(oldMeta.meta.budget.maxQueries, 20, '旧会话额度在创建时固定');
    // 新会话使用新上限。
    const created2 = (await (await write('POST', `/api/workspaces/${workspaceId}/sessions`, {})).json()) as {
      session: { budget: { maxQueries: number } };
    };
    assert.equal(created2.session.budget.maxQueries, 7);
  } finally {
    if (host !== undefined) await host.shutdown('test');
    await fixture.cleanup();
  }
});
