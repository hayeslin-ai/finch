# Finch Web 设计方案（`finch web`）

- 状态：v4，待放行 M1（M0 可先行）
- 日期：2026-11-25
- 版本：v4（v3 于 2026-11-25 审查，本文为审查后修订稿；v3→v4 修订对照见 §10，v2→v3 保留于 §10.1）
- 范围：本地单用户 Web 入口；不引入多用户、远程暴露或集中式服务
- 参考约束：**不参考、不复制 `pi-web` 项目代码**；只使用 Pi SDK 1.5.0 公开接口

## 0. 结论

在 `compose()` 之上新增第二个 UI 适配层：**Node 内置 `http` + 单条全局 SSE + 原生 TS 前端**，零新增 npm 依赖。左侧为「工作区 → 会话」两级导航，右侧为对话区；历史会话可继续（脱敏播种，不恢复任何授权）。浏览器只通过**回环地址 + 每次启动轮换的 token** 访问；Web 配置写入集中在 `config-service`，模型与工具永远拿不到写配置能力；Web 状态全部隔离在 `stateDir/web/`，CLI 的 `-c` / `--sessions` 永不读取。

v4 在 v3 基础上收紧五处：

- **播种真实生效**：V1 用单条 `finch-history` custom message 承载历史；append 后必须调用 `session.refreshContext()`，否则模型实际看不到历史。M0 只断言 `buildSessionContext()` 不算通过。
- **轮次以 SDK 事件为准**：`agent_start` / `agent_settled` 是并发计数、会话状态与忙碌语义的唯一事实；扩展 kickoff（`/remote`）同样算一轮。每会话串行只覆盖「状态迁移 + 受理」，`abort` / `close` / `delete` 不排队。
- **条目生命周期可对齐**：streaming `entry.append` → 节流 `entry.patch` → 权威 `entry.final(seq)`；用户条目在该轮任何 assistant 事件之前推送。
- **恢复完整性**：`EV-HIST-nnn`（不匹配现有伪造编号正则）、转录与事件序号各自续接、崩溃尾部先补齐换行、`/remote` kickoff 不写转录。
- **契约补全**：认证限速只统计 token 尝试、`Origin` 与 `Host` 动态比对、内置斜杠命令服务端拒绝、错误码与静态缓存策略明确。

## 1. 调研结论（带出处）

### 1.1 现有代码

| 结论 | 出处 |
| --- | --- |
| CLI 命令分派在 `run()`，未知命令明确失败；帮助文本需同步新增 `web` | `src/cli/main.ts:61-201`、`:32-50` |
| 现有交互入口强依赖 TTY 与完整本地配置；Web 必须绕过这两个前置条件 | `src/cli/main.ts:286-299` |
| 组装根 `compose()` 负责模型、仓库、脱敏、预算、扩展、工具白名单与 `dispose()`，可直接复用 | `src/app/composition.ts:174-388` |
| **`composition.dispose()` 不释放 Pi runtime**，只释放远程、预算、记录器、脱敏与附件；SDK 提供 `runtime.dispose()` | `src/app/composition.ts:374-386`；SDK `dist/core/agent-session-runtime.d.ts:104` |
| 会话记录根固定为 `stateDir`，会污染 CLI 历史；Web 必须改根并可注入初始 seq | `src/app/composition.ts:205`；`src/storage/session.ts:56-58,159-172`；`src/storage/recorder.ts:14` |
| Pi 会话固定 `SessionManager.inMemory`，但支持 `inMemory(cwd, opts, entries?)` 与 `appendMessage()` | `src/app/composition.ts:359-363`；SDK `dist/core/session-manager.d.ts:270,393` |
| `loadConfig()` 内部固定 `deriveScope(process.cwd())`，需加 `cwd` 参数支持工作区 | `src/config/load.ts:187-222`；`deriveScope` 已接受参数 `:112-130` |
| `openRepository()` 接受任意目录、拒绝符号链接、不要求 Git | `src/repository/read.ts:84-97` |
| 源码扫描的跳过列表不含 `.local`/`.config`，只按目录名与文件名过滤；工作区必须拒绝 Finch 自身目录 | `src/repository/read.ts:17-42` |
| 所有交互（计划确认、知识库、通知）走 `ctx.ui.*`；远程门禁依赖 `ctx.ui.confirm` + `ctx.hasUI` | `src/agent/extension.ts:315-679`；`src/agent/remote-plan-tool.ts:184-220` |
| `ExtensionUIContext` 有约 30 个成员（含 `readonly theme`），RPC 模式有完整适配器可参照 | SDK `dist/core/extensions/types.d.ts:83-215`；`dist/modes/rpc/rpc-mode.js:83-230` |
| `bindExtensions({ uiContext, mode: 'rpc' })` 可行；`hasUI` 只要绑定非 no-op UI 即为 true | SDK `dist/core/agent-session.d.ts:168-175,779`；`dist/core/extensions/runner.js:404-406` |
| `message_end` 扩展钩子先于公开订阅者执行，且可原地替换消息 | SDK `dist/core/agent-session.js:768-770,948-965` |
| `message_update` 携带累计消息，delta 在 `assistantMessageEvent` | SDK `dist/core/agent-session.js:941-948`；`docs/json.md:67-93` |
| `prompt()` 在流式期间不带 `streamingBehavior` 会抛错；`preflightResult` 是“已受理”的权威信号 | SDK `dist/core/agent-session.d.ts:176-190`；`dist/modes/rpc/rpc-mode.js:298-320` |
| **`prompt()` 直到整轮结束才 resolve；`abort()` 内部 `await waitForIdle()`** | SDK `dist/core/agent-session.js:1441-1493`、`:1989-2000` |
| **`appendMessage()` 不刷新 Agent 上下文**；`createAgentSession` 只读取初始 `existingSession.messages`；公开刷新入口是 `refreshContext()` | SDK `dist/core/sdk.js:258`；`dist/core/agent-session.js:583-590`；`dist/core/agent-session.d.ts:395` |
| **扩展 `sendUserMessage()` 以 `source: 'extension'` 另起一个 run**；外层 `/remote` 的 preflight 只返回 `handled` | `src/agent/extension.ts:645`；SDK `dist/core/agent-session.js:1928-1952` |
| `InputSource` 只有 `interactive \| rpc \| extension`；Web 使用默认 `interactive`，扩展 `input` 钩子才会走正常解析 | SDK `dist/core/extensions/types.d.ts:927` |
| 脱敏占位符形如 `<SECRET_1>`，同值稳定；编号只在实例内递增 | `src/security/redactor.ts:41-94` |
| **证据编号从 `EV-001` 顺序递增，重启即从零开始**；历史中的旧编号会与新编号撞车 | `src/core/evidence.ts:52-64` |
| **伪造编号检查用 `/EV-\d{3,}/`**，`HIST-EV-001` 仍会被匹配，`EV-HIST-001` 不会 | `src/core/evidence.ts:93-96` |
| **`parseUserInput` 只展开 `~`，相对路径原样返回；附件登记直接 `path.resolve`**，因此 Web 下会落到 daemon 启动目录 | `src/cli/input.ts:28-37,59-87`；`src/logs/attachments.ts:42-53` |
| **`upsertProvider` 无条件把 `apiKey` 写成 `$credentialVar`**，会覆盖用户原有字面量密钥 | `src/config/models-update.ts:51-94`（关键行 `:81-88`） |
| 原子写 + 指纹并发检测可复用 | `src/config/atomic-write.ts:32-80` |
| `validateProviderDraft` 保留未知字段；`serializeModels` 稳定输出 | `src/config/models-update.ts:97-128` |
| `.env` 解析只做字面量，重复键记为错误；当前源码树无 `env-update.ts` | `src/config/dotenv.ts:32-77`；`src/config/` 目录清单 |
| 当前约束「`.env` 只能用户手工编辑，程序绝不写入」 | `src/cli/wizard.ts:1-12`；`templates/env.example:1` |
| 会话存储只保存脱敏领域事件、损坏行计数、尾行截断标记 | `src/storage/session.ts:17-130`；`src/storage/recorder.ts:13-35` |
| `SessionRecorder.seq` 从 0 起步，无法续接既有 `events.jsonl` | `src/storage/recorder.ts:14-29` |
| 模型选择：唯一候选自动采用，多候选必须显式指定，不存在不回退；候选不含 `contextWindow` | `src/config/model-selection.ts:25-44,67-108` |
| 仓库版本只返回 commit/dirty，缺分支 | `src/app/composition.ts:142-157` |
| `auditParamsOf` 未导出；`slugifyService` 是 CLI 私有函数，Web 与 CLI 的知识库 scope 需共用 | `src/agent/extension.ts:112-149`；`src/cli/main.ts:264-270` |
| 主 `tsconfig` 为 `rootDir: "."` / `outDir: "dist"`，客户端不能按“同一输出路径”编译 | `tsconfig.json:7-8,22` |
| `compose()` 关闭自动压缩，播种内容不会被压缩回收 | `src/app/composition.ts:219-224` |
| 架构测试规定 Pi SDK 只允许出现在 `src/agent` 与 `src/app` | `tests/unit/architecture.test.ts:92-112` |
| 组装测试断言会话留在内存、工具白名单恰好 8 个 | `tests/integration/assembly.test.ts:98-126` |
| PRD 排除「Web 管理平台、后台常驻服务」；本次澄清为「排除多用户/集中式平台，不排除本地单用户 UI 与本地后台进程」 | `docs/PRD.md:35`；`docs/TECH_SPEC.md:381` |

### 1.2 SDK 消息与对话框语义

| 结论 | 出处 |
| --- | --- |
| Assistant 消息必填 `api/provider/model/usage/stopReason/timestamp`；thinking 可带 `thinkingSignature` | `pi-ai/dist/types.d.ts:375-406`、`:257-265` |
| `preflightResult` 取值为 `started \| queued \| handled`；斜杠命令走 `handled` | SDK `dist/core/agent-session.d.ts:176-190`；`dist/core/agent-session.js:1655-1664` |
| `agent_start` / `agent_settled` 是公开事件；`agent_settled` 在整轮 finally 中发出 | SDK `dist/core/agent-session.d.ts:44-57`；`dist/core/agent-session.js:1483-1490,696-719` |
| 对话框支持 `opts.timeout` 与 `opts.signal`，到期按默认值结算（confirm=false，其余 undefined） | SDK `dist/core/extensions/types.d.ts:39-45`；`dist/modes/rpc/rpc-mode.js:47-79` |
| **`editor(title, prefill?)` 不接受 `opts`**；超时只能由宿主实现 | SDK `dist/core/extensions/types.d.ts:39-45`；`dist/modes/rpc/rpc-mode.js:174-190` |
| `appendCustomMessageEntry(..., display: false)` 参与 LLM 上下文但不展示 | SDK `dist/core/session-manager.d.ts:286-295` |
| 自定义 message 经 `buildSessionProjection()` 生成上下文，必须 `refreshContext()` 才会写入 `agent.state.messages` | SDK `dist/core/agent-session.js:583-590` |

