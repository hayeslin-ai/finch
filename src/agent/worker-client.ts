/**
 * 宿主侧的 worker 通信抽象（D1）。
 *
 * WHY 单独抽出：RuntimeManager 只依赖这个接口，测试可以注入内存假 worker，
 * 不启动子进程也不调用模型；生产实现用 child_process fork + IPC。
 *
 * 环境白名单：只透传进程运行所需最小变量（PATH/HOME/TERM/TMPDIR），
 * 不继承 process.env 中的模型凭证、JUMP_* 登录配置或其他密钥。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  WORKER_PROTOCOL_VERSION,
  decodeFrame,
  encodeFrame,
  type HostToWorkerFrame,
  type WorkerToHostFrame,
} from './worker-protocol.js';

export interface WorkerClient {
  readonly exited: boolean;
  send(frame: HostToWorkerFrame): boolean;
  onFrame(handler: (frame: WorkerToHostFrame) => void): void;
  onExit(handler: () => void): void;
  kill(): void;
}

export interface SpawnWorkerOptions {
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
}

/** 生产实现：spawn dist/src/agent/worker.js，经 IPC 收发字符串帧。 */
export function spawnWorkerClient(options: SpawnWorkerOptions): WorkerClient {
  const workerPath = fileURLToPath(new URL('./worker.js', import.meta.url));
  const env: NodeJS.ProcessEnv = {
    PATH: process.env['PATH'] ?? '',
    HOME: process.env['HOME'] ?? '',
    TERM: 'dumb',
    TMPDIR: process.env['TMPDIR'] ?? '',
    ...(options.env ?? {}),
  };
  const child: ChildProcess = spawn(process.execPath, [workerPath], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    env,
    cwd: options.cwd,
  });
  const frameHandlers: Array<(frame: WorkerToHostFrame) => void> = [];
  const exitHandlers: Array<() => void> = [];
  let exited = false;

  const markExited = (): void => {
    if (exited) return;
    exited = true;
    for (const handler of exitHandlers) handler();
  };

  child.on('message', (raw: unknown) => {
    if (typeof raw !== 'string') return;
    const frame = decodeFrame(raw) as WorkerToHostFrame | undefined;
    if (frame === undefined) {
      // 协议错乱：fail-closed 终止 worker。
      try {
        child.kill('SIGKILL');
      } catch {
        // 忽略。
      }
      markExited();
      return;
    }
    for (const handler of frameHandlers) handler(frame);
  });
  child.on('exit', markExited);
  child.on('error', markExited);
  child.on('disconnect', markExited);

  return {
    get exited(): boolean {
      return exited;
    },
    send(frame: HostToWorkerFrame): boolean {
      if (exited || child.connected !== true) return false;
      const text = encodeFrame({ ...frame, v: WORKER_PROTOCOL_VERSION } as HostToWorkerFrame);
      if (text === undefined) return false;
      try {
        child.send(text);
        return true;
      } catch {
        return false;
      }
    },
    onFrame(handler: (frame: WorkerToHostFrame) => void): void {
      frameHandlers.push(handler);
    },
    onExit(handler: () => void): void {
      if (exited) {
        handler();
        return;
      }
      exitHandlers.push(handler);
    },
    kill(): void {
      try {
        child.kill('SIGKILL');
      } catch {
        // 忽略。
      }
      markExited();
    },
  };
}
