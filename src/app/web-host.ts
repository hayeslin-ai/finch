/**
 * Web 宿主装配（D1 / D12 / H19）。
 *
 * 把存储、运行时管理、路由、SSE 与 HTTP 服务组装成一个可 start/stop 的本地宿主；
 * CLI 的 `finch web`（前台）与 daemon child 共用这一份实现。
 *
 * 启动顺序（D12）：先校验状态根与配置路径 → 共同 config 锁下恢复事务 → 恢复请求/turn/quota journal
 * → 完成后才接受业务请求。状态或 journal 不安全时 fail-closed（退出码 3）。
 */
import { randomBytes } from 'node:crypto';
import { lstat, mkdir, open, readFile, rename, unlink, chmod } from 'node:fs/promises';
import path from 'node:path';

import { readConfigSnapshot, type ConfigSnapshot } from '../config/transaction.js';
import type { AppPaths } from '../config/paths.js';
import { WebAuth } from '../web/auth.js';
import { SseHub, type SnapshotPayload } from '../web/sse.js';
import { RequestStore } from '../web/request-store.js';
import { RuntimeManager } from '../web/runtime-manager.js';
import { WebRoutes } from '../web/routes.js';
import { createWebServer, type WebServerHandle } from '../web/server.js';
import { LIMITS } from '../web/shared/protocol.js';
import { readWorkspaceRegistry } from '../web/workspace-store.js';

export interface WebHostOptions {
  readonly paths: AppPaths;
  readonly port: number;
  readonly bootCwd: string;
  readonly log: (line: string) => void;
  /** 空闲自动退出（分钟）；0 关闭；省略用默认 30 分钟。仅 daemon 使用。 */
  readonly idleTimeoutMinutes?: number;
  /** 测试注入的 worker 工厂。 */
  readonly spawnWorker?: ConstructorParameters<typeof RuntimeManager>[0]['spawnWorker'];
  readonly serverEpoch?: string;
}

export class WebHostError extends Error {
  constructor(
    readonly code: 'state_unsafe' | 'config_recovery_required' | 'port_in_use' | 'startup_failed',
    message: string,
  ) {
    super(message);
    this.name = 'WebHostError';
  }
}

export interface WebHost {
  readonly port: number;
  readonly url: string;
  readonly token: string;
  readonly serverEpoch: string;
  readonly webStateDir: string;
  readonly runtimeManager: RuntimeManager;
  readonly requestStore: RequestStore;
  readonly sse: SseHub;
  readonly server: WebServerHandle;
  /** 有界优雅关闭（总 deadline 15 秒）。 */
  shutdown(reason: string): Promise<void>;
  isShuttingDown(): boolean;
}

/** 校验并创建 Web 状态根（0700、属主、非符号链接）。 */
async function ensureWebStateDir(webStateDir: string): Promise<void> {
  try {
    const info = await lstat(webStateDir);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new WebHostError('state_unsafe', 'Web 状态目录不安全');
    }
    if ((info.mode & 0o077) !== 0) {
      throw new WebHostError('state_unsafe', 'Web 状态目录权限过宽（期望 0700）');
    }
    if (typeof process.getuid === 'function' && info.uid !== process.getuid()) {
      throw new WebHostError('state_unsafe', 'Web 状态目录属主不是当前用户');
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      await mkdir(webStateDir, { recursive: true, mode: 0o700 });
      await chmod(webStateDir, 0o700);
    } else if (error instanceof WebHostError) {
      throw error;
    } else {
      throw new WebHostError('state_unsafe', 'Web 状态目录不可用');
    }
  }
}