## 2. 总体架构

```
Browser（单页应用，原生 TS + DOM）
   │  HTTP JSON + 单条全局 SSE（仅 127.0.0.1，token + Cookie）
   ▼
finch web（Node 进程，前台或 daemon-child）
   ├─ src/web/server.ts           路由 / 静态资源 / SSE / 生命周期
   ├─ src/web/auth.ts             token、Cookie、Origin/Host/CSRF、失败限速
   ├─ src/web/http-utils.ts       JSON 解析、体积上限、统一响应
   ├─ src/web/sse.ts              单流多会话事件、心跳、背压
   ├─ src/web/routes.ts           workspace/session/config 路由（HTTP 适配）
   ├─ src/web/workspace-store.ts  工作区注册表
   ├─ src/web/session-store.ts    meta + transcript 读写、标题规则、限额、尾行修复
   ├─ src/web/runtime-manager.ts  多会话 Composition 生命周期、epoch、并发上限、LRU
   ├─ src/web/fs-browse.ts        目录浏览（只返回目录名）
   ├─ src/web/shared/protocol.ts  前后端共享事件与数据类型
   ├─ src/web/shared/markdown.ts  安全 Markdown 渲染（纯函数）
   ├─ src/web/client/*            侧栏、对话、对话框、配置抽屉
   ├─ src/app/web-host.ts         会话运行时：send/abort/subscribe/seed/close、条目生命周期
   ├─ src/app/web-ui.ts           ExtensionUIContext 浏览器适配器
   ├─ src/app/history-seed.ts     转录 → 单条 finch-history 消息（EV 改写、占位符预留、字节上限）
   ├─ src/config/config-service.ts Web 配置写入实现（复用 models-update / atomic-write / dotenv）
   ├─ src/config/env-update.ts    .env 按行更新（净新增）
   ├─ src/agent/audit-summary.ts  工具摘要（Web UI 与审计共用口径）
   ├─ src/core/service-id.ts      serviceId → 目录名（CLI 与 Web 共用）
   └─ 现有 compose() → 扩展 / 只读工具 / 远程门禁 / 脱敏 / 预算
```

原则：**不复制诊断链路**。Web 只是 `InteractiveMode` 之外的另一个 UI 适配器；工具白名单、远程授权、脱敏、预算、审计全部复用。

架构测试补充：

- `src/web` 不得出现 `@earendil-works/`；
- `src/web/client` 不得出现 `node:` 导入，只能 import `./*` 与 `../shared/*`；
- `src/config`、`src/agent`、`src/core` 不得 import `src/web`。

## 3. 对象模型

```
Workspace（本地目录，注册表持久化）
   └── Session（meta + transcript，磁盘记录，可多）
          └── Active Runtime（Composition，进程内，最多 4 个）
```

- 左侧栏 = 工作区分组 + 每个工作区的会话列表（运行状态点）。
- 右侧 = 当前查看会话的对话。
- **查看** = `GET /api/sessions/:id/transcript`，纯读，不创建、不改变任何运行时状态。
- **激活/继续** = `POST /api/sessions/:id/open`（幂等）：必要时读转录 → 播种 → 新建 Composition → `refreshContext()`。发送首条消息时若未激活，服务端自动执行同一流程。
- 打开历史会话并继续 = 追加同一条转录、同一个 sessionId。
- 多会话并发：不同会话可同时生成；同一会话同一时刻只有 1 个轮次。

## 4. 数据布局

```
~/.config/finch/                          .env、models.json —— 全局共享
~/.local/state/finch/
  sessions/                               CLI 会话（现状不动）
  web/
    server.lock                           单实例锁：{pid, port, startedAt, commandLine}
    runtime.json                          {schemaVersion,pid,port,token,url,version,cwd,startedAt,commandLine}
    workspaces.json                       工作区注册表
    daemon.log                            daemon 输出，0600，5 MiB 上限
    workspaces/<wsId>/sessions/<sessionId>/
      meta.json                           0600，原子写
      transcript.jsonl                    0600，追加写
      events.jsonl                        SessionRecorder 输出（调试用，CLI 不可见）
```

- `wsId = sha256(realpath).slice(0,16)`；会话 ID 复用 `createSessionId()`（`src/storage/session.ts:44-53`）。
- Web 的 `SessionRecorder` 根 = `stateDir/web/workspaces/<wsId>`，CLI `listSessions(stateDir)` 天然看不到。
- `meta.json`：`schemaVersion / workspaceId / sessionId / title / titleSource(auto|manual) / createdAt / updatedAt / model{provider,modelId} / status(idle|running|interrupted|error) / entryCount / lastSeq / truncated / lastError?`。
- `waiting`（等待对话框）与 `starting`（扩展 kickoff 已受理、等待 `agent_start`）都是**运行时状态**，不写入 `meta.json`；服务重启后由 `running` 统一改写为 `interrupted`。
- `runtime.json`、`workspaces.json`、`server.lock` 均原子写（临时文件 + rename），0600；目录 0700。
- `meta.truncated` 表示转录文件达到上限；HTTP 读取响应用独立的 `responseTruncated` 字段，避免同名混淆。

## 5. 关键设计决策

### D1 运行时与 daemon 生命周期

命令：

- `finch web [--port 8317] [--no-open]`：**前台运行**，Ctrl+C / SIGHUP 优雅退出；仅当 stdout 是 TTY 且未传 `--no-open` 时自动打开浏览器，否则打印 URL。
- `finch web start [--port N] [--no-open] [--idle-timeout <分钟>]`：监督进程。以 `start()` 派生自身 `finch web --daemon-child --port ... --idle-timeout ...`，`detached` + 独立 IPC 通道。
- `finch web stop`：读 `runtime.json`，校验存活与命令行后 SIGTERM；10 秒未退出再次校验后 SIGKILL；校验失败中止并说明。
- `finch web status`：列出运行实例（pid/port/cwd/startedAt/version），标记 stale。
- `finch web open`：读 `runtime.json`，校验存活，用带 token 的 URL 打开浏览器；不存在或 stale 时退出码 3。**必须存在**：token 每次启动轮换，否则 daemon 重启后用户拿不回入口。
- `--idle-timeout` 只属于 `start`；前台传入返回退出码 2 并说明「前台模式不会空闲退出」。

内部约定：

- `--daemon-child` 是**隐藏参数**，不出现在 `--help`；它同时决定“空闲自动退出 + 日志写 `daemon.log`”。前台模式两者都不启用。
- 子进程自己打开 `daemon.log` 写日志；stdout/stderr 设为 `ignore`，**握手只走 IPC**：子进程在发送 ready 前原子写 `runtime.json` 与 `server.lock`，然后 `process.send({type:'ready', port, url})`。父进程只打印 url、按需打开浏览器（`--no-open` 关闭）、`child.disconnect()` + `unref()`，退出 0；**父进程不写任何状态文件**。子进程固定带 `--no-open`，避免双方各开一次。10 秒未收到 ready 则 kill 子进程并退出 3。
- 端口：默认 8317；`--port 0` 由系统分配，实际端口以 `server.address()` 为准，写入 `runtime.json` 并打印。端口被占用时退出 3 并说明。
- 退出码：`0` 成功（含“已有实例，打印既有 URL”）；`2` 用法错误；`3` 不可用（端口占用、启动失败、无运行实例时的 `stop/open`）。
- 只绑定 `127.0.0.1`；不提供 `--host 0.0.0.0`。远程使用走 SSH 端口转发。
- 启动生成 32 字节随机 token，写入 `runtime.json`（0600，原子写）。**token 在进程生命周期内有效，每次启动轮换**；首次带 `?token=` 访问后设置 `HttpOnly; SameSite=Strict; Path=/` 的会话 Cookie 并 302 去掉 URL token。Cookie 名唯一（`finch_web`），不设 `Max-Age`。
- 单实例：`server.lock` 以 `O_EXCL` 创建；已有实例存活时，`finch web` / `start` 打印既有 URL 并退出 0，不静默起第二个；PID 不存在或命令行不符视为 stale，清理后启动。
- **daemon 空闲自动退出：30 分钟**。按 60 秒周期判定（不做每秒轮询）：无进行中轮次、无 `starting` 窗口、无待响应对话框、无已连接 SSE、无在途 HTTP 请求。`--idle-timeout <分钟>` 可调，`0` 关闭；前台不自动退。
- daemon 日志 `stateDir/web/daemon.log`（0600，5 MiB 上限，超出轮转为 `.1`）。只记方法、路径（**不含 query string**）、状态码、耗时、错误类别、PID/端口；不记请求体、响应体、token。
- 优雅退出顺序（前台与 daemon 共用）：
  1. 停止接收新请求；
  2. 关闭全部 SSE：先发 `server.shutdown` 事件再 `end()`，随后 `server.closeAllConnections()`；
  3. 所有 pending 对话框按拒绝结算；
  4. 中止进行中轮次（等待 `agent_settled` 最多 10 秒，超时直接继续），标记 `interrupted`；
  5. flush 转录与 `events.jsonl`；
  6. `runtime.dispose()`；
  7. `composition.dispose()`（释放远程连接、取消预算、清空脱敏映射）；
  8. 删除 `runtime.json` 与 `server.lock`。
- 启动时先 `initAppDirectories(paths)`，因此配置不完整也能启动并进入配置页；随后扫描 `status === 'running'` 的会话（`waiting` / `starting` 不落盘，运行时一律以 `running` 标记），改写为 `interrupted` 并记 `lastError: '进程退出'`。
- Windows 不支持（V1 明确）。

### D2 工作区模型

- 注册表 `workspaces.json`：`{schemaVersion, workspaces:[{id, path(realpath), addedAt, lastModel?, lastOpenedAt}]}`。
- 添加校验（服务端完成；**不信任浏览器提交的路径，一律重新 realpath 与边界校验**）：
  1. `resolve → realpath`；必须是存在的目录、当前用户可读；
  2. 位于 Git 仓库内 → 解析到仓库根（与 `deriveScope` 一致），界面展示「你选择的 → 实际使用的工作区」；
  3. 重复 realpath → 聚焦已有工作区，不新建；
  4. **以第 2 步解析后的最终 `repoRoot` 做边界校验**：`configDir`、`stateDir`、`dataDir` 任一与所选路径互为祖先或后代时拒绝。只校验“用户所选路径”不够：若 `$HOME` 本身是 Git 仓库，选中 `$HOME/work` 后 `repoRoot` 会变成 `$HOME`，扫描工具就能读到 `~/.local/state/finch/web/**/transcript.jsonl`（跳过列表不含 `.local`，`src/repository/read.ts:17-42`）。
