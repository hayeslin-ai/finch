/**
 * `@` 文件引用候选枚举（只读、有界、跳过依赖/二进制/敏感文件）。
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { suggestWorkspaceFiles } from '../../src/web/file-suggest.js';

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'finch-files-'));
  await mkdir(path.join(root, 'src', 'main'), { recursive: true });
  await writeFile(path.join(root, 'src', 'Service.java'), 'class Service {}\n');
  await writeFile(path.join(root, 'src', 'main', 'App.java'), 'class App {}\n');
  await writeFile(path.join(root, 'README.md'), '# repo\n');
  await writeFile(path.join(root, '.env'), 'SECRET=1\n');
  await mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true });
  await writeFile(path.join(root, 'node_modules', 'pkg', 'index.js'), '');
  await mkdir(path.join(root, '.git'), { recursive: true });
  await writeFile(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  await writeFile(path.join(root, 'app.jar'), 'binary');
  await symlink(path.join(root, 'src', 'Service.java'), path.join(root, 'link.java'));
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test('枚举工作区文件：跳过依赖/VCS/隐藏/敏感/二进制与符号链接', async () => {
  const f = await fixture();
  try {
    const result = await suggestWorkspaceFiles(f.root, '');
    const paths = result.items.map((item) => item.path);
    assert.deepEqual(paths.sort(), ['README.md', 'src/Service.java', 'src/main/App.java']);
    assert.equal(result.truncated, false);
  } finally {
    await f.cleanup();
  }
});

test('query 过滤：子串匹配、大小写不敏感、前缀命中优先', async () => {
  const f = await fixture();
  try {
    const hits = await suggestWorkspaceFiles(f.root, 'service');
    assert.deepEqual(hits.items.map((item) => item.path), ['src/Service.java']);
    const app = await suggestWorkspaceFiles(f.root, 'app');
    assert.deepEqual(app.items.map((item) => item.path), ['src/main/App.java']);
    const readme = await suggestWorkspaceFiles(f.root, 'read');
    assert.equal(readme.items[0]?.path, 'README.md');
  } finally {
    await f.cleanup();
  }
});

test('超过条数上限返回截断标记', async () => {
  const f = await fixture();
  try {
    const result = await suggestWorkspaceFiles(f.root, '', { limit: 2 });
    assert.equal(result.items.length, 2);
    assert.equal(result.truncated, true);
  } finally {
    await f.cleanup();
  }
});
