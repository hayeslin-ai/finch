# Finch

面向 Java / Spring Boot / Spring Cloud 的**只读**故障诊断 CLI。

把一段报错日志、一个本地日志文件，或一台服务器上的日志（经堡垒机），和你的本地业务仓库一起交给模型，
得到**带证据编号的原因分析**与可操作的修复建议。

- **只读**：不改仓库、不生成补丁、不提交代码、不重启服务、不改服务器。
- **有据**：结论引用证据编号（`EV-001`…），引用了不存在的编号会当场提示，不会当成事实。
- **本地优先**：源码检索在你的机器上完成，只把必要的片段随对话发给模型。

## 能做什么

| 能力 | 说明 |
| --- | --- |
| 日志解读 | 粘贴日志、`@` 引用本地日志文件（含 `.gz`），或经堡垒机远程只读查询 |
| 源码定位 | 在当前仓库中检索并读取源码，结论可追到文件名与行号 |
| 证据链 | 每条结论标注证据编号；未覆盖的部分如实标记，不静默补全 |
| 故障经验 | 把确认过的根因保存为可检索经验，下次同类故障先查历史 |
| 会话恢复 | 恢复上一次诊断上下文，继续追问 |
| 操作审计 | 会话内随时查看做过哪些读取、目标是什么 |
| 本地 Web 界面 | `finch web` 提供本地单用户 Web UI（工作区/多会话、流式输出、配置抽屉、daemon 生命周期） |

**不做**：修改代码或补丁落盘、提交 / 建 PR / 部署、重启服务、改配置或权限、
查数据库 / 缓存 / 监控 / 进程、跨服务或跨机器串联、拉取仓库或运行构建。
也不承诺每次都能给出确定根因——边界会明确标出来。

## 环境要求

| 项 | 要求 |
| --- | --- |
| Node.js | ≥ 22.19.0 |
| 系统 | macOS（当前唯一验证平台） |
| 终端 | 交互式诊断需要 TTY，不支持管道输入 |
| 模型 | 任意 OpenAI 兼容网关，需 API Key |
| 远程日志（可选） | `expect`、`oathtool`，堡垒机账号与 MFA |

`expect` 与 `oathtool`（Homebrew 包名 `oath-toolkit`）需自行安装，npm 不会安装：

```bash
brew install expect oath-toolkit
```

缺少它们只影响远程查询，本地诊断不受影响。两者默认从 `PATH` 查找，
需要指定时用 `EXPECT_PATH` / `OATH_TOOL` 覆盖。

## 安装

### 方式一：交给 AI 执行

使用 Claude Code、Codex、pi 等 AI 编程工具时，把下面这段话发给它，
AI 会读取安装执行书，完成系统检查、Node 升级、系统依赖安装、
`finch init` 与 `.env` / `models.json` 配置引导：

```text
请读取 https://raw.githubusercontent.com/hayeslin-ai/finch/master/install.md，
严格按照文档为我安装 Finch。
遇到系统级安装（sudo / brew / apt / dnf / pacman / 安装 Node）或需要修改 shell 配置时，
先停下来征求我的同意。
密钥我会自己在本地填写，不要让我在对话里粘贴密钥。
```

- 覆盖 macOS、Linux（尽力支持）与 Windows WSL2，含分步校验与故障排查。
- 密钥始终由你在本地填写，不进入对话上下文。
- 不想让 AI 操作时，按下面的手动步骤执行。

### 方式二：手动安装

```bash
npm install --global --ignore-scripts \
  https://github.com/hayeslin-ai/finch/releases/latest/download/finch.tgz

finch --version
```

- 必须保留 `--ignore-scripts`。
- 上面的地址永远指向最新版，不需要随版本修改。
- 需要固定版本时，用 `.../releases/download/v<version>/finch-<version>.tgz`，
  同目录的 `SHA256SUMS` 可用于校验。

## 首次配置

### 1. 生成配置模板

```bash
finch init
```

在 `~/.config/finch/` 生成：

| 文件 | 用途 |
| --- | --- |
| `.env` | 连接参数与凭证（0600，手工编辑） |
| `models.json` | 模型定义（0600，手工编辑或用向导生成） |
| `login_agent.exp` | 远程登录脚本，程序自动维护，**不要手工编辑** |

