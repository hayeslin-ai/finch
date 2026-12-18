/**
 * StreamGuard 任意切分安全测试（D5 / H10）。
 *
 * WHY：仅比对最终字符串发现不了「前缀先泄漏、之后才变占位符」。
 * 因此这里用增量方式模拟流式：每一帧检查「累计已发送前缀」，
 * 任何时刻都必须满足：不含完整或部分敏感值，且是最终安全投影的前缀。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Redactor } from '../../src/security/redactor.js';
import {
  STREAM_CANDIDATE_LIMIT,
  STREAM_OVERFLOW_PLACEHOLDER,
  STREAM_UNCLOSED_PLACEHOLDER,
  StreamGuard,
} from '../../src/security/stream-guard.js';

interface Sample {
  readonly name: string;
  readonly text: string;
  /** 绝不能出现在任何已发送前缀里的敏感片段。 */
  readonly secrets: readonly string[];
}

const PREFIX = '日志内容前缀 2026-01-01 12:00:00 INFO ';
const PHONE = ['139', '1234', '5678'].join('');
const ID_CARD = ['110105', '19491231', '0012'].join('');

const SAMPLES: readonly Sample[] = [
  {
    name: 'api-key',
    text: `${PREFIX}key=sk-ABCDEFGHIJKLMNOP1234 后续文本`,
    secrets: ['sk-ABCDEFGHIJKLMNOP1234', 'sk-ABCDEFGHIJK', 'sk-ABCDE'],
  },
  {
    name: 'authorization-bearer',
    text: `${PREFIX}Authorization: Bearer abcdefghijklmnop1234567890 tail`,
    secrets: ['abcdefghijklmnop1234567890', 'abcdefghijkl'],
  },
  {
    name: 'jwt',
    text: `${PREFIX}token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U end`,
    secrets: ['eyJhbGciOiJIUzI1NiJ9', 'dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'],
  },
  {
    name: 'email',
    text: `${PREFIX}联系 alice.smith@example.com 处理`,
    secrets: ['alice.smith@example.com', 'alice.smith@exa'],
  },
  {
    name: 'phone',
    text: `${PREFIX}手机号 ${PHONE} 请回电`,
    secrets: [PHONE, PHONE.slice(0, 7)],
  },
  {
    name: 'url-credentials',
    text: `${PREFIX}连接 mysql://root:Qz7SuperSecretPass@dbhost:3306/app 失败`,
    secrets: ['Qz7SuperSecretPass', 'SuperSecretPass', 'Qz7Super'],
  },
  {
    name: 'password-field',
    text: `${PREFIX}password="my secret pass" 后续`,
    secrets: ['my secret pass', 'my secret'],
  },
  {
    name: 'password-field-unquoted',
    text: `${PREFIX}password=abc12345,next=1`,
    secrets: ['abc12345'],
  },
  {
    name: 'id-card',
    text: `${PREFIX}身份证 ${ID_CARD} 校验`,
    secrets: [ID_CARD, ID_CARD.slice(0, 12)],
  },
];

/** 对给定切分逐帧喂入，返回每帧后的累计输出。 */
function feedChunks(text: string, chunks: readonly string[]): { frames: string[]; guard: StreamGuard } {
  const redactor = new Redactor();
  const guard = new StreamGuard(redactor);
  const frames: string[] = [];
  let accumulated = '';
  for (const chunk of chunks) {
    accumulated += guard.push(chunk);
    frames.push(accumulated);
  }
  accumulated += guard.end();
  frames.push(accumulated);
  return { frames, guard };
}

function splitAtAll(s: string, cut: number): string[] {
  return [s.slice(0, cut), s.slice(cut)];
}

test('每一个切分点都不泄漏敏感前缀（内置规则）', () => {
  for (const sample of SAMPLES) {
    const final = new Redactor().redact(sample.text);
    for (let cut = 1; cut < sample.text.length; cut += 1) {
      const { frames } = feedChunks(sample.text, splitAtAll(sample.text, cut));
      for (const frame of frames) {
        for (const secret of sample.secrets) {
          assert.ok(
            !frame.includes(secret),
            `${sample.name} 在切分点 ${cut} 泄漏了 "${secret}"：${frame}`,
          );
        }
        // 每个已发送前缀都必须是最终安全投影的前缀（单调稳定）。
        assert.ok(final.startsWith(frame), `${sample.name} 切分点 ${cut} 的已发送前缀不是最终投影的前缀`);
      }
      assert.equal(frames.at(-1), final, `${sample.name} 切分点 ${cut} 的最终投影应与整块脱敏一致`);
    }
  }
});

