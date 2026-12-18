/**
 * 共享协议纯函数（斜杠命令候选匹配）。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { matchSlashCommands, SLASH_COMMAND_CANDIDATES } from '../../src/web/shared/protocol.js';

test('输入 / 列出全部候选；supported 排在前面', () => {
  const { candidates } = matchSlashCommands('/');
  assert.equal(candidates.length, SLASH_COMMAND_CANDIDATES.length);
  const firstUnsupported = candidates.findIndex((item) => !item.supported);
  assert.ok(firstUnsupported > 0);
  assert.ok(candidates.slice(0, firstUnsupported).every((item) => item.supported));
  assert.ok(candidates.slice(firstUnsupported).every((item) => !item.supported));
});

test('按前缀过滤且精确匹配优先', () => {
  const r = matchSlashCommands('/r').candidates.map((item) => item.name);
  assert.deepEqual(r, ['remote', 'remote-close', 'reload', 'resume']);
  const rem = matchSlashCommands('/rem').candidates.map((item) => item.name);
  assert.deepEqual(rem, ['remote', 'remote-close']);
  const exact = matchSlashCommands('/remote').candidates.map((item) => item.name);
  assert.equal(exact[0], 'remote', '精确匹配必须排第一');
  assert.ok(exact.includes('remote-close'));
});

test('已有参数、非斜杠开头或含空白时不给候选', () => {
  assert.deepEqual(matchSlashCommands('/remote 198.51.100.10 查日志').candidates, []);
  assert.deepEqual(matchSlashCommands('看下 /remote').candidates, []);
  assert.deepEqual(matchSlashCommands('普通文本').candidates, []);
  assert.deepEqual(matchSlashCommands('').candidates, []);
});

test('内置命令标记为不支持（客户端提示在 CLI 中使用）', () => {
  const { candidates } = matchSlashCommands('/new');
  assert.equal(candidates[0]?.name, 'new');
  assert.equal(candidates[0]?.supported, false);
});