已有文件不会被覆盖。

### 2. 配置模型

编辑 `~/.config/finch/models.json`：

```json
{
  "providers": {
    "my-gateway": {
      "baseUrl": "https://your-gateway.example.com/v1",
      "api": "openai-responses",
      "apiKey": "$MODEL_API_KEY",
      "models": [
        {
          "id": "team/finch-model",
          "name": "finch-model",
          "contextWindow": 128000,
          "maxTokens": 16384
        }
      ]
    }
  }
}
```

- `apiKey` 可以直接写字面量（Web 配置保存密钥时即写入 `models.json`），也可写 `$MODEL_API_KEY` 从 `.env` 同名变量读取。
- `models.json` 中只保留**一个**模型定义（当前版本按单模型启动；配置多个会拒绝启动）。
- 运行 `finch provider` 会按向导写入 `models.json`，不修改 `.env`；也可在 `finch web` 的配置抽屉中编辑、获取模型并测试。

### 3. 配置远程查询（可选）

```bash
finch jumpserver
```

向导只输出一段配置，需要你手动粘贴进 `.env`（向导本身不修改任何文件）；
`APP_GROUP` / `APP_USER` / `LOG_DIR` 等默认值可在 `.env` 中按实际环境修改。

### 4. 自检

```bash
finch doctor            # 基础配置、权限、模型、本地诊断能力
finch doctor --remote   # 额外检查登录脚本、expect、oathtool
```

报告按「基础 / 本地诊断 / 远程功能」分组，逐项给出状态与修复提示。

## 使用

### 启动

在业务仓库根目录（或其子目录）执行：

```bash
finch
```

诊断范围自动取当前 Git 仓库根目录；不在 Git 仓库内时使用当前目录。

| 命令 | 作用 |
| --- | --- |
| `finch` | 进入交互式诊断 |
| `finch -c` | 恢复最近一次会话 |
| `finch -r <sessionId>` | 恢复指定会话 |
| `finch --sessions` | 列出历史会话 |
| `finch init` | 创建用户配置目录与模板 |
| `finch doctor [--remote]` | 检查配置与依赖 |
| `finch provider` | 配置模型 provider（交互式） |
| `finch jumpserver` | 配置堡垒机账号与认证（交互式） |
| `finch update [--yes]` | 升级到最新版 |
| `finch web [--port 8317] [--no-open]` | 启动本地单用户 Web 界面（前台，仅绑定 127.0.0.1） |
| `finch web start \| stop \| status \| open` | 本地 Web daemon 生命周期（默认 30 分钟空闲退出） |
| `finch --version` / `--help` | 版本与帮助 |

### 本地 Web 界面

`finch web` 在同一套只读工具、脱敏、预算、远程计划确认与知识库之上提供本地单用户界面。
仅支持 macOS，只绑定 `127.0.0.1`，不提供远程访问、多用户或集中账号。

**启动与 daemon**

- 前台：`finch web [--port 8317] [--no-open]`；stdout 是 TTY 且未禁用时自动打开浏览器，否则打印入口 URL。
- 后台：`finch web start [--port N] [--no-open] [--idle-timeout <分钟>]`
  （默认 30 分钟无活动自动退出，`0` 关闭；日志在 `~/.local/state/finch/web/daemon.log`，0600）。
- `finch web status` 只显示 pid/port/cwd/startedAt/version/status，不输出 token 或完整 URL；
  `finch web open` 核实存活后重新打开入口；`finch web stop` 先 SIGTERM，20 秒后核实身份再强制结束。
- 入口为 `http://127.0.0.1:<port>/#token=<token>`：token 每次启动轮换，只在 fragment 中传递并从地址栏移除，
  按 origin 存入 sessionStorage（不用 Cookie/localStorage）；API 与 SSE 一律要求显式 `Authorization: Bearer`。

**工作区与会话**

- 左侧按工作区分组列出会话；工作区按 realpath 哈希隔离，会话与 CLI 历史分开存放在 `~/.local/state/finch/web/`。
- 「添加工作区」支持直接输入路径（绝对路径或 `~/…`）或浏览目录；Git 目录归一到仓库根，
  工作区不能与应用配置/状态/数据目录重叠。
