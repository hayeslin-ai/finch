# Finch Web 设计方案（`finch web`）

- 状态：V6，已按用户放行完成 M0 离线门禁与 M1–M6 实现（2026-12-18）；实现证据见 `tasks/todo.md` Review
- 日期：2026-11-26
- 版本：V6（根据 V5 审查的十项问题修订；对照见 §10，历史修订仅供追溯）
- 范围：本地单用户 Web 入口与本地 daemon；排除多用户、远程暴露、集中账号和集中式会话服务
- 参考约束：Node.js ≥22.19.0、Pi SDK 1.5.0 公开接口、原生 TypeScript + DOM，零新增 npm 依赖

## 0. 结论

在 `compose()` 之上新增第二个 UI 适配层：**Node 内置 http + 单条全局 SSE + 原生 TS 前端**。诊断工具、远程计划确认、脱敏、预算、审计和知识能力继续共用；Web 状态隔离于 `stateDir/web/`，CLI 的 `-c` / `--sessions` 不读取 Web 记录。

V6 冻结以下增量契约，并以正文、API 和验收共同约束实施：

1. **流式出口先证明安全再发送**：累计全文重脱敏不足以保护先前已发出的前缀；使用有界候选缓冲，不能增量证明安全的规则退化为结束后展示。
2. **配置读写是同一事务边界**：Web、CLI 向导、doctor、loadConfig、compose 共用跨进程协调器；runtime 只消费同一版本的不可变 ConfigSnapshot，不重新读取两份实时文件。
3. **凭证缺省值保留已有配置**：更新已有 provider 且没有凭证变更时为 keep；新建才默认 reference；literal 仅接受显式新值。
4. **查询配额落实到执行点**：会话累计查询数在每次远程尝试前持久预留，RemoteAccess 更换 grant 不重置累计配额。
5. **副作用之前持久登记请求**：Idempotency-Key、bodyHash、requestId、turnId 和脱敏输入在 SDK 启动前有可恢复记录；在途请求合并，崩溃后不自动重放。
6. **堡垒机配置来源不反转**：JUMP_HOST / JUMP_PORT 继续由用户填写 `~/.config/finch/.env`，Web 与受信 CLI 向导均可校验后修改，不打入公开制品。
7. **历史恢复有可执行入口**：仅在旧模型已失效且 runtime 未激活时，允许 `open {model}` 显式重新绑定；其余切换仍新建会话。
8. **旧知识可确认归属并回滚**：工作区逻辑 scope 使用 realpath hash，旧 basename scope 通过一对一兼容映射继续访问，不自动搬移或合并。
9. **预算由执行状态决定**：仅执行中的 turn 且没有 pending dialog 时计时；对话框关闭不会把原本空闲的预算启动。
10. **关闭连接遵守 drain 截止时间**：单独关闭 SSE，先等待普通 HTTP 请求和持久写入；只有截止时间到达后才强制关闭剩余连接。

Pi SDK 只在受控 worker 中创建。主进程掌握路径、授权、原始业务内容的脱敏、预算、持久化和配置写入；worker 只接收已校验的当前模型、显式模型凭证、脱敏上下文和版本化控制帧。环境白名单、拒绝 `!command`、拒绝未声明环境回退和失败不回退主进程的约束继续生效。本文只定义设计，不表示 Web 实现、M0 或浏览器验收已完成。

## 1. 调研结论（带出处）

### 1.1 现有代码

| 结论                                                                                                                                     | 出处                                                                                                 |
| ---------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| CLI 命令分派在 `run()`，未知命令明确失败；帮助文本需同步新增 `web`                                                                       | `src/cli/main.ts:61-201`、`:32-50`                                                                   |
| 现有交互入口强依赖 TTY 与完整本地配置；Web 必须绕过这两个前置条件                                                                        | `src/cli/main.ts:286-299`                                                                            |
| 组装根 `compose()` 负责模型、仓库、脱敏、预算、扩展、工具白名单与 `dispose()`；Web 通过受控 worker runtime factory 复用能力                                               | `src/app/composition.ts:174-388`                                                                   |
| **`composition.dispose()` 不释放 Pi runtime**，只释放远程、预算、记录器、脱敏与附件；SDK 提供 `runtime.dispose()`                        | `src/app/composition.ts:374-386`；SDK `dist/core/agent-session-runtime.d.ts:104`                     |
| 会话记录根固定为 `stateDir`，会污染 CLI 历史；Web 必须改根并可注入初始 seq                                                               | `src/app/composition.ts:205`；`src/storage/session.ts:56-58,159-172`；`src/storage/recorder.ts:14`   |
| Pi 会话固定 `SessionManager.inMemory`，但支持 `inMemory(cwd, opts, entries?)` 与 `appendMessage()`                                       | `src/app/composition.ts:359-363`；SDK `dist/core/session-manager.d.ts:270,393`                       |
| `loadConfig()` 内部固定 `deriveScope(process.cwd())`，需加 `cwd` 参数支持工作区                                                          | `src/config/load.ts:187-222`；`deriveScope` 已接受参数 `:112-130`                                    |
| `openRepository()` 接受任意目录、拒绝符号链接、不要求 Git                                                                                | `src/repository/read.ts:84-97`                                                                       |
| 源码扫描的跳过列表不含 `.local`/`.config`，只按目录名与文件名过滤；工作区必须拒绝 Finch 自身目录                                         | `src/repository/read.ts:17-42`                                                                       |
| 所有交互（计划确认、知识库、通知）走 `ctx.ui.*`；远程门禁依赖 `ctx.ui.confirm` + `ctx.hasUI`                                             | `src/agent/extension.ts:315-679`；`src/agent/remote-plan-tool.ts:184-220`                            |
| `ExtensionUIContext` 有约 30 个成员（含 `readonly theme`），RPC 模式有完整适配器可参照                                                   | SDK `dist/core/extensions/types.d.ts:83-215`；`dist/modes/rpc/rpc-mode.js:83-230`                    |
| `bindExtensions({ uiContext, mode: 'rpc' })` 可行；`hasUI` 只要绑定非 no-op UI 即为 true                                                 | SDK `dist/core/agent-session.d.ts:168-175,779`；`dist/core/extensions/runner.js:404-406`             |
| `message_end` 扩展钩子先于公开订阅者执行，且可原地替换消息                                                                               | SDK `dist/core/agent-session.js:768-770,948-965`                                                     |
| `message_update` 携带累计消息，delta 在 `assistantMessageEvent`                                                                          | SDK `dist/core/agent-session.js:941-948`；`docs/json.md:67-93`                                       |
| `prompt()` 在流式期间不带 `streamingBehavior` 会抛错；`preflightResult` 是“已受理”的权威信号                                             | SDK `dist/core/agent-session.d.ts:176-190`；`dist/modes/rpc/rpc-mode.js:298-320`                     |
| **`prompt()` 直到整轮结束才 resolve；`abort()` 内部 `await waitForIdle()`**                                                              | SDK `dist/core/agent-session.js:1441-1493`、`:1989-2000`                                             |
| **`appendMessage()` 不刷新 Agent 上下文**；`createAgentSession` 只读取初始 `existingSession.messages`；公开刷新入口是 `refreshContext()` | SDK `dist/core/sdk.js:258`；`dist/core/agent-session.js:583-590`；`dist/core/agent-session.d.ts:395` |
| **扩展 `sendUserMessage()` 以 `source: 'extension'` 另起一个 run**；外层 `/remote` 的 preflight 只返回 `handled`                         | `src/agent/extension.ts:645`；SDK `dist/core/agent-session.js:1928-1952`                             |
| `InputSource` 只有 `interactive \| rpc \| extension`；Web 使用 `rpc` prepared-input 分支，扩展只在 CLI interactive 分支解析 `@`                        | SDK `dist/core/extensions/types.d.ts:927`                                                          |
| 脱敏占位符形如 `<SECRET_1>`，同值稳定；编号只在实例内递增                                                                                | `src/security/redactor.ts:41-94`                                                                     |
| **证据编号从 `EV-001` 顺序递增，重启即从零开始**；历史中的旧编号会与新编号撞车                                                           | `src/core/evidence.ts:52-64`                                                                         |
| **伪造编号检查用 `/EV-\d{3,}/`**，`HIST-EV-001` 仍会被匹配，`EV-HIST-001` 不会                                                           | `src/core/evidence.ts:93-96`                                                                         |
| **`parseUserInput` 只展开 `~`，相对路径原样返回；附件登记直接 `path.resolve`**，因此 Web 下会落到 daemon 启动目录                        | `src/cli/input.ts:28-37,59-87`；`src/logs/attachments.ts:42-53`                                      |
| **`upsertProvider` 无条件把 `apiKey` 写成 `$credentialVar`**，会覆盖用户原有字面量密钥                                                   | `src/config/models-update.ts:51-94`（关键行 `:81-88`）                                               |
| 原子写 + 指纹并发检测可复用                                                                                                              | `src/config/atomic-write.ts:32-80`                                                                   |
| `validateProviderDraft` 保留未知字段；`serializeModels` 稳定输出                                                                         | `src/config/models-update.ts:97-128`                                                                 |
| `.env` 解析只做字面量，重复键记为错误；当前源码树无 `env-update.ts`                                                                      | `src/config/dotenv.ts:32-77`；`src/config/` 目录清单                                                 |
| 当前约束：CLI V1 `.env` 仍由受信向导/人工维护；Web 作为 V6 明确的第二个受信入口必须经过 `config-service`                                                               | `src/cli/wizard.ts:1-12`；`docs/WEB_DESIGN.md` D8                                                   |
| 会话存储只保存脱敏领域事件、损坏行计数、尾行截断标记                                                                                     | `src/storage/session.ts:17-130`；`src/storage/recorder.ts:13-35`                                     |
| `SessionRecorder.seq` 从 0 起步，无法续接既有 `events.jsonl`                                                                             | `src/storage/recorder.ts:14-29`                                                                      |
| 模型选择：唯一候选自动采用，多候选必须显式指定，不存在不回退；候选不含 `contextWindow`                                                   | `src/config/model-selection.ts:25-44,67-108`                                                         |
| 仓库版本只返回 commit/dirty，缺分支                                                                                                      | `src/app/composition.ts:142-157`                                                                     |
| `auditParamsOf` 未导出；`slugifyService` 是 CLI 私有函数，Web 与 CLI 的知识库 scope 需共用                                               | `src/agent/extension.ts:112-149`；`src/cli/main.ts:264-270`                                          |
| 主 `tsconfig` 为 `rootDir: "."` / `outDir: "dist"`，客户端不能按“同一输出路径”编译                                                       | `tsconfig.json:7-8,22`                                                                               |
| `compose()` 关闭自动压缩，播种内容不会被压缩回收                                                                                         | `src/app/composition.ts:219-224`                                                                     |
| 架构测试规定 Pi SDK 只允许出现在 `src/agent` 与 `src/app`                                                                                | `tests/unit/architecture.test.ts:92-112`                                                             |
| 组装测试断言会话留在内存、工具白名单恰好 8 个                                                                                            | `tests/integration/assembly.test.ts:98-126`                                                          |
| PRD/TECH_SPEC 允许本地单用户 Web UI 与 daemon，但排除多用户、远程暴露、集中账号和集中会话服务                                                                          | `docs/PRD.md:35,78-86`；`docs/TECH_SPEC.md:15,4.3`                                                  |

### 1.2 SDK 消息与对话框语义

