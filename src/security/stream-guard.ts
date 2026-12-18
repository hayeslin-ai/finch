/**
 * 流式安全出口（D5 / H10）。
 *
 * WHY 不能对累计全文重新脱敏后直接发送：
 * 第一帧里可能是 `sk-ABCDEFGHIJK`（未完整、还没被规则匹配），
 * 下一帧补齐成完整密钥后才变成 `<API_KEY_1>`——先前已经发出去的前缀无法收回。
 * 因此这里对每个内置规则实现增量匹配器：
 * - 从可能成为敏感值的第一个字符起，把候选扣在内存里，直到全部规则都确认
 *   该前缀不可能再与未来字符构成匹配，才释放；
 * - 确认匹配后用同一个 Redactor 输出占位符，保证流式投影与最终内容编号一致；
 * - 候选超过 8 KiB 仍无法判定时输出固定占位符并进入丢弃态，直到边界出现；
 * - 自定义正则没有经过任意切分证明，整块退化为 final-only（由调用方在 end 时统一脱敏）。
 *
 * 不承诺识别所有敏感数据（与 Redactor 相同边界）。
 */
import { DEFAULT_RULES, type RedactionRule, type Redactor } from './redactor.js';

/** 未决候选上限。 */
export const STREAM_CANDIDATE_LIMIT = 8 * 1024;
/** 超长候选的固定占位符。 */
export const STREAM_OVERFLOW_PLACEHOLDER = '<REDACTED_OVERFLOW>';
/** EOF 时未闭合候选的固定占位符。 */
export const STREAM_UNCLOSED_PLACEHOLDER = '<REDACTED_UNCLOSED>';

type ClassifyResult =
  | { readonly kind: 'none' }
  | { readonly kind: 'partial' }
  | { readonly kind: 'match'; readonly length: number };

const NONE: ClassifyResult = { kind: 'none' };
const PARTIAL: ClassifyResult = { kind: 'partial' };
const matchOf = (length: number): ClassifyResult => ({ kind: 'match', length });

const WORD_CHAR = /[A-Za-z0-9_]/;

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && WORD_CHAR.test(ch);
}

/** 规则 1：URL 凭据 scheme://user:password@ —— 结束于 `@`。 */
function classifyUrlCredentials(s: string): ClassifyResult {
  if (!/[a-z]/i.test(s[0] ?? '')) return NONE;
  let i = 1;
  while (i < s.length && /[a-z0-9+.-]/i.test(s[i]!)) i += 1;
  if (i >= s.length) return PARTIAL;
  if (s[i] !== ':') return NONE;
  i += 1;
  if (i >= s.length) return PARTIAL;
  if (s[i] !== '/') return NONE;
  i += 1;
  if (i >= s.length) return PARTIAL;
  if (s[i] !== '/') return NONE;
  i += 1;
  if (i >= s.length) return PARTIAL;
  // user 部分：[^\s:/@]+ 后跟 ':'
  let userLen = 0;
  while (i < s.length) {
    const ch = s[i]!;
    if (ch === ':') break;
    if (/[\s/@]/.test(ch)) return NONE;
    userLen += 1;
    i += 1;
  }
  if (userLen === 0) return NONE;
  if (i >= s.length) return PARTIAL;
  i += 1; // 跳过 ':'
  if (i >= s.length) return PARTIAL;
  // 密码：[^\s@]+ 后跟 '@'
  let passLen = 0;
  while (i < s.length) {
    const ch = s[i]!;
    if (ch === '@') {
      return passLen > 0 ? matchOf(i + 1) : NONE;
    }
    if (/\s/.test(ch)) return NONE;
    passLen += 1;
    i += 1;
  }
  return PARTIAL;
}