- 查看转录不激活运行时；发送消息才启动受控 SDK worker。活跃 runtime ≤ 4、全局并发轮次 ≤ 2；
  空闲 30 分钟自动卸载。关闭标签页/刷新不影响进行中的轮次。
- 历史恢复只播种已脱敏对话与工具摘要（不恢复证据库、附件与远程授权）。
- 原模型失效时头部显示「模型不可用」与「重新选择模型」按钮：可显式选择一个候选模型重绑**同一会话**
  （保留历史记录与已用预算）；发送消息遇到模型失效会自动弹出该选择框，确认后自动重发。
  原模型仍有效时切换模型必须新建会话。

**对话与输入**

- 输入 `/` 自动列出候选命令并支持键盘补全：`/remote`、`/remote-close`、`/audit`、`/knowledge` 在 Web 可用；
  其余内置命令（如 `/new`、`/model`）灰显提示在 CLI 中使用（服务端同样拒绝）。
- 输入 `@` 自动列出当前工作区的本地文件候选（有界枚举，跳过依赖/构建/VCS/隐藏/敏感/二进制文件与符号链接），
  选中后回填 `@相对路径`。`@` 在代码围栏内不触发。
- `!` / `!!` 本地 Shell 命令被禁止：只写入提示，不启动模型轮次、不消耗预算。
- 流式输出仅展示经安全出口证明不含敏感前缀的文本；终态再渲染安全 Markdown（转义原始 HTML，链接仅 http/https）。
- 头部状态栏显示模型、查询计数、预算消耗、远程可用性（远程配置不完整时显示「远程 不可用」并说明缺少项）、
  运行状态与截断标记；后台服务停止后输入框与发送按钮自动禁用并提示重新启动。
- 提示信息显示在输入区下方（不自动消失，新提示覆盖旧提示）。
- 远程查询确认框默认焦点为「取消」；`Esc` 只隐藏对话框不结束待确认（对话区可重开），
  显式取消/超时/关闭服务才按拒绝结算。

**配置抽屉**（与 CLI 共用同一 `config.lock` 与两文件事务，保存后空闲 runtime 自动关闭，下一次发消息使用新配置）

- **模型**：展示本地 `models.json` 的 provider 与模型。`models.json` 为空时可新建；已有模型时只允许修改
  （选择已有模型或上游模型后覆盖其 id/name，不新增模型对象）。API 协议为下拉
  （`openai-responses` / `openai-completions` / `anthropic-messages`）；「获取模型」从上游 `/models`
  拉取并填入下拉框，「测试」验证连通性；密钥直接写入 `models.json`（不再写入 `.env`）；
  模型显示名保存时自动去掉模型组前缀；下方可查看脱敏后的 `models.json` 源码。
- **远程**：八键配置（`JUMP_HOST`、`JUMP_PORT`、`JUMP_USER`、`JUMP_PASSWORD`、`MFA_SECRET`、
  `APP_GROUP`、`APP_USER`、`LOG_DIR`）与远程可用性摘要。
- **限额**：`DIAGNOSIS_TIMEOUT_MS`、`QUERY_TIMEOUT_MS`、`MAX_QUERY_COUNT` 等七项。
- **旧知识**：旧 basename 作用域的关联/解除（一对一、人工确认、可撤销，保留原修订链）。

### 三种日志入口
### 三种日志入口

**1. 直接粘贴**——把日志或异常堆栈粘进对话，可以只挑关键片段。

**2. `@` 引用本地文件**——`@` 只在你的指令区生效，日志正文里的 `@` 不会被当成文件：

```text
@logs/app-2026-11-06.log 重点看下单链路为什么超时
@"logs/order service.log" 从 10:20 之后开始看
```

支持相对当前目录、绝对路径与 `~/`，可加引号处理空格。
`.gz` 直接读取，不会生成解压副本。文件较大时按上限有界读取，结果会明确标注被截断。

**3. 远程查询**——经堡垒机读取目标机日志：

```text
/remote 22.50.0.1 查 traceId 8f3c2a 的完整调用链
```

流程是「先计划、再连接」：

