/**
 * `finch web` 子命令族（D1）。
 *
 *   finch web [--port 8317] [--no-open]            前台运行；Ctrl+C / SIGHUP 退出
 *   finch web start [--port N] [--no-open] [--idle-timeout <分钟>]
 *                                                  派生隐藏 daemon child（--daemon-child），
 *                                                  子进程 ready 后父进程打印/打开一次 URL 后退出
 *   finch web stop                                 核实 PID/启动身份/命令行后 SIGTERM，
 *                                                  最长等待 20 秒（覆盖 child 15 秒总关闭期限）
 *   finch web status                               pid/port/cwd/startedAt/version/status，不输出 token 或完整 URL
 *   finch web open                                 核实存活后打开 token URL；不存在/stale 返回 3
 *
 * 仅支持 macOS；仅绑定 127.0.0.1；单实例（server.lock 独占创建，stale 清理须核实 PID 与启动身份）。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFile, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';

import { openBrowser, startWebHost, WebHostError, type WebHost } from '../app/web-host.js';
import { resolveAppPaths, type AppPaths } from '../config/paths.js';
import { VERSION } from '../version.js';

const EXIT_OK = 0;
const EXIT_USAGE = 2;
const EXIT_UNAVAILABLE = 3;

const DEFAULT_PORT = 8317;

export interface WebCommandContext {
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
  readonly isTTY: boolean;
  readonly env: NodeJS.ProcessEnv;
  readonly executable: string;
  readonly entry: string;
}

export function defaultWebCommandContext(): WebCommandContext {
  return {
    stdout: (line) => process.stdout.write(`${line}\n`),
    stderr: (line) => process.stderr.write(`${line}\n`),
    isTTY: process.stdout.isTTY === true,
    env: process.env,
    executable: process.execPath,
    entry: process.argv[1] ?? '',
  };
}

interface RuntimeStateFile {
  readonly pid: number;
  readonly port: number;
  readonly cwd: string;
  readonly startedAt: string;
  readonly version: string;
  readonly serverEpoch: string;
  readonly token: string;
  readonly argv: readonly string[];
  readonly startedIdentity: string;
}

interface DaemonState {
  readonly webStateDir: string;
  readonly lockFile: string;
  readonly runtimeFile: string;
  readonly logFile: string;
}

function daemonStateOf(paths: AppPaths): DaemonState {
  const webStateDir = path.join(paths.stateDir, 'web');
  return {
    webStateDir,
    lockFile: path.join(webStateDir, 'server.lock'),
    runtimeFile: path.join(webStateDir, 'runtime.json'),
    logFile: path.join(webStateDir, 'daemon.log'),
  };
}

function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** 启动身份：进程启动后读取 lstart（macOS/BSD 或 Linux 的 /proc）。不可得时返回空串。 */
async function processStartIdentity(pid: number): Promise<string> {
  try {
    const { stdout } = await runQuiet('ps', ['-o', 'lstart=', '-p', String(pid)]);
    return stdout.trim();
  } catch {
    try {
      const stat = await readFile(`/proc/${String(pid)}/stat`, 'utf8');
      const fields = stat.split(' ');
      return `${fields[21] ?? ''}:${fields[22] ?? ''}`;
    } catch {
      return '';
    }
  }
}

async function processArgs(pid: number): Promise<string> {
  try {
    const { stdout } = await runQuiet('ps', ['-o', 'command=', '-p', String(pid)]);
    return stdout.trim();
  } catch {
    return '';
  }
}

async function runQuiet(command: string, args: readonly string[]): Promise<{ stdout: string }> {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const execFileAsync = promisify(execFile);
  const { stdout } = await execFileAsync(command, [...args], { timeout: 3_000 });
  return { stdout: String(stdout) };
}

