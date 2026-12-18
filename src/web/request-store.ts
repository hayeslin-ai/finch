/**
 * 持久幂等账本（D7.1 / H15）。
 *
 * WHY：所有可重试写请求都必须能在崩溃/重连后得到确定结果，且副作用绝不自动重放。
 * - 请求在副作用之前以 pending 独占登记并 sync；
 * - 同 key 并发请求合并到同一个在途 promise，不进入 session_busy、不启动第二个操作；
 * - 在途期间即可持久 ack（第一次对外响应的安全结果），后续重试返回同一个 ack；
 * - 终态（completed/interrupted）至少保留 48 小时；pending/accepted 中仍运行的请求不清理；
 * - 启动时先结算遗留中断（由宿主按持久事实核对），再清理过期记录；
 * - requests/clock.json 保存服务端时间高水位，防止回拨时钟让旧 key 重新执行；
 * - 账本容量 10000 条 / 16 MiB；清理后仍满返回 507 request_ledger_full。
 *
 * 账本不保存请求正文、认证头或 token；bodyHash 只存在 0600 私有账本文件里。
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, open, readFile, readdir, rename, unlink } from 'node:fs/promises';
import path from 'node:path';

import { ApiError } from './http-utils.js';
import { LIMITS } from './shared/protocol.js';

export type RequestPhase = 'pending' | 'accepted' | 'completed' | 'interrupted';

export interface SafeResponse {
  readonly status: number;
  readonly body: unknown;
}

export interface RequestRecord {
  readonly requestId: string;
  readonly keyHash: string;
  readonly issuedAt: number;
  readonly receivedAt: number;
  readonly method: string;
  readonly route: string;
  readonly resourceId: string;
  readonly bodyHash: string;
  phase: RequestPhase;
  turnId?: string;
  ack?: SafeResponse;
  outcome?: unknown;
  updatedAt: string;
}

/** GET /api/requests/:requestId 的安全视图：不含 bodyHash、正文与密钥。 */
export interface RequestView {
  readonly requestId: string;
  readonly phase: RequestPhase;
  readonly method: string;
  readonly route: string;
  readonly resourceId: string;
  readonly receivedAt: string;
  readonly updatedAt: string;
  readonly turnId?: string;
  readonly ack?: SafeResponse;
  readonly outcome?: unknown;
}

export const IDEMPOTENCY_KEY_PATTERN = /^(\d{13})\.[0-9a-f]{32}$/;
const KEY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const KEY_MAX_FUTURE_MS = 2 * 60 * 1000;
const TERMINAL_RETENTION_MS = 48 * 60 * 60 * 1000;