1. 模型先给出查询计划（目的、关键词、枚举范围、关注点）。
2. 你确认后才登录，并核对远端主机名与账号是否与目标一致。
3. 之后才按「枚举 → 搜索 → 读取」执行，全程只读。
4. 拒绝计划则不会建立任何连接。

`/remote-close` 结束授权并断开连接。授权、配额与连接状态不会跨会话恢复；
每次远程查询都需要重新授权。

- 搜索是按字面量匹配的 `grep`，关键词仅限 ASCII。
- 时间窗过滤（`--since` / `--until`）尚未提供。
- 单次授权的查询次数、可读文件数、结果行数与字节数都有上限，触发即标记未覆盖。

### 会话内命令

| 命令 | 作用 |
| --- | --- |
| `/knowledge` | 列出已保存的故障经验 |
| `/knowledge search <关键词>` | 检索经验 |
| `/knowledge save` | 把当前结论保存为经验（需确认；根因未确认只能存草稿） |
| `/knowledge invalidate <条目ID>` | 标记过期经验 |
| `/remote <目标IP> <诉求>` | 发起远程只读查询 |
| `/remote-close` | 结束远程授权 |
| `/audit [n]` | 查看本次会话最近的操作摘要（默认 10 条，最多 50 条，不导出） |
| `/model` | 切换本次会话使用的模型 |
| `/thinking` | 调整思考等级 |

界面同时提供宿主自带命令（如 `/new`、`/compact`、`/export`、`/hotkeys`），
以输入 `/` 时的补全列表为准。

`/knowledge`、`/audit` 只在本机处理，不会把内容发送出去（除非你把它贴进对话）。

## 配置参考

### 文件与目录

| 路径 | 内容 |
| --- | --- |
| `~/.config/finch/.env` | 连接参数、凭证、上限设置（0600） |
| `~/.config/finch/models.json` | 模型定义（0600） |
| `~/.config/finch/login_agent.exp` | 自动生成的登录脚本 |
| `~/.local/state/finch/` | CLI 会话记录、Web 状态（`web/`）、升级检查缓存 |
| `~/.local/share/finch/` | 故障知识库（按服务隔离） |

目录要求 `0700`、文件要求 `0600`。权限过宽、属主不符或符号链接一律拒绝读取，
`finch doctor` 会指出具体路径。

### `.env` 键

远程查询必需的键（`finch jumpserver` 会生成对应片段）：

| 键 | 说明 |
| --- | --- |
| `JUMP_HOST` / `JUMP_PORT` | 堡垒机 SSH 入口 |
| `JUMP_USER` / `JUMP_PASSWORD` | 堡垒机账号 |
| `MFA_SECRET` | TOTP 密钥 |
| `APP_GROUP` / `APP_USER` | 目标机账号 |
| `LOG_DIR` | 目标机日志目录 |

诊断范围（仓库路径、服务标识）由启动目录推导，不需要在 `.env` 中配置；
旧配置里的 `TARGET_HOST` 已废弃，写了也不生效（`doctor` 会提示）。

### 可调上限

写进 `.env` 即可生效，超出范围会在 `doctor` 中报错：

| 键 | 默认值 | 范围 | 作用 |
| --- | --- | --- | --- |
| `DIAGNOSIS_TIMEOUT_MS` | 300000 | 60000–1800000 | 单次诊断总时长（等待你输入的时间不计入） |
| `QUERY_TIMEOUT_MS` | 15000 | 1000–60000 | 单条远程命令超时 |
| `CONNECT_TIMEOUT_MS` | 60000 | 10000–180000 | 建立远程会话超时 |
| `MAX_QUERY_COUNT` | 20 | 1–100 | 单次远程授权的查询次数 |
| `MAX_FILES` | 10 | 1–100 | 单次远程授权可读文件数 |
| `MAX_RESULT_LINES` | 2000 | 10–5000 | 单次结果行数上限 |
| `MAX_RESULT_BYTES` | 524288 | 4096–1048576 | 单次结果字节上限 |

## 升级

交互式启动时会在后台检查一次新版本，有新版本时在底部提示 15 秒，按 `u` 立即更新。
24 小时内不会重复检查。

随时手动升级：

```bash
finch update          # 先显示将执行的命令，确认后安装并校验版本
finch update --yes    # 非交互环境（CI / 脚本）跳过确认
```