- 目录浏览 `GET /api/fs/list?path=`：`path` 省略时以 `os.homedir()` 为根；只返回目录名、父目录与是否截断，单次最多 200 条；`realpath` 归一化；符号链接目录不显示；不读文件内容。
- 允许非 Git 目录；界面提示「无法标记仓库版本」。
- 首次启动自动把启动目录（解析为 Git 根）注册为工作区。
- 移除工作区 = 仅移出注册表，**不删磁盘会话**；同路径重新添加即恢复历史。**该工作区仍有活跃会话时返回 409 `workspace_active`**，界面提供“先停止”入口；不静默中止。
- 每个工作区记住上次选择的模型（`lastModel`），新会话预填；`lastModel` 失效时忽略并回到显式选择，不改变“多候选必须显式选择”的规则。
- 已注册但路径失效：会话可只读查看转录；发送被拒绝并提示「工作区路径不可用」。
- 会话 ID 全局唯一（`createSessionId()` 含时间戳与随机后缀）；启动扫描时若不同工作区出现同一 sessionId，记录 `session_id_conflict` 并**拒绝打开两条冲突会话**，界面明确提示，不做静默覆盖。

### D3 会话模型与多会话并发

- **查看与激活分离**（见 §3）：切换查看的会话不影响任何运行时状态；只有 `open` 或发送消息才创建 Composition。
- 状态机：`idle → starting → running → waiting → idle`，另有 `closing`、`interrupted`、`error`。
  - `starting`：扩展命令（`/remote`）返回 `handled` 后、`agent_start` 之前的短窗口（≤5 秒）。它阻止同会话第二条消息，并计入全局轮次，避免 kickoff 绕过并发上限。
  - `running` / `idle` **只由公开事件 `agent_start` / `agent_settled` 驱动**；`prompt()` 的 resolve/reject 不是轮次结束的事实来源。
  - `waiting` 由 pending 对话框数量推导，不落盘。
- 上限：
  - 活跃 Composition ≤ **4**；
  - 全局并发轮次 ≤ **2**。`starting` 与 `running` 都占名额：受理（`started` / `handled`）时 +1，`agent_settled`、`starting` 超时或 `prompt()` 拒绝时 -1；
  - 单会话同时只有 1 个轮次（第二条消息 409 `session_busy`）。
- **每会话串行只覆盖「状态迁移」与「受理」**：
  - `open` / `close` / `delete` 的状态迁移进入同一个轻量互斥；
  - `message` 的互斥段在 `preflightResult` 回调返回（started/handled）或 `prompt()` 拒绝时结束，**不等待整轮**；
  - `abort` / `close` / `delete` **不排在该互斥之后**。`prompt()` 直到整轮结束才 resolve（SDK `agent-session.js:1441-1493`），若把整轮放进串行链，「停止生成」永远执行不到。
- 忙碌语义：会话处于 `starting | running | waiting` 时，`POST /message` 返回 **409** `session_busy`；全局轮次已满返回 **409** `global_busy`；活跃 Composition 已满且无法卸载返回 **409** `capacity_busy`。不做 steer/followUp 排队（V1）。`isStreaming` 检查与 `prompt()` 之间存在竞态：`prompt()` 抛“流式中缺少 streamingBehavior”时同样映射为 409 `session_busy`。
- **`prompt()` 拒绝也必须收尾**：`_prepareRun` 阶段抛错不会发出 `agent_settled`（SDK `agent-session.js:1441-1452`）。runtime-manager 捕获 rejection，释放全局轮次与会话 `starting` 标记，状态回到 `idle`（配置类错误置 `error`），HTTP 返回 500 `send_failed` 与固定文案。
- **abort**：先按拒绝结算该会话全部 pending 对话框（否则扩展的 `ctx.ui.confirm` 永不返回，轮次卡住），再 `Promise.race([session.abort(), 10s])`；`abort()` 自身会等待 `waitForIdle()`（SDK `agent-session.js:1989-2000`），超时后继续按卸载流程处理，并标记 `interrupted`。
- **close / delete**：设置 `closing` → 结算对话框 → abort（如运行中）→ 等待 idle（≤10 秒）→ flush 转录 → `runtime.dispose()` → `composition.dispose()`；期间新消息返回 409 `session_busy`。epoch 递增使旧回调全部失效。
- **LRU 只卸载 `idle` 会话**（无轮次、无 pending 对话框、无 `starting`）。活跃已满且无可卸载对象时，新的 `open` / `message` 返回 **409** `capacity_busy`，并在错误体中列出全部活跃会话；不得为腾位置中止运行中的轮次或静默拒绝对话框。
- 闲置 **30 分钟**卸载 Composition（保留转录）；被卸载的会话再次打开时走 D4 播种。
- 卸载/关闭统一顺序：**结算对话框 → abort（如运行中）→ 等待 idle → flush 转录 → `runtime.dispose()` → `composition.dispose()`**。`composition.dispose()` 自身不释放 Pi runtime（`src/app/composition.ts:374-386`），因此 web-host 必须显式调用 `runtime.dispose()`。
- `runtime-manager`：`sessionId → { composition, epoch, starting, turnActive, pendingDialogs, lastActivity, status }`。
  - 每个组合一个递增 **epoch**；SSE 与转录写入携带 epoch，旧 epoch 的异步回调直接丢弃（参照 `RemoteAccess.generation` 模式，`src/remote/access.ts:63-115`）。epoch 仅存在于运行时，不落盘。
  - 忙碌判定读取公开的 `session.isStreaming` 与 `starting` 标记，不依赖内部字段。
- 新建/继续会话：`loadConfig(paths, { model, cwd: workspace.path })` → 校验模型存在（不存在直接报错，不回退）→ `compose()`。
- `.env` / `models.json` 全局共享；工作区只影响 `repoRoot`、`serviceId`（知识库 scope）与仓库版本信息。

### D4 历史继续（脱敏播种）

恢复矩阵：

| 恢复 | 不恢复 |
| --- | --- |
| 用户指令文本（已脱敏、已去 `@附件`） | 工具结果正文、工具调用参数 |
| Assistant 权威文本与思考（`message_end` 后，思考降级为普通文本） | 证据库、附件授权 |
| 工具活动摘要（名称/状态/耗时/摘要，折叠进框架消息） | 远程 grant 与连接、占位符映射 |
| 会话所属模型（`meta.model`，仍存在时） | 预算（重新计时） |

**V1 播种方式：单条 custom message。**

- 不逐条重建 `user` / `assistant` 消息。`AssistantMessage` 必须携带 `api/provider/model/usage{input,output,cacheRead,cacheWrite,totalTokens,cost{...}}/stopReason/timestamp`（`pi-ai/dist/types.d.ts:375-406`），转录并未保存这些字段；伪造 usage 会进入上下文统计，thinking 缺少 `thinkingSignature` 还可能被部分 provider 拒绝。
- 播种内容：`appendCustomMessageEntry('finch-history', text, false)`，`text` 依次为：
  1. 框架说明：
     > 以下是同一会话的历史对话，内容已脱敏。历史中的附件授权、远程授权、证据编号（`EV-xxx` 已改写为 `EV-HIST-xxx`）与工具结果均已失效：不得引用历史 EV 编号，如需远程查询必须重新走 `/remote` 计划确认。历史思考已降级为普通文本。
  2. 按时间顺序的历史行：`[用户] …`、`[助手] …`、`[工具] name status durationMs summary`；
  3. 截断说明（若有）：「更早对话已省略 N 条」；
  4. 悬空 user 说明（若有）：「上一轮被中断」。
- **播种后必须调用 `composition.runtime.session.refreshContext()`**。`appendMessage` / `appendCustomMessageEntry` 只写 `SessionManager`，`agent.state.messages` 由 `createAgentSession` 初始化后不再自动重建（SDK `dist/core/sdk.js:258`、`agent-session.js:583-590`）。不调用它，模型实际看到的是空历史，而 `buildSessionContext()` 断言仍会通过——这正是「写完没接线」类缺陷。
- 播种时机：`compose()` 返回后、`bindExtensions()` 之前 append，再 `refreshContext()`。

播种规则：

- **上限 = min(200 条, 128 KiB, 上下文预算)**。上下文预算：读取 `meta.model` 在 `models.json` 的 `contextWindow`（缺失时按 8k 估算；`model-selection.ts` 需新增 `getModelContextWindow()`），`maxSeedBytes = min(128 KiB, floor(contextWindow × 0.75))`；按“每 token 3 字节”保守换算，播种约占窗口 ≤25%。
- **证据编号改写**：历史文本中的 `EV-\d{3,}` 统一改写为 `EV-HIST-<原编号>`（如 `EV-HIST-001`）。理由有两条：新会话的 `EvidenceStore` 从 `EV-001` 重新计数（`src/core/evidence.ts:52-64`）；现有伪造编号检查是 `/EV-\d{3,}/`（`src/core/evidence.ts:93-96`），`HIST-EV-001` 仍会被匹配并每轮误报，`EV-HIST-001` 不会。因此 `src/core/evidence.ts` **无需改动**。
- **占位符预留**：扫描转录中的 `<LABEL_N>`，构造 `Redactor` 时预留各 LABEL 的最大 N，新占位符从 N+1 开始。实现为 `Redactor.reserve(label, count)`（`src/security/redactor.ts:41-94` 扩展），并通过 `ComposeOptions.redactorReservations` 在 `new Redactor()` 后立即应用。
- **seq 各自续接**：转录 seq 与 `SessionRecorder` seq 是两套独立计数器。
  - 转录：读取 `transcript.jsonl` 最后一行的 `seq` 作为 `transcriptLastSeq`，下一条为 `+1`；
  - 事件：读取 `events.jsonl` 最后一行的 `seq` 作为 `sessionInitialSeq`（`SessionRecorder` 的起点），下一条为 `+1`。
  两者条目数不同（每条证据一个事件），共用起点会撞号。
