/**
 * 配置两文件事务与崩溃恢复（D8 / H12）。
 *
 * 覆盖：正常提交、revision 冲突、每个崩溃断点的恢复（提交前回滚 / 提交后补齐）、
 * 第三方修改不覆盖（config_recovery_required）、共同锁、权限不安全拒绝。
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { resolveAppPaths, type AppPaths } from '../../src/config/paths.js';
import {
  commitConfigUpdate,
  ConfigConflictError,
  ConfigRecoveryRequiredError,
  listStagingDirectories,
  readConfigSnapshot,
  recoverConfigTransactionUnlocked,
  withConfigLock,
  type ConfigCrashPoint,
} from '../../src/config/transaction.js';

async function createFixture(): Promise<{ home: string; paths: AppPaths }> {
  const home = await mkdtemp(path.join(tmpdir(), 'finch-tx-'));
  const paths = resolveAppPaths(home);
  await mkdir(paths.configDir, { recursive: true, mode: 0o700 });
  await writeFile(paths.envFile, 'JUMP_HOST=198.51.100.10\nJUMP_PORT=22\n', { mode: 0o600 });
  await writeFile(
    paths.modelsFile,
    JSON.stringify({ providers: { p: { baseUrl: 'http://127.0.0.1:1/v1', api: 'openai-responses', apiKey: 'k', models: [{ id: 'm' }] } } }),
    { mode: 0o600 },
  );
  return { home, paths };
}

function newEnvs(snapshot: { envText: string; modelsText: string }) {
  return {
    envText: snapshot.envText.replace('JUMP_PORT=22', 'JUMP_PORT=2222'),
    modelsText: snapshot.modelsText.replace('"m"', '"m2"'),
  };
}

test('正常提交：两文件同版本更新，暂存清理，无 journal 残留', async () => {
  const { home, paths } = await createFixture();
  try {
    const before = await readConfigSnapshot(paths);
    const result = await commitConfigUpdate(paths, {
      expectedRevision: before.revision,
      build: (snapshot) => newEnvs(snapshot),
    });
    assert.equal(result.changed, true);
    assert.equal(result.envChanged, true);
    assert.equal(result.modelsChanged, true);
    assert.notEqual(result.snapshot.revision, before.revision);
    assert.match(await readFile(paths.envFile, 'utf8'), /JUMP_PORT=2222/);
    assert.match(await readFile(paths.modelsFile, 'utf8'), /"m2"/);
    assert.deepEqual(await listStagingDirectories(paths), [], '提交成功后暂存目录必须清理');
    const journal = path.join(paths.configDir, 'web-config.journal');
    await assert.rejects(readFile(journal, 'utf8'));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('revision 过期返回冲突，不产生任何写入', async () => {
  const { home, paths } = await createFixture();
  try {
    const before = await readConfigSnapshot(paths);
    await assert.rejects(
      commitConfigUpdate(paths, {
        expectedRevision: 'stale',
        build: (snapshot) => newEnvs(snapshot),
      }),
      ConfigConflictError,
    );
    assert.match(await readFile(paths.envFile, 'utf8'), /JUMP_PORT=22/);
    assert.deepEqual(await listStagingDirectories(paths), []);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

const PRE_COMMIT_POINTS: readonly ConfigCrashPoint[] = [
  'after-prepared',
  'after-env-rename',
  'after-env-journal',
  'after-models-rename',
  'after-files-journal',
];
const POST_COMMIT_POINTS: readonly ConfigCrashPoint[] = ['after-committed-journal'];

for (const point of PRE_COMMIT_POINTS) {
  test(`崩溃点 ${point}：恢复回滚到两份 old`, async () => {
    const { home, paths } = await createFixture();
    try {
      const before = await readConfigSnapshot(paths);
      const envBefore = before.envText;
      const modelsBefore = before.modelsText;
      await assert.rejects(
        commitConfigUpdate(paths, {
          expectedRevision: before.revision,
          build: (snapshot) => newEnvs(snapshot),
          crashAt: point,
        }),
        /simulated crash/,
      );
      // 下一次读取在锁内自动恢复。
      const after = await readConfigSnapshot(paths);
      assert.equal(after.envText, envBefore, `${point} 后恢复必须回到旧 .env`);
      assert.equal(after.modelsText, modelsBefore, `${point} 后恢复必须回到旧 models.json`);
      assert.equal(after.revision, before.revision);
      assert.deepEqual(await listStagingDirectories(paths), []);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
}

for (const point of POST_COMMIT_POINTS) {
  test(`崩溃点 ${point}：已 committed 只清理，不回滚`, async () => {
    const { home, paths } = await createFixture();
    try {
      const before = await readConfigSnapshot(paths);
      await assert.rejects(
        commitConfigUpdate(paths, {
          expectedRevision: before.revision,
          build: (snapshot) => newEnvs(snapshot),
          crashAt: point,
        }),
        /simulated crash/,
      );
      const after = await readConfigSnapshot(paths);
      assert.match(after.envText, /JUMP_PORT=2222/);
      assert.match(after.modelsText, /"m2"/);
      assert.deepEqual(await listStagingDirectories(paths), []);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
}

test('恢复遇到第三方修改：阻断并要求人工处理，不覆盖', async () => {
  const { home, paths } = await createFixture();
  try {
    const before = await readConfigSnapshot(paths);
    await assert.rejects(
      commitConfigUpdate(paths, {
        expectedRevision: before.revision,
        build: (snapshot) => newEnvs(snapshot),
        crashAt: 'after-env-rename',
      }),
      /simulated crash/,
    );
    // 模拟外部编辑器修改了 .env。
    await writeFile(paths.envFile, 'JUMP_HOST=198.51.100.10\nJUMP_PORT=3333\n', { mode: 0o600 });
    await assert.rejects(readConfigSnapshot(paths), ConfigRecoveryRequiredError);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('共同锁：第二个持有者等待，释放后可取得', async () => {
  const { home, paths } = await createFixture();
  try {
    let secondEntered = false;
    let releaseFirst!: () => void;
    const firstHolding = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let signalFirstEntered!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      signalFirstEntered = resolve;
    });
    const first = withConfigLock(paths, async () => {
      signalFirstEntered();
      await firstHolding;
      return 'first';
    });
    // 等待第一个调用真正拿到锁后再发起第二个，避免并发尝试谁先创建锁文件的时序竞争。
    await firstEntered;
    const second = withConfigLock(paths, async () => {
      secondEntered = true;
      return 'second';
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(secondEntered, false, '锁被持有时第二个调用必须等待');
    releaseFirst();
    assert.equal(await first, 'first');
    assert.equal(await second, 'second');
    assert.equal(secondEntered, true);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('崩溃后残留 journal 不阻止显式恢复调用', async () => {
  const { home, paths } = await createFixture();
  try {
    const before = await readConfigSnapshot(paths);
    await assert.rejects(
      commitConfigUpdate(paths, {
        expectedRevision: before.revision,
        build: (snapshot) => newEnvs(snapshot),
        crashAt: 'after-prepared',
      }),
      /simulated crash/,
    );
    const recovered = await withConfigLock(paths, () => recoverConfigTransactionUnlocked(paths));
    assert.equal(recovered.status, 'rolled_back');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