/** 读取现有 runtime 状态并验证存活（PID + 启动身份 + 命令行是 web 进程）。 */
async function readLiveRuntime(state: DaemonState): Promise<RuntimeStateFile | undefined> {
  let raw: string;
  try {
    raw = await readFile(state.runtimeFile, 'utf8');
  } catch {
    return undefined;
  }
  let runtime: RuntimeStateFile;
  try {
    runtime = JSON.parse(raw) as RuntimeStateFile;
  } catch {
    return undefined;
  }
  if (typeof runtime.pid !== 'number' || !isAlive(runtime.pid)) return undefined;
  const identity = await processStartIdentity(runtime.pid);
  if (identity !== '' && runtime.startedIdentity !== '' && identity !== runtime.startedIdentity) {
    return undefined;
  }
  const command = await processArgs(runtime.pid);
  if (command !== '' && !command.includes('finch') && !command.includes('main.js')) {
    return undefined;
  }
  return runtime;
}

async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const handle = await open(temporary, 'wx', 0o600);
  try {
    await handle.writeFile(JSON.stringify(value, null, 2), 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporary, file);
}

interface ServerLock {
  readonly pid: number;
  readonly startedIdentity: string;
  readonly token: string;
}

/** 独占创建 server.lock；stale（PID 已死）才清理，未完成写入/活锁不抢占。 */
async function acquireServerLock(state: DaemonState): Promise<{ ok: true; release: () => Promise<void> } | { ok: false; holder?: ServerLock }> {
  await mkdir(state.webStateDir, { recursive: true, mode: 0o700 });
  try {
    const identity = await processStartIdentity(process.pid);
    const payload: ServerLock = { pid: process.pid, startedIdentity: identity, token: randomBytes(8).toString('hex') };
    const handle = await open(state.lockFile, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(payload), 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    return {
      ok: true,
      release: async () => {
        try {
          const raw = await readFile(state.lockFile, 'utf8');
          const parsed = JSON.parse(raw) as Partial<ServerLock>;
          if (parsed.token === payload.token) await unlink(state.lockFile);
        } catch {
          // 尽力释放。
        }
      },
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    // 已有锁：解析并核实是否 stale。
    try {
      const raw = await readFile(state.lockFile, 'utf8');
      const holder = JSON.parse(raw) as ServerLock;
      if (typeof holder.pid === 'number' && !isAlive(holder.pid)) {
        // 核实启动身份：若 ps 不可得只能依赖 PID 存活判断；已死则清理 stale 锁。
        await unlink(state.lockFile).catch(() => undefined);
        return acquireServerLock(state);
      }
      return { ok: false, holder };
    } catch {
      // 锁文件未写完或损坏：按不可用处理，不抢占活锁。
      return { ok: false };
    }
  }
}

interface ParsedWebArgs {
  readonly subcommand: 'foreground' | 'start' | 'stop' | 'status' | 'open' | 'daemon-child';
  readonly port: number;
  readonly noOpen: boolean;
  readonly idleTimeoutMinutes?: number;
}

function parseArgs(argv: readonly string[], isChild: boolean): ParsedWebArgs | { error: string } {
  const [first, ...rest] = argv;
  let subcommand: ParsedWebArgs['subcommand'] = 'foreground';
  let tokens = argv;
  if (first === 'start' || first === 'stop' || first === 'status' || first === 'open') {
    subcommand = first;
    tokens = rest;
  } else if (first === '--daemon-child') {
    subcommand = 'daemon-child';
    tokens = rest;
  }
  void isChild;

  let port = DEFAULT_PORT;
  let noOpen = false;
  let idleTimeoutMinutes: number | undefined;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token === '--port') {
      const value = tokens[i + 1];
      if (value === undefined || !/^\d{1,5}$/.test(value) || Number(value) > 65535) {
        return { error: '--port 需要 0 到 65535 的整数' };
      }
      port = Number(value);
      i += 1;
      continue;
    }
    if (token === '--no-open') {
      noOpen = true;
      continue;
    }
    if (token === '--idle-timeout') {
      const value = tokens[i + 1];
      if (value === undefined || !/^\d{1,4}$/.test(value)) {
        return { error: '--idle-timeout 需要非负整数分钟' };
      }
      idleTimeoutMinutes = Number(value);
      i += 1;
      continue;
    }
    if (token === '--daemon-child') {
      continue;
    }
    return { error: `不接受的参数：${token}` };
  }

  if (idleTimeoutMinutes !== undefined && subcommand !== 'start' && subcommand !== 'daemon-child') {
    return { error: '--idle-timeout 只用于 finch web start' };
  }
  if (subcommand === 'stop' || subcommand === 'status' || subcommand === 'open') {
    if (tokens.length > 0) {
      return { error: `${subcommand} 不接受参数` };
    }
  }
  return {
    subcommand,
    port,
    noOpen,
    ...(idleTimeoutMinutes === undefined ? {} : { idleTimeoutMinutes }),
  };
}