- **尾部修复**：激活会话、读取 `lastSeq` 之前，若文件末尾不是换行（进程崩溃在写一半），先补一个换行并把该行计入 `damagedLines`，再续写。否则新记录会黏在坏行上，首条记录丢失。`transcript.jsonl` 与 `events.jsonl` 都要做。
- **悬空 user 条目**：转录尾部若为 `user` 而其后没有 `assistant`，播种时丢弃该条并在框架消息中标注「上一轮被中断」；`meta.status` 同时为 `interrupted`。
- 历史里的辅助消息一律不经过 `prompt` / `input` 钩子（直接 append），因此旧文本中的 `@路径` **不会**产生新附件授权。
- `meta.model` 已不在 `models.json`：拒绝打开并返回候选，要求显式选择（`src/config/model-selection.ts:67-108`）。
- 播种后第一次远程操作必须重新确认计划；`src/agent/remote-plan-tool.ts:184-220` 不改。
- 继续写入**同一会话记录**（同 sessionId、同转录文件）。

### D5 流式与 SSE 协议

- **单条全局 SSE**：`GET /api/events`。所有事件带 `sessionId`（工作区级事件带 `workspaceId`）。理由：侧栏需展示所有会话状态；每会话一条 SSE 会撞浏览器 HTTP/1.1 六连接上限。
- **重连对齐不依赖“当前查看会话”**：
  1. 客户端先建立 SSE，开始缓冲事件；
  2. 并行 `GET /api/bootstrap` 与 `GET /api/sessions/:id/transcript`（含每行 `seq`）；
  3. 客户端记录转录最后一条 `seq` 作为水位，丢弃缓冲中 `seq ≤ 水位` 的事件，其余按序应用。
  因此 snapshot 不需要知道浏览器正在看哪个会话，多标签页也各自独立。切换查看会话只需拉取转录，SSE 连接不重连。
- `snapshot`（连接时一次）包含：服务版本、工作区列表、各会话状态与 `lastActivity`、**所有活跃会话的进行中快照**（含 streaming `blockId` + 累计文本/思考 + 工具行）、pending 对话框（dialogId/sessionId/kind/expiresAt）。活跃会话 ≤4，快照有界。
- 服务端把 Pi 事件归一化为：
  - `message_update` 的 `message` 是**累计快照**，delta 在 `assistantMessageEvent`；服务端只读取累计内容，按 **100ms 节流发送累计快照**（不是裸 delta）；累计文本整段过 `Redactor`，避免密钥被 chunk 切开漏检。
  - `text_end` / `thinking_end` / `message_end`：发送权威内容（`message_end` 已由扩展钩子脱敏）。
  - 工具调用：只推 `name/status/durationMs/summary`，**不推结果正文**；摘要由 `src/agent/audit-summary.ts` 统一生成，且 `relativePath` / `fileRef` 等路径字段先过 `Redactor`，避免 UI 与审计两套规则漂移。
  - `agent_start` → `running`；`agent_settled` → `idle`；`auto_retry_*`、错误、abort 进入明确错误路径。
- **条目生命周期**（客户端据此对齐，不与 seq 去重逻辑冲突）：
  1. 用户条目：`preflightResult('started')` 回调内**同步**分配转录 seq、推送 `entry.append {seq, role:'user', text}`、再把磁盘写排入队列。`preflightResult` 在 `agent.prompt()` 之前触发（SDK `agent-session.js:1441-1467`），因此用户条目一定先于该轮任何 assistant 事件。斜杠命令 `handled` 不写用户条目。
  2. Assistant：`message_start`（role=assistant）分配 `blockId` → `entry.append {blockId, kind:'assistant', streaming:true}`（**无 seq**）→ 节流 `entry.patch {blockId, text, thinking}`（整块累计替换）→ `message_end` 写转录拿 seq → `entry.final {blockId, seq, content, model, status}`。
  3. 工具：`tool_execution_start` → `entry.append {blockId:'tool:'+callId, kind:'tool', name, status:'running'}`；`tool_execution_end` 写转录拿 seq → `entry.final {blockId, seq, status, durationMs, summary}`。
  4. 转录写盘失败：仍推送事件但 `seq` 省略，另发一次 `notice`；客户端按到达顺序应用，不读转录补齐。重连后该条缺席，水位仍单调。客户端**不做乐观渲染**。
  5. `entry.patch` 的语义是**整块替换**（按 blockId），客户端不做 delta 拼接。
- **seq 分配与写入顺序**：seq 在内存计数器同步分配，SSE 同步推送，磁盘写入串行排队。这样保证顺序，又不让磁盘抖动改变事件顺序。
- **重连只靠 snapshot + 转录水位**：不做 Last-Event-ID 重放。
- 心跳：**data 事件** `ping`（25s），不是 SSE 注释；客户端可据此判定半开连接并重连。
- 响应头：`Content-Type: text/event-stream`、`Cache-Control: no-cache, no-transform`、`Connection: keep-alive`、`X-Accel-Buffering: no`；请求已中断返回 204。
- 背压：每客户端队列上限 500 条，超限断开该客户端并要求重连拉快照。
- 发送受理：服务端在 `prompt()` 的 `preflightResult` 回调里回 202，响应体 `{ disposition: 'started' }`；斜杠命令返回 200 `{ disposition: 'handled' }`。**不等待整轮**。等待 preflight 最多 5 秒，超时按已受理处理（`started`）。
- **扩展 kickoff 的轮次**：`/remote` 在扩展内调用 `pi.sendUserMessage()`（`src/agent/extension.ts:645`），SDK 以 `source: 'extension'` 另起一个 run（SDK `agent-session.js:1928-1952`）。因此：
  - 外层 `prompt('/remote ...')` 的 `handled` 只代表“命令已执行”，不代表轮次已计数；
  - 服务端收到 `handled` 后把会话置为 `starting` 并占用一个全局名额，直到公开事件 `agent_start` 到达（≤5 秒）再转 `running`；
  - `starting` 期间同会话第二条消息返回 409 `session_busy`；名额在 `agent_settled`、`starting` 超时或 `prompt()` 拒绝时释放。
- 事件类型：`snapshot`、`session.state`、`entry.append`、`entry.patch`、`entry.final`、`ui.request`、`ui.resolved`、`notice`、`error`、`workspace.changed`、`session.changed`、`ping`、`server.shutdown`。

### D6 UI 适配器与对话框路由

- `src/app/web-ui.ts` 实现**完整** `ExtensionUIContext`（约 30 个成员），整体参照 Pi RPC 模式适配器（`dist/modes/rpc/rpc-mode.js:83-230`），包括 `readonly theme`（从 Pi 交互主题取）；不逐方法自造。
- 桥接方法：`confirm / select / input / editor` → SSE `ui.request` + `POST /api/ui-response`。
  - `confirm / select / input` 透传 `opts.timeout` 与 `opts.signal`；
  - **`editor(title, prefill?)` 在 SDK 1.5.0 不接受 `opts`**，适配器自行施加默认超时 10 分钟；取消/超时返回 `undefined`。
- 对话框默认超时 **10 分钟**（扩展显式传入时以其为准，上限 30 分钟）；超时按拒绝（`confirm=false` / `select=undefined` / `input=undefined` / `editor=undefined`）。
- **`confirm` 的默认焦点必须是「取消」**（LESSONS G：不可逆操作默认项为取消）。关闭按钮、Esc、超时一律按拒绝结算。
- `ui.request` 载荷：`{dialogId, sessionId, kind, title, message?, options?, placeholder?, prefill?, timeoutMs, expiresAt}`。`dialogId` 服务端生成且一次性。
- `notify` / `setStatus`：进入 SSE 前先过 `Redactor`，再把 `homedir()` 前缀替换为 `~`（避免在界面上回显完整本地路径）；单条截断 4 KiB；每会话最多 200 条，超出后丢弃并合并为一条「已省略 N 条通知」（累计更新，不刷屏）。
- TUI-only 方法（widget/footer/header/theme 切换/editorComponent 等）安全 no-op。
- **对话框路由**：
  - 对话框属于发起它的会话。
  - 正在查看该会话 → 自动弹模态框（远程计划确认必须如此：`remote_query_plan` 在 `ctx.ui.confirm` 处阻塞整个轮次，`src/agent/remote-plan-tool.ts:200`）。
  - 正在查看其他会话 → 侧栏红点 + 顶部横幅「XX 会话等待确认」，点击跳转。
  - 刷新/断网/切换查看 → **保留 pending**；重连 snapshot 恢复。
  - Esc 关闭 ≠ 答复：对话区保留「待确认」条，可重开；倒计时显示剩余时间。
  - 卸载会话（闲置/LRU/`close`/删除）、`abort` 与服务退出 → 立即按拒绝结算。
  - 同一会话同时只有一个对话框；第二个排队。
  - 多标签页同时答复：首个生效，其余返回 409 `dialog_resolved`；过期或未知 dialogId 返回 404 `dialog_not_found`。
- 绑定：`composition.runtime.session.bindExtensions({ uiContext, mode: 'rpc' })` → `ctx.hasUI === true`，远程门禁原样工作。不传 `commandContextActions`（本产品扩展不调用 `ctx.newSession` 等宿主动作）。
- Web 模式不传 `updateCheck`：把 `compose()` 现有的硬编码升级检查（`src/app/composition.ts:281`）改为 `ComposeOptions.updateCheck?`，CLI 传入原实现，Web 省略即无升级提示。
- Web 没有 `InteractiveMode`，内置命令（`/new` `/model` `/help` `/exit` `/resume` `/reload` `/fork` 等）不可用：**客户端拦截并提示改用界面按钮；服务端收到这些命令一律 400 `unsupported_command`**，不交给模型当正文。扩展命令（`/remote`、`/remote-close`、`/knowledge`、`/audit`）通过 `session.prompt('/...')` 直接可用（SDK `dist/core/agent-session.js:1655-1664`）。
- Web 输入使用默认 `source: 'interactive'`，扩展 `input` 钩子才会执行 `@` 解析、附件登记与入口脱敏。

### D7 会话记录与转录

- 转录 `transcript.jsonl`（0600，追加写，串行队列），每行 `{schemaVersion, seq, at, type, ...}`：
  - `user`：POST 原文 → `parseUserInput(text, home, workspaceRoot)` 去掉 `@附件` → 同一 `composition.redactor` 脱敏 → 仅在 `preflightResult('started')` 回调内写入（并同步推送 SSE）。存**解析后的指令文本**与 `attachments` 数量；斜杠命令不写。这样转录、标题与播种使用同一份文本，避免恢复时把 `@路径` 重放成附件。
  - `assistant`：`message_end` 权威内容（thinking/text blocks）、模型、状态（ok/aborted/error）。扩展发起的 kickoff（`source === 'extension'`）是合成 user 消息，**不写转录**，也不参与标题。
  - `tool`：名称、状态、耗时、摘要（`audit-summary.ts`，路径字段先脱敏），不含结果正文。
  - `notice`：警告/错误提示（已脱敏）。