/** 规则 2：Authorization[:=] [Bearer ] token。 */
function classifyAuthorization(s: string): ClassifyResult {
  const keyword = 'authorization';
  const lower = s.toLowerCase();
  if (lower.length <= keyword.length) {
    return keyword.startsWith(lower) ? PARTIAL : NONE;
  }
  if (!lower.startsWith(keyword)) return NONE;
  let i = keyword.length;
  while (i < s.length && /\s/.test(s[i]!)) i += 1;
  if (i >= s.length) return PARTIAL;
  if (s[i] !== ':' && s[i] !== '=') return NONE;
  i += 1;
  while (i < s.length && /\s/.test(s[i]!)) i += 1;
  if (i >= s.length) return PARTIAL;
  const rest = s.slice(i).toLowerCase();
  if (rest.length < 'bearer'.length) {
    if ('bearer'.startsWith(rest)) return PARTIAL;
  } else if (rest.startsWith('bearer')) {
    const after = s.slice(i + 'bearer'.length);
    if (after.length === 0) return PARTIAL;
    if (/^\s/.test(after)) {
      i += 'bearer'.length;
      while (i < s.length && /\s/.test(s[i]!)) i += 1;
      if (i >= s.length) return PARTIAL;
    }
  }
  const tokenClass = /[A-Za-z0-9._~+/-]/;
  let count = 0;
  while (i < s.length && tokenClass.test(s[i]!)) {
    count += 1;
    i += 1;
  }
  if (i >= s.length) return PARTIAL;
  if (count < 8) return NONE;
  while (i < s.length && s[i] === '=') i += 1;
  if (i >= s.length) return PARTIAL;
  return matchOf(i);
}

/** 通用「前缀 + 分隔符 + 至少 minLen 个 body 字符 + 词边界」分类。 */
function classifyPrefixed(
  s: string,
  prefixes: readonly string[],
  separator: RegExp,
  minLen: number,
  bodyChar: RegExp,
): ClassifyResult {
  const lower = s.toLowerCase();
  let prefix: string | undefined;
  for (const candidate of prefixes) {
    if (lower.startsWith(candidate)) {
      prefix = candidate;
      break;
    }
  }
  if (prefix === undefined) {
    for (const candidate of prefixes) {
      if (candidate.startsWith(lower)) return PARTIAL;
    }
    return NONE;
  }
  let i = prefix.length;
  if (i >= s.length) return PARTIAL;
  if (!separator.test(s[i]!)) return NONE;
  i += 1;
  const bodyStart = i;
  while (i < s.length && bodyChar.test(s[i]!)) i += 1;
  if (i >= s.length) return PARTIAL;
  // 遇到非 body 字符：截到最后一个词字符（`\b` 要求前一字符为词字符）。
  let end = i;
  while (end > bodyStart && !isWordChar(s[end - 1])) end -= 1;
  if (end - bodyStart < minLen) return NONE;
  if (end === i && isWordChar(s[i])) return NONE;
  return matchOf(end);
}

function classifyApiKey(s: string): ClassifyResult {
  return classifyPrefixed(s, ['sk', 'pk', 'api', 'key', 'token'], /[-_]/, 12, /[A-Za-z0-9_-]/);
}

/** 规则 4：JWT（eyJ + 三段 base64url）。 */
function classifyJwt(s: string): ClassifyResult {
  if (s.length < 3) {
    return s === '' || 'eyJ'.startsWith(s) ? PARTIAL : NONE;
  }
  if (!s.startsWith('eyJ')) return NONE;
  const segment = /[A-Za-z0-9_-]/;
  let i = 3;
  for (let seg = 0; seg < 3; seg += 1) {
    if (seg > 0) {
      if (i >= s.length) return PARTIAL;
      if (s[i] !== '.') return NONE;
      i += 1;
    }
    const segStart = i;
    while (i < s.length && segment.test(s[i]!)) i += 1;
    if (i >= s.length) return PARTIAL;
    let end = i;
    while (end > segStart && !isWordChar(s[end - 1])) end -= 1;
    if (end - segStart < 10) return NONE;
  }
  let end = i;
  while (end > 0 && !isWordChar(s[end - 1])) end -= 1;
  return matchOf(end);
}