function describeLockHolder(holder: ServerLock | undefined): string {
  if (holder === undefined) return '另一个 finch web 实例正在启动或运行';
  return `另一个 finch web 实例正在运行（pid ${String(holder.pid)}）`;
}

async function tailLog(logFile: string, lines = 5): Promise<string> {
  try {
    const content = await readFile(logFile, 'utf8');
    return content.trim().split('\n').slice(-lines).join('\n');
  } catch {
    return '';
  }
}

/** 运行宿主直到退出信号；返回退出码。 */
async function runHostInProcess(state: DaemonState, options: {
  readonly port: number;
  readonly log: (line: string) => void;
  readonly idleTimeoutMinutes?: number;
  readonly isChild: boolean;
}): Promise<number> {
  const paths = resolveAppPaths();
  const lock = await acquireServerLock(state);
  if (!lock.ok) {
    process.stderr.write(`${describeLockHolder(lock.holder)}\n`);
    return EXIT_OK;
  }
  const existing = await readLiveRuntime(state);
  if (existing !== undefined && existing.pid !== process.pid) {
    // 已有存活实例：打印既有入口并退出 0（不重复打开浏览器）。
    process.stdout.write(`已有 finch web 实例在运行（pid ${String(existing.pid)}，port ${String(existing.port)}）；请使用 finch web open\n`);
    await lock.release();
    return EXIT_OK;
  }

  let host: WebHost | undefined;
  try {
    host = await startWebHost({
      paths,
      port: options.port,
      bootCwd: process.cwd(),
      log: options.log,
      ...(options.idleTimeoutMinutes === undefined ? {} : { idleTimeoutMinutes: options.idleTimeoutMinutes }),
    });
  } catch (error) {
    await lock.release();
    const message = error instanceof WebHostError ? error.message : 'Web 服务启动失败';
    if (options.isChild) {
      process.stderr.write(`${message}\n`);
    } else {
      process.stderr.write(`${message}\n`);
    }
    return EXIT_UNAVAILABLE;
  }

  const runtime: RuntimeStateFile = {
    pid: process.pid,
    port: host.port,
    cwd: process.cwd(),
    startedAt: new Date().toISOString(),
    version: VERSION,
    serverEpoch: host.serverEpoch,
    token: host.token,
    argv: ['web', ...(options.isChild ? ['--daemon-child'] : []), '--port', String(options.port)],
    startedIdentity: await processStartIdentity(process.pid),
  };
  await writeJsonAtomic(state.runtimeFile, runtime);

  let readySent = false;
  if (options.isChild) {
    // daemon child：通过 IPC 向父进程发 ready {port,url}；父进程负责打印/打开 URL。
    process.send?.({ type: 'ready', port: host.port, url: host.url });
    readySent = true;
  }

  // 信号处理：Ctrl+C / SIGHUP / SIGTERM 走有界优雅关闭。
  let exitCode = EXIT_OK;
  await new Promise<void>((resolve) => {
    const onSignal = (): void => {
      void host!.shutdown('signal').then(() => resolve());
    };
    process.once('SIGINT', onSignal);
    process.once('SIGHUP', onSignal);
    process.once('SIGTERM', onSignal);
    // 子进程模式：IPC 只在 ready 握手前用于探测父进程；ready 之后父进程会主动 disconnect 并退出，
    // 这不是关闭信号（daemon 必须在父进程退出后继续运行）。握手前断开说明父进程已死，才关闭。
    if (options.isChild) {
      process.once('disconnect', () => {
        if (!readySent) {
          void host!.shutdown('parent_disconnect').then(() => resolve());
        }
      });
    }
    // shutdown 可能由空闲超时触发，这里也需响应。
    const poll = setInterval(() => {
      if (host!.isShuttingDown()) {
        clearInterval(poll);
        void host!.shutdown('idle').then(() => resolve());
      }
    }, 250);
    poll.unref();
    host!.server.server.on('close', () => {
      clearInterval(poll);
      resolve();
    });
  });
  // 清理状态文件（尽力）：runtime.json 仅在仍属本进程时删除。
  try {
    const current = await readLiveRuntime(state);
    if (current === undefined || current.pid === process.pid) {
      await unlink(state.runtimeFile).catch(() => undefined);
    }
  } catch {
    // 忽略。
  }
  await lock.release();
  if (host.isShuttingDown()) {
    // 截止时间被强制触发时已置 exitCode。
    void exitCode;
  }
  return process.exitCode === 1 ? EXIT_UNAVAILABLE : EXIT_OK;
}