test('逐字符流式输入同样安全', () => {
  for (const sample of SAMPLES) {
    const final = new Redactor().redact(sample.text);
    const chunks = [...sample.text];
    const { frames } = feedChunks(sample.text, chunks);
    for (const frame of frames) {
      for (const secret of sample.secrets) {
        assert.ok(!frame.includes(secret), `${sample.name} 逐字符泄漏 "${secret}"：${frame}`);
      }
    }
    assert.equal(frames.at(-1), final);
  }
});

test('多规则共用同一 Redactor，占位符编号与整块脱敏一致', () => {
  const text = 'a@example.com 和 b@example.com 以及 a@example.com';
  const redactor = new Redactor();
  const guard = new StreamGuard(redactor);
  let out = '';
  for (const ch of text) {
    out += guard.push(ch);
  }
  out += guard.end();
  assert.equal(out, new Redactor().redact(text));
  assert.ok(out.includes('<EMAIL_1>'));
  assert.ok(out.includes('<EMAIL_2>'));
});

test('候选超过 8 KiB 输出固定占位符并丢弃续段直到边界', () => {
  const redactor = new Redactor();
  const guard = new StreamGuard(redactor);
  const head = 'sk-';
  const longBody = 'A'.repeat(STREAM_CANDIDATE_LIMIT + 500);
  let out = guard.push(head + longBody);
  assert.ok(out.includes(STREAM_OVERFLOW_PLACEHOLDER), '超长候选必须输出固定占位符');
  assert.ok(!out.includes('sk-'));
  // 续段在边界出现前不得当普通文本释放
  const cont = guard.push('BCDEFGHIJKLMNOP');
  assert.equal(cont, '');
  // 边界（空白）出现后恢复正常输出
  const after = guard.push(' 普通文本');
  assert.ok(after.includes('普通文本'));
  assert.ok(!after.includes('BCDE'));
  guard.end();
});

test('EOF 未闭合候选保守遮蔽', () => {
  const redactor = new Redactor();
  const guard = new StreamGuard(redactor);
  let out = guard.push('hello sk-ABCDEFGHIJK');
  assert.ok(!out.includes('sk-ABCDEFGHIJK'));
  out += guard.end();
  assert.ok(out.includes(STREAM_UNCLOSED_PLACEHOLDER));
  assert.ok(!out.includes('ABCDEFGHIJK'));

  const guard2 = new StreamGuard(new Redactor());
  let out2 = guard2.push('联系 alice@');
  out2 += guard2.end();
  assert.ok(!out2.includes('alice@'));
  assert.ok(out2.includes(STREAM_UNCLOSED_PLACEHOLDER));
});

test('自定义正则规则退化为 final-only', () => {
  const rules = [
    { id: 'api-key', pattern: /\b(?:sk|pk|api|key|token)[-_][A-Za-z0-9_-]{12,}\b/gi, label: 'API_KEY' },
    { id: 'custom', pattern: /CUSTOM-[A-Z]{6}/g, label: 'CUSTOM' },
  ];
  const redactor = new Redactor(rules);
  const guard = new StreamGuard(redactor, rules);
  assert.equal(guard.finalOnly, true);
  const first = guard.push('abc CUST');
  assert.equal(first, '', 'final-only 模式在结束前不得释放内容');
  const second = guard.push('OM-SECRET 结束');
  assert.equal(second, '');
  const final = guard.end();
  assert.equal(final, 'abc <CUSTOM_1> 结束');
});

test('普通文本没有被误遮蔽且按原样流出', () => {
  const guard = new StreamGuard(new Redactor());
  let out = guard.push('订单 order-service 处理完成，耗时 123 ms。');
  out += guard.end();
  assert.equal(out, '订单 order-service 处理完成，耗时 123 ms。');
});

test('已发送投影单调稳定：push 拼接等于 safeText', () => {
  const guard = new StreamGuard(new Redactor());
  let out = '';
  const parts = ['key=sk-', 'ABCDEFGHIJKLMNOP', ' 以及 email a@', 'b.com 结束'];
  for (const part of parts) {
    out += guard.push(part);
    assert.equal(out, guard.safeText);
  }
  out += guard.end();
  assert.equal(out, guard.safeText);
});