/** 规则 5：password/secret/token 等字段赋值。 */
function classifyPasswordField(s: string): ClassifyResult {
  const keywords = ['password', 'passwd', 'pwd', 'secret', 'token', 'apikey', 'api_key'];
  const lower = s.toLowerCase();
  let keyword: string | undefined;
  for (const candidate of keywords) {
    if (lower.startsWith(candidate)) {
      keyword = candidate;
      break;
    }
  }
  if (keyword === undefined) {
    for (const candidate of keywords) {
      if (candidate.startsWith(lower)) return PARTIAL;
    }
    return NONE;
  }
  let i = keyword.length;
  while (i < s.length && /\s/.test(s[i]!)) i += 1;
  if (i >= s.length) return PARTIAL;
  if (s[i] !== ':' && s[i] !== '=') return NONE;
  i += 1;
  while (i < s.length && /\s/.test(s[i]!)) i += 1;
  if (i >= s.length) return PARTIAL;
  const first = s[i]!;
  if (first === '"' || first === "'") {
    const close = s.indexOf(first, i + 1);
    if (close < 0) return PARTIAL;
    return matchOf(close + 1);
  }
  const valueStart = i;
  while (i < s.length && !/[\s,;]/.test(s[i]!)) i += 1;
  if (i >= s.length) return PARTIAL;
  return i > valueStart ? matchOf(i) : NONE;
}

/** 规则 6：18 位身份证号。 */
function classifyIdCard(s: string): ClassifyResult {
  if (s.length === 0) return PARTIAL;
  const full = /^[1-9]\d{5}(19|20)\d{2}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])\d{3}[\dXx]/;
  if (s.length < 18) {
    // 逐段验证前缀可行性
    if (!/^[1-9]/.test(s[0]!)) return NONE;
    if (!/^[1-9]\d{0,5}$/.test(s)) {
      if (s.length > 6) {
        const rest = s.slice(6);
        if (!/^(?:1|2)?(?:9|0)?(?:\d{0,2})?$/.test(rest) && !/^[1-9]\d{5}(?:1|2|19|20)?$/.test(s)) {
          return NONE;
        }
      }
      // 非数字前缀直接失败
      if (!/^[1-9]\d*$/.test(s)) return NONE;
    }
    if (s.length >= 7 && !/^(1|19|2|20)$/.test(s.slice(6, Math.min(8, s.length)))) return NONE;
    if (s.length >= 9 && !s.slice(8, Math.min(10, s.length)).startsWith('0') && !s.slice(8, Math.min(10, s.length)).startsWith('1')) return NONE;
    if (s.length >= 10 && !/^(0[1-9]|1[0-2])$/.test(s.slice(8, 10))) return NONE;
    if (s.length >= 11 && !/^[0-3]$/.test(s[10]!)) return NONE;
    if (s.length >= 12 && !/^(0[1-9]|[12]\d|3[01])$/.test(s.slice(10, 12))) return NONE;
    return PARTIAL;
  }
  if (!full.test(s)) return NONE;
  if (s.length === 18) return PARTIAL; // 等待第 19 个字符确认词边界
  return isWordChar(s[18]) ? NONE : matchOf(18);
}

/** 规则 7：11 位手机号。 */
function classifyPhone(s: string): ClassifyResult {
  if (s.length === 0) return PARTIAL;
  if (s[0] !== '1') return NONE;
  if (s.length >= 2 && !/[3-9]/.test(s[1]!)) return NONE;
  if (s.length < 11) return /^\d+$/.test(s) ? PARTIAL : NONE;
  if (!/^1[3-9]\d{9}$/.test(s.slice(0, 11))) return NONE;
  if (s.length === 11) return PARTIAL;
  return isWordChar(s[11]) ? NONE : matchOf(11);
}

/** 规则 8：邮箱。 */
function classifyEmail(s: string): ClassifyResult {
  const local = /[A-Za-z0-9._%+-]/;
  const domain = /[A-Za-z0-9.-]/;
  let i = 0;
  while (i < s.length && local.test(s[i]!)) i += 1;
  if (i >= s.length) return PARTIAL;
  if (s[i] !== '@') return NONE;
  const at = i;
  i += 1;
  while (i < s.length && domain.test(s[i]!)) i += 1;
  if (i >= s.length) return PARTIAL;
  if (isWordChar(s[i])) return NONE;
  let end = i;
  while (end > 0 && !isWordChar(s[end - 1])) end -= 1;
  if (end <= at) return NONE;
  const candidate = s.slice(0, end);
  if (!/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(candidate)) return NONE;
  return matchOf(end);
}