/** 解析命令行意图并执行；返回退出码。 */
export async function runWebCommand(argv: readonly string[], ctx: WebCommandContext = defaultWebCommandContext()): Promise<number> {
  if (process.platform === 'win32') {
    ctx.stderr('finch web 不支持 Windows。');
    return EXIT_UNAVAILABLE;
  }
  const parsed = parseArgs(argv, argv.includes('--daemon-child'));
  if ('error' in parsed) {
    ctx.stderr(parsed.error);
    return EXIT_USAGE;
  }
  const paths = resolveAppPaths();
  const state = daemonStateOf(paths);

  switch (parsed.subcommand) {
    case 'status':
      return runStatus(state, ctx);
    case 'open':
      return runOpen(state, ctx, parsed.noOpen);
    case 'stop':
      return runStop(state, ctx);
    case 'start':
      return runStart(state, ctx, parsed);
    case 'daemon-child':
      return runHostInProcess(state, {
        port: parsed.port,
        log: (line) => ctx.stdout(line),
        ...(parsed.idleTimeoutMinutes === undefined ? {} : { idleTimeoutMinutes: parsed.idleTimeoutMinutes }),
        isChild: true,
      });
    case 'foreground':
    default: {
      const log: (line: string) => void = (line) => ctx.stdout(line);
      const existing = await readLiveRuntime(state);
      if (existing !== undefined && existing.pid !== process.pid) {
        ctx.stdout(`已有 finch web 实例在运行（pid ${String(existing.pid)}，port ${String(existing.port)}）；请使用 finch web open`);
        return EXIT_OK;
      }
      // 前台模式：打印入口 URL（仅当 stdout 为 TTY 且未禁用时打开浏览器）。
      const lockPreview = await acquireServerLock(state);
      if (!lockPreview.ok) {
        ctx.stderr(`${describeLockHolder(lockPreview.holder)}\n`);
        return EXIT_UNAVAILABLE;
      }
      await lockPreview.release();
      const code = await runHostInProcessForeground(state, ctx, parsed);
      return code;
    }
  }
}

