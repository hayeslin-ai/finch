/**
 * `finch web` 子命令参数与状态契约（D1）。
 *
 * 通过隔离 HOME 下真实执行 CLI 入口验证参数错误与未运行态退出码；
 * 不启动 daemon、不打开浏览器、不访问网络。
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const cliEntry = path.join(repositoryRoot, 'dist/src/cli/main.js');

const isolatedHome = await mkdtemp(path.join(tmpdir(), 'finch-webcmd-home-'));
after(async () => {
  await rm(isolatedHome, { recursive: true, force: true });
});

async function runCli(args: readonly string[]): Promise<{ stdout: string; stderr: string; code: number }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [cliEntry, ...args], {
      cwd: repositoryRoot,
      env: { ...process.env, HOME: isolatedHome, FINCH_WEB_NO_OPEN: '1' },
      timeout: 10_000,
    });
    return { stdout, stderr, code: 0 };
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string; code?: number };
    return { stdout: failure.stdout ?? '', stderr: failure.stderr ?? '', code: failure.code ?? 1 };
  }
}

test('--help 列出 web 子命令族', async () => {
  const result = await runCli(['--help']);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /finch web/);
  assert.match(result.stdout, /finch web start\|stop\|status\|open/);
});

test('前台传入 --idle-timeout 返回用法错误（2）', async () => {
  const result = await runCli(['web', '--idle-timeout', '5']);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /--idle-timeout 只用于 finch web start/);
});

test('非法端口与未知参数返回 2', async () => {
  const badPort = await runCli(['web', '--port', 'abc']);
  assert.equal(badPort.code, 2);
  assert.match(badPort.stderr, /--port/);
  const unknown = await runCli(['web', '--unknown-flag']);
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /不接受的参数/);
});

test('未运行时 status / open / stop 均返回 3 且不泄露 token', async () => {
  for (const sub of ['status', 'open', 'stop'] as const) {
    const result = await runCli(['web', sub]);
    assert.equal(result.code, 3, `${sub} 在未运行时必须返回 3`);
    assert.ok(!result.stdout.includes('token='));
  }
});