| 结论                                                                                                             | 出处                                                                                     |
| ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Assistant 消息必填 `api/provider/model/usage/stopReason/timestamp`；thinking 可带 `thinkingSignature`            | `pi-ai/dist/types.d.ts:375-406`、`:257-265`                                              |
| `preflightResult` 取值为 `started \| queued \| handled`；斜杠命令走 `handled`                                    | SDK `dist/core/agent-session.d.ts:176-190`；`dist/core/agent-session.js:1655-1664`       |
| `agent_start` / `agent_settled` 是公开事件；`agent_settled` 在整轮 finally 中发出                                | SDK `dist/core/agent-session.d.ts:44-57`；`dist/core/agent-session.js:1483-1490,696-719` |
| 对话框支持 `opts.timeout` 与 `opts.signal`，到期按默认值结算（confirm=false，其余 undefined）                    | SDK `dist/core/extensions/types.d.ts:39-45`；`dist/modes/rpc/rpc-mode.js:47-79`          |
| **`editor(title, prefill?)` 不接受 `opts`**；超时只能由宿主实现                                                  | SDK `dist/core/extensions/types.d.ts:39-45`；`dist/modes/rpc/rpc-mode.js:174-190`        |
| `appendCustomMessageEntry(..., display: false)` 参与 LLM 上下文但不展示                                          | SDK `dist/core/session-manager.d.ts:286-295`                                             |
| 自定义 message 经 `buildSessionProjection()` 生成上下文，必须 `refreshContext()` 才会写入 `agent.state.messages` | SDK `dist/core/agent-session.js:583-590`                                                 |

V6 增量核对：`RemoteAccess.begin()` 会重置授权内计数（`src/remote/access.ts:80-85`），查询实际在 `run()` 检查并递增（`:194-205`）；`BudgetController.resume()` 会从 paused 开始计时（`src/core/budget.ts:70-76`）；CLI 知识上下文仍使用 basename 派生 scope（`src/cli/main.ts:264-270,305`）；JUMP_HOST/JUMP_PORT 是现有必填用户配置（`src/config/load.ts:58-74`、`tasks/todo.md:581`）。SDK 的 `ModelRuntime.create({modelsPath:null})` 与 `registerProvider()` 为公开接口（`node_modules/@earendil-works/pi-coding-agent/dist/core/model-runtime.d.ts:4-20,60,126`），用于接收已校验快照，M0 必须验证实际可用性。

## 2. 总体架构

~~~text
Browser（单页应用，原生 TS + DOM）
   │ 同源 HTTP JSON + 一条 fetch SSE；127.0.0.1 + 显式 Authorization
   ▼