/** 启动宿主：恢复持久状态、创建服务并开始监听。 */
export async function startWebHost(options: WebHostOptions): Promise<WebHost> {
  const { paths, log } = options;
  const webStateDir = path.join(paths.stateDir, 'web');
  await ensureWebStateDir(path.join(paths.stateDir, 'web'));
  // 校验父级状态目录（若存在）权限不过宽。
  for (const dir of [paths.stateDir, path.dirname(paths.stateDir)]) {
    try {
      const info = await lstat(dir);
      if (info.isSymbolicLink()) {
        throw new WebHostError('state_unsafe', '状态目录上级为符号链接');
      }
      if ((info.mode & 0o077) !== 0 && (info.mode & 0o022) !== 0) {
        // 仅当组/其他用户可写时拒绝（过宽只读权限不构成写入风险）。
        throw new WebHostError('state_unsafe', '状态目录权限允许其他用户写入');
      }
    } catch (error) {
      if (error instanceof WebHostError) throw error;
      // 不存在（尚未 init）：不阻断，随后创建。
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        await mkdir(path.dirname(paths.stateDir), { recursive: true, mode: 0o700 }).catch(() => undefined);
        await mkdir(paths.stateDir, { recursive: true, mode: 0o700 }).catch(() => undefined);
      }
    }
  }

  // 启动先恢复未决配置事务（共同锁内）；恢复失败则 3 退出。
  try {
    const snapshot = await readConfigSnapshot(paths);
    if (snapshot.unsafeReasons.length > 0) {
      throw new WebHostError('state_unsafe', '配置路径不安全');
    }
  } catch (error) {
    if (error instanceof WebHostError) throw error;
    throw new WebHostError('config_recovery_required', '配置事务恢复需要人工处理');
  }

  const serverEpoch = options.serverEpoch ?? randomBytes(8).toString('hex');
  const auth = new WebAuth();

  let shuttingDown = false;
  let shuttingDownPromise: Promise<void> | undefined;
  const serverRef: { current?: WebServerHandle } = {};

  const sse = new SseHub(
    serverEpoch,
    async (): Promise<SnapshotPayload> => ({
      serverEpoch,
      sessions: runtimeManager.snapshotSessions(),
    }),
    (error) => log(`sse error: ${error instanceof Error ? error.name : 'unknown'}`),
  );

  const requestStore = new RequestStore(webStateDir);
  await requestStore.init();
  // 先结算遗留中断（未知状态不自动重放），再清理超过保留期的终态。
  await requestStore.settleInterrupted(() => 'interrupted');
  await requestStore.cleanupExpired();

  const workspacePaths = new Map<string, string>();
  try {
    const registry = await readWorkspaceRegistry(webStateDir);
    for (const workspace of registry.workspaces) {
      workspacePaths.set(workspace.id, workspace.path);
    }
  } catch {
    // 注册表损坏：bootstrap 会报告；此处不阻断启动（工作区可由用户重新注册）。
  }

  const runtimeManager = new RuntimeManager({
    paths,
    webStateDir,
    serverEpoch,
    broadcast: (event) => sse.broadcastSession(event),
    readSnapshot: async (): Promise<ConfigSnapshot> => readConfigSnapshot(paths),
    workspacePath: (workspaceId) => workspacePaths.get(workspaceId) ?? options.bootCwd,
    isShuttingDown: () => shuttingDown,
    log,
    ...(options.spawnWorker === undefined ? {} : { spawnWorker: options.spawnWorker }),
    recordOutcome: async (requestId: string, outcome: unknown) => {
      if (typeof requestId !== 'string' || requestId === '' || requestId === 'unpersisted') return;
      try {
        await requestStore.complete(requestId, outcome);
      } catch {
        // 请求账本更新失败不回滚已完成的 turn；通知由恢复/查询体现。
      }
    },
  });

  const routes = new WebRoutes({
    paths,
    webStateDir,
    serverEpoch,
    sse,
    runtimeManager,
    requestStore,
    isShuttingDown: () => shuttingDown,
    requestShutdown: (reason) => {
      void shutdown(reason);
    },
    workspacePathOf: (workspaceId) => workspacePaths.get(workspaceId),
  });

  // 首次启动尝试注册启动目录（越界只提示，不阻断）。
  try {
    const result = await routes.ensureStartupWorkspace(options.bootCwd);
    if (!result.registered && result.warning !== undefined) {
      log(`启动目录未注册：${result.warning}`);
    }
  } catch {
    // 不阻断。
  }

  let server: WebServerHandle;
  try {
    server = await createWebServer({
      port: options.port,
      auth,
      sse,
      routes,
      requestStore,
      isShuttingDown: () => shuttingDown,
      log,
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EADDRINUSE' || code === 'EACCES') {
      throw new WebHostError('port_in_use', '端口不可用');
    }
    throw new WebHostError('startup_failed', 'Web 服务启动失败');
  }
  serverRef.current = server;
  sse.startHeartbeat();

  // 空闲计时：每 60 秒检查；无 turn/command/dialog/SSE/在途 HTTP 才累计空闲时间。
  const idleTimeoutMs =
    (options.idleTimeoutMinutes === undefined
      ? LIMITS.DAEMON_IDLE_DEFAULT_MINUTES
      : options.idleTimeoutMinutes) *
    60_000;
  let idleSince: number | undefined;
  if (idleTimeoutMs > 0) {
    const timer = setInterval(() => {
      if (shuttingDown) return;
      const busy =
        runtimeManager.hasActivity() ||
        sse.clientCount > 0 ||
        server.activeRequests() > 0 ||
        requestStore.hasPendingInFlight();
      const now = Date.now();
      if (busy) {
        idleSince = undefined;
        return;
      }
      if (idleSince === undefined) {
        idleSince = now;
        return;
      }
      if (now - idleSince >= idleTimeoutMs) {
        log('daemon 空闲超时，自动退出');
        void shutdown('idle_timeout');
      }
      void runtimeManager.unloadIdleRuntimes(now);
    }, 60_000);
    timer.unref();
  }

  const shutdown = (reason: string): Promise<void> => {
    if (shuttingDownPromise !== undefined) return shuttingDownPromise;
    shuttingDown = true;
    const deadline = Date.now() + LIMITS.SHUTDOWN_DEADLINE_MS;
    // 独立截止回调：到 deadline 停止一切等待（不被未返回 promise 阻挡）。
    const hardStop = setTimeout(() => {
      log('优雅关闭超过截止时间，强制退出');
      try {
        server.server.closeAllConnections();
      } catch {
        // 忽略。
      }
      process.exitCode = 1;
    }, LIMITS.SHUTDOWN_DEADLINE_MS);
    hardStop.unref();

    shuttingDownPromise = (async () => {
      try {
        // 1. 停止接收 + 关闭 SSE + 普通 HTTP drain（受 deadline 约束）。
        await server.close(deadline);
        // 2. 并行关闭全部 runtime（各自有界：dialog→abort→flush→dispose）。
        await Promise.race([
          runtimeManager.closeAll(reason),
          new Promise<void>((resolve) => {
            const remaining = Math.max(0, deadline - Date.now());
            setTimeout(resolve, Math.min(remaining, LIMITS.DISPOSE_WAIT_MS + 500)).unref?.();
          }),
        ]);
        sse.closeAll(reason);
        sse.stopHeartbeat();
      } finally {
        clearTimeout(hardStop);
      }
    })();
    return shuttingDownPromise;
  };

  return {
    port: server.port,
    url: server.url,
    token: auth.token,
    serverEpoch,
    webStateDir,
    runtimeManager,
    requestStore,
    sse,
    server,
    shutdown,
    isShuttingDown: () => shuttingDown,
  };
}

/** 读取 macOS 打开的浏览器（仅当用户未禁用且 stdout 是 TTY）。 */
export async function openBrowser(url: string): Promise<boolean> {
  if (process.platform !== 'darwin') return false;
  const { spawn } = await import('node:child_process');
  try {
    const child = spawn('open', [url], { stdio: 'ignore', detached: true });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

void readFile;
void rename;
void unlink;
void open;
