/**
 * `.env` 稳定更新（D8）：保留注释/顺序/export/CRLF，拒绝解析错误与注入。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parseDotenv } from '../../src/config/dotenv.js';
import { EnvUpdateError, formatEnvValue, updateDotenv } from '../../src/config/env-update.js';

test('更新既有键保留注释、顺序、export 与 CRLF', () => {
  const original = ['# 注释', 'JUMP_USER=olduser', '', 'export LOG_DIR=~/logs/', ''].join('\r\n');
  const result = updateDotenv(original, { JUMP_USER: 'newuser', JUMP_HOST: '198.51.100.10' });
  assert.equal(
    result.text,
    ['# 注释', 'JUMP_USER=newuser', '', 'export LOG_DIR=~/logs/', 'JUMP_HOST=198.51.100.10', ''].join('\r\n'),
  );
  assert.equal(parseDotenv(result.text).values.get('JUMP_USER'), 'newuser');
  assert.equal(parseDotenv(result.text).values.get('LOG_DIR'), '~/logs/');
});

test('删除键移除对应行', () => {
  const result = updateDotenv('A=1\nB=2\nC=3\n', { B: undefined });
  assert.equal(result.text, 'A=1\nC=3\n');
});

test('值格式化：裸值白名单 / 双引号包裹 / 拒绝双引号与控制字符', () => {
  assert.equal(formatEnvValue('Abc_123@%+.,:/-'), 'Abc_123@%+.,:/-');
  assert.equal(formatEnvValue('hello world'), '"hello world"');
  assert.throws(() => formatEnvValue('has"quote'), EnvUpdateError);
  assert.throws(() => formatEnvValue('line1\nline2'), EnvUpdateError);
  assert.throws(() => formatEnvValue('a\u0000b'), EnvUpdateError);
  assert.throws(() => formatEnvValue('x'.repeat(9000)), EnvUpdateError);
});

test('现有文件解析错误或重复键拒绝更新并带行号', () => {
  assert.throws(() => updateDotenv('BAD LINE\n', { A: '1' }), /第 1 行/);
  assert.throws(() => updateDotenv('A=1\nA=2\n', { A: '3' }), /重复的键/);
});

test('未变化的更新返回 changed=false 且文本不变', () => {
  const original = 'A=1\n';
  const result = updateDotenv(original, { A: '1' });
  assert.equal(result.changed, false);
  assert.equal(result.text, original);
});

test('新增带引号的值再解析得到原值', () => {
  const result = updateDotenv('', { MFA_SECRET: 'contains space#hash' });
  assert.equal(parseDotenv(result.text).values.get('MFA_SECRET'), 'contains space#hash');
});