/** 前台模式：先启动宿主以便打印 URL，再进入等待信号。 */
async function runHostInProcessForeground(state: DaemonState, ctx: WebCommandContext, parsed: ParsedWebArgs): Promise<number> {
  const paths = resolveAppPaths();
  const lock = await acquireServerLock(state);
  if (!lock.ok) {
    ctx.stderr(`${describeLockHolder(lock.holder)}\n`);
    return EXIT_UNAVAILABLE;
  }
  const existing = await readLiveRuntime(state);
  if (existing !== undefined && existing.pid !== process.pid) {
    ctx.stdout(`已有 finch web 实例在运行（pid ${String(existing.pid)}，port ${String(existing.port)}）；请使用 finch web open`);
    await lock.release();
    return EXIT_OK;
  }
  let host: WebHost;
  try {
    host = await startWebHost({
      paths,
      port: parsed.port,
      bootCwd: process.cwd(),
      log: (line) => ctx.stdout(line),
      // 前台进程由用户在终端管理生命周期，不做空闲自动退出（--idle-timeout 仅用于 start）。
      idleTimeoutMinutes: 0,
    });
  } catch (error) {
    await lock.release();
    ctx.stderr(error instanceof WebHostError ? error.message : 'Web 服务启动失败');
    return EXIT_UNAVAILABLE;
  }
  // 入口 URL：含 token 的 fragment；不写入日志。
  const interactive = ctx.isTTY && !parsed.noOpen && ctx.env['FINCH_WEB_NO_OPEN'] !== '1';
  const runtime: RuntimeStateFile = {
    pid: process.pid,
    port: host.port,
    cwd: process.cwd(),
    startedAt: new Date().toISOString(),
    version: VERSION,
    serverEpoch: host.serverEpoch,
    token: host.token,
    argv: ['web', '--port', String(parsed.port)],
    startedIdentity: await processStartIdentity(process.pid),
  };
  await writeJsonAtomic(state.runtimeFile, runtime);
  if (interactive) {
    ctx.stdout(`Finch Web 已启动：${host.url}`);
    await openBrowser(host.url);
  } else {
    // 非 TTY 或禁用打开：打印 URL（仅当前终端可见）。
    ctx.stdout(host.url);
  }

  await new Promise<void>((resolve) => {
    const onSignal = (): void => {
      void host.shutdown('signal').then(() => resolve());
    };
    process.once('SIGINT', onSignal);
    process.once('SIGHUP', onSignal);
    process.once('SIGTERM', onSignal);
    const poll = setInterval(() => {
      if (host.isShuttingDown()) {
        clearInterval(poll);
        void host.shutdown('idle').then(() => resolve());
      }
    }, 250);
    poll.unref();
    host.server.server.on('close', () => {
      clearInterval(poll);
      resolve();
    });
  });
  await unlink(state.runtimeFile).catch(() => undefined);
  await lock.release();
  return process.exitCode === 1 ? EXIT_UNAVAILABLE : EXIT_OK;
}

async function runStatus(state: DaemonState, ctx: WebCommandContext): Promise<number> {
  const runtime = await readLiveRuntime(state);
  if (runtime === undefined) {
    ctx.stdout('finch web 未运行');
    return EXIT_UNAVAILABLE;
  }
  // 不输出 token 或完整 URL（D1）。
  ctx.stdout(
    JSON.stringify(
      {
        pid: runtime.pid,
        port: runtime.port,
        cwd: runtime.cwd,
        startedAt: runtime.startedAt,
        version: runtime.version,
        status: 'running',
      },
      null,
      2,
    ),
  );
  return EXIT_OK;
}

async function runOpen(state: DaemonState, ctx: WebCommandContext, noOpen: boolean): Promise<number> {
  const runtime = await readLiveRuntime(state);
  if (runtime === undefined) {
    ctx.stderr('finch web 未运行；请先执行 finch web start');
    return EXIT_UNAVAILABLE;
  }
  const url = `http://127.0.0.1:${String(runtime.port)}/#token=${runtime.token}`;
  if (noOpen || ctx.env['FINCH_WEB_NO_OPEN'] === '1') {
    ctx.stdout(url);
    return EXIT_OK;
  }
  const opened = await openBrowser(url);
  if (!opened) {
    ctx.stdout(url);
  } else {
    ctx.stdout(`已在浏览器打开 Finch Web（port ${String(runtime.port)}）`);
  }
  return EXIT_OK;
}