- **seq 独立计数**：转录从 `transcript.jsonl` 最后一行的 `seq` 续接（无历史为 0），下一条为 `+1`；`SessionRecorder` 从 `events.jsonl` 最后一行的 `seq` 续接，由 `ComposeOptions.sessionInitialSeq` 注入。两者互不影响。
- **写入顺序**：用户条目在受理回调中同步分配 seq 并推送 SSE，磁盘写入进入串行队列；assistant/tool 在 `message_end` / `tool_execution_end` 时写转录、拿 seq、再推 `entry.final`。写盘失败只影响历史，不中断诊断；首次失败通过 UI notice 如实告知。
- 上限：单会话 **5 MiB 或 1000 条**；达到后停止追加并在 meta 标记 `truncated: true`，界面明确提示。
- 读取按需流式，默认返回最近 200 条 / 2 MiB，响应 `{ entries, responseTruncated, damagedLines, truncatedTail, lastSeq }`；坏行计数而非静默跳过。
- 激活前做**尾部修复**（见 D4）；修复后重新读取 `lastSeq`。
- `meta.json` 原子写（`atomicWriteFile`），在新建、轮次结束、关闭、重命名、标记截断时更新。
- **标题规则**：首条真实用户消息 → `parseUserInput` 去 `@附件` → 同一 Redactor 脱敏 → 折叠空白 → 取 40 code point 截断（含省略号）→ 写入 `title`，`titleSource: 'auto'`。斜杠命令与扩展 kickoff（`source === 'extension'`）不参与；只有附件无文字时回退为 `日志诊断 · <文件名>`（文件名同样脱敏）；空标题显示「新会话」。手动重命名后 `titleSource: 'manual'`，自动规则不再覆盖。
- 会话删除：确认后删目录；活跃会话先按 D3 的关闭顺序中止并结算；删除前结算 pending 对话框。

### D8 浏览器配置写入

- `src/config/config-service.ts` 是 **Web 的唯一写入实现**，位于 `src/config/` 以避免 `src/cli → src/web` 的反向依赖；复用 `models-update.ts`、`atomic-write.ts`、`dotenv.ts`。
- **CLI 向导 V1 不改**：`finch provider` 仍只写 `models.json`、不写 `.env`（`src/cli/wizard.ts:1-12`），也不 import `config-service`；把向导迁移到同一实现是后续独立变更，不在本次范围。
- 读取视图：
  - `.env` 只返回允许键：远程 8 键、7 个限额键（`DIAGNOSIS_TIMEOUT_MS`、`QUERY_TIMEOUT_MS`、`CONNECT_TIMEOUT_MS`、`MAX_QUERY_COUNT`、`MAX_FILES`、`MAX_RESULT_LINES`、`MAX_RESULT_BYTES`）、`MODEL_API_KEY`、`models.json` 引用的凭证变量；密钥/token 只返回 `configured: true`。未知键不展示、不修改。
  - `models.json` 返回 provider/baseUrl/api/模型列表；`apiKey` 只返回「字面量已配置」或 `$VAR` 引用名。
- 写入校验（`.env`，净新增 `src/config/env-update.ts`）：
  - 保留注释、顺序、`export` 前缀与 CRLF；按行更新或追加；
  - 现有文件存在解析错误或重复键 → **拒绝保存**并指出行号；
  - 拒绝换行、NUL、超长值；键名白名单；值不做变量展开；
  - **引号策略**：值匹配 `^[A-Za-z0-9_@%+.,:/-]+$` → 裸写；否则若不含 `"`、换行、NUL → 双引号包裹；含 `"`/换行/NUL → 拒绝保存。既有键更新时按同一规则重写该行值，不改动其他行。
- `models.json`：复用 `validateProviderDraft` / `serializeModels`，保留未知字段。
- **凭证三态**（修复字面量被改写）：`ProviderDraft` 增加**可选** `credentialMode?: 'keep' | 'reference' | 'literal'`，省略时按 `'reference'` 处理，避免打断现有调用方（`src/cli/wizard.ts:84-93`）：
  - `keep`：保留 provider 原有 `apiKey` 原值；仅当 provider 已存在且已有 `apiKey` 时合法，新建 provider 拒绝此模式；
  - `reference`：写入 `$VAR`；变量名默认 `FINCH_<PROVIDER>_API_KEY`（大写、非法字符替换为 `_`），已有 provider 保留其原 `$VAR`；带了新值的引用会同时写入 `.env`；不带值时只写引用并提示 `.env` 未设置；
  - `literal`：写入字面量（仅当用户在界面上显式填写新值时）；`.env` 不写。
  - `keep` 模式不要求 `credentialVar`，也不为无 `apiKey` 的 provider 生成 `$VAR`；`reference` / `literal` 仍要求 `credentialVar` 合法。
  `upsertProvider` 按模式决定 `apiKey`，不再无条件覆盖（`src/config/models-update.ts:81-88`）。`templates/env.example` 的 `MODEL_API_KEY` 仅作首个 provider 的默认引用。
- 落盘顺序：读取两份文件并记指纹 → 完整校验（失败不写任何文件）→ 写 `.env` → 写 `models.json`（依赖前者）→ 回读并重新解析，返回脱敏视图；并发修改返回 409 `config_conflict`，并如实报告已写入的文件。
- 权限：目录 0700、文件 0600、拒绝符号链接与属主不符；不存在时按 `templates/` 创建。
- 可写远程密钥（`JUMP_PASSWORD`、`MFA_SECRET`），但**只写不读**：界面显示「已配置」+「替换」。
- 保存后**不热更新**当前会话；提示「已保存，对新会话生效」。新会话重新 `loadConfig` + `compose()`。
- 多候选模型：`bootstrap` 返回候选；创建会话时强制显式选择（或使用工作区 `lastModel`），不静默选第一个。

### D9 安全边界

- 只绑定 `127.0.0.1`；`Host` 只允许 `127.0.0.1[:port]` / `localhost[:port]`（防 DNS rebinding）。
- 所有写请求要求：
  - `Content-Type: application/json`（否则 415）
  - `X-Finch-Request: 1`（跨站请求会触发 CORS 预检，服务端不放行）
  - `Origin` 存在时必须等于 `http://${Host}`（动态比对，不硬编码，`localhost` 入口同样合法）；**缺失**时允许（curl/CLI 场景）。真正的防线是自定义头 + 不放行任何 CORS。
- token 用 `timingSafeEqual` 比较（先各自 sha256 定长）。**限速只统计携带 `?token=` 的失败尝试**（10 次/分钟 → 429）；Cookie 认证失败的 401 不计入，避免旧标签页在 daemon 重启后把新 token 的请求一起打进 429。
- 客户端连续 3 次 SSE 连接失败即停止自动重连并显示「连接已失效，请在终端运行 `finch web open`」，避免无限重试。
- 响应头：CSP `default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'`；`X-Content-Type-Options: nosniff`；`Referrer-Policy: no-referrer`；`X-Frame-Options: DENY`；API `Cache-Control: no-store`；永不返回 `Access-Control-Allow-*`。
- 请求体上限 2 MiB、单条消息 1 MiB；边读边限，超限立即 413 `payload_too_large`；未知方法 405 `method_not_allowed`；未知路由 404 `not_found`。
- `GET /api/sessions/:id/transcript` 与所有 `:id` 路由校验 `^[A-Za-z0-9._-]{1,128}$`，并**显式拒绝包含 `..` 的值**（正则本身允许点号，不能只靠正则）。
- 静态资源白名单映射 + `resolve` 前缀检查，禁止目录穿越与目录列表。映射见 D10。
- 服务端设置 `headersTimeout` / `requestTimeout` / `keepAliveTimeout`。
- **错误响应只使用固定错误码与固定中文文案**，不回显上游异常原文、用户输入片段或文件路径；`meta.lastError` 只存固定枚举 + 经 `Redactor` 脱敏的 ≤200 字原因。
- 统一错误码：

  | code | HTTP | 场景 |
  | --- | --- | --- |
  | `invalid_request` | 400 | 参数/JSON/路径格式错误 |
  | `unsupported_command` | 400 | 内置斜杠命令（`/new`、`/model` 等） |
  | `unauthorized` | 401 | token/Cookie 缺失或错误 |
  | `payload_too_large` | 413 | 请求体或消息超限 |
  | `not_found` | 404 | 未知路由/会话/工作区 |
  | `dialog_not_found` | 404 | 未知或过期 dialogId |
  | `method_not_allowed` | 405 | 方法不允许 |
  | `session_busy` | 409 | 该会话已有轮次或正在关闭 |
  | `global_busy` | 409 | 全局并发轮次已满 |
  | `capacity_busy` | 409 | 活跃 Composition 已满且无可卸载 |
  | `workspace_active` | 409 | 移除仍有活跃会话的工作区 |
  | `workspace_unavailable` | 409 | 工作区路径失效 |
  | `model_unavailable` | 409 | 指定模型不存在 |
  | `config_conflict` | 409 | 配置并发修改 |
  | `session_id_conflict` | 409 | 不同工作区出现同一 sessionId |
  | `dialog_resolved` | 409 | 对话框已被答复 |
  | `send_failed` | 500 | `prompt()` 拒绝或受理阶段异常 |

- `daemon.log` 与访问日志不含 query string、请求体、响应体；`runtime.json` / `workspaces.json` / `server.lock` 原子写且 0600。
- `POST /api/ui-response` 只接受服务端登记过的 `dialogId`；未知或过期 404，重复答复 409；答复值按 kind 校验类型与长度（字符串 ≤100 KiB）。
- 优雅退出先关闭全部 SSE 再 `server.close()`，避免 keep-alive 连接拖住进程。

### D10 前端技术栈与构建

- **不引入 React/Vite/marked 等依赖**。原生 TypeScript + DOM。
- 构建布局（与主 `tsconfig` 的 `rootDir: "."` / `outDir: "dist"` 兼容）：
  - `tsconfig.web.json`：`include: ["src/web/client/**/*.ts", "src/web/shared/**/*.ts"]`、`lib: ["ES2023","DOM"]`、`types: []`、`module: "ESNext"`、`moduleResolution: "Bundler"`、`rootDir: "src/web"`、`outDir: "dist/web"` → 产物 `dist/web/client/*.js`、`dist/web/shared/*.js`。
  - 主 `tsconfig.json` 的 `exclude` 增加 `src/web/client/**`；`src/web/shared/**` 由两套配置各编译一次。
  - **shared 的两份产物是同一源码的两个副本**（服务端用 `dist/src/web/shared/*.js`，浏览器用 `dist/web/shared/*.js`），只允许纯类型与纯函数，不得 import `node:`。