const BUILTIN_CLASSIFIERS: ReadonlyMap<string, (s: string) => ClassifyResult> = new Map([
  ['url-credentials', classifyUrlCredentials],
  ['authorization', classifyAuthorization],
  ['api-key', classifyApiKey],
  ['jwt', classifyJwt],
  ['password-field', classifyPasswordField],
  ['id-card', classifyIdCard],
  ['phone', classifyPhone],
  ['email', classifyEmail],
]);

/** 判断 EOF 时残留的未决候选是否具有敏感结构的显式信号（避免把句尾普通单词误遮蔽）。 */
function looksLikeUnclosedSecret(tail: string): boolean {
  if (/^[A-Za-z0-9._%+-]+@/.test(tail)) return true;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(tail)) return true;
  if (/^authorization\s*[:=]/i.test(tail)) return true;
  if (/^(?:password|passwd|pwd|secret|token|apikey|api_key)\s*[:=]/i.test(tail)) return true;
  if (/^(?:sk|pk|api|key|token)[-_]/i.test(tail)) return true;
  if (/^eyJ/.test(tail)) return true;
  if (/^1[3-9]\d{5,}$/.test(tail)) return true;
  if (/^[1-9]\d{6,}$/.test(tail)) return true;
  return false;
}

/**
 * 某个规则块的安全流式投影。
 *
 * `push(delta)` 返回新增的安全文本（可能为空）；每一帧拼接后的结果就是“已证明安全前缀”。
 * `end()` 释放剩余内容并处理 EOF 未闭合候选。
 */
export class StreamGuard {
  private pending = '';
  private previousChar = '';
  private discardContinuation = false;
  private projection = '';
  private readonly classifiers: ReadonlyArray<(s: string) => ClassifyResult>;
  private readonly redactor: Redactor;
  /** 存在未经切分证明的自定义规则时为 true：整块 final-only。 */
  readonly finalOnly: boolean;

  constructor(redactor: Redactor, rules: readonly RedactionRule[] = DEFAULT_RULES) {
    this.redactor = redactor;
    const classifiers: Array<(s: string) => ClassifyResult> = [];
    let finalOnly = false;
    for (const rule of rules) {
      const classify = BUILTIN_CLASSIFIERS.get(rule.id);
      if (classify === undefined) {
        finalOnly = true;
      } else {
        classifiers.push(classify);
      }
    }
    this.classifiers = classifiers;
    this.finalOnly = finalOnly;
  }

  /** 当前已证明安全的投影。 */
  get safeText(): string {
    return this.projection;
  }

  /** 当前未决候选长度；诊断与测试使用。 */
  get pendingLength(): number {
    return this.pending.length;
  }

  /**
   * 消费一段增量文本，返回本次新释放的安全文本。
   * 调用方必须保证输入单调累积（前缀改写由宿主检测并中止）。
   */
  push(delta: string): string {
    if (delta === '') {
      return '';
    }
    if (this.finalOnly) {
      // final-only：结束前不释放任何内容，只累积原始缓冲。
      this.pending += delta;
      return '';
    }

    this.pending += delta;
    let emitted = this.drain();
    if (this.pending.length > STREAM_CANDIDATE_LIMIT) {
      emitted += STREAM_OVERFLOW_PLACEHOLDER;
      this.projection += STREAM_OVERFLOW_PLACEHOLDER;
      this.pending = '';
      this.discardContinuation = true;
    }
    return emitted;
  }

  /** 结束当前块并释放全部剩余内容；未闭合候选保守遮蔽。 */
  end(): string {
    if (this.finalOnly) {
      const redacted = this.redactor.redact(this.pending);
      this.pending = '';
      this.projection = redacted;
      return redacted;
    }

    let emitted = this.drainEnd();
    this.pending = '';
    this.previousChar = '';
    this.discardContinuation = false;
    return emitted;
  }

  private safeEmit(text: string): string {
    const redacted = this.redactor.redact(text);
    this.projection += redacted;
    return redacted;
  }

