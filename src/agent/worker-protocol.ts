/**
 * 受控 worker 的版本化控制帧（D1 / H17）。
 *
 * 主进程 ↔ worker 只交换这些帧；帧在发送前检查大小上限，接收方同样拒绝超限帧。
 * 约束：worker 只接收当前模型、其凭证与脱敏上下文；不接收登录凭证（JUMP_*）。
 * 帧版本不匹配直接拒绝（fail-closed）。
 */
import type { AppPaths } from '../config/paths.js';

/** assistant block 原始累计内容与安全投影各自的字节上限（与 D5.1 一致）。 */
export const WORKER_BLOCK_LIMIT_BYTES = 256 * 1024;

export const WORKER_PROTOCOL_VERSION = 1 as const;

/** 控制帧大小上限；block 上限 256 KiB，其余余量给 JSON 封装。 */
export const WORKER_FRAME_MAX_BYTES = 1024 * 1024;

/** 交给 worker 的模型投影：只包含当前 provider 与当前模型，不含任何 `!command` 或登录变量。 */
export interface WorkerModelProjection {
  readonly provider: string;
  readonly baseUrl: string;
  readonly api: string;
  readonly apiKey: string;
  readonly headers?: Record<string, string>;
  readonly model: {
    readonly id: string;
    readonly name: string;
    readonly contextWindow: number;
    readonly maxTokens: number;
    readonly reasoning: boolean;
    readonly input: readonly string[];
    readonly thinkingLevelMap?: Record<string, string | null | undefined>;
  };
}

/** 工具描述（名称/描述/参数 schema JSON 文本）；worker 用同一份 schema 注册代理工具。 */
export interface WorkerToolDescriptor {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly parametersSchema: Record<string, unknown>;
}

export type HostToWorkerFrame =
  | {
      readonly v: 1;
      readonly type: 'init';
      readonly paths: AppPaths;
      readonly repoRoot: string;
      readonly serviceId: string;
      readonly sessionId: string;
      readonly model: WorkerModelProjection;
      readonly modelLabel: string;
      readonly seedText: string;
      readonly tools: readonly WorkerToolDescriptor[];
      readonly evidenceIds: readonly { readonly id: string; readonly sourceKind: string }[];
    }
  | {
      readonly v: 1;
      readonly type: 'prompt';
      readonly requestId: string;
      readonly text: string;
      /** 输入来源：普通输入为 rpc（宿主已 prepared），/remote kickoff 为 extension（仅脱敏）。 */
      readonly source?: 'rpc' | 'extension';
    }
  | { readonly v: 1; readonly type: 'abort' }
  | {
      readonly v: 1;
      readonly type: 'tool-result';
      readonly callId: string;
      readonly result: { readonly content: Array<{ readonly type: 'text'; readonly text: string }>; readonly details?: Record<string, unknown> };
    }
  | {
      readonly v: 1;
      readonly type: 'tool-failed';
      readonly callId: string;
      readonly message: string;
    }
  | {
      readonly v: 1;
      readonly type: 'evidence-sync';
      readonly items: readonly { readonly id: string; readonly sourceKind: string }[];
    }
  | { readonly v: 1; readonly type: 'dispose' };

export type WorkerToHostFrame =
  | { readonly v: 1; readonly type: 'ready'; readonly diagnostics: readonly string[] }
  | { readonly v: 1; readonly type: 'init-failed'; readonly reason: string }
  | {
      readonly v: 1;
      readonly type: 'prompt-preflight';
      readonly requestId: string;
      readonly disposition: 'started' | 'queued' | 'handled';
    }
  | { readonly v: 1; readonly type: 'prompt-done'; readonly requestId: string; readonly error?: boolean }
  | { readonly v: 1; readonly type: 'abort-done' }
  | {
      readonly v: 1;
      readonly type: 'tool-call';
      readonly callId: string;
      readonly name: string;
      readonly args: unknown;
    }
  | { readonly v: 1; readonly type: 'message-start'; readonly role: string }
  | {
      readonly v: 1;
      readonly type: 'message-update';
      readonly text?: string;
      readonly thinking?: string;
      readonly truncated?: boolean;
    }
  | {
      readonly v: 1;
      readonly type: 'message-end';
      readonly role: string;
      readonly text: string;
      readonly thinking?: string;
      readonly model?: string;
      readonly errorMessage?: string;
    }
  | { readonly v: 1; readonly type: 'agent-start' }
  | { readonly v: 1; readonly type: 'agent-settled'; readonly aborted: boolean }
  | { readonly v: 1; readonly type: 'notice'; readonly level: 'info' | 'warning' | 'error'; readonly message: string }
  | {
      readonly v: 1;
      readonly type: 'recorder-event';
      readonly eventType: string;
      readonly payload: Record<string, string | number>;
    }
  | { readonly v: 1; readonly type: 'disposed' };

/** 发送前检查帧大小；超限返回 undefined 由调用方改为发送截断/错误帧。 */
export function encodeFrame(frame: HostToWorkerFrame | WorkerToHostFrame): string | undefined {
  const text = JSON.stringify(frame);
  if (Buffer.byteLength(text, 'utf8') > WORKER_FRAME_MAX_BYTES) {
    return undefined;
  }
  return text;
}

/** 解析并校验版本；非法返回 undefined（调用方按协议错乱关闭）。 */
export function decodeFrame(text: string): HostToWorkerFrame | WorkerToHostFrame | undefined {
  if (Buffer.byteLength(text, 'utf8') > WORKER_FRAME_MAX_BYTES * 2) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(text) as { v?: unknown; type?: unknown };
    if (parsed.v !== WORKER_PROTOCOL_VERSION || typeof parsed.type !== 'string') {
      return undefined;
    }
    return parsed as HostToWorkerFrame | WorkerToHostFrame;
  } catch {
    return undefined;
  }
}