- 静态资源映射（白名单，非目录直出）：
  - `GET /` → `assets/web/index.html`
  - `GET /assets/app.css` → `assets/web/app.css`
  - `GET /static/client/<file>.js`、`GET /static/shared/<file>.js` → `dist/web/{client,shared}/<file>.js`（仅 `.js` 扩展名，`resolve` 前缀校验）
  - HTML 只引用上述路径；无内联脚本/样式（CSP `script-src 'self'`）。
  - **`/`、`index.html`、`/assets/*`、`/static/*` 一律 `Cache-Control: no-cache`**，避免升级后浏览器继续使用旧客户端。
- Markdown：自写「先转义、再生成固定标签」渲染器，支持代码块/行内代码/标题/列表/引用/链接（仅 http/https）；不支持原始 HTML、表格、语法高亮；单元测试覆盖 XSS 向量。
- **流式期间按纯文本渲染**（保留空白），`entry.final` / `message_end` 后再渲染 Markdown，避免未闭合代码块闪烁。
- 布局：左侧工作区/会话；右侧头（标题、仓库/分支/commit、模型、远程状态、预算）+ 消息流 + 输入区；配置抽屉（模型/远程/限额三页签）；对话框模态。
- 头部数据来源：`bootstrap` 与 `session.state` 提供模型、远程状态（active/target/queriesUsed/maxQueries）、预算剩余；仓库信息由服务端 `readRepositoryVersion` 扩展返回 `branch`（非 Git 为 undefined）。
- 每轮左右成对：Agent 左、用户右；窄屏堆叠。思考块 `<details open>` 默认展开，顶部「全部折叠/展开」，偏好存 `localStorage`。工具调用为可折叠紧凑行；用户长消息 > 20 行自动折叠。
- 忙碌时发送按钮替换为「停止生成」；`global_busy` / `session_busy` / `capacity_busy` 在输入区就地提示。
- 无 CDN、无外网字体；离线可用。

### D11 API

| Method | Path | 说明 |
| --- | --- | --- |
| GET | `/` | SPA（token 校验后） |
| GET | `/assets/app.css`、`/static/*` | 静态资源（白名单，no-cache） |
| GET | `/api/bootstrap` | 版本、脱敏配置视图、模型候选、工作区列表、会话状态（含 `starting`）、待响应对话框 |
| GET | `/api/fs/list?path=` | 目录浏览（仅目录名；省略 path 以 home 为根） |
| POST | `/api/workspaces` | `{ path }` 注册工作区（服务端重新 realpath、解析 Git 根并做边界校验） |
| DELETE | `/api/workspaces/:id` | 仅移出注册表；有活跃会话时 409 `workspace_active` |
| GET | `/api/workspaces/:id/sessions` | 会话 meta 列表 |
| POST | `/api/workspaces/:id/sessions` | 新建会话 `{ model }`（多候选必填） |
| POST | `/api/sessions/:id/open` | 激活/继续（幂等；必要时播种、`refreshContext()` 并创建 Composition）；409 `capacity_busy` |
| POST | `/api/sessions/:id/message` | `{ text }`；202 `{disposition:'started'}` / 200 `{disposition:'handled'}` / 409 `session_busy`・`global_busy`・`capacity_busy` / 400 `unsupported_command` / 500 `send_failed` |
| POST | `/api/sessions/:id/abort` | 结算对话框并中止该会话当前轮次 |
| POST | `/api/sessions/:id/close` | 卸载 Composition，保留记录 |
| PATCH | `/api/sessions/:id` | 重命名 |
| DELETE | `/api/sessions/:id` | 删除记录 |
| GET | `/api/sessions/:id/transcript` | 只读转录 `{ entries, responseTruncated, damagedLines, truncatedTail, lastSeq }` |
| PUT | `/api/config/env` | 局部更新环境键（白名单） |
| PUT | `/api/config/provider` | provider upsert（含可选 `credentialMode`）+ 可选凭证写入 |
| GET | `/api/events` | 全局 SSE |
| POST | `/api/ui-response` | `{ dialogId, confirmed?/value?/cancelled? }`；404 `dialog_not_found` / 409 `dialog_resolved` |

错误统一 `{ error: { code, message } }`；`code` 用于前端分支，`message` 为固定中文可读文本（不含用户输入或上游原文）。

### D12 生命周期与恢复

| 场景 | 会话记录 | 进行中轮次 | 待确认对话框 | 恢复方式 |
| --- | --- | --- | --- | --- |
| L1 关标签页/刷新/断网 | 保留 | 继续执行，转录照常写 | 保留 | 重连 SSE + 转录水位对齐 |
| L2 闲置 30 分钟卸载会话 | 保留 | 无（仅空闲才卸载） | 无 | 打开时播种 |
| L3 进程退出/崩溃 | 保留 | 终止，标记 `interrupted` | 按拒绝结算 | 打开时播种（先修复尾部） |
| L4 daemon 空闲 30 分钟退出 | 保留 | 无（有轮次不退出） | 无（有对话框不退出） | 下次 `start/open` 重新启动 |

- 前台 `finch web` 关闭终端 = SIGHUP = L3；daemon 模式可存活。
- 启动时扫描 `status === 'running'` 的会话，改写为 `interrupted` 并记录 `lastError: '进程退出'`；`runtime.json` / `server.lock` 中 PID 不存在或命令行不符则清理。
- L3 无法避免轮次被杀，但保证不丢过程：优雅退出先中止、flush、写状态。
- 播种时如遇尾部悬空 `user` 条目，按 D4 丢弃并标注。

### D13 Host 不变量（实现必须遵守）

| 编号 | 不变量 | 原因 |
| --- | --- | --- |
| H1 | `running` / `idle` 状态与轮次结束只由公开事件 `agent_start` / `agent_settled` 驱动；`starting` 窗口由受理与超时/拒绝驱动，并占用全局名额 | `prompt()` 的 resolve 在整轮之后；扩展 kickoff 另起 run；HTTP disposition 不是轮次事实 |
| H2 | 每会话串行只覆盖状态迁移与受理（到 `preflightResult`），`abort` / `close` / `delete` 不排队 | 否则「停止生成」永远等不到轮次结束 |
| H3 | 条目生命周期固定为 `entry.append(streaming)` → `entry.patch(累计)` → `entry.final(seq)` | 客户端按 blockId 整块替换，不与 seq 去重冲突 |
| H4 | 用户条目在 `preflightResult('started')` 回调内同步分配 seq 并推送，先于该轮任何 assistant 事件 | `prompt()` 直到整轮结束才返回，异步写盘会打乱顺序 |
| H5 | `abort` / `close` / `delete` / 卸载 / 服务退出前必须按拒绝结算该会话 pending 对话框 | 扩展阻塞在 `ctx.ui.confirm` 时 `agent.abort()` 不会解开它 |
| H6 | 卸载顺序：结算对话框 → abort → 等待 idle（≤10s）→ flush → `runtime.dispose()` → `composition.dispose()` | `composition.dispose()` 不释放 Pi runtime |
| H7 | 播种后必须调用 `session.refreshContext()` | `appendMessage` 不更新 `agent.state.messages` |
| H8 | `prompt()` 拒绝必须释放全局轮次与会话 `starting` 标记 | `_prepareRun` 抛错不会发出 `agent_settled` |

## 6. 文件改动清单

### 新增

```
src/cli/web-command.ts              finch web / start / stop / status / open
src/web/server.ts                   HTTP 路由、静态资源、SSE、启动/关闭
src/web/auth.ts                     token/Cookie/Origin/Host/CSRF/失败限速
src/web/http-utils.ts               JSON 解析、体积上限、响应封装
src/web/routes.ts                   workspace/session/config 路由
src/web/sse.ts                      单流多会话、心跳、背压
src/web/workspace-store.ts          工作区注册表与路径校验
src/web/session-store.ts            meta/transcript 读写、标题规则、限额、尾行修复
src/web/runtime-manager.ts          多会话 Composition、epoch、并发上限、LRU
src/web/fs-browse.ts                目录浏览
src/web/shared/protocol.ts          前后端共享事件与类型
src/web/shared/markdown.ts          安全 Markdown 渲染
src/web/client/main.ts              客户端入口、SSE、状态、seq 水位
src/web/client/sidebar.ts           工作区/会话导航
src/web/client/render.ts            对话、思考块、工具行、Markdown
src/web/client/dialogs.ts           对话框队列与路由
src/web/client/settings.ts          配置抽屉
src/web/client/api.ts               fetch 封装（含 X-Finch-Request）
src/app/web-host.ts                 会话运行时：send/abort/subscribe/seed/close、条目生命周期
src/app/web-ui.ts                   ExtensionUIContext 浏览器适配器
src/app/history-seed.ts             转录 → 单条 finch-history 消息（EV 改写、占位符预留、字节上限）
src/config/config-service.ts        Web 配置写入实现（复用 models-update/atomic-write/dotenv）
src/config/env-update.ts            .env 按行更新（净新增）
src/agent/audit-summary.ts          工具摘要（从 extension.ts 抽出并导出）
src/core/service-id.ts              serviceId → 目录名（从 cli/main.ts 抽出）
assets/web/index.html
assets/web/app.css
tsconfig.web.json
docs/mockups/web-ui.html            已存在的 UI 原型（评审用，不打包）
tests/unit/web-auth.test.ts
tests/unit/web-config-service.test.ts
tests/unit/web-session-store.test.ts
tests/unit/web-runtime-manager.test.ts
tests/unit/web-ui-adapter.test.ts
tests/unit/web-markdown.test.ts
tests/unit/web-sse-order.test.ts
tests/unit/workspace-store.test.ts
tests/unit/history-seed.test.ts
tests/integration/web-server.test.ts
tests/integration/assembly-web.test.ts
```

### 修改