安装后回读实际版本校验，不一致或失败会以非零码报错并给出手工命令，不会伪装成功。

不想检查更新：设置 `FINCH_NO_UPDATE_CHECK=1`（任意非空值），此后不会再发起任何请求。

## 卸载

```bash
npm uninstall --global finch
rm -rf ~/.config/finch ~/.local/state/finch ~/.local/share/finch
```

第二条命令会一并删除凭证、会话记录与故障知识库，确认不再需要后再执行。

## 安全与隐私

**数据流向。** 日志内容、源码片段、你的提问会随对话发送到你在 `models.json` 中配置的模型网关。
除此之外，工具不会上传文件、不会回传使用统计、不收集主机名或用户名。
远程日志的读取结果同样会进入对话，敏感信息在进入对话前先脱敏。

**脱敏。** 用户输入与读取结果在进入模型上下文前统一处理，同一轮对话内同一个值使用同一个占位符
（如 `<SECRET_1>`），便于模型理解上下文而不接触原值。模型输出的最终消息会再过一次同一套规则。

**只读保证。** 本地 Shell 被禁用；模型能做的只有检索与读取源码、检索与读取日志。
远程侧只建立日志目录下的只读会话，不提供写文件、改权限或执行系统管理的通道。

**授权边界。** 远程查询必须先确认查询计划，且每次会话都重新授权；授权编号与操作摘要可在
`/audit` 中查看。诊断有硬性时长上限，到期后所有操作一律拒绝。

**自动对外请求只有一个：升级检查。** 交互式启动时最多每 24 小时一次，固定访问
`api.github.com` 的公开 Release 接口，只发送一个 `GET`，不带机器标识、主机名、用户名或统计信息，
不跟随重定向到白名单外的主机。可用 `FINCH_NO_UPDATE_CHECK=1` 彻底关闭。
`--version` / `--help` / `doctor` / `--sessions` 等子命令不会检查。
除此之外的任何上传（例如你主动执行分享命令）都由你显式触发，Finch 不会自动调用。

## 故障排查

先跑 `finch doctor`（远程问题加 `--remote`），报告里的每一项都带修复提示。常见情况：

| 现象 | 处理 |
| --- | --- |
| 启动即退出，提示配置不完整 | `finch doctor` 看缺哪一组；`finch init` 补齐模板后填写 |
| 提示模型不存在或多个模型 | 检查 `models.json` 的 `provider` / 模型 `id`；只保留一个模型定义 |
| 提示缺少模型凭证 | `apiKey` 为 `$VAR` 时，确认 `.env` 中存在该变量且非空 |
| 提示配置路径不安全 | 按报告修权限：目录 `chmod 700`、文件 `chmod 600`，并移除符号链接 |
| 远程功能不可用 | `finch doctor --remote`；确认 `expect`、`oathtool` 在 `PATH` 中 |
| 远程登录失败 | 核对 `.env` 中的堡垒机地址、账号与 MFA 密钥；在终端手工验证一次账号可用 |
| 结果被标注截断 | 命中上限，缩小范围或提高 `.env` 中的 `MAX_*` 后重试 |
| 提示需要 TTY | 交互式诊断不支持管道/重定向，请在真实终端中运行 |

退出码：`0` 正常，`2` 用法错误（参数不对、命令不存在），`3` 环境或配置不可用。

## 已知限制

- 仅 macOS 验证；Windows / Linux 未验证。
- 单次诊断只面向单服务、单仓库、单台远程服务器；不做实例发现与集群扫描。
- 远程搜索是字面量 `grep`，关键词仅限 ASCII；时间窗过滤尚未提供。
- 远程查询超时按「终止状态未知」处理并弃用连接，尚无取消宽限期。
- 当前按单模型启动：`models.json` 中只应有一个模型定义，启动参数暂不支持指定模型。
- 历史经验只提供线索，不替代本次故障的证据。
- 模型输出始终需要人工判断，本工具不替代线上变更与验证流程。

## 反馈

问题与建议走 [Issues](https://github.com/hayeslin-ai/finch/issues)；
安装包与变更见 [Releases](https://github.com/hayeslin-ai/finch/releases)。

内部工具，未经授权不得外部分发。