  private drain(): string {
    let out = '';
    for (;;) {
      if (this.discardContinuation) {
        const boundary = this.pending.search(/\s/);
        if (boundary < 0) {
          this.pending = '';
          break;
        }
        this.pending = this.pending.slice(boundary);
        this.discardContinuation = false;
        continue;
      }
      if (this.pending === '') break;

      const candidate = this.findCandidate(this.pending);
      if (candidate === undefined) {
        out += this.safeEmit(this.pending);
        this.previousChar = this.pending.at(-1) ?? this.previousChar;
        this.pending = '';
        break;
      }
      if (candidate.index > 0) {
        const before = this.pending.slice(0, candidate.index);
        out += this.safeEmit(before);
        this.previousChar = before.at(-1) ?? this.previousChar;
        this.pending = this.pending.slice(candidate.index);
        continue;
      }
      if (candidate.matchLength !== undefined) {
        const matched = this.pending.slice(0, candidate.matchLength);
        out += this.safeEmit(matched);
        this.previousChar = matched.at(-1) ?? this.previousChar;
        this.pending = this.pending.slice(candidate.matchLength);
        continue;
      }
      // 未决候选：等待更多输入。
      break;
    }
    return out;
  }

  private drainEnd(): string {
    let out = '';
    for (;;) {
      if (this.pending === '') break;
      const candidate = this.findCandidate(this.pending);
      if (candidate === undefined) {
        out += this.safeEmit(this.pending);
        this.pending = '';
        break;
      }
      if (candidate.index > 0) {
        const before = this.pending.slice(0, candidate.index);
        out += this.safeEmit(before);
        this.previousChar = before.at(-1) ?? this.previousChar;
        this.pending = this.pending.slice(candidate.index);
        continue;
      }
      if (candidate.matchLength !== undefined) {
        const matched = this.pending.slice(0, candidate.matchLength);
        out += this.safeEmit(matched);
        this.previousChar = matched.at(-1) ?? this.previousChar;
        this.pending = this.pending.slice(candidate.matchLength);
        continue;
      }
      // EOF 即边界：追加哨兵空白重新分类，能构成完整匹配的正常脱敏。
      const tail = this.pending;
      const atEof = this.classifyAtEof(tail);
      if (atEof !== undefined) {
        const matched = tail.slice(0, atEof);
        out += this.safeEmit(matched);
        this.pending = tail.slice(atEof);
        this.previousChar = matched.at(-1) ?? this.previousChar;
        continue;
      }
      if (looksLikeUnclosedSecret(tail)) {
        // 未闭合候选：固定占位符，保守遮蔽。
        out += STREAM_UNCLOSED_PLACEHOLDER;
        this.projection += STREAM_UNCLOSED_PLACEHOLDER;
      } else {
        // 普通文本（如句尾单词）：按普通文本脱敏输出，不误遮蔽。
        out += this.safeEmit(tail);
      }
      this.pending = '';
      break;
    }
    return out;
  }

  /** 在 EOF 处（视为紧跟一个非词字符边界）重新分类；返回完整匹配长度或 undefined。 */
  private classifyAtEof(tail: string): number | undefined {
    const sentinel = `${tail} `;
    for (const classify of this.classifiers) {
      const result = classify(sentinel);
      if (result.kind === 'match' && result.length <= tail.length) {
        return result.length;
      }
    }
    return undefined;
  }

  /** 找 pending 中最早的候选起点；没有候选返回 undefined。 */
  private findCandidate(text: string): { index: number; matchLength?: number } | undefined {
    for (let index = 0; index < text.length; index += 1) {
      const prev = index === 0 ? this.previousChar : text[index - 1];
      if (isWordChar(prev)) continue;
      const tail = text.slice(index);
      let partial = false;
      for (const classify of this.classifiers) {
        const result = classify(tail);
        if (result.kind === 'match') {
          return { index, matchLength: result.length };
        }
        if (result.kind === 'partial') {
          partial = true;
        }
      }
      if (partial) {
        return { index };
      }
    }
    return undefined;
  }
}