| 文件 | 变更 |
| --- | --- |
| `src/cli/main.ts` | `run()` 增加 `web` 分支；`HELP_TEXT` 增加 `finch web`；`slugifyService` 改为 import `src/core/service-id.ts` |
| `src/config/load.ts` | `loadConfig(paths, { model?, cwd? })`；`deriveScope(cwd)` 传入 |
| `src/config/model-selection.ts` | 新增 `getModelContextWindow(paths, provider, modelId)` 供播种预算使用 |
| `src/app/composition.ts` | `ComposeOptions` 增加 `sessionStateDir?`、`sessionInitialSeq?`（events.jsonl 续接）、`updateCheck?`、`attachmentBaseDir?`、`redactorReservations?`；**不新增 `model`/`cwd`**（分别由 `loadConfig` 与 `config.repoRoot` 提供）；`updateCheck` 由硬编码改为可选项；暴露 `remoteState()` 供头部展示；`readRepositoryVersion` 增加 `branch`；`dispose()` 不接管 runtime |
| `src/security/redactor.ts` | 增加 `reserve(label, count)` 供播种预留编号 |
| `src/storage/recorder.ts` | 构造函数增加 `initialSeq`（events.jsonl 续接） |
| `src/cli/input.ts` | `parseUserInput(text, home, baseDir?)`：相对路径以 `baseDir` 解析，`~` 与绝对路径不变 |
| `src/agent/extension.ts` | 依赖增加 `attachmentBaseDir`；`parseUserInput` 传入；工具摘要函数移入 `audit-summary.ts` 并 import |
| `src/agent/remote-plan-tool.ts` | 无功能变更（确认语义保持不变） |
| `src/config/models-update.ts` | `ProviderDraft` 增加可选 `credentialMode`，`upsertProvider` 按模式保留/替换 `apiKey`；`keep` 不要求 `credentialVar` |
| `templates/env.example` | 首行注释同步为「由用户或 `finch web` 配置页维护」 |
| `tsconfig.json` | `exclude` 增加 `src/web/client/**` |
| `package.json` | `build` 增加 `tsc -p tsconfig.web.json`；`typecheck` 同步；`files` 增加 `dist/web/` |
| `README.md` | 新增 `finch web` 用法、回环/token、工作区、历史位置与限制 |
| `docs/TECH_SPEC.md`、`docs/PRD.md` | 澄清「不做 Web 平台」仍成立：新增本地单用户 UI，不是多用户/集中式平台 |
| `docs/decisions.md` | 新增 ADR：本地 Web 入口与 daemon、多工作区边界、会话继续的恢复矩阵、Web 配置写入入口、Web 状态隔离、查看/激活分离与 seq 水位、轮次事实源与条目生命周期 |
| `AGENTS.md` | 命令列表补 `finch web` |
| `tests/unit/input.test.ts` | 增加 `baseDir` 用例：相对路径以工作区根解析、`~` 与绝对路径不变 |
| `tests/unit/storage-session.test.ts` | 增加 `SessionRecorder` 初始 seq 用例：续写会话 seq 单调 |
| `tests/unit/config.test.ts` | 增加凭证三态用例：`keep` 保留字面量、`reference` 生成默认变量、`literal` 不写 `.env` |
| `tests/unit/architecture.test.ts` | 增加 Web 分层断言：`src/web` 无 SDK、`client` 无 `node:`、`config`/`agent`/`core` 不 import `src/web` |

`src/core/evidence.ts` **无需改动**：`EV-HIST-nnn` 不匹配现有 `/EV-\d{3,}/`。`src/cli/wizard.ts` **无功能变更**：CLI 向导 V1 保持只写 `models.json`。

## 7. 测试与验收

- **M0 播种验证（先做）**：`compose()` 后 `appendCustomMessageEntry('finch-history', text, false)` → 调用 `session.refreshContext()` → 断言 `session.state.messages` 包含该条 custom message 且 `buildSessionContext()` 一致；再断言未调用 `refreshContext` 时 `state.messages` 不含种子（确保测试能抓住漏接线）。
- 单元：
  - 鉴权：无 token 401；错误 token 401 并限速；Cookie 401 **不**计入限速；错误 Origin/Host 403；缺失 `X-Finch-Request` 403；缺失 Origin 的 curl 路径可用；token 302 与 Cookie 属性；`Origin === http://${Host}` 在 `localhost` 与 `127.0.0.1` 下均通过。
  - 配置：注释/未知键/`export`/引号/CRLF 保留；重复键拒绝保存；并发 409；密钥不回显；多 provider 凭证变量互不覆盖；**字面量 apiKey 在 `credentialMode: 'keep'` 下逐字保留**；`reference` 生成默认变量名；`literal` 不写 `.env`；引号策略与拒绝含 `"`/换行的值；省略 `credentialMode` 按 `reference`。
  - 会话存储：标题规则（去附件、脱敏、40 字符、命令不参与、extension kickoff 不参与）；截断标记；坏行/尾行统计；路径穿越与 `..` 拒绝；**转录与 events 各自从自己的文件续接 seq**；半行尾部先补换行再 append 不粘连；`lastSeq` 正确。
  - 运行时管理：epoch 丢弃迟到事件；LRU 只卸载 idle、无可卸载时 `capacity_busy`；全局轮次含 `starting`；单会话串行；**`send` 不阻塞 `abort`**；`abort`/`close` 先结算对话框；卸载顺序（fake runtime 断言 `abort → waitForIdle → runtime.dispose → composition.dispose` 调用次序）；abort 超时仍继续关闭；**`prompt()` 拒绝释放轮次并返回 `send_failed`**。
  - 轮次事实源：`/remote` 返回 `handled` 后会话为 `starting`，第二条消息 409；`agent_start` 才计入全局；`agent_settled` 回到 idle。
  - UI 适配器：confirm/select/input/editor 正常 resolve；editor 自带默认超时；超时/卸载/关服按拒绝；confirm 默认取消；断线保留 pending；对话框排队；重复/过期 dialogId 的错误码。
  - Markdown：代码块/列表/链接与 XSS 向量（原始 HTML、`javascript:`、属性注入、围栏逃逸）。
  - SSE 顺序：用户条目先于 assistant patch；`entry.append`/`patch`/`final` 按 blockId 整块替换；写盘失败时事件仍到达且带 notice；水位去重无重复条目。
  - 播种：`EV-xxx` 改写为 `EV-HIST-xxx` 且不触发 `findUnknownIds`；占位符编号预留；200 条/128 KiB/上下文预算截断；尾部悬空 user 丢弃并标注；单条 custom message 含框架说明与截断/中断标注；`refreshContext` 缺失时用例失败。
  - `@` 附件基准：相对路径以工作区根解析；`~` 与绝对路径不变；daemon 从其自身 cwd 启动时 `@logs/a.log` 仍落到工作区根。
  - 工作区：`$HOME` 为 Git 仓库时，添加 `$HOME/work` 被拒（最终 repoRoot 边界）；`$HOME` 本身被拒；重复 realpath 聚焦；移除有活跃会话 409。
  - 内置命令：`/model`、`/new` 等返回 400 `unsupported_command`；`/remote` 正常受理。
- 集成：
  - `createWebServer` 注入假 host 与假时钟，用 `fetch` 跑完整 HTTP：bootstrap、工作区注册（含 `$HOME` 被拒）、会话创建/发送(202/409)、配置保存、转录读取、静态资源白名单与 no-cache、错误码；30 分钟闲置、10 分钟对话框、10 秒 abort 用假时钟推进。
  - `assembly-web`：真实 `compose()` + 真实扩展 + WebUiBridge；断言 `session_start` 触发、`hasUI`、`/audit` 通过 `notify` 到达适配器、无扩展诊断错误、`sessionFile === undefined`；全程不调用模型。
  - SSE 对齐：模拟连接期间写转录，客户端按 seq 水位去重后无重复条目。
  - CLI 隔离：Web 会话不出现在 `listSessions(stateDir)`。
  - daemon：假子进程验证 IPC ready 握手、超时退出码；`stop` 拒绝命令行不符（PID 复用）；`--port 0` 回填实际端口；前台传 `--idle-timeout` 返回 2。
  - 架构：`src/web` 无 `@earendil-works/`；`src/web/client` 无 `node:` 导入；`src/config`/`src/agent` 不 import `src/web`；工具白名单仍为 8 个。
- 手工验收：
  - `npm run typecheck && npm test`
  - `npm run pack:check` 确认 `assets/web`、`dist/web`、`templates` 在发布包内。
  - `finch web --no-open --port 0`：curl 验证 401/302/403/SSE；浏览器验证工作区添加（含 `$HOME` 被拒）、只读查看不创建运行时、新建/继续会话、左右布局、思考默认展开、流式与 `entry.final` 渲染、停止生成立即生效、`/remote` 计划确认自动弹窗且默认焦点为取消、多标签页答复冲突、配置保存、daemon `start/status/stop/open` 与 30 分钟空闲退出（可用 `--idle-timeout 1` 验证）。

## 8. 实施顺序

1. **M0 播种验证**：单条 custom message + `refreshContext()` 的可见性，以及未刷新时测试会失败（30 分钟量级）。
2. **M1 骨架**：`finch web`、HTTP server、token/Origin 校验、静态页与资源映射、`/api/bootstrap`、查看/激活分离的路由契约。
3. **M2 工作区与会话存储**：workspace-store（含 Git 根边界）、session-store（含独立 seq、尾行修复）、fs-browse、侧栏、meta/transcript。
4. **M3 运行时与 SSE**：runtime-manager（agent_start/agent_settled 事实源、epoch/上限/LRU/dispose 顺序）、web-host、web-ui、send/abort/close、条目生命周期与顺序保证、全局 SSE 与 seq 水位。
5. **M4 历史继续**：history-seed（EV-HIST、占位符预留、悬空 user、上下文预算、`refreshContext`）、打开即播种、截断提示。
6. **M5 配置**：config-service、env-update、凭证三态、配置抽屉、原子写与回读。
7. **M6 收尾**：daemon（IPC 握手、start/stop/status/open、空闲退出、日志）、文档同步、打包校验、真机手测。

## 9. 已确认决策记录

