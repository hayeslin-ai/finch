/**
 * 安全 Markdown 渲染（D10）：先转义再生成固定标签；无原始 HTML；只允许 http(s) 链接。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { escapeHtml, renderMarkdown } from '../../src/web/shared/markdown.js';

test('原始 HTML 与脚本被转义，不产生可执行标签', () => {
  const html = renderMarkdown('<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>');
  assert.ok(!html.includes('<script>'));
  assert.ok(!html.includes('<img'));
  assert.ok(html.includes('&lt;script&gt;'));
});

test('javascript: 链接不被渲染为链接', () => {
  const html = renderMarkdown('[click](javascript:alert(1))');
  assert.ok(!html.includes('href="javascript:'));
  assert.ok(html.includes('click'));
});

test('http/https 链接正常生成且带 rel=noopener', () => {
  const html = renderMarkdown('[docs](https://example.com/a)');
  assert.ok(html.includes('href="https://example.com/a"'));
  assert.ok(html.includes('rel="noopener noreferrer"'));
});

test('代码围栏内容被转义且不解析内部的 Markdown/HTML', () => {
  const html = renderMarkdown('```\n<script>x</script> [a](https://e.com)\n```');
  assert.ok(html.includes('<pre><code>'));
  assert.ok(html.includes('&lt;script&gt;x&lt;/script&gt;'));
  assert.ok(!html.includes('<a href'));
});

test('行内代码与属性注入被转义', () => {
  const html = renderMarkdown('`<b>"x"</b>`');
  assert.ok(html.includes('<code>&lt;b&gt;&quot;x&quot;&lt;/b&gt;</code>'));
  assert.equal(escapeHtml(`&<>"'`), '&amp;&lt;&gt;&quot;&#39;');
});

test('标题、列表、引用生成固定标签', () => {
  const html = renderMarkdown('## 标题\n\n- 一\n- 二\n\n> 引用\n\n1. 甲\n2. 乙');
  assert.ok(html.includes('<h2>标题</h2>'));
  assert.ok(html.includes('<ul><li>一</li><li>二</li></ul>'));
  assert.ok(html.includes('<blockquote>引用</blockquote>'));
  assert.ok(html.includes('<ol><li>甲</li><li>乙</li></ol>'));
});