async function runStop(state: DaemonState, ctx: WebCommandContext): Promise<number> {
  const runtime = await readLiveRuntime(state);
  if (runtime === undefined) {
    ctx.stderr('finch web 未运行');
    return EXIT_UNAVAILABLE;
  }
  try {
    process.kill(runtime.pid, 'SIGTERM');
  } catch {
    ctx.stderr('无法向实例发送 SIGTERM');
    return EXIT_UNAVAILABLE;
  }
  // 最长等待 20 秒（覆盖 internal 15 秒总关闭期限），仍未退出时再次核实后 SIGKILL。
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (!isAlive(runtime.pid)) {
      await unlink(state.runtimeFile).catch(() => undefined);
      ctx.stdout(`已停止 finch web（pid ${String(runtime.pid)}）`);
      return EXIT_OK;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  // 再核实身份后强杀。
  const identity = await processStartIdentity(runtime.pid);
  if (identity !== '' && runtime.startedIdentity !== '' && identity === runtime.startedIdentity) {
    try {
      process.kill(runtime.pid, 'SIGKILL');
    } catch {
      // 忽略。
    }
  }
  ctx.stderr(`已强制结束 finch web（pid ${String(runtime.pid)}）`);
  await unlink(state.runtimeFile).catch(() => undefined);
  return EXIT_OK;
}

async function runStart(state: DaemonState, ctx: WebCommandContext, parsed: ParsedWebArgs): Promise<number> {
  const existing = await readLiveRuntime(state);
  if (existing !== undefined) {
    ctx.stdout(`已有 finch web 实例在运行（pid ${String(existing.pid)}，port ${String(existing.port)}）；请使用 finch web open`);
    return EXIT_OK;
  }
  // 派生隐藏模式：--daemon-child --no-open；detached + IPC；子进程写状态与日志。
  await mkdir(state.webStateDir, { recursive: true, mode: 0o700 });
  const logStream = await open(state.logFile, 'a', 0o600);
  const childArgs = [
    ctx.entry,
    'web',
    '--daemon-child',
    '--no-open',
    '--port',
    String(parsed.port),
    ...(parsed.idleTimeoutMinutes === undefined ? [] : ['--idle-timeout', String(parsed.idleTimeoutMinutes)]),
  ];
  const child: ChildProcess = spawn(ctx.executable, childArgs, {
    detached: true,
    stdio: ['ignore', logStream.fd, logStream.fd, 'ipc'],
    env: { ...ctx.env },
    cwd: process.cwd(),
  });
  await logStream.close().catch(() => undefined);

  const ready = await new Promise<{ port: number; url: string } | undefined>((resolve) => {
    const timer = setTimeout(() => resolve(undefined), 10_000);
    timer.unref?.();
    child.once('message', (message: unknown) => {
      clearTimeout(timer);
      const payload = message as { type?: string; port?: number; url?: string };
      if (payload !== null && payload.type === 'ready' && typeof payload.port === 'number' && typeof payload.url === 'string') {
        resolve({ port: payload.port, url: payload.url });
      } else {
        resolve(undefined);
      }
    });
    child.once('exit', () => {
      clearTimeout(timer);
      resolve(undefined);
    });
  });

  if (ready === undefined) {
    // 10 秒未 ready：结束子进程、退出 3。
    try {
      child.kill('SIGKILL');
    } catch {
      // 忽略。
    }
    const logTail = await tailLog(state.logFile);
    ctx.stderr('finch web start 失败：子进程未在 10 秒内就绪');
    if (logTail !== '') ctx.stderr(logTail);
    return EXIT_UNAVAILABLE;
  }

  child.disconnect?.();
  child.unref();
  if (!parsed.noOpen && ctx.env['FINCH_WEB_NO_OPEN'] !== '1') {
    const opened = await openBrowser(ready.url);
    if (opened) {
      ctx.stdout(`Finch Web 已启动（port ${String(ready.port)}），已在浏览器打开`);
    } else {
      ctx.stdout(ready.url);
    }
  } else {
    ctx.stdout(ready.url);
  }
  return EXIT_OK;
}

/** 追加 daemon 日志（0600）；供宿主与子进程共用。 */
export async function appendDaemonLog(logFile: string, line: string): Promise<void> {
  await appendFile(logFile, `${line}\n`, { mode: 0o600 });
}