finch web（前台或 daemon-child；主进程）
   ├─ src/web/{server,auth,http-utils,routes,sse}.ts
   ├─ src/web/{workspace-store,session-store,request-store,runtime-manager,fs-browse}.ts
   ├─ src/web/shared/{protocol,markdown}.ts + client/*
   ├─ src/app/{web-host,web-ui,history-seed}.ts
   ├─ src/config/{config-service,transaction,env-update}.ts
   ├─ src/security/{redactor,stream-guard}.ts
   ├─ src/core/{budget,query-quota,service-id}.ts
   ├─ src/knowledge/scope-map.ts
   └─ compose() → 受控 worker → 同一扩展、工具代理、UI 代理
          src/agent/{worker,protocol,audit-summary}.ts
~~~

- `src/web` 不导入 `@earendil-works/`；`src/web/client` 不导入 `node:`，只依赖 client/shared。
- `src/config`、`src/agent`、`src/core` 不导入 `src/web`；核心只依赖端口和纯领域代码，持久配额通过注入端口实现。
- worker 不持有源文件、登录凭证或远程连接；工具执行与审批在宿主，经版本化、限长、脱敏控制帧回传。SDK 环境隔离不被表述为文件系统安全沙箱。
- ConfigSnapshot 在受信主进程中包含敏感值，禁止序列化到 Web 响应、会话或日志；传给 worker 的投影仅包含所选模型需要的字段，拒绝登录凭证命名空间。

## 3. 对象模型

~~~text
Workspace（注册表、逻辑 knowledgeScopeId）
   └── Session（meta、transcript、turn/quota journal）
          └── Active Runtime（受控 worker + Composition，最多 4 个）
Request（全局持久幂等账本，关联资源/turn，可跨 daemon 重启查询）
ConfigSnapshot（同一事务版本；不随当前文件热变更）
~~~

- 左侧栏是工作区分组及会话列表；右侧是当前查看会话。只读查看 `GET transcript` 不激活 runtime。
- 激活 `POST open` 或首条消息才创建 runtime；恢复继续同一 sessionId、同一转录。不同会话可并发，同会话每次只有一个 turn 或 handled command。
- SDK 执行状态、HTTP 受理状态和持久写入状态分别保存，不能用某一请求 resolve 推导模型已结束或记录已落盘。

## 4. 数据布局

~~~text
~/.config/finch/                     目录 0700
  .env / models.json                用户配置，0600
  config.lock                       共同读写锁，0600；不含凭证
  web-config.journal                事务阶段、txId、old/new 指纹、暂存文件名，0600
  .web-config-<txId>/                0700；受控 old/new 暂存文件，0600，成功后清理
~/.local/state/finch/
  sessions/                         CLI 会话；不读 web/
  web/
    server.lock / runtime.json / workspaces.json
    daemon.log                      0600，5 MiB + 一份轮转
    requests/<requestId>.json        0600，持久幂等状态与安全响应
    requests/clock.json              0600，跨重启时钟高水位；清理请求时保留
    workspaces/<wsId>/sessions/<sessionId>/
      meta.json                     0600，原子 checkpoint
      transcript.jsonl              0600，脱敏显示记录
      turns.jsonl                   0600，turn.prepare / accepted / settled / query.reserve
      events.jsonl                  0600，既有 SessionRecorder 调试事件
~/.local/share/finch/
  knowledge-scopes.json              0600，一对一旧 scope 兼容映射
  knowledge/<scopeId>/<entryId>/     既有知识及修订；不自动移动
~~~

- `wsId = sha256(realpath).slice(0,16)`；注册和启动校验 realpath 一致，hash 碰撞返回 `workspace_id_conflict`。
- meta 包含 `schemaVersion/workspaceId/sessionId/title/titleSource/createdAt/updatedAt/model/modelHistory/status/entryCount/lastSeq/truncated/budget{totalMs,consumedMs,maxQueries,queriesUsed}/lastError`。totalMs、maxQueries 在会话创建时固定，修改全局配置不增加旧会话额度。
- meta.status 为 `idle|running|interrupted|error|persistence_error`；admitting、starting、waiting、command、draining、closing 为运行时状态。不能声称从 meta 读出未持久化的 starting/command；异常恢复以 turns journal 的未结束 turn/request 为准。
- transcript 与 turns journal 各有独立 writer 序号；既有 events seq 也独立。恢复取 `max(meta.lastSeq, 最后有效 transcript seq)`，坏行、半行和未知主版本明确报告；不从文件最后一行盲目续号。
- 应用所有写入路径均校验当前用户属主、非符号链接、文件类型、目录 0700/文件 0600；已有宽权限拒绝，不静默 chmod 用户文件。配置暂存只允许固定目录内宿主生成的 basename，不接受 journal 自带任意路径。
- durable 表示文件写入并 sync；原子替换还需 sync 父目录。磁盘失败不发成功响应，不复用已保留的 seq/requestId。配置密钥只允许存在于正式配置与 D8 的受控事务暂存，不写入 journal、请求账本或会话。

## 5. 关键设计决策

### D1 运行时与 daemon 生命周期

- `finch web [--port 8317] [--no-open]` 前台运行；Ctrl+C/SIGHUP 退出。仅 stdout 为 TTY 且未禁用时打开浏览器，否则打印 URL。
- `finch web start [--port N] [--no-open] [--idle-timeout <分钟>]` 派生自身隐藏模式 `--daemon-child --no-open`，detached + IPC。子进程写状态和日志后发 `ready {port,url}`；父进程打印/打开一次 URL，disconnect/unref 后退出。10 秒未 ready 则结束子进程、退出 3。
- `stop` 核实 PID、启动身份和命令行后 SIGTERM；最长等待 **20 秒**，仍未退出时再次核实后 SIGKILL。该上限覆盖内部 15 秒总关闭期限，不能在有界 drain 结束前提前杀进程。
- `status` 只显示 pid/port/cwd/startedAt/version/status，不输出 token 或完整 URL；`open` 核实存活后打开 token URL，不存在/stale 返回 3，不能替代 start 自动启动。
- `--idle-timeout` 只用于 start；前台传入返回 2。默认 daemon 无活动 30 分钟退出，0 关闭；每 60 秒检查，无 turn、starting、command、pending dialog、SSE 或在途 HTTP 才累计空闲时间。
- 仅绑定 127.0.0.1；端口 0 回填实际端口，占用返回 3；不提供任意 host。Windows 不支持。已有存活实例打印既有入口并退出 0；server.lock 独占创建，stale 清理须核实属主、PID 和启动身份，未完成写入的锁按不可用处理，不抢占活锁。
- 启动生成 32 字节 token，每次轮换，入口为 `http://127.0.0.1:<port>/#token=<token>`。fragment 不进入 HTTP 请求或 Referer；客户端最先读取并移除 fragment，仅存当前 origin 的 sessionStorage/内存，不存 Cookie 或 localStorage。无 token 的页面只提示运行 finch web open；所有 API（含 SSE）要求 Authorization: Bearer。runtime.json 为 0600，日志不记录 token、认证头、fragment 或 query。
- 启动先校验状态根和配置路径，在共同 config 锁下恢复事务，再恢复请求/turn/quota journal；完成后才接受业务请求。配置不完整可进入配置页，状态或 journal 不安全则退出 3。

**优雅关闭：入口记录单调 `deadline=now+15000ms`，启动独立截止回调；每个 await 都使用同一剩余时间，不能只给 HTTP/SDK idle 设限。**

1. 设置 shuttingDown，新业务写请求返回 503 `server_shutting_down`；停止接收连接，普通 HTTP drain 与 SDK abort/idle 并行启动，各自上限为 min(10 秒, deadline 剩余时间)。已持久登记的请求仍由账本结算。
2. 只关闭已登记 SSE：发 server.shutdown 后 end；server.close() 停止接入。到 drain/deadline 前不调用 closeAllConnections()。
3. 拒绝 dialog、取消 handled command、abort turn；所有 dialog/idle 等待也受剩余 deadline 约束，不串行消耗另一个完整 10 秒。
4. flush transcript、turn/quota journal、请求账本及配置事务；每次等待上限 min(3 秒, 剩余时间)，取得配置锁也受该限制。超时停止等待，不能把尚未完成的 sync 视为持久成功；只依据此前已 sync 的 prepare/journal 在下次恢复，尽力记录 flush_pending/interrupted，写失败时不承诺该标记已落盘。
5. finally 释放 runtime → composition/远程资源，单次 dispose/remote close 最长 min(2 秒, 剩余时间)；worker 终止同样有界。已接受 writer 按自己的 turn 完成或报告未确认，不因 epoch 改变被静默丢弃。
6. 独立截止回调在 deadline 到达时停止一切等待、终止未响应 worker/本地桥接子进程、closeAllConnections()，不能被第 4/5 步未返回的 promise 挡住。HTTP drain 先到期时可先关闭剩余 HTTP。清理本实例状态文件按剩余期限尽力执行，过期立即撤销本进程认证、输出固定失败状态并非零退出；残留文件只能被判为 stale，下次启动轮换 token。未持久操作不返回成功，parent stop 的 20 秒仅作最终兜底。

### D2 工作区与旧知识兼容

- workspaces.json 保存 `id/path(realpath)/addedAt/lastModel?/lastOpenedAt`。服务端 resolve→realpath→目录可读；Git 内归一到仓库根后，重新拒绝与 configDir/stateDir/dataDir 互为祖先或后代的最终 repoRoot。非 Git 允许并标明版本未知。
- 首次启动尝试注册启动目录；若目录越界或不可读，仅提示且进入无工作区界面，不阻止配置/目录选择。
- `GET /api/fs/list?path=` 省略 path 默认 home；显式 path 可浏览用户可读目录（含 home 外的挂载卷），不构成源码/附件授权。只返回脱敏显示名、导航所需路径引用、父目录和 truncated，最多 200 项，不显示符号链接，不读文件内容。注册时仍执行最终 repoRoot 边界检查。
- 重复 realpath 聚焦已有工作区；路径失效仍可查看转录，发送返回 workspace_unavailable。移除仅移出注册表，不删磁盘；存在活跃 runtime/command 时 409 workspace_active。
- sessionId 全局唯一；启动/创建/恢复发现跨工作区冲突时拒绝打开冲突会话，不覆盖。
- 新知识逻辑 scope 与默认物理 scope 均为 realpath hash，CLI/Web 通过共同 service-id 与 scope resolver 计算；目录 basename 只用作显示和旧知识候选匹配。

**旧 scope 的兼容映射：**

1. 扫描应用 knowledge 根中的既有 scope 元数据，只列 ID、条目数和已绑定状态；发现 basename 候选时显示“旧知识尚未关联”，不能自动回退检索。
2. 用户在 Web“关联旧知识”或 CLI `/knowledge scope` 选择旧 scope 和当前已验证工作区，预览影响、默认取消，确认后原子写 knowledge-scopes.json。每个 legacyScopeId 只能绑定一个 workspaceHash，hash 冲突或已有其他归属返回 409 knowledge_scope_conflict。
3. 当前工作区只读取自己的 hash scope 和明确绑定的 legacy scope；新条目写 hash scope。旧条目的查看、检索、修订、失效保留原 storageScopeId/entryId/revision 链，写新修订仍需既有人工确认；宿主每次操作验证绑定 revision，模型不得任意传 scope。
4. 关联不移动、复制、删除或重写历史文件。解除只撤销别名，回滚是将上一映射内容以新 revision 重新提交，并保留全部知识修订。更改前要求无运行中 turn、其他 command 或知识读写；允许唯一的 `/knowledge scope` 维护命令与 idle runtime，在独占映射锁内重新检查归属/期望 revision，提交后失效两个入口的 resolver 缓存。每次知识执行都重新验证绑定，不能复用撤销前的读取许可。
5. 同名仓库存在歧义必须显式选择；另一工作区不能静默共享已绑定 legacy scope。验收覆盖关联前后 list/search/invalidate、归属冲突、解除与回滚，不能只验证新 hash 目录。

### D3 会话、轮次和容量

- 活跃 Composition ≤4；全局 SDK turn 预留 ≤2；同会话仅一个 turn/command。容量在任何异步 compose/prompt 前同步预留；满且无 idle 可卸载对象返回 capacity_busy，不能中止运行中会话腾位置。
- runtime 状态为 `idle → admitting → starting → running ↔ waiting → draining → idle`，另有 command/closing/interrupted/error/persistence_error。waiting 是进行中 turn 的 dialog 覆盖态，不表示轮次结束。
- SDK 执行事实只认 agent_start/agent_settled；host 的可发送状态还要求该 turn 的持久收尾完成。agent_settled 后暂停计时、释放全局执行预留，进入 draining；turn.settled 和已接受的 writer 完成后才允许本会话下一轮。
- 每会话互斥只覆盖状态/预留/持久受理，不等待整轮或对话框；abort/close/delete 独立打断，不排在 prompt 后。command 也视为 busy；纯 handled 命令不占 SDK turn 名额，但有 command lock/requestId。
- 每个 turn 有全局唯一 turnId、runtime epoch 和不可变 writer 归属。SDK 事件必须匹配活 runtime；已经接受的旧 turn 持久回调按自己的 turn 结算，不因当前 turn 改变而丢弃。
- starting 从宿主实际允许 SDK kickoff 起计 5 秒；未观察到匹配 agent_start 则拒绝 dialog、abort、终止/卸载旧 runtime，标记 interrupted，禁止迟到 kickoff 复活。不得让启动超时计时覆盖用户在 handled command 中的等待。
- prompt 在 preflight 前拒绝时释放预留，持久标记 turn/request 失败，返回 send_failed；不能等一个永远不会出现的 agent_settled。preflight 只是 SDK 已进入执行的信号，不替代宿主持久受理记录。
- `/remote` 外层命令在调用前预留 turn；注入的 kickoff hook 绑定内部 sendUserMessage，外层 handled 与内部 run 共用 turn，不重复扣容量。校验/预检失败且没有 kickoff 时释放预留并将命令结算为 handled。
- abort 先拒绝所有 dialog、禁止后续新 dialog，再 race(session.abort(),10s)；超时仍终止 worker并进入 interrupted。close/delete/LRU 顺序为 dialog → abort → wait idle → flush → finally runtime.dispose → composition.dispose；写盘失败报告 persistence_error，仍释放 SDK 和远程资源。
- abort/close 是收敛到停止状态的安全控制，不得被磁盘失败或请求账本已满阻断。请求必须携带明确 turnId/commandId 或 runtimeId；即使只能返回 503 与 `stopped:true,persisted:false`，也先停止该目标。重试只作用于原目标，不得停止随后创建的新 turn/runtime；不创建新 runtime 来执行停止。其他持久/删除副作用没有此例外。
- LRU/30 分钟闲置卸载只适用于 idle 且无 writer、request、command、dialog 的会话。卸载保留记录，下次走 D4；delete 只有资源释放和账本结算后才删除目录。
- runtime-manager 保存 composition/runtimeId/epoch/activeTurn/commandId/pendingDialogs/writers/lastActivity/persistenceState；runtimeId 为全局唯一随机值，不跨重启复用。新建、继续和重绑先在会话短锁外取得 ConfigSnapshot，再在会话锁内复核模型/状态并组装；配置锁始终先取得且先释放，不能在持有会话锁时反向等待配置锁。bootstrap/session.state 返回停止控制需要的安全目标 ID。

### D4 历史继续与模型失效恢复

| 恢复 | 不恢复 |
| --- | --- |
| 已脱敏、去附件标记的用户指令，已结束 assistant 权威文本和思考（降为普通文本） | 原始业务文本、工具结果正文/参数、SDK 原始会话树 |
| 工具活动摘要、模型及显式重绑历史、已消耗时间和会话累计查询数 | 证据库、附件授权、远程 grant/连接、占位符映射 |

- 使用单条 `appendCustomMessageEntry('finch-history', text, false)`，不伪造 AssistantMessage 的 usage/API/thinkingSignature。框架说明旧附件、授权、EV 编号已失效，逐条记录用户/助手/工具来源，标明省略条数及未完成 turn。
- compose 后、bindExtensions 前 append，再调用公开 `session.refreshContext()`；M0 必须同时断言 session.state.messages 和实际模型上下文，漏调用的用例必须失败。
- 播种最多 200 条/128 KiB，并受上下文预算约束；原“每 token 3 字节即保证 25%”仅是估算，V6 不采用该保证。无精确计数时以 UTF-8 字节数作为文本 token 的保守上界，种子最多占 contextWindow 的 25%，另为 system/tools/本轮输入/输出预留空间；不足则进一步省略，不能依赖已关闭的自动压缩。
- EV-数字改为 EV-HIST-数字，不匹配既有伪造证据检查；原 EvidenceStore 无需改动。扫描全部可读转录中的内置占位符最大编号，Redactor.reserve 有上限（每 label 100000），超出则拒绝恢复，不建立无界编号。
- turns journal 判定 prepare/accepted 但无 settled 的 turn；未进入 SDK 的用户条目不播种，未完成 turn 中悬空 user 不作为已获答复的对话。历史里的 @ 永不重新授权。
- 激活前修复 transcript/events/turns 的末尾半行并记 damagedLines/truncatedTail；有效尾行取各自高水位，不共用计数器。未知主版本或中段影响 journal 完整性的损坏失败关闭，不能当作空会话继续写。
- 时间预算以 meta.totalMs/consumedMs 恢复；有无法确认结束的已启动 turn 时，保守消耗其全部剩余探查时间，只允许总结。查询次数由 QueryQuota 恢复并在 RemoteAccess 执行点强制，不恢复计时器、授权、连接或附件。

**模型失效的唯一恢复例外：**

- 无模型参数的 open 遇 meta.model 不存在时返回 409 model_unavailable，details 只含候选 ID 和 allowRebind=true；UI 展示显式选择。
- `POST /api/sessions/:id/open {model}` 仅当旧模型已失效、会话无 runtime/turn/command、候选存在且用户确认时合法。先在会话锁外取得 ConfigSnapshot，再进入会话锁重新核对状态与候选；完成新 runtime 的离线创建和播种后，持久更新 meta.model 与 `modelHistory{from,to,at,reason:'unavailable'}`，成功后才暴露 runtime。
- 失败则释放候选 runtime，保留原模型；磁盘异常进入 persistence_error，不宣称重绑成功。重试使用原 Idempotency-Key，不产生第二条 modelHistory。
- 旧模型仍有效时指定不同模型返回 409 model_rebind_forbidden；正常切模型仍新建会话，不能借恢复接口热切换。重绑不重置预算/查询数，也不恢复授权；transcript 每条 assistant 保留当时模型。

### D4.1 会话累计查询配额

- `QueryQuota` 由核心定义计数与上限，持久预留由宿主注入端口；RemoteAccess.run() 在发送每次 LIST/SEARCH/READ 前 await reserveQueryAttempt。失败和主动重试使用新的 attemptId，均消耗一次；同一工具代理帧重传只处理一次，不重复执行或扣减。
- 检查顺序：schema/路径/当前 grant/时间预算/会话累计 maxQueries/授权内限额 → 串行写 `query.reserve{attemptId,turnId,newQueriesUsed}` 并 sync → 更新 meta 高水位。任一步持久失败进入 persistence_error，本次查询不发送。
- reserve 携带 runtimeId/turnId/grantGeneration 与单调预算 deadline；**持久化返回后、实际向受控传输提交查询帧的线性化点**再次检查目标仍匹配、turn 执行中、无 pending dialog、未 closing/cancelled、grant 未撤销且 remainingMs>0。若传输背压需要 await，则等待后重查，校验与提交首字节之间不能再 await。失效则不发字节、保持已预留次数不退款，并记录安全 query.outcome；已提交的远端终止不确定仍按既有协议如实报告。
- RemoteAccess.begin() 仅替换 grant、连接、fileRef 和授权内计数；不重置 QueryQuota。公开状态分别返回 sessionQueriesUsed/maxQueries 和 grantQueriesUsed/grantMaxQueries，不能用授权内归零值覆盖会话总量。
- 恢复取 meta 与有效 query.reserve 的最大累计值；已预留但未发出、失败、崩溃中断的尝试不退款。正常卸载、重绑模型、重新 /remote、改全局 MAX_QUERY_COUNT 均不能补发旧会话额度。V1 不提供旧会话追加配额入口，需新建诊断。

### D5 流式、安全出口与 SSE

- `GET /api/events` 使用 fetch + ReadableStream 解析 text/event-stream，携带显式 Authorization；不使用无法附加认证头的原生 EventSource。每标签页一条全局流覆盖所有会话；data ping 每 25 秒，响应头为 text/event-stream、no-cache/no-transform、keep-alive、X-Accel-Buffering:no；断开只取消该订阅。
- session 事件包含 `serverEpoch/sessionId/workspaceId/epoch/turnId?/eventId`；serverEpoch 每次启动随机轮换，eventId 在各 session/epoch 单调。snapshot、ping、server.shutdown 为明确的 server 事件联合类型，不伪造 sessionId/turnId；snapshot 中每个 session 自带自己的 epoch/水位。
- Pi message_update 是累计快照，先复制再交给 StreamGuard。每 100ms 发送一次**已证明安全前缀**的累计替换，不把它误当 delta；text_end/thinking_end/message_end 也走同一出口，不能绕过 guard。

**StreamGuard 的发送条件：**

1. 每个 block 保存原始已处理位置、安全累计投影、最早未决候选和 matcher 状态；原始内容只在内存，snapshot、审计、错误和 SSE 只能读取安全投影。
2. 从可能成为凭证/邮箱/手机号等匹配的第一个字符起保留候选。只有全部启用规则均确认该前缀不会与未来字符构成敏感匹配，才释放；完成匹配后用同一 Redactor 占位符输出。不能固定保留 N 个字符后无条件放行。
3. 未决候选最多 8 KiB；达到上限即输出固定脱敏占位符并继续处于“丢弃该候选续段”的状态，直至匹配器确认结束边界，不能把后半段当普通文本发出。EOF 时未决候选保守遮蔽。
4. 每条规则必须有经过任意切分测试的增量 matcher；自定义正则没有该证明时，该 block 改为 final-only，UI 显示流式保护状态，message_end 经整块脱敏后再展示。不能用有界缓冲替任意正则承诺安全。
5. 已发送安全前缀必须单调稳定；SDK 改写早先前缀时停止流式，输出固定 stream_error 并中止，不把未核对内容覆盖到客户端。最终块使用同一安全投影，避免 final-only 或出口复核改变已声明终态。

**条目生命周期：**

- blockId 采用宿主生成的全局唯一随机 ID（安全路径段，≤128 字符），跨 runtime/epoch/serverEpoch 都不得复用；不能仅使用计数器或 tool call id。user、assistant、tool、notice 均持久保存 blockId 和所属 turn/request，保证窗口外终态补查无歧义。
- user：D7.1 先持久保存输入/turn.prepare，再发 `entry.append {blockId,eventId,pending:true}`，writer 成功才带 durable seq；随后才允许 SDK 启动。preflight started 使其变为已受理；拒绝时用 turn 终态显示“未处理”，不删除用户输入。
- assistant：message_start → entry.append(streaming)；safe prefix 更新 → entry.patch(整块替换)；message_end 经 guard/上限检查 → writer sync → entry.final(seq,content,model,status)。SDK agent_settled 后仍等待已接受 writer 结算，不能丢弃其回调。
- tool：仅显示 name/status/durationMs/脱敏 summary，不发结果正文；tool start 建块，tool end 持久成功后发 final。参数摘要共用 audit-summary，不记录绝对路径、关键词原文或业务正文。
- writer 失败只发固定 notice 和 persistence_error，不发假 durable seq；该 turn 中止、禁用新诊断，并在 bootstrap/snapshot 持续展示 warning。
- 每个 block 仅允许一个终态。stream_truncated/aborted/error 一旦置 terminal，迟到 update、message_end 或普通 final 不得覆盖；截断终态本身在安全 writer 中只写一次，失败则 persistence_error。

### D5.1 重连和资源上限

1. 建立 SSE 并缓冲；snapshot 携带 serverEpoch 和每个 session 的 eventId/epoch/turn 水位，以及权威 activeBlockIds（含 streaming/pending_write，不能只按 SDK 是否 message_end 判断）。
2. 并行拉 bootstrap 和当前 transcript；返回窗口内的 final 是已知完成集合，responseTruncated=true 时不能称为完整完成集合。删除 snapshot 中已知 final 的 streaming 状态。
3. 对本地仍未终态、又不在 snapshot activeBlockIds 中的 block，调用 `GET /api/sessions/:id/blocks/:blockId` 补查持久终态，不依赖断线期间不存在的缓冲 final。单次最多 1 MiB+4 KiB、客户端最多 4 个并发；durable final 返回安全 entry/seq，pending_write 或 streaming 返回状态并继续跟随 SSE。未知/损坏返回固定 404/503，客户端结束该旧 streaming 投影并显示 resync_error，不伪造成功。
4. 应用 snapshot/补查结果，再按各 session 的 eventId 应用缓冲；durable final 以 seq/blockId 去重，实时事件以 eventId 去重。只丢弃水位之前已被权威结果覆盖的事件，不能仅因旧 turn 或 seq 较小丢弃 final。
5. serverEpoch/session epoch 变化时重建对应实时投影，仍按 blockId 补查本地悬空条目。切换会话只拉转录，不重建 SSE；无 Last-Event-ID 重放。转录窗口外的持久条目保留至明确删除会话，可由 block 接口按需获取；不能因重连窗口截断而永远保留 loading。

| 对象 | V6 上限 | 到达时行为 |
| --- | --- | --- |
| HTTP 请求体 / 用户文本 | 2 MiB / 1 MiB（UTF-8） | 413，SDK 未启动 |
| assistant block（text+thinking） | 原始累计内容与安全投影各自 256 KiB | 复制/IPC 前检查原始字节；任一超限即 terminal stream_truncated 并中止，不能靠遮蔽后变短绕过 |
| 单条 transcript 记录 | user 1 MiB、assistant 512 KiB、tool/notice 8 KiB（序列化后） | 受理前拒绝或写固定截断终态 |
| 单条工具摘要 / 通知 | 4 KiB | 脱敏后截断并标记；通知最多 200 条，合并省略计数 |
| 每 turn 累计发送 patch / snapshot | 8 MiB / 每 snapshot 2 MiB | patch 超限中止；snapshot 超限发明确 resync_error，不发半份快照 |
| 每 SSE 客户端队列 | 500 条或 4 MiB | 断开订阅并按全量快照重建 |
| 持久 transcript | 5 MiB 或 1000 条，另保留 8 KiB/一条终态空间 | 标记 truncated 并拒绝新诊断；进行中 turn 写一次固定终态后结束 |
| 请求账本 | 10000 条或 16 MiB | 清理已过保留期终态后仍满则 507 request_ledger_full，新副作用不执行 |

服务端和 worker 发送端都在分配/序列化前检查帧上限；不能先接受无界对象再在浏览器截断。snapshot 只保留当前未结束 block 和有界工具/通知投影；结束内容从 transcript 读取。所有输出终态和 message_end 路径都执行相同字节检查。

### D6 UI 适配器、对话框和预算

- web-ui 实现 SDK 完整 ExtensionUIContext，参照 RPC 适配器并包含 readonly theme；TUI-only widget/footer/header/editorComponent 等为安全 no-op。bindExtensions({uiContext,mode:'rpc'}) 后 hasUI 为 true，不传未实现 commandContextActions。
- confirm/select/input 透传 opts.signal/timeout；editor 在 SDK 1.5.0 无 opts，由宿主设超时。默认 10 分钟，上限 30 分钟；超时/显式取消为 confirm=false，其余 undefined。
- **取消与隐藏分开**：confirm 默认焦点“取消”；点击取消/关闭按钮、signal abort、到期、abort/close/delete/卸载/关服均按拒绝结算。Esc 仅隐藏模态，不发送响应、不结束 pending；对话区保留可重开的待确认条。UI 文案和测试不能再把 Esc 当拒绝。
- dialogId 由宿主生成、一次性，绑定 sessionId/epoch/turnId 或 commandId；同会话第二个排队，queued 也计入 pending。当前会话自动弹窗，其他会话红点+横幅；刷新/断线/切换查看保留 pending，由 snapshot 恢复。
- ui.request 包含 kind/title/message/options/placeholder/prefill/expiresAt，所有动态字符串先脱敏并按安全 DOM 渲染。首个答复生效，其余 409 dialog_resolved，未知/过期 404 dialog_not_found；值按 kind、选项成员、100 KiB 长度校验。
- budget 运行条件是 `sdkTurnActive && pendingDialogs===0 && !closing && !cancelled && remainingMs>0`。宿主统一 reconcileBudgetState；暂停/恢复由这一谓词决定，不在 dialog.resolve 中直接 resume。agent_settled、command 结束、超时、关闭后重新求值；BudgetController cancelled 为不可恢复终态。
- /knowledge save 等纯 handled 命令开始前预算已暂停，整个命令结束后仍暂停；其多个对话框、嵌套取消和 queued dialog 不会发放新计时。模型轮次中的 dialog 结束只有当原 turn 仍执行时恢复计时。
- 普通输入由 host 唯一 parseUserInput(text,home,workspaceRoot)，登记附件并脱敏；扩展 rpc prepared-input 分支不再次解析 @。先识别允许的斜杠命令，命令参数不展开附件；内部 extension kickoff 只脱敏，不生成文件授权。
- /new /model /help /exit /resume /reload /fork 等内置命令客户端提示改用界面，服务端 400 unsupported_command；只允许 /remote、/remote-close、/knowledge、/audit，handled 命令有独立 command lock，可被 abort 中断。HTTP 等待 handled 结果时客户端仍处理 SSE/dialog，不设置短于 dialog 上限的响应超时。
- Web 省略 updateCheck；CLI 在 compose options 显式注入既有实现。notify/setStatus 先脱敏，路径只展示安全 basename/占位符；SSE/snapshot 不保存原始路径字符串。

### D7 转录、journal 和失败语义

- transcript 每行含 schemaVersion/seq/at/workspaceId/sessionId/epoch/turnId?/requestId?/commandId?/blockId/type/source/status。type 是 user/assistant/tool/notice；不保存原始日志、工具结果正文、凭证或 SDK 会话树。
- 普通 user 输入在 SDK 前持久写入，初始 pending 状态由 turn.prepare/accepted/settled 投影解释；失败输入明确标为未处理。斜杠命令和 extension kickoff 不形成用户转录，也不参与标题；其 turn 和请求状态仍登记。
- assistant 仅保存经 D5 guard 的安全权威 text/thinking、模型和终态；tool 保存摘要，notice 为固定/脱敏文案。turn 是否真正结束由 turns journal 的 settled 决定，不能把中间一次 message_end 当轮次结束。
- transcript、turns、meta 使用会话串行 writer；每次更新保存不可变 turn 归属。meta 在 turn.prepare、accepted、settled、query.reserve、重绑、关闭、重命名、截断或错误时 checkpoint；meta 不能领先已 sync 的 journal。
- 读取流式按需，默认最近 200 条/2 MiB，返回 entries/responseTruncated/damagedLines/truncatedTail/lastSeq；lastSeq 为持久高水位，不能代表返回窗口包含全部历史。
- 标题取首条 SDK 已受理的真实用户指令，去 @附件、同一 Redactor 脱敏、折叠空白、40 code point（含省略号）；纯附件回退“日志诊断 · 脱敏文件名”，手工标题不覆盖。
- 任一持久写入失败暂停/中止当前诊断，置 persistence_error，所有后续依赖持久化的写请求明确失败；只读查看已有记录仍可用。状态自身无法落盘时保持内存警告，并由启动时的未结束 journal 判定中断，不宣称 error 已持久保存。
- delete 先确认、结算请求/dialog、关闭资源，再删会话目录；请求账本独立保留原安全响应，重试不能重新创建被删会话或重放副作用。

### D7.1 持久幂等与受理顺序

**账本字段与保留：**

- Idempotency-Key 格式为 `<issuedAtMs>.<32位随机十六进制>`，客户端用 bootstrap.serverTime 校准时间；新 key 仅接受过去 24 小时至未来 2 分钟。服务器先查已知 key，再检查新 key 时效；过期且已清理的 key 返回 410 idempotency_expired，不能作为新请求执行。
- 身份为 method + 规范化 route + resourceId + key；同一身份不同 bodyHash 返回 409 idempotency_conflict。bodyHash 只存在 0600 私有账本，含密钥请求的原文、认证头、token 永不记录；浏览器也不持久保存凭证输入。
- 请求字段为 requestId/keyHash/issuedAt/receivedAt/method/route/resourceId/bodyHash/phase/turnId?/ack?/outcome?/updatedAt，phase 为 pending/accepted/completed/interrupted。ack 是首次对外响应的安全结果，outcome 是后续执行状态；每个 requestId 串行/CAS 更新、phase 不倒退，已发出的 ack 不因 turn 后续失败或较晚的 accepted 回调而改写。
- pending 在启动新 SDK 工作、配置提交、会话创建或知识写入之前独占创建并 sync；同 key 的并发请求等待同一个在途 promise，不再进入 session_busy 或启动第二个操作。断开 HTTP 只移除 waiter，不取消业务请求。D3 的目标化 abort/close 是停止已有工作的安全例外：持久登记失败仍执行停止，但不得伪造 durable ack。
- 终态至少保存 48 小时；pending/accepted 中仍运行的请求不清理，启动先结算遗留中断再清理。超出 D5.1 上限拒绝新业务副作用，已有 key 查询/重放及 D3 安全停止仍可用。新受理和清理前先 sync `requests/clock.json` 的服务端时间高水位；重启/运行发现系统时间回拨到高水位之前，停止新受理与清理，直到时钟恢复，不能通过删账本后回拨使旧 key 重新执行。

**普通消息受理：**

1. 完成认证/schema/命令分类/预算/容量检查，同步预留本次容量，在请求账本登记 pending；重复 key 在这一步之前已经合并。
2. host 准备输入和附件，分配 requestId/turnId/blockId；串行写 user transcript 与 turn.prepare 并 sync，再 checkpoint meta。prepare 包含 userSeq 和预算高水位；持久失败立即释放预留，SDK 不启动。
3. 将已经持久的 user 条目推给浏览器，调用 worker prompt。preflight started 后持久写 turn.accepted/request ack，再返回 202 `{disposition:'started',requestId,turnId}`；不等待整轮。SDK 已开始而 ack 持久失败时中止 turn、返回固定失败，不宣称 202。
4. preflight handled 的纯命令无普通 user 条目，副作用前仍登记 pending；命令结束且其安全结果持久后返回 200 `{disposition:'handled',requestId}`。有内部 kickoff 的 /remote 仍以同一 turn 跟踪，ack 的 disposition 不作为轮次结束依据。
5. SDK 拒绝或请求取消时持久 outcome，保留“未处理”输入并释放预留；不自动换新 key 重试。turn 最终落定后写 settled 和账本 outcome，暂停预算、完成 draining。

**崩溃处理：**

- 启动先按配置 txId、固定会话 ID、知识 entry/revision 或 turn.settled 核对持久事实：可证明提交的操作补齐 completed/安全 ack，已回滚的补齐失败结果；没有足够证据的 pending/accepted 才标 interrupted，绝不自动重放模型、工具、远程连接或知识写入。无 ack 的未知重试返回 409 request_interrupted；已有 ack 的重试返回原 ack，GET request 展示最新 outcome；新动作必须由用户明确提交新 key。
- 新建会话在 pending 时预分配固定 sessionId；崩溃恢复只检查/标记该 ID 的创建结果，不再分配第二个。配置写入通过同一 requestId/txId 在 D8 事务中恢复最终提交或回滚，不能再次提交配置。知识关联/修订先保留固定 binding revision 或 entryId/revision，恢复按该身份核对结果，不能重复追加。
- user 已 sync、SDK 尚未启动就崩溃时，保留其输入且标记未处理；SDK 可能已启动的 prepare 保守按中断轮次处理预算。模型/远程授权绝不跨重启恢复。

### D8 配置来源、凭证与事务

**共同读写入口：**

- config-service 是 Web 唯一写入入口；底层 `src/config/transaction.ts` 是 Web、loadConfig、compose、doctor、init 与 CLI 向导共同使用的跨进程事务协调器。CLI 保留原命令、TTY 交互和“provider 只改 models.json”的功能边界，但必须接入协调器，不能保留旁路读写。
- 所有同版本 Finch 读写先取得 config.lock；读者先恢复未决 journal，在锁内读两文件、校验指纹/权限并生成 ConfigSnapshot，随后释放锁。锁不跨模型调用、远程执行或用户对话框。
- compose、凭证解析、ModelRuntime 和 remoteBridgeEnv 只消费该快照，不分别重读实时文件。worker 用 `ModelRuntime.create({modelsPath:null,...})` 和公开 `registerProvider` 注册已校验的当前 provider，内存凭证限定当前模型；M0 验证禁止加载用户实时 modelsPath、通用 Pi 配置及未白名单环境。
- Web 保存携带读取视图的 opaque revision，由宿主映射到私有双文件指纹，过期视图返回 config_conflict。**支持的并发保证仅覆盖参与共同锁的同版本 Finch 进程**；升级/保存前必须关闭不兼容旧写入进程及外部编辑器，不支持与它们并发写配置。指纹只检测检查时已经发生的修改，不能原子阻止非参与者在检查后、rename 前写入；不宣称可靠检测任意同用户进程。所有受支持写入入口必须接入锁，发现已知不兼容写入者或非预期指纹时拒绝；任意绕过协议的同用户进程属于受信本机运行前提之外。

**读取与写入字段：**

- 远程八键：`JUMP_HOST/JUMP_PORT/JUMP_USER/JUMP_PASSWORD/MFA_SECRET/APP_GROUP/APP_USER/LOG_DIR` 均来自用户 .env；地址按既有堡垒机 IPv4 白名单、端口 1–65535 校验，绝不作为构建常量。远程目标仍由 /remote 显式指定，不恢复废弃 TARGET_HOST。
- 另允许七个限额键、MODEL_API_KEY 及 models.json 明确引用且不属于登录命名空间的凭证变量；未知键保留但不展示/修改。JUMP_PASSWORD、MFA_SECRET 和模型凭证只返回 configured；非敏感字段可返回脱敏视图。
- .env 更新保留注释、顺序、export、CRLF；解析错误/重复键拒绝并给行号。拒绝 NUL/换行/超长值；裸值白名单 `^[A-Za-z0-9_@%+.,:/-]+$`，否则不含双引号时双引号包裹，含双引号拒绝，不执行变量/命令展开。
- models.json 复用 validateProviderDraft/serializeModels，保留允许的未知字段；任何字段的 !command、模型引用登录变量、未声明环境回退和非回环 HTTP 网关都拒绝。

**凭证默认值和联合类型：**

| 模式 | 合法输入与行为 |
| --- | --- |
| 省略（更新已有 provider） | 未提交 credentialValue/credentialVar 变更时推导 keep，连 apiKey 缺失、空值及既有 headers 也原样保留；提交变更字段则 400 credential_mode_required |
| 省略（新 provider） | 推导 reference，生成合法默认变量名 |
| keep | 仅对已存在 provider 合法，保留原 apiKey 字段的存在/缺失状态和既有认证 headers；不要求 credentialVar，拒绝同时提交替换值/变量变更 |
| reference | 写 $VAR，已有引用默认保留；显式更换变量必须确认。新变量默认 `FINCH_<PROVIDER>_API_KEY`，规范化碰撞 409 credential_var_conflict；可带新值写 .env，无值且未设置时明确返回 configured=false 警告 |
| literal | 必须显式提交非空新 credentialValue，不需要 credentialVar，且拒绝无意义的 credentialVar；仅写 models.json，拒绝 ! 开头、变量模板、换行/NUL 和超长值 |

模型文件读取只展示“字面量已配置”、变量引用名或“未配置”；元数据编辑不清空密钥，也不替缺失字段补凭证引用。现有 compose() 明确拒绝空 apiKey，本次不新增无认证 provider 能力，保留缺失不等于运行预检通过。删除/替换凭证必须是明确受信操作。

**两文件恢复状态机（写锁内，txId 同请求账本关联）：**

1. 校验两份 old 指纹（不存在用 absent，不能当空文件），准备 new 内容；在 0700 事务目录保存两份 old 副本（或 absent 标记）、两份 new 暂存，全部 0600、拒绝符号链接并 sync。journal 只存阶段/文件名/old-new 指纹，不含内容。
2. 写 prepared journal 并 sync 后，先 rename .env，再更新 env_committed，再 rename models.json，再更新 files_committed；每步 sync 文件/父目录/journal。rename 本身不提供跨文件原子性，读者靠共同锁隔离。
3. 回读两文件并校验 new 指纹、解析与组合一致性；**先写 committed journal 并 sync，再持久保存请求安全 ack**，两者都完成才返回成功、释放锁。committed 已存在而请求 ack 尚未写成时，恢复按 txId 补齐结果，不回滚或重复提交。随后清理暂存和 journal；清理失败记录 pending_cleanup，下次锁内清理，不能报告未提交后再次执行。
4. 崩溃发生在 committed 前：恢复默认回滚到两份 old。只有目标指纹为对应 old/new 且 old 暂存校验通过才回滚；回滚完成写 rolled_back 并 sync。文件原本 absent 时只在当前目标匹配本事务 new 指纹时删除。
5. 已 committed 则只验证 new 并清理，不再回滚；若目标/暂存/journal 出现其他指纹，保留材料、返回 503 config_recovery_required，阻断读取和新写入，不能覆盖人工修改。提交/回滚中途失败返回固定 config_partial_write，后续操作必须先恢复。

受控 old/new 暂存是事务恢复所必需的短期敏感文件，不能被宣传为“不写任何临时明文”；只位于私有配置目录、不得进入会话/日志/公开包，成功和恢复完成后清理。保存只影响新 runtime；已有会话保持自己的 ConfigSnapshot 和原预算上限。

### D9 HTTP 安全与错误

- Host 仅允许本次端口的 127.0.0.1/localhost；所有 `/api/*` 只接受显式 Authorization: Bearer，Cookie 永不授予 API 权限。根页面/白名单静态资源是无业务数据的启动壳，可匿名加载；token 只从入口 fragment 进入当前 origin 的 sessionStorage，前端最先移除 fragment，不允许其他 origin/端口自动得到认证头。
- 写请求还要求 application/json、X-Finch-Request:1；Origin 存在时与 http://Host 精确一致，缺失仅在 Bearer 已验证的 curl/CLI 路径允许；不返回 Access-Control-Allow-*。SSE 也经带头 fetch 建立，不另设 query/Cookie 认证旁路。
- token 经 sha256 定长后 timingSafeEqual；先验证正确 token，合法请求始终不受错误尝试计数影响。错误 Bearer 共用 10 次/分钟失败限速，缺失认证 401；旧标签页三次失败后停止重连并提示 finch web open，不能把新 token 一起锁出。
- CSP default-src/script-src/style-src/connect-src 为 self，object-src none、base-uri none、form-action self、frame-ancestors none；nosniff/no-referrer/DENY；API no-store。错误只用固定 code/message 与声明的安全 details，不回显异常、配置值、token 或路径。
- :id 校验 `^[A-Za-z0-9._-]{1,128}$` 且拒绝包含 ..；静态资源白名单、resolve 边界、无目录列表。设置 headersTimeout/requestTimeout/keepAliveTimeout；requestTimeout 限制请求体接收，不能把正常等待 UI 的响应错误当执行失败重放。
- 可重试写请求均经过 D7.1；UI response 同 key 重试返回原结果，不同 key 的重复 dialog 返回 dialog_resolved。知识/配置持久副作用与各自 requestId 关联。

| code | HTTP | 安全 details/含义 |
| --- | --- | --- |
| invalid_request / unsupported_command / credential_mode_required | 400 | 字段类别；内置命令不交模型 |
| unauthorized / origin_denied / host_denied | 401 / 403 / 403 | 无认证细节 |
| not_found / dialog_not_found | 404 | 无 |
| method_not_allowed / payload_too_large / unsupported_media_type | 405 / 413 / 415 | 固定类别 |
| session_busy / global_busy / capacity_busy / workspace_active | 409 | 可选活跃 sessionId |
| workspace_unavailable / session_id_conflict / workspace_id_conflict | 409 | 受影响资源 ID，无路径 |
| model_unavailable / model_rebind_forbidden | 409 | 候选模型 ID、allowRebind |
| config_conflict / credential_var_conflict / knowledge_scope_conflict | 409 | 安全字段名/资源 ID |
| dialog_resolved / idempotency_conflict / request_interrupted | 409 | requestId/固定状态 |
| idempotency_expired | 410 | key 已过有效期，不重新执行 |
| rate_limited | 429 | retryAfterMs |
| send_failed / config_partial_write | 500 | requestId、partialWrite 标志 |
| server_shutting_down / persistence_error / config_recovery_required | 503 | 固定状态，可选 requestId；安全停止可另含 stopped/persisted 布尔值 |
| request_ledger_full / transcript_limit | 507 | 已达持久上限，SDK 未启动 |

### D10 前端、构建和交互

- 不引入 React/Vite/marked。tsconfig.web.json 编译 client/shared，lib ES2023+DOM、types 空、module ESNext、moduleResolution Bundler、rootDir src/web、outDir dist/web；主 tsconfig 排除 client，shared 是同一纯源码的两份产物，不导入 node:。
- `/` → assets/web/index.html；`/assets/app.css` → assets/web/app.css；`/static/client/<file>.js`、`/static/shared/<file>.js` → dist/web 同名目录。只允许预定义文件，MIME 正确；全部 no-cache，HTML 无内联脚本/样式、无 CDN/外网字体。
- Markdown 先转义、再生成固定标签，只支持代码块/行内代码/标题/列表/引用/http(s)链接；无原始 HTML、表格或语法高亮。流式仅展示 D5 安全文本，终态再渲染 Markdown；其他动态文本使用 textContent/DOM 属性，禁止 innerHTML 拼接。
- 左侧工作区/会话，右侧头部（标题、仓库/分支/commit、模型、远程状态、时间/查询预算）、消息流和输入；Agent 左、用户右、窄屏堆叠；思考 details 默认展开，工具紧凑可折叠，长用户消息超过 20 行折叠。
- bootstrap/session.state 提供仓库 branch（非 Git 未定义）、模型、远程 active/target、会话与 grant 两份查询计数、预算及持久 warning；request 状态与 turn 状态分别展示，不能把 202 当生成完成。
- 配置抽屉含模型/远程/限额；地址端口为可编辑用户配置，密钥仅显示已配置+替换。补充“旧知识关联/解除”确认、“历史模型失效重新选择”流程；其余正常模型切换新建会话。
- 忙碌时停止生成可用，容量/持久错误就地提示。标签页关闭/刷新不会中止 turn；认证失效按 D9 提示。离线不调用外部静态资源。

### D11 API

除只读 GET 外，下列写操作均要求 X-Finch-Request 和 Idempotency-Key；DELETE 无参数时仍传空 JSON 对象。安全响应采用 `{error:{code,message,details?}}`。

| Method | Path | 请求/结果 |
| --- | --- | --- |
| GET | /、/assets/app.css、/static/* | 无业务数据的白名单启动壳；不通过 Cookie 授予 API 权限 |
| GET | /api/bootstrap | serverTime/serverEpoch、配置安全视图与 opaque revision、候选模型、工作区/会话状态、待响应 dialog、旧知识关联状态 |
| GET | /api/fs/list?path= | 有界目录导航，不构成工作区授权 |
| POST / DELETE | /api/workspaces、/api/workspaces/:id | 注册 {path} / 移出注册表；活跃时 workspace_active |
| GET / POST | /api/workspaces/:id/sessions | meta 列表 / 新建 {model}；多候选显式选择或有效 lastModel |
| POST | /api/sessions/:id/open | {} 普通激活；{model} 仅 D4 失效模型恢复例外，返回当前模型与重绑历史；不重置额度 |
| POST | /api/sessions/:id/message | {text}；202 {disposition:'started',requestId,turnId} 或 200 {disposition:'handled',requestId}；失败见 D9 |
| POST | /api/sessions/:id/abort、/close | abort 带 {turnId} 或 {commandId}，close 带 {runtimeId}；只停止该目标，旧目标重试不影响新工作；账本/磁盘失败仍按 D3 停止 |
| PATCH / DELETE | /api/sessions/:id | {title} 重命名 / 确认后删除 |
| GET | /api/sessions/:id/transcript | entries/responseTruncated/damagedLines/truncatedTail/lastSeq |
| GET | /api/sessions/:id/blocks/:blockId | 当前状态或窗口外持久 final，单 block 有界补查；未知/损坏 404/503，blockId 使用宿主安全路径段 |
| GET | /api/requests/:requestId | 本用户安全 ack/outcome，不含请求正文或 bodyHash |
| PUT | /api/config/env | {revision,values} 白名单局部更新；共同事务 |
| PUT | /api/config/provider | {revision,providerDraft}；模式省略依 D8，literal 不要求 credentialVar |
| GET | /api/knowledge-scopes | 旧 scope 候选与绑定 revision，不返回知识正文 |
| POST / DELETE | /api/workspaces/:id/knowledge-scope | {legacyScopeId,revision} 确认关联 / 解除；无运行中 turn 或其他知识操作，唯一维护命令和 idle runtime 按 D2 处理 |
| GET | /api/events | 全局 SSE，snapshot 为 server 事件联合类型 |
| POST | /api/ui-response | {dialogId,confirmed?/value?/cancelled?}，按登记 kind 校验 |

### D12 生命周期与恢复

| 场景 | 进行中工作 | 恢复 |
| --- | --- | --- |
| 关标签页/刷新/断网 | turn 与持久写继续；pending dialog 保留 | SSE snapshot + transcript/block 水位 |
| idle 30 分钟卸载 | 无 turn/command/dialog/writer | 原 sessionId 播种，恢复原预算与 QueryQuota |
| 优雅退出 | D1 有界 drain、结算请求、flush、finally dispose | 下次恢复 journal；不重放副作用 |
| 崩溃/强杀 | 已 sync 记录保留，可能在途结果未知 | 先核对持久提交/回滚事实，只有未知 turn/request 标 interrupted；按保守预算，旧 grant 不恢复 |
| daemon 空闲退出 | 无 SSE、请求、turn、command、dialog | finch web start 重启，再 finch web open |

恢复先处理 config journal，再请求账本、turn/quota journal、meta 和转录尾部；未完成配置事务阻断配置读取。重启不能从非持久 runtime 状态推断安全成功，也不能把 unknown 当作“未执行所以可以重试”。

### D13 Host 不变量

| 编号 | 不变量 |
| --- | --- |
| H1 | SDK 执行事实只认 agent_start/agent_settled，host 可发送状态还要求 draining 完成；容量先预留 |
| H2 | 每会话锁只覆盖短状态/受理，abort/close/delete 不等 prompt，先结算 dialog |
| H3 | durable seq 只由 sync 成功的 writer 发布，eventId 与 seq 不比较 |
| H4 | 输入及 turn.prepare/request pending 在 SDK 启动前持久化，202 前持久 ack |
| H5 | runtime.dispose 在 composition.dispose 前；持久失败也必须 finally 释放资源 |
| H6 | 播种后 refreshContext；旧证据/附件/远程授权失效，不通过 input 重放 |
| H7 | prompt 拒绝释放预留；starting 超时关闭旧 runtime，不仅归还计数 |
| H8 | Web host 唯一解析附件，斜杠命令与 extension kickoff 不产生附件副作用 |
| H9 | SDK 迟到事件拒绝；已接受 writer 按不可变 turn 归属结算，不能因切换当前 turn 丢弃 |
| H10 | StreamGuard 保护每次发送的前缀；无增量证明的规则 final-only，final 也受同一上限 |
| H11 | block 终态唯一，truncated/error 后的 message_end 不得复活普通 final |
| H12 | ConfigSnapshot 跨 env/models 同版本；所有同版本读写参与共同锁及事务恢复 |
| H13 | 更新已有 provider 不因省略模式改写凭证；JUMP_HOST/JUMP_PORT 唯一来源为用户 .env |
| H14 | QueryQuota 在每次远程尝试前 durable reserve；begin/grant 更换不清会话累计计数 |
| H15 | 在途同 key 共享结果，崩溃不自动重放；key 过期不重新执行 |
| H16 | 只有 active SDK turn 且无 dialog 时计时；handled 命令不启动空闲预算 |
| H17 | 状态路径校验属主/权限/符号链接；固定错误与安全 DOM；资源条数和字节均有界 |
| H18 | 旧知识绑定一对一、人工确认、可撤销；正常模型切换与失效恢复例外分开 |
| H19 | HTTP/idle/flush/配置锁/dispose/远程关闭全部受同一单调 deadline；独立截止回调不能被未返回 promise 阻挡 |
| H20 | API/SSE 只接受显式 Bearer；token 按 origin 保存，不使用跨端口自动发送的 Cookie 凭证 |

## 6. 文件级实施清单

以下均为后续实施计划，本轮不创建源码、测试或构建配置。

| 文件 | 计划职责 |
| --- | --- |
| src/cli/web-command.ts、src/cli/main.ts | web/start/stop/status/open；帮助；CLI 共享 scope/配置协调 |
| src/web/server.ts、auth.ts、http-utils.ts、routes.ts | HTTP、安全 schema/错误、SSE 单独关闭及有界 drain |
| src/web/sse.ts、shared/protocol.ts | server/session 事件联合、epoch/eventId/block 水位、背压 |
| src/web/workspace-store.ts、fs-browse.ts | 注册、Git 根边界、目录导航和冲突 |
| src/web/session-store.ts、request-store.ts | transcript/turn/quota journal、持久受理、幂等、checkpoint 和恢复 |
| src/web/runtime-manager.ts、src/app/web-host.ts | 同步容量预留、draining、worker 生命周期和不可变 turn 写入归属 |
| src/app/web-ui.ts | 完整 SDK UI 适配、dialog 与预算执行谓词、Esc 隐藏 |
| src/agent/worker.ts、protocol.ts | SDK worker、受控环境、快照注册 provider、工具/UI 代理和帧上限 |
| src/app/composition.ts | 注入 runtime factory、ConfigSnapshot、QueryQuota 持久端口、state 根、seq、prepared input、reserve 和 updateCheck |
| src/security/stream-guard.ts、redactor.ts | 有界候选保护、final-only、任意切分验证、有界 placeholder reserve |
| src/core/query-quota.ts、budget.ts | 会话累计查询预算、时间恢复和受控计时状态，不导入存储适配器 |
| src/remote/access.ts | 每次尝试 await durable reserve；分离授权内与会话累计计数，begin 不清总量 |
| src/config/transaction.ts、config-service.ts、env-update.ts、atomic-write.ts | 共同锁、ConfigSnapshot、事务 old/new 状态机、Web 白名单、稳定 .env 更新 |
| src/config/load.ts、init.ts、src/cli/doctor-command.ts、src/doctor/checks.ts、src/cli/wizard.ts | 配置读取/初始化/doctor/向导接入协调器；保留 CLI 业务交互与文件归属 |
| src/config/models-update.ts、model-selection.ts | 凭证缺省联合类型、contextWindow、模型失效恢复选择 |
| src/core/service-id.ts、src/knowledge/scope-map.ts | realpath hash、一对一旧 scope 绑定与撤销 |
| src/cli/knowledge-commands.ts、src/agent/extension.ts | legacy scope resolver、/knowledge scope、prepared-input、kickoff、预算生命周期 |
| src/agent/audit-summary.ts、src/storage/recorder.ts | 统一脱敏摘要、events 独立 initialSeq 与可观察 flush 失败 |
| src/app/history-seed.ts | 失效授权说明、EV-HIST、占位符、turn 中断、上下文预算 |
| src/web/client/*、shared/markdown.ts、assets/web/* | 侧栏/对话/配置/dialog/模型恢复/旧知识关联与安全渲染 |
| tsconfig.web.json、tsconfig.json、package.json | client/shared 两套编译与 npm 发布资源 |
| tests/unit/web-*.test.ts、history-seed.test.ts、knowledge-scope-map.test.ts | 对应边界、竞态、崩溃点和兼容用例 |
| tests/integration/web-server.test.ts、assembly-web.test.ts、assembly.test.ts | 真 compose/worker + 假模型/远程；CLI/Web 同步配置与发布隔离 |

SDK 导入仍只允许 src/agent 与 src/app；src/core/evidence.ts 不因历史 EV 改写而修改。主配置根、状态根、模板、锁文件格式保持既有技术栈约束，不升级依赖。

## 7. 测试与验收

**M0 门禁的离线验证方案：**

- 真实 SDK worker + 假 transport：modelsPath:null/registerProvider、内存凭证、环境白名单、拒绝 !command/登录变量、无主进程回退；真实 compose 的播种可见性与 prepared input 单次附件登记。
- StreamGuard：API key、Bearer、JWT、邮箱、手机号、URL 密码、带引号/跨行密码在每个可能切分点验证每次已发送前缀；含候选超过 8 KiB、EOF 未闭合、自定义正则 final-only、SDK 改写前缀及迟到 message_end。不能仅比对最终字符串。
- 时间/查询预算：pure handled dialog 前后仍 paused；运行中 dialog 多个/排队/取消后由执行谓词恢复；RemoteAccess.begin 后会话计数不变；成功、失败、重试各次 reserve 在远程字节前落盘；崩溃不退款。
- 持久受理：同时提交同 key、不同 body 冲突、用户已 sync/SDK 前崩溃、SDK 启动/ack 前崩溃、202 后断连、重启同 key、过期 key、时钟回拨、账本容量；只允许一次模型/工具执行，不把 request unknown 当安全重试。账本满/磁盘故障时 abort/close 仍停止原目标，旧控制请求重试不能误停新 turn/runtime。
- 配置事务：并发 Web save/new session/CLI wizard/doctor，所有新 runtime 同版本 env/models；每次 rename/journal/sync/回读/清理断点注入，验证 old/new 恢复和第三方冲突不覆盖；已有 literal+省略模式只改名称，reference/literal/keep 联合校验。
- 模型恢复/知识兼容：旧模型失效→409候选→open{model}同 ID 继续；正常模型热切换拒绝、失败不改 meta、预算不重置；旧 scope list/search/invalidate、同名冲突、Web/CLI 唯一维护命令确认关联、撤销与新 revision 回滚、缓存失效和并发归属冲突。
- M0 可以使用隔离临时目录与离线原型验证上述不变量；原型不是正式 Web 实现，禁止真实模型、服务器或凭证。本轮只列方案，未执行 M0。

**实施阶段必须完成的集成与手工验收：**

- HTTP 假 host/假时钟验证 401/403/404/405/410/413/415/429/503/507、Origin/Host、Bearer 正确请求绕过错误计数、只有 Cookie/query 无法访问 API、跨端口不会自动携带 API 凭证、fragment 清除、fetch SSE 的 UTF-8/多行分帧、每个写接口幂等、GET request/block 状态、固定 details、静态 MIME/no-cache。
- 真实 worker + compose + 扩展 + WebUiBridge：session_start、hasUI、/audit notify、无诊断错误、sessionFile 未定义、工具白名单仍八个；不调用真实模型。CLI 新实例与 Web 同时保存/读取时遵守 config.lock。
- SSE 客户端验证 snapshot 与 transcript 交错、断线期间 final 被推到最近窗口之外且没有缓冲事件时通过 block 接口收敛、补查失败明确 resync_error、旧 turn writer 晚完成、epoch 切换、写盘失败和背压；无重复或永久 streaming。query reserve sync/背压等待期间耗尽时间、出现 dialog、撤销 grant 或关闭 turn 时，传输提交前复核必须拒绝字节。
- 安全 DOM/Markdown 覆盖原始 HTML、javascript:、属性/围栏注入；所有标题/路径/分支/通知/错误安全渲染。工作区最终 Git 根边界（含 home 本身为 Git 仓库）、ID 冲突和 CLI 会话隔离。
- shutdown 让配置锁、flush、runtime.dispose、remote close、worker 终止分别返回永不 resolve 的假 promise，验证同一个单调 deadline 仍触发强制截止；正常 drain 内在途请求收到真实结果，只有超时才强制断连，未完成持久化不回成功。parent stop 20 秒不得提前于 child 15 秒期限；恢复只依赖已 sync 事实。
- daemon 假子进程验证 IPC ready/超时/端口0/stale锁/PID复用/前台参数错误；真实浏览器验证普通与 final-only 流式、停止生成、远程确认默认取消、Esc 隐藏重开、多标签页答复、模型重绑、旧知识关联及配置保存。
- 实施阶段运行 `npm run typecheck`、`npm test`、`npm run pack:check`，后者断言 assets/web、dist/web、templates 入包。所有测试使用合成数据/临时 HOME/假远程与模型；不能以文档一致性检查代替这些实现验收。

## 8. 实施顺序与阶段退出条件

| 阶段 | 内容 | 退出证据 |
| --- | --- | --- |
| M0 | 离线 SDK/worker/播种原型与 V6 关键不变量验证 | 离线命令输出、各崩溃点/切分点结果；无真实外部调用 |
| M1 | CLI/HTTP/auth/静态资源/安全状态根、协议 schema 和请求接口骨架 | 类型检查、路由/认证/错误契约测试 |
| M2 | workspace、session/turn/request store、旧知识映射与恢复、配置协调底层 | 存储/幂等/兼容/双文件读隔离的离线集成证据 |
| M3 | runtime-manager、web-host/UI、QueryQuota、SSE、StreamGuard、send/abort/close | 真 worker/compose 的假传输链路及资源/预算/关闭顺序测试 |
| M4 | 历史播种、失效模型重绑、上下文限额 | 同 sessionId 恢复、失败回滚和不重置配额证据 |
| M5 | 完整 config-service、env-update、事务状态机、CLI 协调接线及配置 UI | 并发读取/保存、每个崩溃点恢复、凭证保留、首次八键配置预检 |
| M6 | daemon/日志、文档、打包、真实浏览器与故障恢复验收 | 全量测试/pack 清单/浏览器与进程故障手测记录 |

配置协调和持久幂等是基础，不能到 M5 才发现 runtime 仍旁路读文件；M2 先完成底层，M5 完成受信写入产品流程。每阶段只按已确认契约实施，偏差先回写设计；本轮不进入上述源码实施。

## 9. 决策汇总

1. 不复制 pi-web；原生 TS/DOM、Node http、零新增依赖、只使用 SDK 1.5.0 公开接口。
2. 本地单用户、仅回环；前台 + start/stop/status/open、单实例、daemon 30 分钟空闲退出。
3. 活跃 runtime 四个、全局 SDK turn 两个；同会话 turn/command 互斥，idle 30 分钟卸载，关闭先结算 dialog。
4. 查看不激活；同 ID 继续，安全 custom message + refreshContext 播种；不恢复证据库/工具结果/授权/连接/附件/原始敏感值。
5. 历史失效模型可在未激活时显式重绑；正常切模型新会话，重绑保留原预算、原记录和模型历史。
6. 配置仍在 .config/finch；JUMP_HOST/JUMP_PORT 为用户 .env；Web 与 CLI 同一事务协调，runtime 使用不可变快照。
7. 更新已有凭证默认 keep，新建默认 reference，literal 必须明确输入新值；密钥不回显，事务暂存受私有目录保护。
8. 输入与幂等状态在 SDK 前持久；请求、turn、durable seq 和 realtime eventId 是不同事实，崩溃不自动重放。
9. QueryQuota 在执行前持久扣减，替换 grant/卸载/恢复不清会话总量；对话框不会启动空闲预算。
10. 旧知识一对一显式关联，保留历史、原修订链和解除/回滚；不自动按同名仓库合并。
11. 单条 SSE、安全前缀累计 patch、唯一 block 终态、snapshot/transcript/eventId 收敛、资源字节上限。
12. confirm 默认取消；Esc 只隐藏，显式取消/关闭/超时才拒绝；断线保留 pending，服务退出拒绝。
13. V1 不做历史分叉/编辑重发/导出/单条删除、按工作区配置、远程 Web、多用户、浅色主题、Windows；失效模型重绑和旧知识兼容是上述明确恢复例外。

## 10. V5 → V6 修订对照

| V5 审查问题 | V6 修订 | 契约与验收落点 |
| --- | --- | --- |
| 累计快照泄漏敏感前缀 | 候选缓冲、安全前缀证明、超长候选遮蔽、自定义规则 final-only | D5、D5.1、H10/H11、§7 任意切分测试 |
| 双文件提交被读取为混合版本 | 共同跨进程锁、不可变 ConfigSnapshot、old/new journal 状态机、SDK 不重读实时路径 | D8、H12、§6/§7 并发与崩溃点 |
| 省略模式覆盖字面量凭证 | 更新已有默认 keep，新建 reference，变更字段要求显式模式，literal 无 credentialVar | D8、H13、§7 凭证保留 |
| 恢复查询数未接执行点 | QueryQuota 注入 RemoteAccess，远程字节前 sync 预留，授权内与会话累计分开 | D4.1、H14、§6 access.ts、§7 |
| 幂等只有完成后缓存 | SDK 前 pending/input/prepare、在途合并、持久 ack、保留期与崩溃不重放 | D7.1、H4/H15、GET request、§7 |
| JUMP 地址来源反转 | 保持 .env 八键，Web/CLI 受信校验写入，不打入公开制品 | D8、PRD/TECH_SPEC、§7 首次配置 |
| 旧模型失效无继续 API | open{model} 窄恢复例外，原 ID、模型历史、失败保留原值 | D4、D11、§7 |
| hash scope 使旧知识不可达 | 一对一人工绑定、双入口 resolver、保留修订、解除/回滚 | D2、D11、§6/§7 |
| dialog 关闭启动空闲预算 | active turn + no pending 的统一执行谓词，handled 保持暂停 | D6、H16、§7 |
| 关闭连接跳过 HTTP drain | SSE 单独关闭，15 秒总期限、HTTP 10 秒 drain、parent stop 20 秒 | D1、H19、§7 |

同时消除 Esc 结算冲突、非持久 starting 的重启推断、旧 turn writer 被误丢弃和 M1 准入/后续验收循环。§10.1–§10.3 为历史记录，出现的旧默认值和旧边界不再作为 V6 实施依据。

**V6 独立复审处理（2026-11-26）：**

| 反馈 | 核实与处理 | 落点 |
| --- | --- | --- |
| 不参与锁的旧写入者存在检查/rename 竞态 | 确认锁不能约束不参与者；删除“能够可靠检测任意旧写入者”的承诺，明确仅支持同版本协议内并发、升级前停止旧写入者/手工编辑 | D8、配置验收边界 |
| 已有无认证 provider 被隐式补引用 | “当前已支持无认证”的前提不成立：compose.ts:189-194 明确拒绝空凭证，loopback HTTP 仅是传输例外；仍采纳元数据保留要求，keep 保留字段缺失/空值及 headers，不新增无认证产品能力 | D8 联合类型、§7 |
| Cookie 跨回环端口泄漏 | 合成 CookieJar 已复现跨端口发送；API/SSE 改显式 Bearer，fragment 引导且按 origin 保存，静态壳无业务数据，无 Cookie/query 旁路 | D1、D5、D9、H20 |
| 重连时 final 已离开最近窗口 | 增加 activeBlockIds 与有界 GET block 终态补查，失败明确 resync_error；blockId 跨重启唯一 | D5.1、D11、§7 |
| quota sync 等待后预算/授权已失效 | 在传输提交线性化点复核 deadline/turn/dialog/grant/取消；背压 await 后必须重查，失败不退已扣次数 | D4.1、§7 |
| shutdown 的 flush/dispose 等待无界 | 所有 await 使用同一剩余单调 deadline，独立回调强制截止，未确认 sync 不回成功 | D1、D12、H19、§7 |
| AC-33 和覆盖矩阵仍要求固定 JUMP/只存引用 | 同步用户八键、keep/reference/literal 及私有事务暂存例外；同步 AC-40 的消耗高水位恢复 | PRD AC-33/AC-40、TECH_SPEC §10 |
| AC-32/交付范围仍将 traceId 当独立入口 | 同步为粘贴/附件/remote 自然语言三入口，traceId 仅普通搜索线索 | PRD 核心流程/AC-32/§12.1 |

## 10.1 v4 → v5 修订对照（历史）

| 审查项 | v4 问题 | v5 修订 | 落点 |
| --- | --- | --- | --- |
| 产品边界 | PRD/TECH_SPEC 仍排除 Web/daemon，Web 文档单独声明“澄清” | 明确本地单用户 UI 与本地 daemon 是 V1 形态；仍排除多用户、远程暴露、集中账号和集中会话服务，并要求三份文档同步 | §0、§8、§11 |
| SDK 环境 | 直接复用 `compose()` 与 worker 隔离要求冲突 | Web Pi runtime 只在 `src/agent/worker.ts` 创建；环境白名单、控制帧 schema、失败不回退、拒绝 `!command` | §0、§2、D1、§6、§7 |
| 并发预留 | `handled`/`agent_start` 之间有竞态；starting 超时只释放计数 | `turnId`、epoch、prompt 前容量/轮次预留；`/remote` 共用预留；超时 fail-closed 关闭 runtime | D3、D5、D13-H9~H11 |
| 输入副作用 | Web host 与扩展会二次解析 `@`、重复登记附件 | Web host 唯一解析和登记入口；SDK 使用 prepared-input，扩展不重复副作用 | D6、D7、D13-H12 |
| SSE/seq | 实时 seq 与持久 seq 混用；写盘失败可能复用 seq；重连可能残留 streaming block | durable seq 与 SSE eventId 分离；持久化失败进入 `persistence_error`；snapshot 按 transcript final/epoch/turn 收敛 | D4.1、D5.1、D7.1、D13-H13~H14 |
| 资源上限 | 只有条数和文件大小上限，累计 patch 可无界增长 | block、patch、summary、snapshot、SSE 队列分别限字节并报告截断 | §0、D5.1、D7.1、D13-H15 |
| 配置事务 | `.env` 成功、`models.json` 失败会留下半成品；新建文件并发缺口 | journal + 两阶段提交/回滚；新建文件变化也算冲突；错误返回固定 `config_partial_write` | D8、D9、D13-H16 |
| 凭证策略 | literal 与 TECH_SPEC 的“只存引用”冲突，`ProviderDraft` 类型表达不足 | 保留三态但显式建模；literal 拒绝 `!command`/模板；变量碰撞拒绝 | D8、§6、§7 |
| 预算恢复 | 重启恢复会重置预算和查询次数，可绕过上限 | 持久化并恢复 `consumedMs/queriesUsed` 高水位，不恢复授权/连接；异常在途轮次按已消耗处理 | D4、D12、§9 |
| 幂等 | message/session/config 写请求无重试去重 | 所有可重试写请求要求 `Idempotency-Key`；同 key 返回原结果，不同 body 返回 `idempotency_conflict` | D7.1、D9、D11、§7 |
| 状态目录 | `initAppDirectories()` 不覆盖 Web state 根权限 | 增加 Web state 初始化、属主/权限/符号链接检查和 journal 恢复 | D1、D2、§6 |
| 知识 scope | 同名不同路径仓库按 basename 共享知识 | scope 使用 realpath hash，CLI/Web 共用同一计算模块 | D2、§6 |
| DOM/错误 | 动态非 Markdown 文本和错误 details 的泄漏/XSS 契约不足 | 固定 message + 安全 details schema；动态文本使用 `textContent`/DOM 属性 | D9、D10、D11、D13-H18 |
| 文档门禁 | M0 只验证播种，M1 可在关键协议未冻结时开始 | M0 增加 worker、输入、配置事务门禁；未同步 PRD/TECH_SPEC 不得开始 M1 | §7、§8、§11 |

## 10.2 v3 → v4 修订对照（历史）

| 审查项                | v3 问题                                                                                      | v4 修订                                                                                | 落点                |
| --------------------- | -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ------------------- |
| 播种未接线            | 只 `appendMessage`，`agent.state.messages` 不更新；仅断言 `buildSessionContext()` 会误报通过 | 单条 `finch-history` + `refreshContext()`；M0 断言 `state.messages` 并验证漏调用会失败 | D4、D13-H7、§7、§8  |
| 串行锁死 abort        | 整段 `await prompt()` 纳入每会话串行，`abort`/`close` 排不到                                 | 串行只到受理；`abort`/`close`/`delete` 不排队；`abort` 用 10 秒 race                   | D3、D13-H2、§7      |
| kickoff 绕过并发      | `/remote` 的 `handled` 后另有 run，按 HTTP disposition 记账会失准                            | 轮次只认 `agent_start`/`agent_settled`；`handled` 后 `starting` 窗口并计入全局         | D3、D5、D13-H1、§7  |
| abort 卡在对话框      | `agent.abort()` 解不开 `ctx.ui.confirm`                                                      | abort/close/delete/卸载/退出一律先结算对话框                                           | D3、D6、D13-H5      |
| EV 改写仍误报         | `HIST-EV-001` 匹配 `/EV-\d{3,}/`                                                             | 改为 `EV-HIST-nnn`；`evidence.ts` 无需改动                                             | D4、§1.1、§7        |
| seq 撞号              | 转录与 events 共用起点                                                                       | 两套独立计数器，各自读自己的文件                                                       | D4、D7、§6、§7      |
| 崩溃尾行粘连          | 半行后直接 append                                                                            | 激活前补换行并计入 `damagedLines`                                                      | D4、D7、D12、§7     |
| 播种字段不足          | 逐条重建 assistant 需伪造 usage/签名                                                         | V1 单条 custom message，思考降级为文本                                                 | D4、§9-19           |
| 条目生命周期缺失      | streaming 与 seq 去重无法对齐                                                                | `append(streaming)`→`patch(累计)`→`final(seq)`；用户条目受理内同步推送                 | D5、D13-H3/H4、§7   |
| 顺序与写盘耦合        | 异步写盘可能让回答先于提问                                                                   | seq 内存同步分配、SSE 同步推送、磁盘排队；失败留缺口并 notice                          | D5、D7、§7          |
| 限速反噬旧标签页      | Cookie 401 计入限速，新 token 也被 429                                                       | 只统计 `?token=` 失败；客户端 3 次失败停止重连                                         | D9、§7              |
| prompt 拒绝无收尾     | `_prepareRun` 抛错不发 `agent_settled`                                                       | 捕获 rejection，释放轮次与 `starting`，返回 `send_failed`                              | D3、D13-H8、D11、§7 |
| 工作区边界漏判        | 只校验用户所选路径，`$HOME` 为仓库时漏掉祖先                                                 | 以解析后的 `repoRoot` 做双向边界校验                                                   | D2、§7              |
| `editor` 超时不存在   | SDK 未提供 `opts`，文档却说透传                                                              | 适配器自施加 10 分钟默认超时；confirm 默认取消                                         | D6、§9-28           |
| 配置实现自相矛盾      | 声称 CLI 向导共用 `config-service`，清单却不改向导                                           | 明确 `config-service` 为 Web 写入实现，CLI 向导 V1 不变                                | D8、§2、§6、§9-8    |
| 凭据模式必填          | 会打断现有 `ProviderDraft` 调用方                                                            | 改为可选，默认 `reference`；`keep` 不要求 `credentialVar`                              | D8、§6、§7          |
| `.env` 引号未定义     | 含空格/`#`/引号的值写入行为不明                                                              | 明确裸写/双引号/拒绝三档策略                                                           | D8、§7              |
| `message_update` 误述 | v3 称为 delta                                                                                | 改为“累计快照，delta 在 `assistantMessageEvent`”                                       | §1.1、D5、§9-27     |
| 转录响应字段歧义      | 与 `meta.truncated` 同名                                                                     | 响应改为 `responseTruncated`                                                           | §4、D11             |
| 内置命令可绕过        | 仅客户端拦截                                                                                 | 服务端 400 `unsupported_command`                                                       | D6、D9、D11、§7     |
| 错误码不全            | 只列忙碌类                                                                                   | 补全 400/401/404/405/409/413/500 固定错误码表                                          | D9、D11             |
| 静态资源缓存          | 未定义，升级后可能用旧客户端                                                                 | `/`、`/assets/*`、`/static/*` 一律 no-cache                                            | D10、§7             |
| 会话 ID 冲突          | 全局路由在多工作区复制目录后可能歧义                                                         | 启动扫描并拒绝冲突会话，返回 `session_id_conflict`                                     | D2、D9、D11         |
| 边界细节              | 前台非 TTY 开浏览器、`--idle-timeout` 语义、`..` 校验、Origin 硬编码、定时器不可测           | 逐项明确                                                                               | D1、D9、§7          |

## 10.3 v2 → v3 修订对照（历史）

| 审查项        | v2 问题                                                                                                           | v3 修订                                                                                                                                | 落点                    |
| ------------- | ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- |
| 查看/激活混淆 | “打开 = 播种建 Composition”与“切换查看不影响状态”冲突；snapshot 需“当前查看会话”却无会话标识                      | 查看只读转录；`open` 幂等激活；重连用「先订阅、后拉转录、seq 水位去重」；snapshot 改为覆盖所有活跃会话                                 | §3、D3、D5、D11         |
| `@` 相对路径  | 相对路径按 daemon 启动目录解析，多工作区下授权错文件                                                              | `parseUserInput` 增加 `baseDir`，Web 传工作区 realpath；补测试                                                                         | D2、D7、§6、§7          |
| 运行时未释放  | `composition.dispose()` 不调用 `runtime.dispose()`                                                                | 卸载/关闭/退出统一顺序显式释放；加调用次序测试                                                                                         | D3、D12、§6、§7         |
| LRU 误杀      | “超过 4 个按 lastActivity 卸载”未排除运行中/等待对话框                                                            | 仅卸载 idle；无可卸载返回 409 `capacity_busy`；列出活跃会话                                                                            | D3、D11                 |
| 密钥被改写    | `upsertProvider` 无条件写 `$VAR`                                                                                  | 凭证三态 `keep/reference/literal`，字面量保留                                                                                          | D8、§6、§7              |
| daemon 矛盾   | `--foreground` 未定义；stdout 握手与日志冲突；stop 校验不匹配实际 cmdline                                         | 内部 `--daemon-child` + IPC ready；日志由子进程直写；stop 比对存储命令行；端口/退出码明确；退出关 SSE                                  | D1、D11、§7             |
| 播放缺陷      | EV 撞号、seq 重头、悬空 user、上下文溢出                                                                          | EV 改写、seq 续接、丢弃悬空 user、`min(128KiB, contextWindow×0.75)`                                                                    | D4、D7、§7              |
| 构建不可实现  | `tsconfig.web` 输出路径与主配置冲突；静态资源布局缺失                                                             | 只编译 client+shared；两份 shared 副本；`/`、`/assets/app.css`、`/static/*` 白名单                                                     | D10、§6                 |
| 分层反向      | Web 配置写入实现被 CLI 依赖                                                                                       | 移至 `src/config/config-service.ts`                                                                                                    | §2、D8、§6              |
| 接口缺失      | 头部无远程状态/分支；摘要函数未导出；scope 逻辑私有                                                               | `Composition.remoteState()`、`readRepositoryVersion` 加 branch、抽出 `audit-summary.ts` 与 `core/service-id.ts`                        | D8、D10、§6             |
| 安全细节      | 错误/日志脱敏、注册表权限、ui-response 幂等、notify 溢出、SSE 关闭未定义                                          | 固定错误文案、文件 0600、dialogId 404/409、通知合并、退出先关 SSE                                                                      | D1、D5、D6、D9          |
| 一致性        | token “一次性”；“浏览器不传绝对路径”；`waiting` 落盘；转录 user 语义；`currentModel` getter 与“切模型=新会话”冲突 | token 改为“每次启动轮换”；路径改为“服务端不信任并重新校验”；`waiting` 仅运行时；user 存解析后指令；不改 getter，展示用 `session.model` | §0、D1、D2、D4、D7、D10 |

## 11. 放行与复审状态

- 本轮授权为 **修订 V6 设计并再次审查**，不等于 M1–M6 源码实施、真实模型调用或真实 SSH 放行。
- M1 准入：V6/PRD/TECH_SPEC 的交叉契约一致，V6 复审无未处理的阻塞项；M0 离线 SDK/worker/播种及关键不变量验证已有实际输出；后续阶段的测试方案已确定；最后由用户显式放行 M1。
- typecheck、npm test、pack 和浏览器手测是各实施阶段的**退出条件**，不是要求尚未获准的 M5/M6 在 M1 之前完成，禁止循环门禁。
- V6 复审状态：已完成安全配置、运行时恢复、产品兼容三路独立初审；八条反馈经主审核实，六项确认问题已修回，两项分别澄清非参与锁进程的支持边界和无认证 provider 的错误前提（同时保留元数据编辑语义）。回写位置见 §10 的复审处理表，主审闭环与文档校验证据见 tasks/todo.md Review；没有将独立初审的 BLOCK 结果改写为原稿已通过。
- 本次交付为 V6 文档修订及复审问题闭环；M0、真实 worker/浏览器链路和实现验收仍未执行，M1 仍需上述准入证据与用户明确放行。
