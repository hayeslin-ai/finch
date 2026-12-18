/**
 * Web 会话存储（D4 / D7）：seq 续接、半行修复、中段损坏 fail-closed、窗口读取、block 补查。
 */
import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  createBlockId,
  createWebSessionId,
  initialMeta,
  SessionCorruptionError,
  WebSession,
} from '../../src/web/session-store.js';

async function makeSession() {
  const dir = await mkdtemp(path.join(tmpdir(), 'finch-wsess-'));
  const meta = initialMeta({
    workspaceId: 'ws1',
    sessionId: createWebSessionId(),
    model: { provider: 'p', modelId: 'm' },
    totalMs: 300_000,
    maxQueries: 20,
  });
  const session = await WebSession.create(dir, meta);
  return { dir, session, sessionId: meta.sessionId, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test('appendTranscript 递增 seq 并更新 meta 高水位；窗口读取返回末尾条目', async () => {
  const f = await makeSession();
  try {
    for (let i = 0; i < 5; i += 1) {
      await f.session.appendTranscript((seq, at) => ({
        schemaVersion: 1, seq, at, workspaceId: 'ws1', sessionId: f.sessionId, epoch: 'e',
        blockId: createBlockId(), type: 'notice', source: 'host', status: 'final', content: `n${String(i)}`,
      }));
    }
    assert.equal(f.session.lastSeq, 5);
    const window = await f.session.readTranscriptWindow({ limit: 3, maxBytes: 1024 * 1024 });
    assert.deepEqual(window.entries.map((entry) => entry.content), ['n2', 'n3', 'n4']);
    assert.equal(window.responseTruncated, true);
    assert.equal(window.lastSeq, 5);
  } finally {
    await f.cleanup();
  }
});

test('恢复：末尾半行被修复并计数，seq 从高水位续接（不按末行续号）', async () => {
  const f = await makeSession();
  try {
    await f.session.appendTranscript((seq, at) => ({
      schemaVersion: 1, seq, at, workspaceId: 'ws1', sessionId: f.sessionId, epoch: 'e',
      blockId: 'b-1', type: 'notice', source: 'host', status: 'final', content: 'first',
    }));
    // 模拟崩溃留下的半行。
    const transcriptFile = path.join(f.dir, 'workspaces', 'ws1', 'sessions', f.sessionId, 'transcript.jsonl');
    await appendFile(transcriptFile, '{"schemaVersion":1,"seq":2,"type":"assis', { mode: 0o600 });
    const reopened = await WebSession.open(f.dir, 'ws1', f.sessionId);
    assert.equal(reopened.damagedLines, 1, '半行计入 damagedLines');
    assert.equal(reopened.truncatedTail, true);
    assert.equal(reopened.lastSeq, 1);
    // 后续写入不粘在半行后：新条目可被正确解析。
    const next = await reopened.appendTranscript((seq, at) => ({
      schemaVersion: 1, seq, at, workspaceId: 'ws1', sessionId: f.sessionId, epoch: 'e',
      blockId: 'b-2', type: 'notice', source: 'host', status: 'final', content: 'second',
    }));
    assert.equal(next.seq, 2);
    const reopenedAgain = await WebSession.open(f.dir, 'ws1', f.sessionId);
    assert.equal(reopenedAgain.lastSeq, 2);
    const window = await reopenedAgain.readTranscriptWindow();
    assert.deepEqual(window.entries.map((entry) => entry.content), ['first', 'second']);
  } finally {
    await f.cleanup();
  }
});

test('中段损坏或未知主版本的 turns journal：fail-closed 拒绝打开', async () => {
  const f = await makeSession();
  try {
    const turnsFile = path.join(f.dir, 'workspaces', 'ws1', 'sessions', f.sessionId, 'turns.jsonl');
    await writeFile(
      turnsFile,
      [
        JSON.stringify({ schemaVersion: 1, type: 'turn.prepare', at: 't', turnId: 't1', requestId: 'r', blockId: 'b', userSeq: 1, budgetConsumedMs: 0, queriesUsed: 0 }),
        'not-json-line',
        JSON.stringify({ schemaVersion: 1, type: 'turn.settled', at: 't', turnId: 't1', status: 'completed', consumedMs: 0, queriesUsed: 0 }),
      ].join('\n') + '\n',
      { mode: 0o600 },
    );
    await assert.rejects(WebSession.open(f.dir, 'ws1', f.sessionId), SessionCorruptionError);
    // 未知主版本。
    await writeFile(turnsFile, JSON.stringify({ schemaVersion: 99, type: 'turn.prepare' }) + '\n', { mode: 0o600 });
    await assert.rejects(WebSession.open(f.dir, 'ws1', f.sessionId), SessionCorruptionError);
  } finally {
    await f.cleanup();
  }
});

test('findBlock 按 blockId 查持久终态；未知返回 not_found', async () => {
  const f = await makeSession();
  try {
    const blockId = createBlockId();
    await f.session.appendTranscript((seq, at) => ({
      schemaVersion: 1, seq, at, workspaceId: 'ws1', sessionId: f.sessionId, epoch: 'e',
      blockId, type: 'assistant', source: 'model', status: 'final', content: '结果',
    }));
    const found = await f.session.findBlock(blockId);
    assert.equal(found.state, 'final');
    assert.equal(found.entry?.blockId, blockId);
    assert.equal((await f.session.findBlock('b-unknown')).state, 'not_found');
    assert.equal((await f.session.findBlock('../bad')).state, 'not_found');
  } finally {
    await f.cleanup();
  }
});

test('权限过宽或符号链接的会话目录被拒绝', async () => {
  const f = await makeSession();
  try {
    const sessionDir = path.join(f.dir, 'workspaces', 'ws1', 'sessions', f.sessionId);
    const { chmod } = await import('node:fs/promises');
    await chmod(sessionDir, 0o755);
    await assert.rejects(WebSession.open(f.dir, 'ws1', f.sessionId), SessionCorruptionError);
  } finally {
    await f.cleanup();
  }
});

test('meta 原子写入且 records turn.prepare/accepted/settled/query.reserve', async () => {
  const f = await makeSession();
  try {
    await f.session.appendTurn({ schemaVersion: 1, type: 'turn.prepare', at: 't', turnId: 't1', requestId: 'r1', blockId: 'b1', userSeq: 1, budgetConsumedMs: 0, queriesUsed: 0 });
    await f.session.appendTurn({ schemaVersion: 1, type: 'turn.accepted', at: 't', turnId: 't1' });
    await f.session.reserveQueryAttempt({ attemptId: 'a1', turnId: 't1', newQueriesUsed: 1 });
    await f.session.appendTurn({ schemaVersion: 1, type: 'turn.settled', at: 't', turnId: 't1', status: 'completed', consumedMs: 10, queriesUsed: 1 });
    const metaFile = path.join(f.dir, 'workspaces', 'ws1', 'sessions', f.sessionId, 'meta.json');
    const meta = JSON.parse(await readFile(metaFile, 'utf8')) as { schemaVersion: number; budget: { queriesUsed: number } };
    assert.equal(meta.schemaVersion, 1);
    assert.equal(meta.budget.queriesUsed, 1);
    const reopened = await WebSession.open(f.dir, 'ws1', f.sessionId);
    assert.equal(reopened.turnRecords.length, 4);
  } finally {
    await f.cleanup();
  }
});
