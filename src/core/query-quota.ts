/**
 * 会话级累计查询配额（纯领域逻辑）。
 *
 * WHY 与 RemoteAccess 的“授权内计数”分开：
 * 一次授权结束后重新 `/remote` 会调用 `RemoteAccess.begin()` 并清零授权内计数；
 * 如果会话累计计数也跟着清零，模型每轮重新申请授权就能无限查。
 * 因此累计值由本类持有，并在每次远程尝试之前通过注入的持久端口预留（见 D4.1）。
 *
 * 核心层不导入任何存储适配器：持久化通过 QueryQuotaPort 由组装根注入。
 */

/** 一次查询尝试的预留请求；attemptId 由宿主生成，重试必须使用新的 attemptId。 */
export interface QueryAttemptReservation {
  readonly attemptId: string;
  readonly turnId: string;
  readonly runtimeId: string;
  readonly grantGeneration: number;
}

export interface QueryReserveResult {
  readonly ok: boolean;
  /** 预留成功后的累计已用次数。 */
  readonly queriesUsed?: number;
  readonly message?: string;
}

/** 持久端口：必须在返回前把预留写入并 sync，失败时不得放行本次尝试。 */
export interface QueryQuotaPort {
  reserve(attempt: QueryAttemptReservation): Promise<QueryReserveResult>;
}

export interface QueryQuotaOptions {
  readonly maxQueries: number;
  /** 恢复时的累计高水位（meta 与 query.reserve 的最大值）。 */
  readonly initialUsed?: number;
  readonly port?: QueryQuotaPort;
}

export class QueryQuota {
  private readonly maxQueries: number;
  private readonly port: QueryQuotaPort | undefined;
  private used: number;
  private attemptCounter = 0;

  constructor(options: QueryQuotaOptions) {
    if (!Number.isInteger(options.maxQueries) || options.maxQueries < 1) {
      throw new Error('查询配额上限必须是正整数');
    }
    const initial = options.initialUsed ?? 0;
    if (!Number.isInteger(initial) || initial < 0) {
      throw new Error('查询配额初始值必须是非负整数');
    }
    this.maxQueries = options.maxQueries;
    // 恢复值可能超过上限（旧会话按旧上限创建、之后全局上限变小）：保留原值，不夹取。
    this.used = initial;
    this.port = options.port;
  }

  get max(): number {
    return this.maxQueries;
  }

  get usedCount(): number {
    return this.used;
  }

  get remaining(): number {
    return Math.max(0, this.maxQueries - this.used);
  }

  /** 从持久高水位同步（启动恢复时使用；只允许抬高，不退款）。 */
  restore(used: number): void {
    if (used > this.used) {
      this.used = used;
    }
  }

  /**
   * 预留一次查询尝试。
   *
   * 必须先检查再预留，且持久失败不得放行：
   * 返回 ok=false 时调用方不得向远端发送任何字节；已预留但未发送的次数不退款。
   */
  async reserve(attempt: Omit<QueryAttemptReservation, 'attemptId'>): Promise<QueryReserveResult> {
    if (this.used >= this.maxQueries) {
      return {
        ok: false,
        queriesUsed: this.used,
        message: `会话累计查询次数已用尽（${String(this.maxQueries)} 次）；请新建诊断会话`,
      };
    }

    // 先本地递增再持久：即使持久失败，次数也不复用，避免失败重试绕过上限。
    this.used += 1;
    this.attemptCounter += 1;
    const reservation: QueryAttemptReservation = {
      ...attempt,
      attemptId: `${attempt.turnId}-${String(this.attemptCounter)}-${Date.now().toString(36)}`,
    };

    if (this.port === undefined) {
      return { ok: true, queriesUsed: this.used };
    }

    try {
      const result = await this.port.reserve(reservation);
      if (!result.ok) {
        return {
          ok: false,
          queriesUsed: this.used,
          message: result.message ?? '查询配额持久化失败，已拒绝本次远程查询',
        };
      }
      if (typeof result.queriesUsed === 'number' && result.queriesUsed > this.used) {
        this.used = result.queriesUsed;
      }
      return { ok: true, queriesUsed: this.used };
    } catch (error) {
      return {
        ok: false,
        queriesUsed: this.used,
        message: error instanceof Error ? `查询配额持久化失败：${error.message}` : '查询配额持久化失败',
      };
    }
  }
}
