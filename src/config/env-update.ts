/**
 * `.env` 稳定更新。
 *
 * WHY 不能简单「读-改-写」成新文本：
 * `.env` 是用户手工维护的文件，注释、空行、键顺序、`export ` 前缀与 CRLF 都承载意图。
 * 全量重写会把用户排好的分组打乱，也会在 diff 里制造无意义噪声。
 * 因此这里按行替换/追加，只改动目标键。
 *
 * 安全约束：
 * - 解析错误或重复键直接拒绝（带行号），不猜测用户想用哪一个；
 * - 值不允许 NUL / 换行 / 超长，避免注入额外配置行；
 * - 裸值只允许白名单字符；含空格、`#` 等用双引号包裹；值里若含双引号则拒绝
 *   （parseDotenv 不做转义，无法安全表达）；
 * - 不展开变量、不执行命令。
 */
import { parseDotenv } from './dotenv.js';

/** 值长度上限；任何正常凭证都远小于该值。 */
export const MAX_ENV_VALUE_LENGTH = 8 * 1024;

/** 无需引号即可原样写入的裸值字符集。 */
const BARE_VALUE_PATTERN = /^[A-Za-z0-9_@%+.,:/-]+$/;

export class EnvUpdateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EnvUpdateError';
  }
}

/** 把值格式化为 `.env` 的字面量文本（不含换行）。 */
export function formatEnvValue(value: string): string {
  if (value.length > MAX_ENV_VALUE_LENGTH) {
    throw new EnvUpdateError(`配置值过长（上限 ${String(MAX_ENV_VALUE_LENGTH)} 字符）`);
  }
  if (/[\u0000\r\n]/.test(value)) {
    throw new EnvUpdateError('配置值不得包含 NUL 或换行');
  }
  if (value === '') {
    return '';
  }
  if (BARE_VALUE_PATTERN.test(value)) {
    return value;
  }
  if (value.includes('"')) {
    throw new EnvUpdateError('配置值包含双引号，无法安全写入 .env');
  }
  return `"${value}"`;
}

export interface EnvUpdateResult {
  readonly text: string;
  readonly changed: boolean;
}

/**
 * 更新若干键；`undefined` 表示删除该键。
 *
 * 保留文件原有换行风格（CRLF/LF）、注释、空行与其他键的顺序；
 * 新键追加到末尾，删除键时一并移除对应行。
 */
export function updateDotenv(text: string, updates: Readonly<Record<string, string | undefined>>): EnvUpdateResult {
  const keys = Object.keys(updates);
  if (keys.length === 0) {
    return { text, changed: false };
  }

  // 先校验现有文件：解析错误 / 重复键必须拒绝，否则“更新成功”建立在歧义文件上。
  const parsed = parseDotenv(text);
  if (parsed.errors.length > 0) {
    const first = parsed.errors[0]!;
    throw new EnvUpdateError(`.env 第 ${String(first.line)} 行：${first.reason}`);
  }
  for (const key of keys) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new EnvUpdateError(`键名不合法：${key}`);
    }
  }

  // 每个值先格式化，保证要么全部合法要么一个都不改。
  const formatted = new Map<string, string | undefined>();
  for (const key of keys) {
    const value = updates[key];
    formatted.set(key, value === undefined ? undefined : formatEnvValue(value));
  }

  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const hadTrailingNewline = text.endsWith('\n') || text === '';
  const lines = text === '' ? [] : text.split(/\r?\n/);
  if (lines.length > 0 && lines.at(-1) === '') {
    lines.pop();
  }

  const handled = new Set<string>();
  const output: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) {
      output.push(line);
      continue;
    }
    const prefixMatch = /^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_]*)(\s*=)/.exec(line);
    if (prefixMatch === null) {
      output.push(line);
      continue;
    }
    const key = prefixMatch[2]!;
    if (!formatted.has(key) || handled.has(key)) {
      if (handled.has(key)) {
        // 理论上不会到达：重复键已在 parseDotenv 中拒绝。
        continue;
      }
      output.push(line);
      continue;
    }
    handled.add(key);
    const nextValue = formatted.get(key);
    if (nextValue === undefined) {
      // 删除键：连同该行一起移除。
      continue;
    }
    output.push(`${prefixMatch[1]}${key}=${nextValue}`);
  }

  for (const key of keys) {
    if (handled.has(key)) {
      continue;
    }
    const nextValue = formatted.get(key);
    if (nextValue === undefined) {
      continue;
    }
    output.push(`${key}=${nextValue}`);
  }

  const nextText = output.join(eol) + (hadTrailingNewline || output.length !== lines.length ? eol : '');
  return { text: nextText, changed: nextText !== text };
}
