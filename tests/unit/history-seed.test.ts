/**
 * 历史播种（D4 / H6）。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  buildHistorySeed,
  rewriteEvidenceIds,
  seedByteBudget,
} from '../../src/app/history-seed.js';
import { Redactor } from '../../src/security/redactor.js';
import type { TranscriptEntry } from '../../src/web/shared/protocol.js';
import type { TurnRecord } from '../../src/web/session-store.js';

function userEntry(seq: number, blockId: string, content: string): TranscriptEntry {
  return {
    schemaVersion: 1,
    seq,
    at: '2026-01-01T00:00:00Z',
    workspaceId: 'w',
    sessionId: 's',
    epoch: 'e',
    blockId,
    type: 'user',
    source: 'user',
    status: 'final',
    content,
  };
}

function assistantEntry(seq: number, blockId: string, content: string, status: 'final' | 'aborted' = 'final'): TranscriptEntry {
  return {
    schemaVersion: 1,
    seq,
    at: '2026-01-01T00:00:01Z',
    workspaceId: 'w',
    sessionId: 's',
    epoch: 'e',
    blockId,
    type: 'assistant',
    source: 'model',
    status,
    content,
    model: 'local/m',
  };
}

test('EV-数字改写为 EV-HIST-数字，不匹配既有伪造证据检查', () => {
  assert.equal(rewriteEvidenceIds('证据 EV-001 与 EV-1234'), '证据 EV-HIST-001 与 EV-HIST-1234');
  assert.ok(!/EV-\d{3,}/.test(rewriteEvidenceIds('EV-001')));
});

test('播种包含失效说明、只保留终态 assistant 与用户指令，不包含 notice', () => {
  const entries: TranscriptEntry[] = [
    userEntry(1, 'b1', '分析 @/tmp/app.log 报错'),
    assistantEntry(2, 'b2', '根因见 EV-001', 'final'),
    assistantEntry(3, 'b3', '被中止的半截', 'aborted'),
    {
      schemaVersion: 1, seq: 4, at: '2026-01-01T00:00:02Z', workspaceId: 'w', sessionId: 's', epoch: 'e',
      blockId: 'b4', type: 'notice', source: 'host', status: 'final', content: '系统提示不应进入播种',
    },
  ];
  const turns: TurnRecord[] = [
    { schemaVersion: 1, type: 'turn.prepare', at: 't', turnId: 't1', requestId: 'r1', blockId: 'b1', userSeq: 1, budgetConsumedMs: 0, queriesUsed: 0 },
    { schemaVersion: 1, type: 'turn.settled', at: 't', turnId: 't1', status: 'completed', consumedMs: 1000, queriesUsed: 2 },
  ];
  const seed = buildHistorySeed({
    entries,
    turns,
    modelLabel: 'local/m',
    modelHistory: [{ from: 'a/b', to: 'local/m', at: '2026-01-01T00:00:00Z', reason: 'unavailable' }],
    consumedMs: 5000,
    queriesUsed: 2,
  });
  assert.match(seed.text, /<history-seed>/);
  assert.match(seed.text, /附件授权、远程授权、连接与已收集证据全部失效/);
  assert.match(seed.text, /EV-HIST-001/);
  assert.ok(!seed.text.includes('EV-001 '), '原始 EV 编号必须改写');
  assert.ok(seed.text.includes('分析 @/tmp/app.log 报错'), '用户指令保留');
  assert.ok(!seed.text.includes('被中止的半截'), 'aborted assistant 不作为有效答复');
  assert.ok(!seed.text.includes('系统提示不应进入播种'));
  assert.ok(seed.text.includes('模型变更'));
  assert.match(seed.text, /已消耗探索时间：5 秒；会话累计查询数：2/);
});

test('未完成 turn 标记 [未完成]，不伪造已获答复', () => {
  const entries = [userEntry(1, 'b1', '未获答复的问题')];
  const turns: TurnRecord[] = [
    { schemaVersion: 1, type: 'turn.prepare', at: 't', turnId: 't1', requestId: 'r1', blockId: 'b1', userSeq: 1, budgetConsumedMs: 0, queriesUsed: 0 },
  ];
  const seed = buildHistorySeed({ entries, turns, modelLabel: null, modelHistory: [], consumedMs: 0, queriesUsed: 0 });
  assert.deepEqual([...seed.incompleteTurnIds], ['t1']);
  assert.match(seed.text, /未完成 turn/);
  assert.match(seed.text, /\[用户\] \[未完成\] 未获答复的问题/);
});

test('上下文预算上限：超出部分省略并如实计数', () => {
  const entries: TranscriptEntry[] = [];
  for (let i = 1; i <= 40; i += 1) {
    entries.push(userEntry(i, `b${String(i)}`, `消息 ${String(i)} ${'x'.repeat(200)}`));
  }
  const seed = buildHistorySeed({
    entries,
    turns: [],
    modelLabel: null,
    modelHistory: [],
    consumedMs: 0,
    queriesUsed: 0,
    maxBytes: 1024,
  });
  assert.ok(seed.omittedEntries > 0);
  assert.match(seed.text, /已省略/);
  assert.ok(Buffer.byteLength(seed.text, 'utf8') < 3000, '播种总长受上限约束');
});

test('seedByteBudget 取 contextWindow×25% 与上限的较小值', () => {
  assert.equal(seedByteBudget(1000), 250);
  assert.equal(seedByteBudget(100_000_000), 128 * 1024);
  assert.equal(seedByteBudget(undefined, 512), 512);
});

test('Redactor.reserve 保证新占位符编号不与历史撞号，超上限拒绝', () => {
  const redactor = new Redactor();
  assert.deepEqual(redactor.reserve('API_KEY', 3), { ok: true });
  const placeholder = redactor.redact('sk-ABCDEFGHIJKLMNOP');
  assert.equal(placeholder, '<API_KEY_4>');
  assert.equal(redactor.reserve('API_KEY', 100_001).ok, false);
});
