/**
 * 共享协议纯函数（斜杠命令候选匹配）。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { matchFileMention, matchSlashCommands, SLASH_COMMAND_CANDIDATES } from '../../src/web/shared/protocol.js';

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


test('matchFileMention：识别末尾的 @ 引用并返回起点与查询词', () => {
  assert.deepEqual(matchFileMention('@'), { query: '', start: 0 });
  assert.deepEqual(matchFileMention('分析 @logs/app'), { query: 'logs/app', start: 3 });
  assert.deepEqual(matchFileMention('第一行\n看下 @src/Service.java'), { query: 'src/Service.java', start: 7 });
});

test('matchFileMention：邮箱、普通文本、空白后的分隔符不触发', () => {
  assert.equal(matchFileMention('user@example.com'), undefined);
  assert.equal(matchFileMention('普通文本'), undefined);
  assert.equal(matchFileMention('@logs/app 后续文字'), undefined, '@ 后面已有空白即视为完成引用');
  assert.equal(matchFileMention(''), undefined);
});

test('matchFileMention：代码围栏内的 @ 不触发', () => {
  assert.equal(matchFileMention('```\n@logs/app.log'), undefined);
  const closed = matchFileMention('```\ncode\n```\n@logs/app');
  assert.deepEqual(closed, { query: 'logs/app', start: 13 });
});
