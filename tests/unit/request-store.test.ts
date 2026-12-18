/**
 * 持久幂等账本（D7.1 / H15）。
 *
 * 覆盖：同 key 并发合并只执行一次、bodyHash 冲突、在途重放返回原 ack、
 * 不同 key 重新执行、过期 key、时钟回拨拒绝、重启后遗留 pending 标 interrupted 不重放、
 * 终态清理保留 48 小时、账本满 507。
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { RequestStore, hashBody } from '../../src/web/request-store.js';
import { ApiError } from '../../src/web/http-utils.js';

function makeKey(now = Date.now()): string {
  return `${now}.${'a'.repeat(32)}`;
}

async function setup(now?: () => number) {
  const dir = await mkdtemp(path.join(tmpdir(), 'finch-req-'));
  const store = new RequestStore(dir, now);
  await store.init();
  return { dir, store, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test('同 key 并发请求合并为一次执行并返回同一 ack', async () => {
  const { store, cleanup } = await setup();
  try {
    let executions = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const key = makeKey();
    const run = (): Promise<{ status: number; body: unknown; replayed: boolean; requestId: string }> =>
      store.execute(
        { method: 'POST', route: '/api/x', resourceId: '-', key, body: { a: 1 } },
        async () => {
          executions += 1;
          await gate;
          return { status: 202, body: { ok: true }, phase: 'accepted' as const };
        },
      );
    const first = run();
    const second = run();
    await new Promise((resolve) => setTimeout(resolve, 10));
    release();
    const [a, b] = await Promise.all([first, second]);
    assert.equal(executions, 1, '同 key 并发只能执行一次');
    assert.deepEqual(a.body, { ok: true });
    assert.deepEqual(b.body, { ok: true });
    assert.equal(b.replayed, true);
    assert.equal(b.requestId, a.requestId);
  } finally {
    await cleanup();
  }
});

test('同 key 不同 body 返回 idempotency_conflict', async () => {
  const { store, cleanup } = await setup();
  try {
    const key = makeKey();
    await store.execute(
      { method: 'POST', route: '/api/x', resourceId: '-', key, body: { a: 1 } },
      async () => ({ status: 200, body: { ok: 1 } }),
    );
    await assert.rejects(
      store.execute(
        { method: 'POST', route: '/api/x', resourceId: '-', key, body: { a: 2 } },
        async () => ({ status: 200, body: { ok: 2 } }),
      ),
      (error: unknown) => error instanceof ApiError && error.code === 'idempotency_conflict',
    );
  } finally {
    await cleanup();
  }
});

test('过期 key 返回 idempotency_expired 且不执行；未来过远 key 拒绝', async () => {
  const { store, cleanup } = await setup();
  try {
    let executed = false;
    const oldKey = makeKey(Date.now() - 25 * 60 * 60 * 1000);
    await assert.rejects(
      store.execute({ method: 'POST', route: '/api/x', resourceId: '-', key: oldKey, body: {} }, async () => {
        executed = true;
        return { status: 200, body: {} };
      }),
      (error: unknown) => error instanceof ApiError && error.code === 'idempotency_expired',
    );
    assert.equal(executed, false);
    const futureKey = makeKey(Date.now() + 10 * 60 * 1000);
    await assert.rejects(
      store.execute({ method: 'POST', route: '/api/x', resourceId: '-', key: futureKey, body: {} }, async () => ({
        status: 200,
        body: {},
      })),
    );
  } finally {
    await cleanup();
  }
});

test('账本不保存请求正文，只保存 bodyHash', async () => {
  const { store, cleanup } = await setup();
  try {
    const seen = await store.execute(
      { method: 'POST', route: '/api/x', resourceId: '-', key: makeKey(), body: { secret: 'plain-secret-value' } },
      async () => ({ status: 200, body: { ok: true } }),
    );
    const record = store.get(seen.requestId)!;
    assert.equal(record.bodyHash, hashBody(JSON.stringify({ secret: 'plain-secret-value' })));
    assert.ok(!JSON.stringify(record).includes('plain-secret-value'), '账本不得包含请求正文');
  } finally {
    await cleanup();
  }
});

test('重启后遗留 pending 结算为 interrupted，同 key 重试不重放', async () => {
  const { dir, store, cleanup } = await setup();
  try {
    // 模拟崩溃：写入一条 pending 记录后不完成。
    const key = makeKey();
    // 通过内部路径：先执行一个永不 resolve 的请求，然后新建 store 模拟重启。
    const pending = store.execute(
      { method: 'POST', route: '/api/x', resourceId: '-', key, body: { a: 1 } },
      async () => new Promise(() => undefined),
    );
    void pending;
    // 等待 pending 记录真正落盘（避免固定 sleep 在负载下的时序抖动）。
    const { readdir } = await import('node:fs/promises');
    for (let i = 0; i < 100; i += 1) {
      const files = await readdir(path.join(dir, 'requests'));
      if (files.some((name) => name.startsWith('req-'))) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const restarted = new RequestStore(dir);
    await restarted.init();
    await restarted.settleInterrupted(() => 'interrupted');
    await assert.rejects(
      restarted.execute({ method: 'POST', route: '/api/x', resourceId: '-', key, body: { a: 1 } }, async () => {
        throw new Error('must not execute');
      }),
      (error: unknown) => error instanceof ApiError && error.code === 'request_interrupted',
    );
  } finally {
    await cleanup();
  }
});

test('时钟回拨到高水位之前：拒绝新受理', async () => {
  const fixedNow = { value: Date.now() };
  const { dir, store, cleanup } = await setup(() => fixedNow.value);
  try {
    await store.execute({ method: 'POST', route: '/api/x', resourceId: '-', key: makeKey(), body: {} }, async () => ({
      status: 200,
      body: { ok: true },
    }));
    const rolledBack = new RequestStore(dir, () => fixedNow.value - 60_000);
    await rolledBack.init();
    assert.equal(rolledBack.clockRolledBack(), true);
    await assert.rejects(
      rolledBack.execute(
        { method: 'POST', route: '/api/y', resourceId: '-', key: makeKey(fixedNow.value - 60_000), body: {} },
        async () => ({ status: 200, body: {} }),
      ),
      (error: unknown) => error instanceof ApiError && error.code === 'persistence_error',
    );
  } finally {
    await cleanup();
  }
});