1. 不参考/不复制 `pi-web` 代码。
2. 前台 `finch web` + `start/stop/status/open` 监督进程；daemon 空闲 30 分钟自动退出；单实例。
3. 多会话并发：活跃 ≤4、全局轮次 ≤2、会话闲置 30 分钟卸载。
4. 历史继续：追加同一会话记录；脱敏播种；不恢复工具结果/证据/授权/预算。
5. 会话标题：首条真实用户消息，去附件 + 脱敏，40 code point。
6. 工作区：服务端选择路径、可非 Git、记住上次模型；移除仅移出注册表；**以解析后的 Git 根**拒绝 Finch 自身目录及其祖先/后代。
7. Web 状态隔离 `stateDir/web/`；CLI 永不读取。
8. `config-service` 是 Web 的唯一写入实现，位于 `src/config/`；CLI 向导 V1 不变；`.env` 写入按 §D8 规则，密钥只写不读。
9. 模型切换 = 新会话（不热切换）。
10. 单条全局 SSE；重连靠 snapshot + 转录 seq 水位；心跳为 data 事件。
11. 远程计划确认自动弹窗；断线保留；Esc ≠ 答复；卸载/关服按拒绝；其他会话红点 + 横幅。
12. 前端零依赖；流式纯文本、结束后渲染 Markdown；默认端口 8317；仅回环。
13. V1 不做：历史分叉/编辑重发、会话导出、单条消息删除、按工作区隔离配置、远程访问、浅色主题（先预留 CSS 变量）、Windows。
14. **查看与激活分离**：只读查看 = 拉转录；`open`/首条消息才创建 Composition；切换查看不影响运行时。
15. **`@相对路径` 以工作区根为基准**；绝对路径与 `~` 行为不变（与 CLI 一致）。
16. **卸载统一顺序**：结算对话框 → abort → 等待 idle（≤10s）→ flush → `runtime.dispose()` → `composition.dispose()`；LRU 只卸载 idle，满则 409 `capacity_busy`。
17. **provider 凭证三态**：`keep` 保留原值（含字面量）、`reference` 写 `$VAR`、`literal` 写显式新值；不再是必填字段，省略按 `reference`；不再无条件改写。
18. **daemon 契约**：内部 `--daemon-child` + IPC `ready` 握手；`stop` 用 `runtime.json` 存储的命令行校验 PID；端口 0 回填；退出码 0/2/3；退出先关闭 SSE；`--idle-timeout` 只属于 `start`。
19. **历史播种完整性**：单条 `finch-history` custom message + `refreshContext()`、`EV-xxx` → `EV-HIST-xxx`、转录与事件 seq 各自续接、悬空 user 丢弃、尾部半行先修复、按 `contextWindow` 限制播种字节。
20. **分层**：`config-service` 在 `src/config`；`tsconfig.web` 只编译 client + shared；shared 两份产物为同源副本。
21. **轮次事实源**：`agent_start` / `agent_settled` 是并发、状态与忙碌语义的唯一依据；`/remote` kickoff 另有 run，`handled` 后进入 `starting`。
22. **串行边界**：每会话互斥只覆盖状态迁移与受理；`abort` / `close` / `delete` 不排队；`abort` 先结算对话框。
23. **条目生命周期**：`entry.append(streaming)` → `entry.patch(累计)` → `entry.final(seq)`；用户条目在受理回调内同步推送，先于同轮 assistant 事件。
24. **`prompt()` 拒绝收尾**：释放全局轮次与 `starting`，返回 500 `send_failed`。
25. **认证限速范围**：只统计 `?token=` 失败；Cookie 401 不计入；客户端连续 3 次失败停止重连。
26. **内置命令拒绝**：`/new` `/model` `/help` `/exit` 等由服务端返回 400 `unsupported_command`。
27. **`message_update` 语义**：其 `message` 是累计快照；服务端按 100ms 发送累计内容，不把它当 delta。
28. **`editor` 超时**：SDK 1.5.0 不接受 `opts`，由适配器施加默认 10 分钟；`confirm` 默认焦点为取消。

## 10. v3 → v4 修订对照

| 审查项 | v3 问题 | v4 修订 | 落点 |
| --- | --- | --- | --- |
| 播种未接线 | 只 `appendMessage`，`agent.state.messages` 不更新；仅断言 `buildSessionContext()` 会误报通过 | 单条 `finch-history` + `refreshContext()`；M0 断言 `state.messages` 并验证漏调用会失败 | D4、D13-H7、§7、§8 |
| 串行锁死 abort | 整段 `await prompt()` 纳入每会话串行，`abort`/`close` 排不到 | 串行只到受理；`abort`/`close`/`delete` 不排队；`abort` 用 10 秒 race | D3、D13-H2、§7 |
| kickoff 绕过并发 | `/remote` 的 `handled` 后另有 run，按 HTTP disposition 记账会失准 | 轮次只认 `agent_start`/`agent_settled`；`handled` 后 `starting` 窗口并计入全局 | D3、D5、D13-H1、§7 |
| abort 卡在对话框 | `agent.abort()` 解不开 `ctx.ui.confirm` | abort/close/delete/卸载/退出一律先结算对话框 | D3、D6、D13-H5 |
| EV 改写仍误报 | `HIST-EV-001` 匹配 `/EV-\d{3,}/` | 改为 `EV-HIST-nnn`；`evidence.ts` 无需改动 | D4、§1.1、§7 |
| seq 撞号 | 转录与 events 共用起点 | 两套独立计数器，各自读自己的文件 | D4、D7、§6、§7 |
| 崩溃尾行粘连 | 半行后直接 append | 激活前补换行并计入 `damagedLines` | D4、D7、D12、§7 |
| 播种字段不足 | 逐条重建 assistant 需伪造 usage/签名 | V1 单条 custom message，思考降级为文本 | D4、§9-19 |
| 条目生命周期缺失 | streaming 与 seq 去重无法对齐 | `append(streaming)`→`patch(累计)`→`final(seq)`；用户条目受理内同步推送 | D5、D13-H3/H4、§7 |
| 顺序与写盘耦合 | 异步写盘可能让回答先于提问 | seq 内存同步分配、SSE 同步推送、磁盘排队；失败留缺口并 notice | D5、D7、§7 |
| 限速反噬旧标签页 | Cookie 401 计入限速，新 token 也被 429 | 只统计 `?token=` 失败；客户端 3 次失败停止重连 | D9、§7 |
| prompt 拒绝无收尾 | `_prepareRun` 抛错不发 `agent_settled` | 捕获 rejection，释放轮次与 `starting`，返回 `send_failed` | D3、D13-H8、D11、§7 |
| 工作区边界漏判 | 只校验用户所选路径，`$HOME` 为仓库时漏掉祖先 | 以解析后的 `repoRoot` 做双向边界校验 | D2、§7 |
| `editor` 超时不存在 | SDK 未提供 `opts`，文档却说透传 | 适配器自施加 10 分钟默认超时；confirm 默认取消 | D6、§9-28 |
| 配置实现自相矛盾 | 声称 CLI 向导共用 `config-service`，清单却不改向导 | 明确 `config-service` 为 Web 写入实现，CLI 向导 V1 不变 | D8、§2、§6、§9-8 |
| 凭据模式必填 | 会打断现有 `ProviderDraft` 调用方 | 改为可选，默认 `reference`；`keep` 不要求 `credentialVar` | D8、§6、§7 |
| `.env` 引号未定义 | 含空格/`#`/引号的值写入行为不明 | 明确裸写/双引号/拒绝三档策略 | D8、§7 |
| `message_update` 误述 | v3 称为 delta | 改为“累计快照，delta 在 `assistantMessageEvent`” | §1.1、D5、§9-27 |
| 转录响应字段歧义 | 与 `meta.truncated` 同名 | 响应改为 `responseTruncated` | §4、D11 |
| 内置命令可绕过 | 仅客户端拦截 | 服务端 400 `unsupported_command` | D6、D9、D11、§7 |
| 错误码不全 | 只列忙碌类 | 补全 400/401/404/405/409/413/500 固定错误码表 | D9、D11 |
| 静态资源缓存 | 未定义，升级后可能用旧客户端 | `/`、`/assets/*`、`/static/*` 一律 no-cache | D10、§7 |
| 会话 ID 冲突 | 全局路由在多工作区复制目录后可能歧义 | 启动扫描并拒绝冲突会话，返回 `session_id_conflict` | D2、D9、D11 |
| 边界细节 | 前台非 TTY 开浏览器、`--idle-timeout` 语义、`..` 校验、Origin 硬编码、定时器不可测 | 逐项明确 | D1、D9、§7 |

## 10.1 v2 → v3 修订对照（保留）

| 审查项 | v2 问题 | v3 修订 | 落点 |
| --- | --- | --- | --- |
| 查看/激活混淆 | “打开 = 播种建 Composition”与“切换查看不影响状态”冲突；snapshot 需“当前查看会话”却无会话标识 | 查看只读转录；`open` 幂等激活；重连用「先订阅、后拉转录、seq 水位去重」；snapshot 改为覆盖所有活跃会话 | §3、D3、D5、D11 |
| `@` 相对路径 | 相对路径按 daemon 启动目录解析，多工作区下授权错文件 | `parseUserInput` 增加 `baseDir`，Web 传工作区 realpath；补测试 | D2、D7、§6、§7 |
| 运行时未释放 | `composition.dispose()` 不调用 `runtime.dispose()` | 卸载/关闭/退出统一顺序显式释放；加调用次序测试 | D3、D12、§6、§7 |
| LRU 误杀 | “超过 4 个按 lastActivity 卸载”未排除运行中/等待对话框 | 仅卸载 idle；无可卸载返回 409 `capacity_busy`；列出活跃会话 | D3、D11 |
| 密钥被改写 | `upsertProvider` 无条件写 `$VAR` | 凭证三态 `keep/reference/literal`，字面量保留 | D8、§6、§7 |
| daemon 矛盾 | `--foreground` 未定义；stdout 握手与日志冲突；stop 校验不匹配实际 cmdline | 内部 `--daemon-child` + IPC ready；日志由子进程直写；stop 比对存储命令行；端口/退出码明确；退出关 SSE | D1、D11、§7 |
| 播放缺陷 | EV 撞号、seq 重头、悬空 user、上下文溢出 | EV 改写、seq 续接、丢弃悬空 user、`min(128KiB, contextWindow×0.75)` | D4、D7、§7 |
| 构建不可实现 | `tsconfig.web` 输出路径与主配置冲突；静态资源布局缺失 | 只编译 client+shared；两份 shared 副本；`/`、`/assets/app.css`、`/static/*` 白名单 | D10、§6 |
| 分层反向 | Web 配置写入实现被 CLI 依赖 | 移至 `src/config/config-service.ts` | §2、D8、§6 |
| 接口缺失 | 头部无远程状态/分支；摘要函数未导出；scope 逻辑私有 | `Composition.remoteState()`、`readRepositoryVersion` 加 branch、抽出 `audit-summary.ts` 与 `core/service-id.ts` | D8、D10、§6 |
| 安全细节 | 错误/日志脱敏、注册表权限、ui-response 幂等、notify 溢出、SSE 关闭未定义 | 固定错误文案、文件 0600、dialogId 404/409、通知合并、退出先关 SSE | D1、D5、D6、D9 |
| 一致性 | token “一次性”；“浏览器不传绝对路径”；`waiting` 落盘；转录 user 语义；`currentModel` getter 与“切模型=新会话”冲突 | token 改为“每次启动轮换”；路径改为“服务端不信任并重新校验”；`waiting` 仅运行时；user 存解析后指令；不改 getter，展示用 `session.model` | §0、D1、D2、D4、D7、D10 |

## 11. 待放行

本文档不含实现。M1 及之后阶段需用户显式放行后才开始编码；M0 可先行。每阶段结束附 `npm run typecheck`、`npm test` 输出与手测证据。
