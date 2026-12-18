/**
 * 会话累计查询配额（D4.1 / H14）。
 *
 * 关键不变量：
 * - begin/换 grant 不重置会话累计次数；
 * - 每次尝试前先持久预留，失败不退款；
 * - 持久端口失败/抛错时拒绝本次尝试；
 * - 恢复取高水位。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { QueryQuota, type QueryAttemptReservation } from '../../src/core/query-quota.js';

test('达到上限后拒绝且不调用持久端口', async () => {
  let calls = 0;
  const quota = new QueryQuota({
    maxQueries: 2,
    port: {
      async reserve(): Promise<{ ok: true; queriesUsed: number }> {
        calls += 1;
        return { ok: true, queriesUsed: quota.usedCount };
      },
    },
  });
  const first = await quota.reserve({ turnId: 't1', runtimeId: 'r1', grantGeneration: 1 });
  const second = await quota.reserve({ turnId: 't1', runtimeId: 'r1', grantGeneration: 1 });
  const third = await quota.reserve({ turnId: 't1', runtimeId: 'r1', grantGeneration: 1 });
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(third.ok, false);
  assert.equal(calls, 2, '超过上限后不得再调用持久端口');
  assert.equal(quota.usedCount, 2);
});

test('持久预留失败不放行本次尝试且不退款', async () => {
  const quota = new QueryQuota({
    maxQueries: 5,
    port: {
      async reserve(): Promise<{ ok: false; message: string }> {
        return { ok: false, message: 'disk full' };
      },
    },
  });
  const result = await quota.reserve({ turnId: 't1', runtimeId: 'r1', grantGeneration: 1 });
  assert.equal(result.ok, false);
  assert.match(result.message ?? '', /disk full/);
  assert.equal(quota.usedCount, 1, '已尝试预留的次数不退款');
});

test('持久预留抛错转为不放行结果', async () => {
  const quota = new QueryQuota({
    maxQueries: 5,
    port: {
      async reserve(): Promise<never> {
        throw new Error('io');
      },
    },
  });
  const result = await quota.reserve({ turnId: 't1', runtimeId: 'r1', grantGeneration: 1 });
  assert.equal(result.ok, false);
});

test('每次预留携带唯一 attemptId；恢复高水位只升不降', async () => {
  const seen: QueryAttemptReservation[] = [];
  const quota = new QueryQuota({
    maxQueries: 10,
    initialUsed: 2,
    port: {
      async reserve(attempt) {
        seen.push(attempt);
        return { ok: true, queriesUsed: quota.usedCount };
      },
    },
  });
  await quota.reserve({ turnId: 't1', runtimeId: 'r1', grantGeneration: 1 });
  await quota.reserve({ turnId: 't1', runtimeId: 'r1', grantGeneration: 2 });
  assert.equal(seen.length, 2);
  assert.notEqual(seen[0]!.attemptId, seen[1]!.attemptId, '重试必须使用新 attemptId');
  quota.restore(8);
  assert.equal(quota.usedCount, 8);
  quota.restore(1);
  assert.equal(quota.usedCount, 8, '恢复不允许退款');
});

test('非法构造参数被拒绝', () => {
  assert.throws(() => new QueryQuota({ maxQueries: 0 }));
  assert.throws(() => new QueryQuota({ maxQueries: 3, initialUsed: -1 }));
});
