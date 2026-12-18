/**
 * 旧知识 scope 一对一兼容映射（D2 / H18）。
 *
 * 覆盖：候选扫描、绑定冲突、解除、回滚信息、不移动历史文件、知识命令跨作用域检索。
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  bindLegacyScope,
  listLegacyScopes,
  previousBinding,
  readScopeMap,
  ScopeMapError,
  unbindLegacyScope,
} from '../../src/knowledge/scope-map.js';
import { listEntries, searchAndRender, invalidateEntry, type KnowledgeIo } from '../../src/cli/knowledge-commands.js';
import { saveRevision } from '../../src/knowledge/store.js';
import { workspaceScopeId } from '../../src/core/service-id.js';

function workIo(): KnowledgeIo {
  return { out: () => undefined, text: async () => '', approve: async () => true };
}

test('旧 basename scope 被列出为候选；未绑定时不可读', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'finch-scope-'));
  try {
    await saveRevision(dataDir, {
      meta: {
        entryId: 'order-npe',
        scopeId: 'order-service',
        status: 'confirmed',
        title: '订单空指针',
        errorSignature: 'NullPointerException OrderService',
        rootCauseConfirmed: true,
        fixVerified: false,
        applicableVersion: '1.0',
        createdAt: new Date().toISOString(),
      },
      body: 'body text',
    });
    const candidates = await listLegacyScopes(dataDir);
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0]?.legacyScopeId, 'order-service');
    assert.equal(candidates[0]?.entryCount, 1);
    assert.equal(candidates[0]?.bound, undefined);

    const wsId = 'aaaaaaaaaaaaaaaa';
    // 未绑定时当前工作区读不到旧知识（不自动回退）。
    const unbound = await listEntries({ dataDir, scopeId: workspaceScopeId('/repo/order-service') });
    assert.equal(unbound.length, 0);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('绑定后当前工作区可 list/search；修订保留原 scope 与 revision 链', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'finch-scope-'));
  try {
    const oldFile = path.join(dataDir, 'knowledge', 'order-service', 'order-npe', 'r001.md');
    await saveRevision(dataDir, {
      meta: {
        entryId: 'order-npe',
        scopeId: 'order-service',
        status: 'confirmed',
        title: '订单空指针',
        errorSignature: 'NullPointerException OrderService',
        rootCauseConfirmed: true,
        fixVerified: false,
        applicableVersion: '1.0',
        createdAt: new Date().toISOString(),
      },
      body: 'body text',
    });
    const beforeText = await readFile(oldFile, 'utf8');
    const wsHash = 'bbbbbbbbbbbbbbbb';
    const wsScope = workspaceScopeId('/repo/order-service');
    await bindLegacyScope(dataDir, {
      legacyScopeId: 'order-service',
      workspaceHash: wsHash,
      workspaceScopeId: wsScope,
      expectedRevision: 0,
    });
    const context = { dataDir, scopeId: wsScope, legacyScopes: ['order-service'] };
    const listed = await listEntries(context);
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.entryId, 'order-npe');
    const rendered = await searchAndRender(context, ['NullPointerException']);
    assert.match(rendered, /订单空指针/);

    // 失效旧条目：保留原 storageScopeId（order-service）与 revision 链（r002）。
    const result = await invalidateEntry(context, 'order-npe', workIo());
    assert.equal(result.ok, true, result.message);
    const rev2 = path.join(dataDir, 'knowledge', 'order-service', 'order-npe', 'r002.md');
    const text = await readFile(rev2, 'utf8');
    assert.match(text, /"scopeId": "order-service"/);
    assert.match(text, /"revision": 2/);
    assert.equal(await readFile(oldFile, 'utf8'), beforeText, '旧版本文件不得被重写');
    // 未绑定任何映射到新 scope 目录。
    await assert.rejects(readFile(path.join(dataDir, 'knowledge', wsScope, 'order-npe', 'r001.md'), 'utf8'));
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('一对一冲突：已绑定其他工作区或 revision 不一致均 409', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'finch-scope-'));
  try {
    await bindLegacyScope(dataDir, {
      legacyScopeId: 'svc',
      workspaceHash: 'aaaaaaaaaaaaaaaa',
      workspaceScopeId: 'ws-aaaaaaaaaaaaaaaa',
      expectedRevision: 0,
    });
    await assert.rejects(
      bindLegacyScope(dataDir, {
        legacyScopeId: 'svc',
        workspaceHash: 'bbbbbbbbbbbbbbbb',
        workspaceScopeId: 'ws-bbbbbbbbbbbbbbbb',
        expectedRevision: 1,
      }),
      (error: unknown) => error instanceof ScopeMapError && error.code === 'knowledge_scope_conflict',
    );
    await assert.rejects(
      bindLegacyScope(dataDir, {
        legacyScopeId: 'svc',
        workspaceHash: 'aaaaaaaaaaaaaaaa',
        workspaceScopeId: 'ws-aaaaaaaaaaaaaaaa',
        expectedRevision: 0,
      }),
      (error: unknown) => error instanceof ScopeMapError && error.code === 'knowledge_scope_conflict',
    );
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('解除只撤销别名；保留上一映射供回滚重新提交', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'finch-scope-'));
  try {
    const binding = await bindLegacyScope(dataDir, {
      legacyScopeId: 'svc',
      workspaceHash: 'aaaaaaaaaaaaaaaa',
      workspaceScopeId: 'ws-aaaaaaaaaaaaaaaa',
      expectedRevision: 0,
    });
    const unbinding = await unbindLegacyScope(dataDir, 'svc', binding.revision);
    assert.equal(unbinding.revision, 2);
    const map = await readScopeMap(dataDir);
    assert.equal(map.bindings['svc'], undefined, '解除后当前无有效别名');
    const previous = previousBinding(map, 'svc');
    assert.equal(previous?.workspaceHash, 'aaaaaaaaaaaaaaaa', '上一映射可供以新 revision 重新提交');
    // 解除后当前工作区读不到旧知识（每次执行重新验证绑定）。
    const listed = await listEntries({ dataDir, scopeId: 'ws-aaaaaaaaaaaaaaaa', legacyScopes: [] });
    assert.equal(listed.length, 0);
    // 重新提交生成新 revision。
    const rebind = await bindLegacyScope(dataDir, {
      legacyScopeId: 'svc',
      workspaceHash: 'aaaaaaaaaaaaaaaa',
      workspaceScopeId: 'ws-aaaaaaaaaaaaaaaa',
      expectedRevision: 0,
    });
    assert.equal(rebind.revision, 1, '解除后重新绑定为新修订');
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('映射文件 0600 且不移动、复制或删除历史知识文件', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'finch-scope-'));
  try {
    const dir = path.join(dataDir, 'knowledge', 'svc');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'marker.txt'), 'x');
    await bindLegacyScope(dataDir, {
      legacyScopeId: 'svc',
      workspaceHash: 'aaaaaaaaaaaaaaaa',
      workspaceScopeId: 'ws-aaaaaaaaaaaaaaaa',
      expectedRevision: 0,
    });
    const { stat } = await import('node:fs/promises');
    const info = await stat(path.join(dataDir, 'knowledge-scopes.json'));
    assert.equal(info.mode & 0o777, 0o600);
    assert.equal(await readFile(path.join(dir, 'marker.txt'), 'utf8'), 'x');
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});