export function hashKey(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

export function hashBody(body: unknown): string {
  // 稳定序列化：调用方传入规范化后的 body 字符串时直接哈希。
  const text = typeof body === 'string' ? body : JSON.stringify(body ?? {});
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function identityKey(method: string, route: string, resourceId: string, keyHash: string): string {
  return `${method} ${route} ${resourceId} ${keyHash}`;
}

interface InFlight {
  readonly promise: Promise<{ status: number; body: unknown }>;
  readonly done: () => void;
}

export class RequestStore {
  private readonly records = new Map<string, RequestRecord>();
  private readonly byId = new Map<string, RequestRecord>();
  private readonly byIdentity = new Map<string, string>();
  private readonly inFlight = new Map<string, InFlight>();
  private clockHighWater = 0;
  private initialized = false;

  constructor(
    private readonly webStateDir: string,
    private readonly now: () => number = () => Date.now(),
  ) {}

  private get requestsDir(): string {
    return path.join(this.webStateDir, 'requests');
  }

  private recordFile(requestId: string): string {
    return path.join(this.requestsDir, `${requestId}.json`);
  }

  private get clockFile(): string {
    return path.join(this.requestsDir, 'clock.json');
  }

  /** 读取账本与时钟高水位；不结算（结算由宿主按持久事实调用 settleInterrupted）。 */
  async init(): Promise<void> {
    if (this.initialized) return;
    await mkdir(this.requestsDir, { recursive: true, mode: 0o700 });
    try {
      const clock = JSON.parse(await readFile(this.clockFile, 'utf8')) as { highWaterMs?: number };
      if (typeof clock.highWaterMs === 'number' && Number.isFinite(clock.highWaterMs)) {
        this.clockHighWater = clock.highWaterMs;
      }
    } catch {
      this.clockHighWater = 0;
    }
    let names: string[];
    try {
      names = await readdir(this.requestsDir);
    } catch {
      names = [];
    }
    for (const name of names) {
      if (!name.endsWith('.json') || name === 'clock.json') continue;
      try {
        const record = JSON.parse(await readFile(path.join(this.requestsDir, name), 'utf8')) as RequestRecord;
        if (typeof record.requestId !== 'string' || typeof record.keyHash !== 'string') continue;
        this.records.set(record.requestId, record);
        this.byId.set(record.requestId, record);
        this.byIdentity.set(
          identityKey(record.method, record.route, record.resourceId, record.keyHash),
          record.requestId,
        );
      } catch {
        // 损坏的请求记录：不静默删除，保留文件；跳过内存索引。
      }
    }
    this.initialized = true;
  }

  /** 当前系统时间是否早于账本高水位（回拨检测）。 */
  clockRolledBack(): boolean {
    return this.now() < this.clockHighWater;
  }

  private async advanceClock(): Promise<void> {
    const current = this.now();
    if (current <= this.clockHighWater) {
      return;
    }
    await mkdir(this.requestsDir, { recursive: true, mode: 0o700 });
    const temporary = path.join(this.requestsDir, `.clock.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
    const handle = await open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify({ highWaterMs: current }), 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, this.clockFile);
    this.clockHighWater = current;
  }

  private async persist(record: RequestRecord): Promise<void> {
    await mkdir(this.requestsDir, { recursive: true, mode: 0o700 });
    const temporary = path.join(
      this.requestsDir,
      `.${record.requestId}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`,
    );
    const handle = await open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(record), 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, this.recordFile(record.requestId));
    this.records.set(record.requestId, record);
    this.byId.set(record.requestId, record);
    this.byIdentity.set(
      identityKey(record.method, record.route, record.resourceId, record.keyHash),
      record.requestId,
    );
  }

  private totalBytes(): number {
    let bytes = 0;
    for (const record of this.records.values()) {
      bytes += Buffer.byteLength(JSON.stringify(record));
    }
    return bytes;
  }

  /** 清理超过保留期的终态记录；返回清理条数。 */
  async cleanupExpired(): Promise<number> {
    const now = this.now();
    let removed = 0;
    for (const record of [...this.records.values()]) {
      const terminal = record.phase === 'completed' || record.phase === 'interrupted';
      if (!terminal) continue;
      const updatedAt = Date.parse(record.updatedAt);
      if (!Number.isFinite(updatedAt)) continue;
      if (now - updatedAt < TERMINAL_RETENTION_MS) continue;
      if (this.inFlight.has(record.requestId)) continue;
      await unlink(this.recordFile(record.requestId)).catch(() => undefined);
      this.records.delete(record.requestId);
      this.byId.delete(record.requestId);
      this.byIdentity.delete(identityKey(record.method, record.route, record.resourceId, record.keyHash));
      removed += 1;
    }
    return removed;
  }

  get(requestId: string): RequestRecord | undefined {
    return this.byId.get(requestId);
  }

  /** 是否有在途（执行中）的写请求。 */
  hasPendingInFlight(): boolean {
    return this.inFlight.size > 0;
  }

  view(requestId: string): RequestView | undefined {
    const record = this.byId.get(requestId);
    if (record === undefined) return undefined;
    return {
      requestId: record.requestId,
      phase: record.phase,
      method: record.method,
      route: record.route,
      resourceId: record.resourceId,
      receivedAt: new Date(record.receivedAt).toISOString(),
      updatedAt: record.updatedAt,
      ...(record.turnId === undefined ? {} : { turnId: record.turnId }),
      ...(record.ack === undefined ? {} : { ack: record.ack }),
      ...(record.outcome === undefined ? {} : { outcome: record.outcome }),
    };
  }

  /** 启动恢复：把遗留的 pending/accepted 标为 interrupted（宿主已核对持久事实后调用）。 */
  async settleInterrupted(verify: (record: RequestRecord) => 'completed' | 'interrupted' | 'ack' = () => 'interrupted'): Promise<void> {
    for (const record of [...this.records.values()]) {
      if (record.phase !== 'pending' && record.phase !== 'accepted') continue;
      const verdict = verify(record);
      if (verdict === 'completed') {
        await this.persist({ ...record, phase: 'completed', updatedAt: new Date().toISOString() });
      } else if (verdict === 'interrupted') {
        await this.persist({ ...record, phase: 'interrupted', updatedAt: new Date().toISOString() });
      }
    }
  }

  /** 更新既有请求的 phase / ack / outcome（CAS 串行；phase 不倒退，已发出 ack 不改写）。 */
  async update(
    requestId: string,
    mutate: (record: RequestRecord) => RequestRecord,
  ): Promise<RequestRecord> {
    const current = this.byId.get(requestId);
    if (current === undefined) {
      throw new ApiError('not_found');
    }
    const next = mutate(current);
    // 不变量：phase 不倒退；已发出的 ack 不被改写。
    const order: Record<RequestPhase, number> = { pending: 0, accepted: 1, completed: 2, interrupted: 2 };
    const phase = order[next.phase] < order[current.phase] ? current.phase : next.phase;
    const ack = current.ack !== undefined ? current.ack : next.ack;
    const normalized: RequestRecord = {
      ...next,
      phase,
      ...(ack === undefined ? {} : { ack }),
      updatedAt: new Date().toISOString(),
    };
    await this.persist(normalized);
    return normalized;
  }

  /** 标记完成（终态）并记录安全 outcome。 */
  async complete(requestId: string, outcome?: unknown): Promise<RequestRecord> {
    return this.update(requestId, (record) => ({
      ...record,
      phase: 'completed',
      ...(outcome === undefined ? {} : { outcome }),
    }));
  }

  /** 标记为中断（终态）。 */
  async interrupt(requestId: string, outcome?: unknown): Promise<RequestRecord> {
    return this.update(requestId, (record) => ({
      ...record,
      phase: 'interrupted',
      ...(outcome === undefined ? {} : { outcome }),
    }));
  }

  /**
   * 执行一个可重试写请求。
   *
   * - 新 key：pending 落盘后执行 fn；fn 返回 {status, body, phase?, turnId?}，
   *   ledger 持久化 ack 与 phase（202 → accepted，其余为 completed）；
   * - 已存在同 identity：bodyHash 不同 → idempotency_conflict；有 ack → 原样返回；
   *   在途 → 等待同一个 promise；已中断且无 ack → request_interrupted；
   * - key 格式错误/时间窗越界/时钟回拨/账本满：按 D9 拒绝，不执行 fn。
   */
  async execute(
    input: {
      readonly method: string;
      readonly route: string;
      readonly resourceId: string;
      readonly key: string;
      readonly body: unknown;
    },
    fn: (requestId: string) => Promise<{
      readonly status: number;
      readonly body: unknown;
      readonly phase?: 'accepted' | 'completed';
      readonly turnId?: string;
    }>,
  ): Promise<{ readonly status: number; readonly body: unknown; readonly replayed: boolean; readonly requestId: string }> {
    const match = IDEMPOTENCY_KEY_PATTERN.exec(input.key);
    if (match === null) {
      throw new ApiError('invalid_request', { field: 'Idempotency-Key' });
    }
    const issuedAt = Number(match[1]);
    const keyHash = hashKey(input.key);
    const bodyHash = hashBody(input.body);
    const identity = identityKey(input.method, input.route, input.resourceId, keyHash);
    const now = this.now();

    const existingId = this.byIdentity.get(identity);
    if (existingId !== undefined) {
      const existing = this.byId.get(existingId);
      if (existing !== undefined) {
        if (existing.bodyHash !== bodyHash) {
          throw new ApiError('idempotency_conflict', { requestId: existing.requestId });
        }
        if (existing.ack !== undefined) {
          return { status: existing.ack.status, body: existing.ack.body, replayed: true, requestId: existing.requestId };
        }
        const pending = this.inFlight.get(existingId);
        if (pending !== undefined) {
          const result = await pending.promise;
          return { status: result.status, body: result.body, replayed: true, requestId: existing.requestId };
        }
        if (existing.phase === 'interrupted') {
          throw new ApiError('request_interrupted', { requestId: existing.requestId });
        }
        // pending/accepted 但既不在途也无 ack：只有崩溃遗留，未结算前不重放。
        throw new ApiError('request_interrupted', { requestId: existing.requestId });
      }
    }

    // 新 key 时效：只接受过去 24 小时至未来 2 分钟。
    if (issuedAt < now - KEY_MAX_AGE_MS) {
      throw new ApiError('idempotency_expired');
    }
    if (issuedAt > now + KEY_MAX_FUTURE_MS) {
      throw new ApiError('invalid_request', { field: 'Idempotency-Key' });
    }
    if (this.clockRolledBack()) {
      throw new ApiError('persistence_error', { reason: 'clock_rollback' });
    }

    // 容量检查：满了先清理过期终态；仍满则拒绝（不执行副作用）。这一步没有 await 时
    // 直接进入同步独占登记；有清理时才 await，清理后递归重跑一次完整的查表逻辑。
    if (
      this.records.size >= LIMITS.REQUEST_LEDGER_MAX_ENTRIES ||
      this.totalBytes() >= LIMITS.REQUEST_LEDGER_MAX_BYTES
    ) {
      await this.cleanupExpired();
      if (
        this.records.size >= LIMITS.REQUEST_LEDGER_MAX_ENTRIES ||
        this.totalBytes() >= LIMITS.REQUEST_LEDGER_MAX_BYTES
      ) {
        throw new ApiError('request_ledger_full');
      }
      return this.execute(input, fn);
    }

    // 同步独占登记（在任何 await 之前）：并发同 key 请求在查表阶段合并到同一在途 promise。
    const requestId = `req-${randomBytes(12).toString('hex')}`;
    const record: RequestRecord = {
      requestId,
      keyHash,
      issuedAt,
      receivedAt: now,
      method: input.method,
      route: input.route,
      resourceId: input.resourceId,
      bodyHash,
      phase: 'pending',
      updatedAt: new Date().toISOString(),
    };
    this.records.set(requestId, record);
    this.byId.set(requestId, record);
    this.byIdentity.set(identity, requestId);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const promise = (async () => {
      try {
        // 推进服务端时钟高水位并 sync；pending 先落盘并 sync，之后才执行副作用。
        await this.advanceClock();
        await this.persist(record);
        const result = await fn(requestId);
        const phase = result.phase ?? (result.status === 202 ? 'accepted' : 'completed');
        const updated: RequestRecord = {
          ...record,
          phase,
          ack: { status: result.status, body: result.body },
          ...(result.turnId === undefined ? {} : { turnId: result.turnId }),
          updatedAt: new Date().toISOString(),
        };
        try {
          await this.persist(updated);
        } catch {
          // ack 持久失败：中止已启动的工作由 fn 内部处理失败语义后抛出。
          throw new ApiError('persistence_error', { requestId });
        }
        return { status: result.status, body: result.body };
      } catch (error) {
        if (error instanceof ApiError && error.details?.['requestId'] === requestId) {
          throw error;
        }
        try {
          await this.interrupt(requestId, { reason: 'failed' });
        } catch {
          // 账本更新失败：保留 pending，由重启恢复处理。
        }
        throw error;
      } finally {
        release();
        this.inFlight.delete(requestId);
        void gate;
      }
    })();
    this.inFlight.set(requestId, { promise, done: release });

    const result = await promise;
    return { status: result.status, body: result.body, replayed: false, requestId };
  }
}
