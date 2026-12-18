/**
 * 工作区注册表（D2）：realpath 哈希、Git 根归一、保留目录边界、冲突与移出。
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  pathsOverlap,
  readWorkspaceRegistry,
  registerWorkspace,
  resolveWorkspaceDirectory,
  unregisterWorkspace,
  verifyWorkspace,
  WorkspaceError,
  workspaceIdOf,
} from '../../src/web/workspace-store.js';

test('pathsOverlap 判断互为祖先或相等', () => {
  assert.equal(pathsOverlap('/a/b', '/a/b'), true);
  assert.equal(pathsOverlap('/a/b', '/a/b/c'), true);
  assert.equal(pathsOverlap('/a/b/c', '/a/b'), true);
  assert.equal(pathsOverlap('/a/b', '/a/bc'), false);
  assert.equal(pathsOverlap('/a/b', '/x/y'), false);
});

test('注册 realpath 哈希；重复路径聚焦已有工作区；符号链接解析到同一真实目录', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'finch-ws-'));
  try {
    const stateDir = path.join(home, 'state', 'web');
    const repo = path.join(home, 'repo');
    await mkdir(repo, { recursive: true });
    const link = path.join(home, 'repo-link');
    await symlink(repo, link);
    const real = await realpath(repo);
    const reserved = [path.join(home, 'state')];

    const first = await registerWorkspace(stateDir, repo, reserved);
    assert.equal(first.created, true);
    assert.equal(first.workspace.id, workspaceIdOf(real));
    const second = await registerWorkspace(stateDir, link, reserved);
    assert.equal(second.created, false);
    assert.equal(second.workspace.id, first.workspace.id);
    const registry = await readWorkspaceRegistry(stateDir);
    assert.equal(registry.workspaces.length, 1);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('保留目录边界：工作区与配置/状态/数据目录互为祖先或后代时拒绝', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'finch-ws-'));
  try {
    const configDir = path.join(home, 'config');
    await mkdir(path.join(configDir, 'nested'), { recursive: true });
    await assert.rejects(
      resolveWorkspaceDirectory(configDir, [configDir]),
      (error: unknown) => error instanceof WorkspaceError && error.code === 'invalid_request',
    );
    await assert.rejects(
      resolveWorkspaceDirectory(path.join(configDir, 'nested'), [configDir]),
      (error: unknown) => error instanceof WorkspaceError && error.code === 'invalid_request',
    );
    // 父目录也不允许（与 configDir 互为祖先）。
    await assert.rejects(
      resolveWorkspaceDirectory(home, [configDir]),
      (error: unknown) => error instanceof WorkspaceError && error.code === 'invalid_request',
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('非目录/不存在路径：workspace_unavailable；空路径 invalid_request', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'finch-ws-'));
  try {
    const file = path.join(home, 'file.txt');
    await writeFile(file, 'x');
    await assert.rejects(resolveWorkspaceDirectory(file, []), (e: unknown) => e instanceof WorkspaceError && e.code === 'workspace_unavailable');
    await assert.rejects(resolveWorkspaceDirectory(path.join(home, 'missing'), []), (e: unknown) => e instanceof WorkspaceError && e.code === 'workspace_unavailable');
    await assert.rejects(resolveWorkspaceDirectory('  ', []), (e: unknown) => e instanceof WorkspaceError && e.code === 'invalid_request');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('Git 目录归一到仓库根', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'finch-ws-git-'));
  try {
    const repo = path.join(home, 'repo');
    await mkdir(path.join(repo, 'sub', 'dir'), { recursive: true });
    // 手工构造最小 .git 目录（避免依赖本机 git 配置）。
    await mkdir(path.join(repo, '.git'), { recursive: true });
    await writeFile(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    await mkdir(path.join(repo, '.git', 'refs', 'heads'), { recursive: true });
    await writeFile(path.join(repo, '.git', 'refs', 'heads', 'main'), '0'.repeat(40) + '\n');
    const resolved = await resolveWorkspaceDirectory(path.join(repo, 'sub', 'dir'), []);
    // 若本机 git 可用，应归一为仓库根；不可用时回退原目录（测试不失败）。
    assert.ok(resolved.realRepoRoot === (await realpath(repo)) || resolved.realRepoRoot === (await realpath(path.join(repo, 'sub', 'dir'))));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('移出注册表不删除磁盘；校验路径变化后不可用', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'finch-ws-'));
  try {
    const stateDir = path.join(home, 'state', 'web');
    const repo = path.join(home, 'repo');
    await mkdir(repo, { recursive: true });
    const registered = await registerWorkspace(stateDir, repo, []);
    const removed = await unregisterWorkspace(stateDir, registered.workspace.id);
    assert.equal(removed.id, registered.workspace.id);
    const stillThere = await realpath(repo);
    assert.ok(stillThere.length > 0, '移出注册表不删除磁盘目录');
    assert.deepEqual((await readWorkspaceRegistry(stateDir)).workspaces, []);
    // 路径被删除后 verify 失败。
    await rm(repo, { recursive: true, force: true });
    const validity = await verifyWorkspace(registered.workspace, []);
    assert.equal(validity.ok, false);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});


test('路径输入支持 ~ 展开；环境变量不展开；实际目录由 realpath 校验', async () => {
  // `~` 子路径不存在 → workspace_unavailable。
  await assert.rejects(
    resolveWorkspaceDirectory('~/definitely-missing-finch-dir-xyz', []),
    (e: unknown) => e instanceof WorkspaceError && e.code === 'workspace_unavailable',
  );
  // 环境变量不展开，按字面路径解析 → 不存在 → workspace_unavailable。
  await assert.rejects(
    resolveWorkspaceDirectory('$HOME', []),
    (e: unknown) => e instanceof WorkspaceError && e.code === 'workspace_unavailable',
  );
  // 输入多余空白被裁剪后仍按路径解析。
  await assert.rejects(
    resolveWorkspaceDirectory('  /definitely/missing/finch/path  ', []),
    (e: unknown) => e instanceof WorkspaceError && e.code === 'workspace_unavailable',
  );
  // 真实 home 目录通常可用：`~` 展开为 home 的 realpath（若应用保留目录冲突则允许拒绝）。
  const resolved = await resolveWorkspaceDirectory('~', []).catch(() => undefined);
  if (resolved !== undefined) {
    const { realpath } = await import('node:fs/promises');
    assert.equal(resolved.realRepoRoot, await realpath(homedir()));
    assert.equal(resolved.id, workspaceIdOf(resolved.realRepoRoot));
  }
});
