/**
 * 全局 SSE 通道（D5 / D5.1）。
 *
 * WHY 单条全局流：每标签页一条 fetch SSE 覆盖所有会话；切换会话只拉转录，不重建流。
 * 连接建立后先发送 `snapshot` server 事件（serverEpoch + 各会话水位与 activeBlockIds），
 * 再按顺序应用缓冲事件；`ping` 每 25 秒一发；关闭时先发 `server.shutdown` 再 end。
 *
 * 背压：每个客户端有事件/字节上限（500 条或 4 MiB），超限断开订阅，由客户端用快照重建，
 * 绝不在服务端积累无界缓冲。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import { LIMITS, SSE_HEADERS, type ServerEvent, type SessionEvent, type SnapshotSession } from './shared/protocol.js';

export interface SnapshotPayload {
  readonly serverEpoch: string;
  readonly sessions: readonly SnapshotSession[];
}

function formatSse(eventName: string, data: unknown): string {
  return `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
}

interface SseClient {
  readonly id: number;
  readonly response: ServerResponse;
  readonly request: IncomingMessage;
  ready: boolean;
  buffered: string[];
  queuedBytes: number;
  closed: boolean;
  waitingDrain: boolean;
  pending: string[];
  onClose: () => void;
}

export class SseHub {
  private readonly clients = new Map<number, SseClient>();
  private nextClientId = 1;
  private pingTimer: NodeJS.Timeout | undefined;
  private shuttingDown = false;

  constructor(
    private readonly serverEpoch: string,
    private readonly snapshotProvider: () => Promise<SnapshotPayload>,
    private readonly onError?: (error: unknown) => void,
  ) {}

  get clientCount(): number {
    return this.clients.size;
  }

  /** 启动心跳定时器；每 25 秒广播 ping。 */
  startHeartbeat(): void {
    if (this.pingTimer !== undefined) return;
    this.pingTimer = setInterval(() => {
      if (this.shuttingDown) return;
      this.broadcastServer({ type: 'ping', at: new Date().toISOString(), serverEpoch: this.serverEpoch });
    }, LIMITS.SSE_PING_MS);
    this.pingTimer.unref();
  }

  stopHeartbeat(): void {
    if (this.pingTimer !== undefined) {
      clearInterval(this.pingTimer);
      this.pingTimer = undefined;
    }
  }

  /** 接受一条 SSE 连接（认证/Origin 已由 HTTP 层完成）。 */
  attach(request: IncomingMessage, response: ServerResponse): void {
    const id = this.nextClientId;
    this.nextClientId += 1;

    response.writeHead(200, { ...SSE_HEADERS });
    response.socket?.setNoDelay?.(true);

    const client: SseClient = {
      id,
      response,
      request,
      ready: false,
      buffered: [],
      queuedBytes: 0,
      closed: false,
      waitingDrain: false,
      pending: [],
      onClose: () => {
        this.removeClient(id);
      },
    };
    this.clients.set(id, client);

    request.on('close', client.onClose);
    response.on('close', client.onClose);
    response.on('error', client.onClose);
    response.on('drain', () => {
      client.waitingDrain = false;
      this.flushPending(client);
    });

    // 并发连接上限：同一用户本机最多 64 条，超过直接断开避免资源耗尽。
    if (this.clients.size > 64) {
      this.closeClient(client);
      return;
    }

    void this.sendSnapshot(client);
  }

  private async sendSnapshot(client: SseClient): Promise<void> {
    try {
      const snapshot = await this.snapshotProvider();
      if (client.closed || this.shuttingDown) {
        return;
      }
      this.writeRaw(client, formatSse('snapshot', { type: 'snapshot', ...snapshot }));
      client.ready = true;
      const buffered = client.buffered;
      client.buffered = [];
      for (const frame of buffered) {
        this.writeRaw(client, frame);
      }
    } catch (error) {
      this.onError?.(error);
      this.closeClient(client);
    }
  }

  /** 广播会话事件到所有客户端。 */
  broadcastSession(event: SessionEvent): void {
    this.broadcast(formatSse(event.type, event), event);
  }

  /** 广播服务端级事件（ping / server.shutdown）。 */
  broadcastServer(event: ServerEvent): void {
    this.broadcast(formatSse(event.type, event), undefined);
  }

  private broadcast(frame: string, event: SessionEvent | undefined): void {
    if (this.shuttingDown && event !== undefined) {
      return;
    }
    for (const client of [...this.clients.values()]) {
      if (client.closed) continue;
      if (!client.ready) {
        client.buffered.push(frame);
        // 缓冲同样受限：初始化过慢的客户端断开重连。
        if (client.buffered.length > LIMITS.SSE_QUEUE_EVENTS) {
          this.closeClient(client);
        }
        continue;
      }
      this.writeRaw(client, frame);
    }
  }

  private writeRaw(client: SseClient, frame: string): void {
    if (client.closed) return;
    const bytes = Buffer.byteLength(frame);
    if (client.queuedBytes + bytes > LIMITS.SSE_QUEUE_BYTES || client.pending.length >= LIMITS.SSE_QUEUE_EVENTS) {
      // 队列超限：断开订阅，由客户端用快照重建。
      this.closeClient(client);
      return;
    }
    if (client.waitingDrain || client.pending.length > 0) {
      client.pending.push(frame);
      client.queuedBytes += bytes;
      return;
    }
    const ok = client.response.write(frame);
    if (!ok) {
      client.waitingDrain = true;
    }
  }

  private flushPending(client: SseClient): void {
    while (client.pending.length > 0 && !client.closed && !client.waitingDrain) {
      const frame = client.pending.shift();
      if (frame === undefined) break;
      client.queuedBytes -= Buffer.byteLength(frame);
      const ok = client.response.write(frame);
      if (!ok) {
        client.waitingDrain = true;
      }
    }
  }

  private removeClient(id: number): void {
    const client = this.clients.get(id);
    if (client === undefined) return;
    client.closed = true;
    client.pending = [];
    this.clients.delete(id);
  }

  private closeClient(client: SseClient): void {
    if (client.closed) return;
    this.removeClient(client.id);
    try {
      client.response.end();
    } catch {
      // 忽略已断开的连接。
    }
    try {
      client.response.socket?.destroy();
    } catch {
      // 忽略。
    }
  }

  /**
   * 关闭所有 SSE：发 server.shutdown 后 end；只关闭已登记 SSE，不触碰普通 HTTP 连接。
   */
  closeAll(reason: string): void {
    this.shuttingDown = true;
    this.stopHeartbeat();
    const frames: string[] = [];
    for (const client of [...this.clients.values()]) {
      if (client.closed) continue;
      try {
        client.response.write(
          formatSse('server.shutdown', { type: 'server.shutdown', reason, serverEpoch: this.serverEpoch }),
        );
        client.response.end();
      } catch {
        // 忽略已断开的连接。
      }
      client.closed = true;
      this.clients.delete(client.id);
    }
    void frames;
  }
}
