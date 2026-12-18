/**
 * 共享协议纯函数（斜杠命令候选匹配）。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  decideCredentialDraft,
  matchFileMention,
  matchSlashCommands,
  SLASH_COMMAND_CANDIDATES,
} from '../../src/web/shared/protocol.js';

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

test('decideCredentialDraft：填新密钥自动推导 reference/literal，未变更时省略由服务端推导', () => {
  const literalProvider = { kind: 'literal' as const };
  const refProvider = { kind: 'reference' as const, variable: 'MODEL_API_KEY' };
  // 显式选择优先
  assert.deepEqual(
    decideCredentialDraft({ explicitMode: 'keep', credentialValue: 'x', credentialVar: '', existing: literalProvider }),
    { credentialMode: 'keep' },
  );
  // 填了新密钥且有变量名 → reference（同变量无需确认）
  assert.deepEqual(
    decideCredentialDraft({ explicitMode: '', credentialValue: 'sk-new', credentialVar: 'MODEL_API_KEY', existing: refProvider }),
    { credentialMode: 'reference' },
  );
  // 填了新密钥且更换变量名 → reference + 显式确认
  assert.deepEqual(
    decideCredentialDraft({ explicitMode: '', credentialValue: 'sk-new', credentialVar: 'OTHER_KEY', existing: refProvider }),
    { credentialMode: 'reference', confirmCredentialVarChange: true },
  );
  // 填了新密钥但无变量名 → literal
  assert.deepEqual(
    decideCredentialDraft({ explicitMode: '', credentialValue: 'sk-new', credentialVar: '', existing: refProvider }),
    { credentialMode: 'literal' },
  );
  // 未填密钥未改变量名（与已有引用相同）→ 省略，服务端推导 keep
  assert.deepEqual(
    decideCredentialDraft({ explicitMode: '', credentialValue: '', credentialVar: 'MODEL_API_KEY', existing: refProvider }),
    {},
  );
  // 仅改了变量名 → reference + 确认
  assert.deepEqual(
    decideCredentialDraft({ explicitMode: '', credentialValue: '', credentialVar: 'NEW_KEY', existing: refProvider }),
    { credentialMode: 'reference', confirmCredentialVarChange: true },
  );
  // 字面量 provider 上仅填变量名 → reference，无需确认
  assert.deepEqual(
    decideCredentialDraft({ explicitMode: '', credentialValue: '', credentialVar: 'NEW_KEY', existing: literalProvider }),
    { credentialMode: 'reference' },
  );
  // 新建（无已有 provider）未填凭证 → {}，服务端默认 reference
  assert.deepEqual(
    decideCredentialDraft({ explicitMode: '', credentialValue: '', credentialVar: '', existing: undefined }),
    {},
  );
});
