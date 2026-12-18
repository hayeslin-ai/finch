/**
 * Web 入口认证（D1 / D9 / H20）。
 *
 * WHY 显式 Authorization: Bearer，而不是 Cookie：
 * 浏览器对同一 host 不同端口共享 Cookie（合成 CookieJar 已复现），
 * 端口不是 origin 的 Cookie 隔离边界；Cookie 凭证会被其他回环端口自动发送。
 * 因此 token 只从入口 fragment 读取、按 origin 存 sessionStorage，请求显式带 Bearer 头。
 *
 * 认证细节：
 * - token 每次启动随机生成（32 字节），经 sha256 定长后 timingSafeEqual 比较；
 * - 先验证正确 token：合法请求不受错误尝试计数影响；
 * - 错误 Bearer 共用 10 次/分钟的失败限速；缺失认证直接 401 不计入限速。
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const RATE_LIMIT_MAX_FAILURES = 10;
const RATE_LIMIT_WINDOW_MS = 60_000;

export class WebAuth {
  readonly token: string;
  private readonly expectedDigest: Buffer;
  private failures: number[] = [];

  constructor(token?: string) {
    this.token = token ?? randomBytes(32).toString('hex');
    this.expectedDigest = createHash('sha256').update(this.token, 'utf8').digest();
  }

  /** 校验 Authorization 头；返回 'ok' | 'missing' | 'denied' | 'rate_limited'。 */
  check(authorization: string | undefined, now = Date.now()): 'ok' | 'missing' | 'denied' | 'rate_limited' {
    if (authorization === undefined || authorization === '') {
      return 'missing';
    }
    const match = /^Bearer\s+(\S+)$/.exec(authorization);
    if (match === null) {
      return this.registerFailure(now) ? 'rate_limited' : 'denied';
    }
    const presented = match[1] ?? '';
    const digest = createHash('sha256').update(presented, 'utf8').digest();
    const valid = timingSafeEqual(digest, this.expectedDigest);
    if (valid) {
      // 正确 token 始终不受错误尝试计数影响。
      return 'ok';
    }
    return this.registerFailure(now) ? 'rate_limited' : 'denied';
  }

  /** 当前窗口内是否已触发限速（供错误响应带 retryAfterMs）。 */
  retryAfterMs(now = Date.now()): number {
    this.prune(now);
    if (this.failures.length < RATE_LIMIT_MAX_FAILURES) {
      return 0;
    }
    const oldest = this.failures[0] ?? now;
    return Math.max(0, oldest + RATE_LIMIT_WINDOW_MS - now);
  }

  private registerFailure(now: number): boolean {
    this.prune(now);
    if (this.failures.length >= RATE_LIMIT_MAX_FAILURES) {
      return true;
    }
    this.failures.push(now);
    return false;
  }

  private prune(now: number): void {
    const cutoff = now - RATE_LIMIT_WINDOW_MS;
    this.failures = this.failures.filter((at) => at > cutoff);
  }
}

/** 入口 URL：fragment 不进入 HTTP 请求或 Referer。 */
export function buildEntryUrl(port: number, token: string): string {
  return `http://127.0.0.1:${String(port)}/#token=${token}`;
}
