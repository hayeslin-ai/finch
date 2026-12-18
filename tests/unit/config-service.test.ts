/**
 * Web 配置服务（D8 / H13）：凭证联合类型 keep/reference/literal、白名单与安全视图。
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { resolveAppPaths, type AppPaths } from '../../src/config/paths.js';
import {
  buildConfigView,
  ConfigServiceError,
  planEnvUpdate,
  planProviderUpdate,
} from '../../src/config/config-service.js';
import { readConfigSnapshot } from '../../src/config/transaction.js';

async function fixture(models: unknown, env = 'MODEL_API_KEY=secret-value\nJUMP_HOST=198.51.100.10\nJUMP_PORT=22\n') {
  const home = await mkdtemp(path.join(tmpdir(), 'finch-cfg-'));
  const paths: AppPaths = resolveAppPaths(home);
  await mkdir(paths.configDir, { recursive: true, mode: 0o700 });
  await writeFile(paths.envFile, env, { mode: 0o600 });
  await writeFile(paths.modelsFile, JSON.stringify(models), { mode: 0o600 });
  const snapshot = await readConfigSnapshot(paths);
  return { home, paths, snapshot, cleanup: () => rm(home, { recursive: true, force: true }) };
}

const LITERAL_MODELS = {
  providers: {
    mine: {
      baseUrl: 'https://gw.example/v1',
      api: 'openai-responses',
      apiKey: 'sk-literal-existing-key',
      headers: { 'X-Custom': 'keep-me' },
      models: [{ id: 'm1', name: 'm1' }],
    },
  },
};

const REFERENCE_MODELS = {
  providers: {
    mine: {
      baseUrl: 'https://gw.example/v1',
      api: 'openai-responses',
      apiKey: '$MODEL_API_KEY',
      models: [{ id: 'm1', name: 'm1' }],
    },
  },
};

test('安全视图不返回任何密钥明文，只返回 configured 或变量引用', async () => {
  const f = await fixture(LITERAL_MODELS, 'MODEL_API_KEY=secret-value\nJUMP_PASSWORD=hunter2\nJUMP_HOST=198.51.100.10\n');
  try {
    const view = buildConfigView(f.snapshot);
    const text = JSON.stringify(view);
    assert.ok(!text.includes('sk-literal-existing-key'));
    assert.ok(!text.includes('secret-value'));
    assert.ok(!text.includes('hunter2'));
    assert.equal(view.remote['JUMP_PASSWORD']?.configured, true);
    assert.equal(view.providers[0]?.credential.kind, 'literal');
    assert.equal(view.remote['JUMP_HOST']?.value, '198.51.100.10');
  } finally {
    await f.cleanup();
  }
});

test('安全视图包含 models.json 中每个模型的 contextWindow/maxTokens（供界面回填编辑）', async () => {
  const f = await fixture({
    providers: {
      mine: {
        baseUrl: 'https://gw.example/v1',
        api: 'openai-responses',
        apiKey: 'literal-key',
        models: [{ id: 'm1', name: 'M1', contextWindow: 128000, maxTokens: 16384 }],
      },
    },
  });
  try {
    const view = buildConfigView(f.snapshot);
    assert.deepEqual(view.providers[0]?.models, [
      { id: 'm1', name: 'M1', contextWindow: 128000, maxTokens: 16384 },
    ]);
  } finally {
    await f.cleanup();
  }
});

test('更新已有字面量 provider 且省略模式：默认 keep，保留 apiKey 与 headers', async () => {
  const f = await fixture(LITERAL_MODELS);
  try {
    const plan = planProviderUpdate(f.snapshot, {
      providerId: 'mine',
      baseUrl: 'https://gw2.example/v1',
      api: 'openai-responses',
      modelId: 'm1',
      modelName: 'm1 renamed',
    });
    const parsed = JSON.parse(plan.modelsText) as { providers: Record<string, Record<string, unknown>> };
    assert.equal(parsed.providers['mine']?.['apiKey'], 'sk-literal-existing-key', '字面量凭证不得被覆盖为引用');
    assert.deepEqual(parsed.providers['mine']?.['headers'], { 'X-Custom': 'keep-me' });
    assert.equal(parsed.providers['mine']?.['baseUrl'], 'https://gw2.example/v1');
  } finally {
    await f.cleanup();
  }
});

test('更新已有 provider 同时提交凭证变更但未给模式：credential_mode_required', async () => {
  const f = await fixture(LITERAL_MODELS);
  try {
    assert.throws(
      () =>
        planProviderUpdate(f.snapshot, {
          providerId: 'mine',
          baseUrl: 'https://gw2.example/v1',
          api: 'openai-responses',
          modelId: 'm1',
          credentialValue: 'new-secret',
        }),
      (error: unknown) => error instanceof ConfigServiceError && error.code === 'credential_mode_required',
    );
  } finally {
    await f.cleanup();
  }
});

test('keep 模式拒绝同时提交新值或更换变量；新 provider 不可 keep', async () => {
  const f = await fixture(LITERAL_MODELS);
  try {
    assert.throws(() =>
      planProviderUpdate(f.snapshot, {
        providerId: 'mine',
        baseUrl: 'https://gw.example/v1',
        api: 'openai-responses',
        modelId: 'm1',
        credentialMode: 'keep',
        credentialValue: 'x',
      }),
    );
    assert.throws(() =>
      planProviderUpdate(f.snapshot, {
        providerId: 'brandnew',
        baseUrl: 'https://gw.example/v1',
        api: 'openai-responses',
        modelId: 'm1',
        credentialMode: 'keep',
      }),
    );
  } finally {
    await f.cleanup();
  }
});

test('新建 provider 默认 reference，生成默认变量名并给出未设置警告', async () => {
  const f = await fixture({ providers: {} });
  try {
    const plan = planProviderUpdate(f.snapshot, {
      providerId: 'newprov',
      baseUrl: 'https://gw.example/v1',
      api: 'openai-responses',
      modelId: 'm1',
    });
    const parsed = JSON.parse(plan.modelsText) as { providers: Record<string, Record<string, unknown>> };
    assert.equal(parsed.providers['newprov']?.['apiKey'], '$FINCH_NEWPROV_API_KEY');
    assert.match(plan.warning ?? '', /FINCH_NEWPROV_API_KEY/);
  } finally {
    await f.cleanup();
  }
});

test('literal 直接写 models.json；reference 不写入 .env 且拒绝新密钥值', async () => {
  const f = await fixture({ providers: {} }, 'MODEL_API_KEY=old\n');
  try {
    const litPlan = planProviderUpdate(f.snapshot, {
      providerId: 'p',
      baseUrl: 'https://gw.example/v1',
      api: 'openai-responses',
      modelId: 'm1',
      credentialMode: 'literal',
      credentialValue: 'sk-literal-new-1234567890',
    });
    const parsed = JSON.parse(litPlan.modelsText) as { providers: Record<string, Record<string, unknown>> };
    assert.equal(parsed.providers['p']?.['apiKey'], 'sk-literal-new-1234567890');
    assert.equal(litPlan.envText, f.snapshot.envText, 'literal 模式不得修改 .env');

    // reference 模式不再写入 .env；显式提交密钥值必须拒绝并提示使用 literal。
    assert.throws(
      () =>
        planProviderUpdate(f.snapshot, {
          providerId: 'p',
          baseUrl: 'https://gw.example/v1',
          api: 'openai-responses',
          modelId: 'm1',
          credentialMode: 'reference',
          credentialVar: 'MY_KEY',
          credentialValue: 'sk-new-value-1234567890',
        }),
      (error: unknown) => error instanceof ConfigServiceError && error.code === 'invalid_request',
    );

    const refPlan = planProviderUpdate(f.snapshot, {
      providerId: 'p',
      baseUrl: 'https://gw.example/v1',
      api: 'openai-responses',
      modelId: 'm1',
      credentialMode: 'reference',
      credentialVar: 'MY_KEY',
    });
    const refParsed = JSON.parse(refPlan.modelsText) as { providers: Record<string, Record<string, unknown>> };
    assert.equal(refParsed.providers['p']?.['apiKey'], '$MY_KEY');
    assert.equal(refPlan.envText, f.snapshot.envText, 'reference 模式不得修改 .env');
    assert.match(refPlan.warning ?? '', /MY_KEY/);
  } finally {
    await f.cleanup();
  }
});

test('literal 拒绝 ! 命令、变量模板与换行；变量碰撞 409', async () => {
  const f = await fixture({
    providers: {
      other: { baseUrl: 'https://a.example/v1', api: 'openai-responses', apiKey: '$SHARED_KEY', models: [{ id: 'm' }] },
    },
  });
  try {
    for (const bad of ['!echo hi', '$FOO', 'line\nbreak']) {
      assert.throws(() =>
        planProviderUpdate(f.snapshot, {
          providerId: 'p',
          baseUrl: 'https://gw.example/v1',
          api: 'openai-responses',
          modelId: 'm1',
          credentialMode: 'literal',
          credentialValue: bad,
        }),
      );
    }
    assert.throws(
      () =>
        planProviderUpdate(f.snapshot, {
          providerId: 'p',
          baseUrl: 'https://gw.example/v1',
          api: 'openai-responses',
          modelId: 'm1',
          credentialMode: 'reference',
          credentialVar: 'SHARED_KEY',
        }),
      (error: unknown) => error instanceof ConfigServiceError && error.code === 'credential_var_conflict',
    );
  } finally {
    await f.cleanup();
  }
});

test('网关限制：非回环 http 拒绝，回环 http 允许', async () => {
  const f = await fixture({ providers: {} });
  try {
    assert.throws(() =>
      planProviderUpdate(f.snapshot, {
        providerId: 'p',
        baseUrl: 'http://gw.example/v1',
        api: 'openai-responses',
        modelId: 'm1',
      }),
    );
    const ok = planProviderUpdate(f.snapshot, {
      providerId: 'p',
      baseUrl: 'http://127.0.0.1:3425/v1',
      api: 'openai-responses',
      modelId: 'm1',
    });
    assert.match(ok.modelsText, /127\.0\.0\.1/);
  } finally {
    await f.cleanup();
  }
});

test('.env 白名单：允许八键/限额/引用变量，拒绝未知键与非法值', async () => {
  const f = await fixture(REFERENCE_MODELS, 'MODEL_API_KEY=x\n');
  try {
    const ok = planEnvUpdate(f.snapshot, { JUMP_HOST: '198.51.100.20', MAX_QUERY_COUNT: '30', MODEL_API_KEY: 'new-key' });
    assert.match(ok.envText, /JUMP_HOST=198\.51\.100\.20/);
    assert.throws(() => planEnvUpdate(f.snapshot, { TARGET_HOST: '198.51.100.1' }));
    assert.throws(() => planEnvUpdate(f.snapshot, { JUMP_HOST: 'not-an-ip' }));
    assert.throws(() => planEnvUpdate(f.snapshot, { JUMP_PORT: '70000' }));
    assert.throws(() => planEnvUpdate(f.snapshot, { MAX_QUERY_COUNT: '9999' }));
  } finally {
    await f.cleanup();
  }
});

test('reference 更换已有变量必须显式确认', async () => {
  const f = await fixture(REFERENCE_MODELS);
  try {
    assert.throws(() =>
      planProviderUpdate(f.snapshot, {
        providerId: 'mine',
        baseUrl: 'https://gw.example/v1',
        api: 'openai-responses',
        modelId: 'm1',
        credentialMode: 'reference',
        credentialVar: 'OTHER_VAR',
      }),
    );
    const ok = planProviderUpdate(f.snapshot, {
      providerId: 'mine',
      baseUrl: 'https://gw.example/v1',
      api: 'openai-responses',
      modelId: 'm1',
      credentialMode: 'reference',
      credentialVar: 'OTHER_VAR',
      confirmCredentialVarChange: true,
    });
    assert.match(ok.modelsText, /\$OTHER_VAR/);
    assert.equal(ok.envText, f.snapshot.envText, 'reference 模式不得修改 .env');
  } finally {
    await f.cleanup();
  }
});


test('安全视图 remoteStatus 反映远程八键缺失与非法值', async () => {
  const f = await fixture(
    { providers: { p: { baseUrl: 'https://gw.example/v1', api: 'openai-responses', apiKey: 'k', models: [{ id: 'm' }] } } },
    'JUMP_HOST=not-an-ip\nJUMP_PORT=22\n',
  );
  try {
    const view = buildConfigView(f.snapshot);
    assert.equal(view.remoteStatus.available, false);
    assert.ok(view.remoteStatus.missing.includes('JUMP_USER'));
    assert.ok(view.remoteStatus.issues.some((issue) => issue.key === 'JUMP_HOST'));

    const complete = await fixture(
      { providers: { p: { baseUrl: 'https://gw.example/v1', api: 'openai-responses', apiKey: 'k', models: [{ id: 'm' }] } } },
      [
        'JUMP_HOST=198.51.100.10',
        'JUMP_PORT=22',
        'JUMP_USER=operator',
        'JUMP_PASSWORD=fake',
        'MFA_SECRET=fake',
        'APP_GROUP=appgroup',
        'APP_USER=app',
        'LOG_DIR=~/logs',
        '',
      ].join('\n'),
    );
    try {
      assert.equal(buildConfigView(complete.snapshot).remoteStatus.available, true);
    } finally {
      await complete.cleanup();
    }
  } finally {
    await f.cleanup();
  }
});

test('编辑已有模型：originalModelId 原地覆盖 id/name 等字段，不新增模型对象且保留额外字段', async () => {
  const f = await fixture({
    providers: {
      mine: {
        baseUrl: 'https://gw.example/v1',
        api: 'openai-responses',
        apiKey: 'sk-literal-existing-key',
        models: [
          {
            id: 'group/md-default',
            name: 'md-default',
            input: ['text', 'image'],
            contextWindow: 1280000,
            maxTokens: 320000,
            reasoning: true,
            thinkingLevelMap: { xhigh: 'xhigh', max: 'max' },
          },
          { id: 'group/md-max', name: 'group/md-max' },
        ],
      },
    },
  });
  try {
    const plan = planProviderUpdate(f.snapshot, {
      providerId: 'mine',
      baseUrl: 'https://gw.example/v1',
      api: 'openai-responses',
      modelId: 'group/md-renamed',
      modelName: 'md-renamed',
      originalModelId: 'group/md-default',
      contextWindow: 2000000,
    });
    const parsed = JSON.parse(plan.modelsText) as {
      providers: Record<string, { models: Array<Record<string, unknown>> }>;
    };
    const models = parsed.providers['mine']!.models;
    assert.equal(models.length, 2, '不得新增模型对象');
    assert.equal(models[0]?.id, 'group/md-renamed', 'id 原地覆盖');
    assert.equal(models[0]?.name, 'md-renamed', 'name 原地覆盖');
    assert.equal(models[0]?.['contextWindow'], 2000000);
    assert.equal(models[0]?.['maxTokens'], 320000, '未提交的 maxTokens 保留原值');
    assert.deepEqual(models[0]?.['input'], ['text', 'image'], '额外字段保留');
    assert.equal(models[0]?.['reasoning'], true);
    assert.deepEqual(models[0]?.['thinkingLevelMap'], { xhigh: 'xhigh', max: 'max' });
    assert.equal(models[1]?.id, 'group/md-max', '其他模型不受影响');
  } finally {
    await f.cleanup();
  }
});

test('originalModelId 不存在、重命名为已存在模型 ID 或用于未创建 provider：拒绝', async () => {
  const f = await fixture(LITERAL_MODELS);
  try {
    assert.throws(
      () =>
        planProviderUpdate(f.snapshot, {
          providerId: 'mine',
          baseUrl: 'https://gw.example/v1',
          api: 'openai-responses',
          modelId: 'm2',
          originalModelId: 'not-a-model',
        }),
      (error: unknown) => error instanceof ConfigServiceError && error.code === 'invalid_request',
    );
    // 添加第二个模型后，把 m1 改名成已存在的 m2 → 拒绝（避免重复模型 ID）。
    const added = planProviderUpdate(f.snapshot, {
      providerId: 'mine',
      baseUrl: 'https://gw.example/v1',
      api: 'openai-responses',
      modelId: 'm2',
      originalModelId: 'm1',
      credentialMode: 'keep',
    });
    const addedDoc = JSON.parse(added.modelsText) as { providers: Record<string, { models: Array<{ id: string }> }> };
    assert.equal(addedDoc.providers['mine']?.models.length, 1, '覆盖 m1 为 m2 仍只有一个模型对象');
    assert.equal(addedDoc.providers['mine']?.models[0]?.id, 'm2');

    const snapshot2 = {
      ...f.snapshot,
      modelsText: added.modelsText,
    };
    assert.throws(
      () =>
        planProviderUpdate(snapshot2, {
          providerId: 'mine',
          baseUrl: 'https://gw.example/v1',
          api: 'openai-responses',
          modelId: 'm2',
          originalModelId: 'm1',
        }),
      (error: unknown) => error instanceof ConfigServiceError && error.code === 'invalid_request',
    );
    assert.throws(
      () =>
        planProviderUpdate(f.snapshot, {
          providerId: 'newprov',
          baseUrl: 'https://gw.example/v1',
          api: 'openai-responses',
          modelId: 'm1',
          originalModelId: 'm1',
        }),
      (error: unknown) => error instanceof ConfigServiceError && error.code === 'invalid_request',
    );
  } finally {
    await f.cleanup();
  }
});

test('把模型重命名为同一 provider 内另一个已存在的模型 ID：拒绝', async () => {
  const f = await fixture({
    providers: {
      mine: {
        baseUrl: 'https://gw.example/v1',
        api: 'openai-responses',
        apiKey: 'k',
        models: [
          { id: 'm1', name: 'm1' },
          { id: 'm2', name: 'm2' },
        ],
      },
    },
  });
  try {
    assert.throws(
      () =>
        planProviderUpdate(f.snapshot, {
          providerId: 'mine',
          baseUrl: 'https://gw.example/v1',
          api: 'openai-responses',
          modelId: 'm2',
          originalModelId: 'm1',
        }),
      (error: unknown) => error instanceof ConfigServiceError && error.code === 'invalid_request',
    );
    // 仅修改名称（ID 不变）合法。
    const ok = planProviderUpdate(f.snapshot, {
      providerId: 'mine',
      baseUrl: 'https://gw.example/v1',
      api: 'openai-responses',
      modelId: 'm1',
      modelName: '新名称',
      originalModelId: 'm1',
    });
    const parsed = JSON.parse(ok.modelsText) as { providers: Record<string, { models: Array<{ id: string; name: string }> }> };
    assert.equal(parsed.providers['mine']?.models.length, 2);
    assert.equal(parsed.providers['mine']?.models[0]?.name, '新名称');
  } finally {
    await f.cleanup();
  }
});

test('模型名称保存时去掉模型组前缀，只保留模型名', async () => {
  const f = await fixture({ providers: {} });
  try {
    const plan = planProviderUpdate(f.snapshot, {
      providerId: 'p',
      baseUrl: 'https://gw.example/v1',
      api: 'openai-responses',
      modelId: 'group/md-default',
    });
    const parsed = JSON.parse(plan.modelsText) as { providers: Record<string, { models: Array<{ id: string; name: string }> }> };
    assert.equal(parsed.providers['p']?.models[0]?.id, 'group/md-default');
    assert.equal(parsed.providers['p']?.models[0]?.name, 'md-default', '未填显示名时取模型 ID 的模型名部分');

    const named = planProviderUpdate(f.snapshot, {
      providerId: 'p',
      baseUrl: 'https://gw.example/v1',
      api: 'openai-responses',
      modelId: 'group/md-max',
      modelName: 'group/md-max',
    });
    const parsedNamed = JSON.parse(named.modelsText) as { providers: Record<string, { models: Array<{ id: string; name: string }> }> };
    assert.equal(parsedNamed.providers['p']?.models[0]?.name, 'md-max', '显示名带模型组前缀时也去掉前缀');

    const multi = planProviderUpdate(f.snapshot, {
      providerId: 'p',
      baseUrl: 'https://gw.example/v1',
      api: 'openai-responses',
      modelId: 'dashscope-aliyuncs/kimi/kimi-k3',
      modelName: '自定义名',
    });
    const parsedMulti = JSON.parse(multi.modelsText) as { providers: Record<string, { models: Array<{ id: string; name: string }> }> };
    assert.equal(parsedMulti.providers['p']?.models[0]?.name, '自定义名', '用户自定义显示名保持不变');
  } finally {
    await f.cleanup();
  }
});
