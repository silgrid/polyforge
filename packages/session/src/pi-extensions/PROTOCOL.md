# Pi 扩展与主机之间的协议（protocol 2）

两个扩展：`bg-tasks`（后台 shell 任务，和提问工具 `ask_question`）和 `subagents`（`Agent` 子代理、`steer_subagent` 插话、
`get_subagent_result` 取结果）；另有授权点不是「全部放行」时才加载的访问策略扩展 `policy`（§12）。本文件是扩展一侧的约定，
供主机（`adapters/pi.ts`、`pi-extensions.ts`、`host.ts`）和页面对接。来源与许可证见 `SOURCE.md`。

## 1. 加载

- Bundle 里的位置：`station/pi-extensions/bg-tasks/index.ts`、`station/pi-extensions/subagents/index.ts`
  （从源码运行时是 `packages/session/src/pi-extensions/…`，同一相对路径）。
- 只由主机在**原生** Pi 会话上用 `-e <绝对路径>` 加载；不装进 `~/.pi/agent`。`-ne/--no-extensions`
  不影响显式的 `-e`。
- `--tools` 白名单会挡掉扩展工具，所以原生会话的白名单必须加上这 7 个名字：
  `bg_run,bg_status,bg_output,bg_stop,Agent,steer_subagent,get_subagent_result`。
- `ask_question`（向用户提问）由 `bg-tasks` 在 `session_start` 时注册，不在加载时：操作者自己的扩展也有同名工具时，加载时注册会让
  Pi 报冲突并退出，`session_start` 时注册则用主机自带的这个。启动智能体（环境里 `PF_ACTOR=butler`）没有它，启动智能体按手册用正式的
  owner 问题问人。它的名字已在内置工具清单里，所以不在上面 7 个里，也不进握手的 `tools`。
  Pi 的对话框只能带文字，所以它只发一个 `ui.input`，`placeholder` 是 `{"polyforgeQuestions":[{question,header?,multiSelect?,options:[{label,description?}]}]}`；
  主机（`pi-extensions.ts` 的 `piQuestions`）认出这个开头，换成 `questions` 请求给页面，答案以 JSON 字符串数组交回，按问题顺序每题一个。
  读不出问题的（例如选项名是空的），主机马上回取消，工具回「The user did not answer.」。
- 授权点（`packages/session/src/access`）决定原生会话的启动参数（`adapters/pi.ts`）：
  - 「全部放行」（或没有授权点）：内置工具 `read,bash,grep,find,ls,edit,write,ask_question` 加上面 7 个，argv 与 dev.30 逐字节相同，
    不加载策略扩展；Bundle 扩展加载失败时，本会话与之后的会话不带它们重来一次（自检记录）。
  - MCP：`~/.pi/agent/mcp.json` 的 `mcpServers` 里有服务、又没有不许联网时，不带 `--no-mcp`，`--tools` 末尾加 `codemode`
    （Pi 默认经它调用 MCP 工具）；其余情况带 `--no-mcp`、没有 `codemode`。步骤会话和子代理（§8）总带 `--no-mcp`。
  - 其他软约束点：`--tools` 用编译出的内置工具（`files: read-only` 去掉 `edit`、`write`）加上面 7 个，Bundle 扩展的 `-e` 之后再加
    `-e <pi-extensions/policy/index.ts>`，环境里放 `PF_PI_POLICY`（§12）。
    **启动失败（包括策略或 Bundle 扩展加载失败）就是本会话失败，不退回不带扩展启动**（Bundle 扩展的失败照样记进自检，之后的会话不再带它们，但仍带策略）。
  - 主机自己的环境里即使有 `PF_PI_POLICY` 也会被删掉：只有软约束点的启动才设置它们。
- 工作项步骤的 Pi（pf 自己的 agent 目录，环境里有 `PF_STEP`）只加载 `subagents`，不加载 `bg-tasks`。
- 终端里的 `pi` 不加载：加载点只有主机原生会话（`adapters/pi.ts` 的 `nativeArgs`）、步骤会话，以及策略下的子代理（§8、§12.4）。
- 环境变量 `POLYFORGE_SUBAGENT=1` 时 `subagents` 什么都不注册、不发握手：子 Pi 的环境带着它（§8），
  所以子代理即使在 bash 里自己跑 `pi -e …/subagents/index.ts` 也起不了子代理。主机自检与原生会话不带它。
- 兼容：Pi 1.4.0 与 1.7.0 都实测过（`test/native.test.ts`）。扩展只用两版类型定义里都有的 API：
  `registerTool`（`name/label/description/promptSnippet/promptGuidelines/parameters/executionMode/execute`，
  参数用普通 JSON Schema）、`on('session_start'|'session_shutdown')`、`sendMessage(…, {deliverAs:
  'followUp', triggerTurn: true})`、`appendEntry`、`getThinkingLevel`；上下文上的 `cwd`、`mode`、`model`、
  `isIdle()`、`ui.notify`、`ui.select`、`ui.input`、`sessionManager.getSessionId()`。不引入 Pi 以外的依赖（只用 Node 内置模块）。
- 扩展不注册任何命令（命令会出现在 `get_commands`，进而出现在页面的斜杠菜单里）。

## 2. 握手

`session_start` 时，**仅在 RPC 模式**下，每个扩展发一条 `ctx.ui.notify(text, 'info')`，主机收到
`extension_ui_request{method:'notify', message:text}`，`text` 是 JSON：

```json
{"polyforgeExtension":"bg-tasks","protocol":2,"version":"2.0.0","tools":["bg_run","bg_status","bg_output","bg_stop"]}
{"polyforgeExtension":"subagents","protocol":2,"version":"2.0.0","tools":["Agent","steer_subagent","get_subagent_result"]}
```

Pi 在读 stdin 之前跑完 `session_start`，所以两条握手都先于第一条 RPC 响应到达。主机吞掉它们，
不转给页面。`protocol` 变了表示本文件有不兼容的改动；主机严格比对 protocol 和工具清单，对不上就自检失败、
自动降级（不写兼容代码：扩展与主机同在一个 Bundle 里）。protocol 2 相对 1：子 Pi 改为 RPC 模式、
新增 `steer_subagent`/`get_subagent_result`、前台 agent 也写 entry、`inbox/`、`polyforge.subagent-steer`。

握手之后，`subagents` 还用同一种 `notify` 报后台 agent 的进度（§5），主机同样吞掉，不当成对话框。

## 3. 数据目录

根目录固定为 `~/.pi/agent/polyforge/`（`HOME` 下；主机启动 Pi 前删掉了 `PI_CODING_AGENT_DIR`）。
所有路径段（Pi 会话 id、任务 id、agent id）都校验为单个普通段 `^[A-Za-z0-9][A-Za-z0-9._-]*$`。

```text
~/.pi/agent/polyforge/
├── settings.json        主机发布的子代理设置 {"subagents": {enabled, limit, model, default?}}（§9.3、§10；只有主机写）
├── agents/<name>.md     自定义子代理类型，Pi 与 Claude Code 共用（§10；页面或用户写，扩展只读）
├── claude-agents.json   主机把带 claude-tools 的类型编译成 Claude 的 --agents 文件（§10.4；只有主机写）
├── claude-subagents.json  Claude 子代理设置（packages/settings/src/claude-subagent-settings.ts；只有主机写）
├── bg-tasks/<piSessionId>/<taskId>/
│   ├── task.json        任务记录（BgTaskInfo，含 notified）
│   └── log              stdout+stderr，上限 64 MiB
└── subagents/<piSessionId>/<agentId>/
    ├── <时间戳>_<agentId>.jsonl   子 Pi 的会话文件（子会话记录）
    ├── agent.json       记录（与 entry 相同；前台、后台 agent 都写）
    └── inbox/           主机的插话请求（§7.1）：<uuid>.req.json → 扩展回 <uuid>.ack.json
```

隔离的子代理（§11）的 worktree 不在这个根目录下，而在仓库所属的已登记工作空间（主机经 `PF_STATION_WORKSPACES`
传入路径列表）的 `.polyforge-worktrees/<仓库名>-<id8>/`。

`<piSessionId>` 就是主机给原生会话的 `--session-id`（主机会话 id）。主机读文件前必须确认路径
（realpath 后）落在这个根目录内；`logPath` 恒等于 `<根>/bg-tasks/<sid>/<id>/log`，`sessionFile` 恒在
`<根>/subagents/<sid>/<agentId>/` 下。

## 4. 扩展 → 主机：custom entry

每次**状态变化**写一条 `pi.appendEntry(customType, data)`，主机收到
`entry_appended{entry:{type:'custom', customType, data}}`；entry 也持久化在父会话文件里。

### 4.1 `polyforge.bg-task`（键：`id`）

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | string | 任务 id（UUID） |
| `sessionId` | string | Pi 会话 id |
| `toolCallId` | string | 启动它的 `bg_run` 调用，用来对应对话里的卡片 |
| `command` | string | `/bin/sh -c` 的命令行 |
| `cwd` | string | 会话 cwd |
| `status` | `running`\|`succeeded`\|`failed`\|`stopped`\|`interrupted` | |
| `startedAt` / `endedAt` | number / number\|null | 毫秒时间戳 |
| `exitCode` / `signal` | number\|null / string\|null | |
| `reason` | `log-limit`\|`stopped`\|null | 日志超限被停 / 被停止 |
| `bytesWritten` | number\|null | 日志字节数 |
| `logPath` | string | 日志绝对路径 |
| `wrapperPid` | number | 包装进程 pid，也是进程组 id |
| `wrapperStart` | number\|null | 包装进程 starttime（`/proc/<pid>/stat` 第 22 字段；Mac 上是 `ps -o lstart=` 的秒数） |

写入时机：`bg_run` 在包装进程装好 SIGTERM 处理后写 `running`；结束写终态（模型调用 `bg_stop` 时立即写
`stopped`）；`session_start` 把本会话遗留的 `running` 记录（包装进程已不在）写成 `interrupted`（不唤醒）；
`session_shutdown` 在停止进程组之前同步把仍在跑的写成 `stopped`（不唤醒）。

### 4.2 `polyforge.subagent`（键：`agentId`，前台、后台 agent 都写）

| 字段 | 类型 | 说明 |
|---|---|---|
| `agentId` | string | UUID，也是子 Pi 的 `--session-id` |
| `sessionId` | string | 父 Pi 会话 id |
| `toolCallId` | string | 启动它的 `Agent` 调用 |
| `description` | string | 3–5 词的描述 |
| `subagentType` | `general-purpose`\|`explore` | |
| `background` | boolean | 是否后台 agent |
| `status` | `running`\|`completed`\|`failed`\|`stopped`\|`interrupted` | |
| `startedAt` / `endedAt` | number / number\|null | |
| `sessionFile` | string\|null | 子会话文件（扩展启动子 Pi 后用 RPC `get_state` 取得；`running` entry 一般已带上） |
| `childPid` | number | 守护进程 pid（也是进程组 id）；主机停止时发 SIGTERM 给它 |
| `childStart` | number\|null | 守护进程 starttime |
| `error` | string\|null | 失败/停止的原因（≤1 KiB） |
| `worktree` | object? | 只有 `isolation: "worktree"` 的 agent 有（§11.3）：`{repo, path, branch, base, cwd, state, changes?, error?}` |

写入时机：拿到 `sessionFile` 后写 `running`（后台 agent 在工具返回前；前台 agent 在第一条进度之后，工具结束前
一定有终态）；守护进程退出后写终态；`session_start` 把本会话遗留的 `running` 记录（守护进程已不在）写成
`interrupted`。`session_shutdown` 自己不写：它停止每个子进程（先 RPC `abort`、关 stdin，约 1 秒内没退出再由守护
进程 SIGTERM 子 Pi，5 秒宽限后 SIGKILL 整组），`stopped` 在守护进程退出之后才写（不唤醒）。
主机在 EOF 后 3 秒 SIGKILL Pi（`adapters/pi.ts`），子 Pi 退得慢时这条 `stopped` 可能写不出来，记录停在
`running`，下次 `session_start` 把它写成 `interrupted`。

### 4.3 映射到 `background_task`（`pi-extensions.ts` 的 `piBackgroundTask()`）

状态和字段的映射在主机的 `piBackgroundTask()`；之后 `tool-projection.ts` 的 `backgroundTask()` 只做校验和截断。

| entry | `taskId` | `kind` | `label` | `status` 映射 | `detail` |
|---|---|---|---|---|---|
| `polyforge.bg-task` | `id` | `bash` | `command` | running→running，succeeded→completed，stopped→stopped，failed/interrupted→failed | `output` |
| `polyforge.subagent` | `agentId` | `agent` | `description` | running/completed/stopped 原样，failed/interrupted→failed | `transcript` |

`polyforge.subagent` 映射出的 `running` 任务另带 `steerable: true`（主机 → 页面的能力协商：页面只在任务带这个
字段时显示插话框，并且只有这时才调插话路由，§7.1；旧主机不发、旧页面的白名单丢掉它，两边都不需要兼容代码）。
前台 agent 也因此进入页面的运行中列表，详情抽屉里能插话。
隔离的 agent 另带 `worktree: {path, branch, state}`（§11.4；`tool-projection.ts` 校验分支名 `polyforge/agent-…` 和绝对路径）。

`toolKey` 由主机按 `toolCallId` 找到对应卡片。只要某条工作的最新 entry 是 `running`，就说明运行时
里还有后台工作（`permissionsBusy()`）。

### 4.4 `polyforge.subagent-steer`（每条插话一条，只记录）

| 字段 | 类型 | 说明 |
|---|---|---|
| `agentId` / `sessionId` | string | 被插话的 agent、父 Pi 会话 |
| `by` | `model`\|`user` | `model`：父模型调用 `steer_subagent`；`user`：页面经主机 inbox 发来（§7.1） |
| `text` | string | 插话正文（≤1 KiB，原文最多 8 KiB） |
| `at` | number | Pi 接受进队列的时间（毫秒） |
| `disposition` | `queued` | Pi 已排进它的插话队列 |

主机不映射它（不是后台工作）。页面插话不实时告诉父模型：后台 agent 的结束通知、前台 agent 的工具结果末尾
附上「期间用户的插话」（最近 3 条，每条 ≤1 KiB，§6）。

## 5. 扩展 → 主机：`Agent` 的工具事件

`tool_execution_update` / `tool_execution_end` 的 `details`（`details.kind === 'polyforge-subagent'`）：

```ts
{
  kind: 'polyforge-subagent', agentId, subagentType, description,
  background: boolean, status: 'running'|'completed'|'failed'|'stopped',
  toolCount: number, tools: {name, status: 'running'|'success'|'error', args?}[] /* 最近 12 个，args 已裁剪、去掉密钥类字段 */,
  result?: string /* ≤1 KiB，终态才有 */, error?: string, startedAt: number, endedAt?: number, sessionFile?: string,
}
```

- 形状满足 `subagentProjection()`；主机可把每条 update 转成 `subagent_update{toolCallId, toolName:'Agent', agent}`。
- 每条 update（content + details）≤ 6 KiB，所以主机 8 KiB 的 `boundedToolResult` 不会丢掉 details。
  前台 agent 结束前会再发一条终态 update（`completed`/`failed`/`stopped`）。
- `tool_execution_end` 的 result 正文是子 agent 的完整答复（≤32 KiB），可能超过 8 KiB：要 details 的话，
  在 `boundedToolResult` 之前取。前台失败或被停止时工具抛错（`isError: true`），正文是原因。
- 后台 agent 的工具立即返回，`details.background === true`、`status === 'running'`。Pi 不转发已返回的调用的
  update，所以之后每次变化（含终态和 `result`）由扩展发一条 `notify`（通道同 §2），`text` 是
  `{"polyforgeAgent": <原调用的 toolCallId>, …上面的 details}`；主机的 `piBackgroundAgent()` 把它变成 `subagent_update`。
- 前台 agent 的结果正文（成功时）或错误原因（失败/停止时）末尾附上期间页面发来的插话（§4.4），格式同 §6。

### 5.1 前台还是后台

`run_in_background` 不写就是后台；`false` 是前台：这一轮等到它结束。会话和工作流步骤同一条规则。派完就结束这一轮，每个 agent
结束时的通知（§6）各开新的一轮；没有阻塞等结果的工具。步骤的一轮结束后，还有后台 agent 在跑就不收场：进程留着，中途来的信照常
开一轮处理，最后一个 agent 结束、它唤醒的那一轮也做完，步骤才收场（`packages/session/src/service/turns.ts` 的 `finish`）。

### 5.2 `steer_subagent`

`steer_subagent{agent_id, message}`（模型工具）：成功时结果正文
`Steer queued for agent <id>. It reaches the agent after its current step ends, …`，
`details: {kind:'polyforge-subagent-steer', agentId, disposition:'queued'}`。失败时工具抛错（`isError`），正文是英文原因：
message 空或超过 8 KiB；`agent_id` 不是本会话起过的 agent（`no agent … was started in this session`）；
已结束（`has already finished (<status>)`，也包括正在停止、正在收尾）；由另一个 Pi 进程运行（`run by another Pi process`）。

## 6. 扩展 → 模型：唤醒

后台任务或后台 agent 结束时（含被主机停止；不含模型自己调用 `bg_stop`、`interrupted` 和 shutdown），扩展等到 `ctx.isIdle()`
（每 500 ms 查一次，最多 10 分钟），再 `pi.sendMessage({customType, content, display: true, details},
{deliverAs: 'followUp', triggerTurn: true})`。空闲时这会**开一轮新的 run**（`agent_start` 之前没有主机的
prompt）；10 分钟后会话仍忙则作为 follow-up 排队。每条工作只唤醒一次。模型自己调用 `bg_stop` 时只写
`stopped` entry、不唤醒：`bg_stop` 的返回值已经告诉它任务停了。

通知正文里的 id 是完整 id（UUID），`bg_output`、`bg_status`、`bg_stop` 直接可用。

| customType | `details` | 正文 |
|---|---|---|
| `polyforge.bg-task-notification` | `{taskId, status}` | `Background task \`<taskId>\` succeeded\ncommand: … · exit code 0 · duration 1.2s · log: …` |
| `polyforge.subagent-notification` | `{agentId, status}` | `Background agent \`<agentId>\` (<type>) completed: <description>\nduration … · transcript: …\n\nResult:\n<≤32 KiB>`，有页面插话时末尾再加 `\n\nThe user steered this agent N times while it ran (it followed these instructions too):\n- <插话>`（最近 3 条，更早的写条数） |

主机收到的是 `message_start/message_end{message:{role:'custom', customType, content, display, details}}`；
页面把它投影成一行 notice，留在原位：被唤醒的这一轮没有用户消息，接在上一轮后面续写（不另起一轮、不另起头），
它的回复成为这一轮的最终回答。

## 7. 主机 → 扩展：停止与读取

- **停止**：主机先读进程的 starttime（同 `wrapperStart` 的读法），与 entry 的 `wrapperStart` / `childStart` 一致才向
  `wrapperPid` / `childPid` 发 **SIGTERM**（只发给这个 pid，不发给进程组）。
  - 后台任务：包装进程上报 `stopped` 并 SIGKILL 整组 → 扩展写 `stopped` entry 并唤醒模型（模型自己调用
    `bg_stop` 时不唤醒，见 §6）。
  - 后台 agent：守护进程把 SIGTERM 转给子 Pi（Pi 会先停掉自己的工具进程），5 秒宽限后 SIGKILL 整组 →
    `stopped` entry 并唤醒。（扩展自己停 agent——父会话 Stop、shutdown——时先走 RPC：`clear_queue`、`abort`，
    子 Pi 停下这一步后关 stdin，子 Pi 有序退出；等不到才由守护进程 SIGTERM/SIGKILL。）
  - 发信号前 starttime 对不上，表示进程已结束、pid 已被复用：不要发。
- **读日志**（`pi-background.ts` 的 `piBackgroundOutput()`）：直接读 `logPath`，返回
  `{text, startByte, endByte, totalBytes}`——截止到字节 `before`（缺省为日志末尾）的至多 8 KiB，按完整 UTF-8
  字符裁切；用上一页的 `startByte` 作 `before` 向前翻页。不是 `bg_output` 的格式化文本。
- **读子会话**：`sessionFile` 是普通 Pi 会话 JSONL，只读。插话送达后在子会话里是一条普通 user 消息。

### 7.1 插话（页面 → 主机 → 扩展）

页面 `POST /api/sessions/<id>/background/<agentId>/steer`，body `{"message": string}`（去掉首尾空白后 1–8192 字节）。
鉴权与其他会话路由相同（登录 cookie）。主机（`apps/station/src/faces/sessions.ts` → `pi-steer.ts`）依次检查：Pi 会话、正在运行且
`steerable` 的 `agent` 任务、`agent.json` 属于这个会话且 `running`、`childPid` 的 starttime 对得上、
`inbox/` realpath 后就是它自己。然后：

1. 写 `inbox/<uuid>.tmp`（`wx`、0600）再 rename 成 `<uuid>.req.json`，内容 `{"message"}`；
2. 扩展（fs.watch，另每秒扫一次）读到后**先删请求**，再走与 `steer_subagent` 同一段代码，写
   `<uuid>.ack.json`：`{"disposition":"queued"}` 或 `{"error":"ended"|"not-steerable"|"invalid","message"}`；
3. 主机每 50 ms 查回执，最多 5 秒；读到就删掉回执并回页面。

| 结果 | HTTP | body |
|---|---|---|
| 已排队 | 200 | `{ok:true, disposition:'queued'}` |
| 没有运行中的可插话 agent / 已结束 / 进程不在 / 没有 inbox / 扩展回 `ended`、`not-steerable` | 409 | `{error, ok:false, outcome:'refused'}` |
| body 不对 / 扩展回 `invalid` | 400 | `{error, ok:false, outcome:'refused'}` |
| 5 秒内请求一直没被取走：主机删掉请求（确定没送达） | 409 | `{error:'子 agent 没有响应，插话未送达。', ok:false, outcome:'refused'}` |
| 请求已被取走但 5 秒内没有回执 | 504 | `{error}`（结果未知，页面提示去看子会话记录） |
| 非 Pi 会话 / 会话不存在 / 路径段非法 | 404 | |

扩展在每次运行开始时建 `inbox/`（里面已有的请求是更早一次运行的，直接回 `ended`），运行结束时停止监听并把剩下的
请求回 `ended`；目录保留，随会话删除（`removePiBackground`）。

**送达时机**（Pi 自己的队列，`set_steering_mode all`）：不打断正在流式的回复，也不打断正在跑的工具；当前这一步的
工具都跑完后、下一次调模型前，这期间排队的插话一次全部送达。子代理在最后一步（不再调工具）时收到的插话，Pi 会留在
队列里不处理：扩展在 `agent_settled` 时用 `clear_queue` 取回，连同这时新到的插话合成一条 `prompt` 再跑一轮；
没有剩余才结束（关 stdin）。从关 stdin 起插话一律回 `ended`。

不走 RPC 命令（`prompt "/…"`）：命令会进斜杠菜单。

## 8. 生命周期

- 后台工作活不过启动它的 Pi 进程：包装进程/守护进程每 250 ms 比较父 pid，Pi 一死就杀掉整组；
  `session_shutdown`（退出、reload、换会话）停掉全部并写 `stopped`（后台 agent 的 `stopped` 在子进程退出后
  才写，见 §4.2）。
- 每会话最多 4 个后台任务；同时运行的 agent 数见 §9.3。
- 子 Pi 的 stdout 一行超过 32 MiB（与主机读 Pi RPC 的上限相同）时，扩展不再往下读、停掉子进程，
  这次运行记为 `failed`。
- 子 Pi 的参数：`--mode rpc --session-dir <agent 目录> --session-id <agentId> --no-extensions
  --no-skills --no-prompt-templates --no-mcp --no-approve --offline --tools <profile> --model
  <父会话模型> --thinking <父会话思考等级> --append-system-prompt <profile 提示词>`；环境另加
  `POLYFORGE_SUBAGENT=1`。`--no-extensions` 与 `--tools <profile>` 保证子代理既拿不到 `Agent`、
  `steer_subagent`、`get_subagent_result`，也拿不到后台任务；`POLYFORGE_SUBAGENT` 挡住它在 bash 里自己 `pi -e` 加载本扩展。
- 父会话在策略下（环境里有 `PF_PI_POLICY`）时，子 Pi 在 `--offline` 之后多一个 `-e <pi-extensions/policy/index.ts>`，
  环境照样继承 `PF_PI_POLICY`；隔离 worktree 的子代理（§11）在 `files: workspace` 下把 `writeRoots`
  换成它自己的 worktree cwd，`read-only` 不变（`subagents/runtime.ts` 的 `childArgs`/`childEnv`，§12.4）。没有策略时参数不变。
- 子 Pi 的 stdin 是扩展经守护进程写 RPC 命令的管道。启动顺序：`set_steering_mode all` → `get_state`（取
  `sessionFile`）→ `prompt`。`agent_settled` 后队列为空就关 stdin（Pi 约 10 ms 内 exit 0）。退出码 0 但没走到
  这一步（自己退了）记为 `failed`；守护进程意外死掉时扩展关掉 stdin 并 SIGKILL 剩下的进程组。
- profile：`general-purpose`（`read,bash,edit,write,grep,find,ls`，默认）、`explore`
  （`read,grep,find,ls,bash`，提示词要求只读）。

## 9. 继续运行、读取结果与子代理设置（SA2）

实现：`subagents/resume.ts`、`subagents/result.ts`、`subagents/records.ts`、`subagents/settings.ts`，接线在 `runtime.ts`
（`execute`、`result`）。主机与页面不用为 §9.1、§9.2 改动：卡片参数里多一个 `resume`，结果是普通工具结果。

### 9.1 `Agent{resume: <agentId>}`

- 继续本会话一个**已结束**的 agent：子 Pi 用同一个 `--session-dir <agent 目录> --session-id <agentId>` 再起，
  Pi 打开同一个会话文件续写，新的 `prompt` 接在它的完整历史后面（Pi 1.4.0、1.7.0 实测）。`agentId` 不变。
- 模型与思考等级与新建 agent 相同：缺省用**父会话当前的**（owner 12-02），「子代理模型」设为主机默认回退链时用它解析出的（§9.3）；profile 用它第一次运行时的
  （`agent.json` 的 `subagentType`），`subagent_type` 省略或相同，否则拒绝。前台还是后台同 §5.1。
- 依据 `agent.json`（dev.26 起前台、后台都写）。拒绝（工具出错，正文给模型）：
  | 情况 | 正文开头 |
  |---|---|
  | 不是单个路径段 | `Agent: resume must be the id of an agent this session started` |
  | 本会话没有 | `Agent resume: no agent <id> was started in this session.` |
  | 别的会话的 | `Agent resume: agent <id> belongs to another session; …` |
  | 本进程正在运行 | `Agent resume: agent <id> is still running; steer it with steer_subagent, …` |
  | 本会话另一个活着的 Pi 进程在运行（守护进程 pid+starttime 仍对得上） | `… is still running in another Pi process on this session; …` |
  | `subagent_type` 不同 | `Agent resume: agent <id> ran as <type>; omit subagent_type or pass <type>.` |
- `interrupted`（记录停在 `running` 但守护进程已不在）的可以继续。
- entry：同一个 `agentId` 重新写 `running`（`toolCallId` 是这次的调用），结束写终态；主机按 `taskId` 覆盖，页面列表重新出现这一条。
- 计入 §9.3 的数量。

### 9.2 `get_subagent_result{agent_id}`

- 返回本会话一个 agent 的状态与结果（正文给模型），`details = {kind:'polyforge-subagent-result', agentId, status}`。
  `status`：`running`、`completed`、`failed`、`stopped`、`interrupted`。
- 正文：首行 `Agent <id> (<type>, background|foreground) <status>: <description>`；开始时间与时长、本次运行的工具调用数与
  最近工具；`transcript: <会话文件> — <n> user / <n> assistant messages, <n> tool calls`（会话文件 ≤8 MiB 全读，更大只读末尾并注明）；
  失败/停止的 `Error:`；结束的 `Result:`（≤32 KiB，同通知）；运行中的 `Latest reply so far:`（≤4 KiB）。
- 来源：本进程启动过的运行在内存里（含已结束的最近 64 个）；其余从 `agent.json` + 会话文件读（Pi 重启后也能取）。
  本会话另一个 Pi 进程正在跑的，只报记录（`running`，注明在别的进程）。
- 立即返回，不等待：等待会一直占着父会话这一轮。后台 agent 还在运行时，正文提示结束时会有通知、不要等也不要轮询。
- **去重**：模型经本工具拿到某个运行的终态结果后，这次运行的结束通知（§6）不再发送；通知等会话空闲期间拿到的也算
  （唤醒循环每次检查）。未经本工具取结果的，照常通知。
- 拒绝：`agent_id` 不是路径段、本会话没有、别的会话的——正文同 §9.1（前缀 `get_subagent_result:`）。

### 9.3 子代理设置（启用、数量、模型）

owner 在 设置 → Harness → 子代理 → Pi 设置三项。主机存在 `<state>/subagent-settings.json`（与 Harness 的其他设置
`session-defaults.json` 同目录，按 harness 分键：`{"pi": {"enabled", "limit", "model"}, "claude": {…}}`，`packages/settings/src/subagent-model.ts`；装配见 `packages/session/src/subagent-settings.ts`），
并把 Pi 的生效值发布到 `~/.pi/agent/polyforge/settings.json`：

```json
{"subagents": {"enabled": true, "limit": 20, "model": null}}
{"subagents": {"enabled": true, "limit": 20, "model": {"model": "fixture/swift", "thinking": "high"}}}
```

- 发布时机：主机启动时（仅当存过设置或文件已存在；否则不碰 HOME）、每次保存（**先发布成功才算保存成功**，失败 503）、每次读
  `/api/settings/subagents`、每次在页面写主机默认回退链之后。终端里 `pf config set` 改的默认回退链在下一次上述时机生效。
- 扩展**每次 `Agent` 调用**读这个文件（`subagents/settings.ts`）；缺失、坏、某字段越界 → 该字段缺省（`enabled` true、`limit` 20、`model` null）。
- `enabled`（缺省开）：关时主机启动原生 Pi 会话**不带** `-e …/subagents/index.ts`，`--tools` 也不列它的 3 个工具（`pi-extensions.ts`
  的 `launch()` 在自检结果上去掉；自检本身仍检查两个扩展，降级逻辑不变）。关之前已加载扩展的会话：`Agent` 调用出错
  `Subagents are turned off in Polyforge's Harness settings; …`；已在运行的子代理不受影响。
- `limit`（1–32，缺省 20，owner 12-02 由 8 改为 20）：每个 Pi 会话**同时运行**的 agent 数（前台、后台、继续运行的都算）；第 n+1 个 `Agent` 调用出错：
  `This session already runs <n> subagents (limit <n>, set in Polyforge's Harness settings); …`。计数与启动之间不 await，并行调用不会越过。
  至少 1（关掉用 `enabled`）；至多 32：每个子代理是一个约 110 MB RSS 的子 Pi（SUBAGENT-v2 plan §1.5），32 个约 3.5 GB。没有跨会话上限。
- `model`：`parent`（缺省，父会话当前模型 + 思考等级）或 `default`（主机默认回退链，即 `[step_tiers]` 的 `default` 行，设置 → Harness →
  默认值）。主机按 pf 的 `ParseCandidate` 拆候选，取第一个 Pi 模型目录列出的 `pi:` 候选，发布 `{model: "<provider>/<id>", thinking?: <候选的 effort>}`；
  扩展用它作 `--model`，有 effort 才带 `--thinking`（没有就用该模型的默认思考档，不沿用父会话的）。默认回退链未配置、没有 `pi:` 候选、
  候选都不在 Pi 目录里、或读不到 → 发布 `model: null`（沿用父会话模型），页面显示原因（`effective.kind: 'fallback'`）。
  旧版的 `tier:<id>` 不转换（polyforge#316 去掉了能力档）：读作缺省 `parent`，类型文件里的则标为无效。
  Pi 目录读不到时取第一个 `pi:` 候选不核验。`Agent{resume}` 同样按此设置。
- 主机不能写 HOME 时（过旧的 Mac 应用或镜像，`stationIssue`）不发布、拒绝修改（409），扩展用缺省值。
- （SA3）模型不可用时的回退见 §10.3。

## 10. 自定义子代理类型（SA3，Pi 与 Claude Code 共用）

### 10.1 位置与优先级

- 目录：`~/.pi/agent/polyforge/agents/*.md`，一个类型一个文件，**文件名 = 类型名**（`<name>.md`）。这是 Polyforge 自有目录；
  不读 `~/.pi/agent/agents/`（pi-web 与 Pi 示例扩展共用）。Claude Code 自己的 `~/.claude/agents/`、`<项目>/.claude/agents/` 照旧由
  Claude 读（CSA handoff §3.4），不经过这里。
- 优先级：内置类型（Pi：`general-purpose`、`explore`）最高且**不能被覆盖**；类型名与任一 Harness 的内置名
  （`general-purpose`、`explore`、`plan`、`claude`、`statusline-setup`）相同的文件判为无效。文件名就是类型名，所以不会有两个文件定义同一类型。
  Claude 侧：`--agents` 的定义胜过 `~/.claude/agents` 里同名的（CSA K19）。
- 不做项目级目录：仓库内容不应能给有 bash 的子代理定义工具和提示词。
- 只看 `.md` 普通文件（不跟随符号链接），单个文件 ≤ 64 KiB，最多 100 个（按文件名排序取前 100，页面提示）。

### 10.2 格式（`subagents/agent-files.ts` 是唯一的解析与校验实现，主机与扩展共用）

```md
---
name: reviewer                     # 必填；^[a-z0-9][a-z0-9-]{0,63}$，须与文件名一致；不得是内置名
description: Reviews a change       # 必填；≤ 1024 字符（空白折叠成一个空格）；模型据此选类型
model: default                      # 可选：inherit（缺省，跟随「子代理模型」设置）| parent（父会话当前模型）| default（主机默认回退链）
pi-tools: read, grep, find, ls      # 给 Pi 用：read、bash、edit、write、grep、find、ls 的子集（大小写不敏感）；缺这个键 = Pi 不能用
pi-model: provider/model-id         # 可选，Pi 专用，优先于 model
pi-thinking: high                   # 可选，Pi 专用：off、minimal、low、medium、high、xhigh、max
claude-tools: Read, Grep, Glob      # 给 Claude Code 用：Claude 工具名或 mcp__…；不得含 Agent/Task/Workflow/SendMessage；缺 = Claude 不能用
claude-model: claude-haiku-4-5      # 可选，Claude 专用（别名或 ID），优先于 model
isolation: worktree                 # 可选；Claude Code 在 git worktree 里运行（CSA K17）；Pi 把它当作这个类型的缺省隔离（§11.1），Agent{isolation} 显式参数优先
---
系统提示词（正文，必填，≤ 32 KiB）
```

- 与 CSA §3.4 建议的差别：增加 `pi-model`、`pi-thinking`、`claude-model`（`model` 之外的具体模型，两个 Harness 的模型 ID 不同，
  所以分键）；`model` 多一个 `inherit`（省略时的值）；`pi-tools`/`claude-tools` 至少有一个。
- Claude 文件里的 `tools:` 不被接受（两个 Harness 工具名不同）：报「请改用 pi-tools 和/或 claude-tools」。`model: sonnet` 这类 Claude 别名也
  报错（写在 `claude-model`）。
- frontmatter 是 YAML 子集：`键: 值`，值可以是普通、单引号、双引号（JSON 转义）标量，`[a, b]` 行内列表，`- 项` 块列表，`|`/`>` 块标量；
  `#` 注释行；不支持对象。其他键（`color` 等，别的工具或新版本写的）**原样保留**：页面保存时写在已知键之后。
- 无效文件：不加载、不让扩展失败；页面列出文件和每一条错误（中文）；模型用到它时 `Agent` 报
  `subagent_type "<name>" is defined in <file> but the file is invalid: <错误>`。
- Pi 的子代理系统提示词 = Pi 默认提示词 + `--append-system-prompt`（两行固定前言「You are a subagent … cannot ask questions …」+ 正文）。

### 10.3 Pi 侧（扩展）

- 扩展加载时读目录，`Agent` 的说明列出内置 + 可用的自定义类型（每行 ≤ 300 字符）和目录位置；`subagent_type` 不再是 enum。
  **每次 `Agent` 调用重新读目录**：会话开始后新建/修改的类型从下一次调用起生效；未知、无效、只给 Claude 的类型报错并列出可用类型。
- 子进程：`--tools <pi-tools>`、`--append-system-prompt <前言+正文>`，仍 `--no-extensions` + `POLYFORGE_SUBAGENT=1`（不能嵌套）。父会话在策略下时同 §8 多加载策略扩展。
- `Agent{resume}` 用该类型**当前**的定义；类型已删除或已无效 → 拒绝（`… which does not exist any more …`）。
- 模型（`subagents/model-choice.ts`）：`pi-model` > `model: parent`（父会话） > `model: default`（主机在 `settings.json` 的
  `subagents.default` 发布的默认回退链解析结果 `{model, thinking?}` 或 `null`） > `inherit`（§9.3 的 `subagents.model`，再缺省父会话）。
  `pi-thinking` 不论哪个模型都生效。
- **模型不可用时回退父会话模型并在结果里说明，不失败**（主会话 12-02 定）：
  1. 启动前：选中的模型不在本 Pi 的模型注册表（`ctx.modelRegistry.find(provider,id)`；裸 id 查 `getAll()`）→ 用父会话模型；
  2. 类型用的默认回退链发布为 `null`（无可用 Pi 模型）或还没发布 → 用父会话模型；
  3. 注册表过期（模型在父 Pi 启动后才被删）：子 Pi 启动即退出并打印 `Model "<m>" not found`（实测 1.4.0/1.7.0：provider 不存在时 exit 1；
     provider 在但 id 不在时只警告并照发该 id，此情况由第 1 条拦住）→ 同一 agentId 立即用父会话模型重启一次。
  说明文本 `The subagent model <m> (<来源>) is not available in Pi (…); this agent runs on the parent session's model (<p>) instead.`
  附在前台结果末尾（方括号）、后台启动返回和结束通知里，`details.modelFallback` 同文。

### 10.4 主机侧（`subagent-types.ts`，路由在 `apps/station/src/faces/settings.ts`，鉴权同其他设置路由）

- `GET /api/settings/subagents` 的快照多一个 `types`：`{dir, truncated, items: [{file, name, valid, errors[], fields, harnesses?: {pi?, claude?:
  {label, model}}}], builtins: {pi, claude}, reserved, tools: {pi, claude}, thinking}`。`builtins` 每项是 `{name, description}`，用途是中文；
  Claude Code 的是固定清单（`claude.native.test.ts` 拿真的 Claude Code 核对）。
- `POST /api/settings/subagents/types`：`{action:'save', type:{name, description, prompt, model, piTools|null, claudeTools|null, piModel?, piThinking?,
  claudeModel?, isolation?}, previous?}`（`previous` = 改名前的名字）或 `{action:'delete', name}`；回完整快照 + `saved`/`deleted`。
  校验失败 400 `{error, fields: {<字段>: 中文原因}}`；同名已存在 409；删除不存在 404；主机不能写 HOME 409。
- 每次发布（§9.3 的时机 + 每次类型保存/删除后）：
  - Pi：有类型写 `model: default` 时，默认回退链按 §9.3 的规则解析，写进 `settings.json` 的 `subagents.default`（有引用时即使没存过设置也写）；
  - Claude：带 `claude-tools` 的有效类型编译成 `claude-agents.json` = Claude `--agents` 的 JSON
    `{"<name>": {description, prompt, tools, model?, isolation?}}`；`model: parent` → `"inherit"`，`model: default` → 默认回退链第一个可用 Claude 模型（没有则
    `"inherit"`），`inherit` → 不写 model；没有 Claude 类型时删掉该文件。原生 Claude 启动（非受限、子代理开启）时有这个文件就加
    `--agents <文件>`（`adapters/claude-subagents.ts`；真 Claude 2.1.326/2.1.329 实测：类型出现在 init.agents，prompt/tools/model 生效）。
  - 注意：Claude「子代理模型」设为「跟随父会话」或主机默认回退链时（FORCE），类型自己的模型不生效（CSA K8/K9）。

## 11. worktree 隔离与 input_files（SA4）

### 11.1 `Agent{isolation: "worktree" | "none"}`

子代理在父会话所在 git 仓库的一个新 worktree 里工作，用自己的分支，父会话的 checkout 不受影响。实现在
`subagents/worktree.ts`（主机的 `pi-worktree.ts` 也用它）。

| 项 | 规则 |
|---|---|
| 仓库 | 父 cwd 所在的 checkout（`git rev-parse --show-toplevel`；linked worktree 也算）。必须在某个已登记的工作空间内，且不能包含该工作空间本身 |
| 拒绝（什么都不写） | 不是 git checkout；还没有提交；正在 merge/rebase/cherry-pick/revert/bisect；有已跟踪文件的未提交改动（暂存或未暂存，列出前 5 个路径）——worktree 从 HEAD 开始，看不到这些改动。未跟踪文件不算（留在父目录，不复制）。父 cwd 在 HEAD 里不存在（未提交的目录）时，刚建的 worktree 收回再拒绝 |
| 位置 | `<仓库所属工作空间>/.polyforge-worktrees/<仓库名>-<agentId 前 8 位>`（名字已占用时用完整 agentId）：在工作空间卷上；点目录，主机的文件夹列表不显示；永远不在某个仓库里面 |
| 分支 | `polyforge/agent-<id8>`（已存在时 `polyforge/agent-<agentId>`；仍存在则拒绝），起点是父 HEAD 的提交 |
| 子进程 cwd | worktree 里对应父 cwd 的子目录 |
| 子进程第一条 prompt | 前面加一段说明：所在 worktree、分支、起点；任务里指向父仓库的路径都对应 worktree 里的同名文件，只在 worktree 里改 |
| 结束时 | 没有改动（分支没有新提交、没有修改、没有未跟踪文件）：删除 worktree 和分支（`state: removed`）；有改动：保留（`state: kept`，带 `changes`）。收尾失败也保留并在 `error` 说明。停止、失败的运行同样处理 |
| 结果文字 | 前台结果、后台启动回执、后台结束通知都附一段：分支、路径、起点、改动摘要和 `git diff --stat`（≤20 个文件）+ 未跟踪文件名 |
| 并发上限 | 建 worktree 要等 git；建完后重新数一次本会话的运行数，超限则收回 worktree 再拒绝 |
| 类型缺省 | 自定义类型文件写了 `isolation: worktree`（由 `agent-files.ts` 解析校验，`profiles.ts` 带进 profile）时，该类型不带 `isolation` 参数的调用也隔离；显式参数优先：`"worktree"` 隔离，`"none"` 不隔离。resume 不看类型缺省 |
| resume | `Agent{resume}` 不接受 `isolation`/`input_files`；隔离过的 agent 在原 worktree 里继续（cwd 同上次）；worktree 已被移除则拒绝，提示新开 agent |
| steer | 不受影响 |

### 11.2 `Agent{input_files: string[]}`

移植 pi-web 的 `lib/subagent-input.ts`（`subagents/input.ts`）：扩展读父 cwd 下的文件，内容以
`<documents><document path="…">…</document></documents>` 放在子代理第一条 prompt 前面（隔离时在说明之后、任务之前）。

- 路径相对父 cwd（cwd 内的绝对路径也接受）；跟随链接后必须是 cwd 内的普通文件：`..` 或指向外面的链接拒绝。
- 最多 8 个，合计 ≤512 KiB；父模型上下文窗口已知且较小时为窗口的约 1/10（按 4 字符/token）。
- 只收 UTF-8 文本：解码失败或含 NUL 视为二进制拒绝。同一文件只读一次。
- 隔离时也从父 cwd 读（不是 worktree）。

### 11.3 记录与 `details`

`agent.json`、`polyforge.subagent` entry 和 `Agent` 的 `details` 都带 `worktree`：

| 字段 | 说明 |
|---|---|
| `repo` | 父 checkout 顶层 |
| `path` / `branch` / `base` | worktree 路径、分支、起点提交 |
| `cwd` | 子进程 cwd |
| `state` | `active`（运行中）、`kept`、`removed`：上一次运行结束时的状态 |
| `changes?` | `{commits, dirty, untracked, files, insertions, deletions, stat}` |
| `error?` | 收尾失败的原因 |

### 11.4 主机与页面

- `background_task` 带 `worktree: {path, branch, state}`（§4.3）。
- `Agent` 调用的 `tool_execution_end`：`adapters/pi.ts` 从 `details` 取出 `worktree: {agentId, path, branch, state}`（截断结果前），
  主机存进这一行工具记录（`history.jsonl`）并随事件发给页面；卡片据此显示 worktree。
- `GET /api/sessions/<id>/background/<agentId>/worktree`（`pi-worktree.ts`）：现读磁盘，回
  `{agentId, path, branch, base, state, changes?}`；`state`：记录 `running` 且守护进程还在 → `active`，目录在 → `kept`，否则 `removed`。
- `POST …/worktree`，body 必须是 `{"action": "remove"}`：移除已结束 agent 保留的 worktree（`git worktree remove --force`，
  未提交改动一并删除）；分支没有新提交则删分支，有提交则保留（`branchCommits`）。回 `{ok:true, …状态, branchDeleted, branchCommits}`；
  已不存在时照样回 `removed`。运行中 409；git 拒绝 409（`outcome: refused`）。
- 主机只信任这样的记录：`path` 是仓库所属已登记工作空间的 `.polyforge-worktrees/` 下的一级目录，分支 `polyforge/agent-…`，`base` 是提交哈希，
  `repo` 在该工作空间内，且 `git worktree list` 里有这个路径；否则 404/409，什么都不动。主机不写记录。
- 删除会话（`removePiBackground`）默认不动 worktree：保留的 worktree 里是用户的改动。删除确认框经 `GET /api/sessions/<id>/worktrees` 列出分支与路径，并给「同时移除这 N 个子代理工作树」勾选项（默认不勾）；勾选后页面发 `POST /api/sessions/<id>/delete?worktrees=remove`，主机先停会话、再逐个按上面的移除规则删 worktree，最后才删会话（任一移除被拒则 409、会话不删）。不勾时只能事后在终端里 `git worktree remove`。

## 12. 访问策略扩展 `policy/`（polyforge#286 dev.31）

会话授权点（`packages/session/src/access`）不是「全部放行」时，
原生 Pi 会话多加载一个扩展 `policy/index.ts`，在 `tool_call` 上逐个判定工具调用：放行、先问人、或拦下。
**它防的是 agent 惯常写法的事故，不是安全边界**：shell 命令照样能写工作目录以外、照样能间接执行被禁的动作
（脚本、`bash -c`、`git -C`）。

### 12.1 输入与加载

- `PF_PI_POLICY`：`compilePiSession(access, {cwd, readOnlyTools}).policy`（`PiPolicyConfig`）的 JSON。
  它不是凭据；扩展不开路由、套接字或文件，step agent 碰不到它们
  （工作项步骤由同一扩展读取 `PF_STEP_ACCESS`）。
- 解析是整份校验（`policy.ts` 的 `parsePolicy`）：缺键、多键、版本不是 1、取值越界、`writeRoots` 与 `files` 对不上、
  `unknownTools` 不是 `deny`，都在加载时抛错。**加载失败 Pi 直接退出**，会话起不来；主机不得退回「不带扩展启动」。
- 扩展只用 Pi 1.4.0 与 1.7.0 都声明的 API：`on('tool_call')`；上下文的 `cwd`、`hasUI`、`signal`、`ui.confirm`。`tool_call` 处理函数抛错时 Pi 拦下该调用（失败即拦）。

### 12.2 判定表

工具按「做什么」分类（`policy.ts`）；表里没有、也不在只读名单里的工具一律拦下（默认拒绝未知工具），
所以 Bundle 扩展、操作者自己的扩展、codemode 嵌套调用都绕不过去。

| 工具 | full | edits | ask |
|---|---|---|---|
| 命令：`bash`、`bg_run`（`command`） | deny 命中拦；confirm 命中先问；其余放行 | deny 命中拦；其余都先问 | 同 edits |
| 写文件：`edit`、`write`（`path`） | 写入范围检查 | 写入范围检查 | 写入范围检查，通过后先问 |
| Bundle 的动作工具：`Agent`、`steer_subagent`、`bg_stop` | 放行 | 先问 | 先问 |
| 只读：配置的 `readOnlyTools`（Pi 的 `read,grep,find,ls,ask_question` 加主机传入的）与 `bg_status,bg_output,get_subagent_result` | 放行 | 放行 | 放行 |
| MCP 工具：`mcp__*` | 放行 | 先问 | 先问 |
| `codemode`（它的脚本调用的每个工具照样各自按本表判定） | 放行 | 放行 | 放行 |
| 读 MCP 资源：`list_mcp_resources`、`list_mcp_resource_templates`、`read_mcp_resource` | 放行 | 放行 | 放行 |
| 其他任何工具 | 拦 | 拦 | 拦 |

- 命令与写文件工具先按自己的类判定，配置的只读名单不能把它们变成只读。
- **写入范围**：`writeRoots` 为 `null` 不查；`[]`（`files: read-only`）一切 `edit`/`write` 都拦；否则按 Pi 自己的解析
  （`@` 前缀、`~`、`file://`、相对 cwd）得到目标，取它的真实路径（已存在就跟随符号链接；不存在就取最近一级存在的祖先的真实路径再接上余下部分），
  不在任何根（同样取真实路径）之下就拦。悬空符号链接、环、中间段不是目录：说不清落在哪里，也拦。
- `files: read-only` 时 `--tools` 本来就不含 `edit`、`write`（编译器去掉），扩展再兜底拦一次；命令照常（软约束）。
- `files: read-only` 只管这台机器上的文件：MCP 工具照上表判定，它可能在外部系统里写东西。
- `network`：Pi 没有联网工具；不许联网时启动参数带 `--no-mcp`（§1），扩展不需要再去掉什么。
- **先问**：`ctx.ui.confirm(标题, 正文, {signal})`，RPC 下即 `extension_ui_request{method:'confirm'}`，走主机现有的对话框。
  标题 `pi 请求使用 <工具>`；命令的正文是命令本身，confirm 命中时加一行 `需确认的动作：<动作>（<命中的段>）`；写文件的正文是路径。
  中止本轮会撤掉对话框（当作拒绝）。没有 UI（`ctx.hasUI` 为假，例如 json/print 模式）时不问、直接拦。

### 12.3 固定的拦截理由

模型读到的工具结果就是理由原文，一律以 `session access: blocked: ` 开头（`policy.ts` 的 `reasons`）：

| 情形 | 理由 |
|---|---|
| deny 命中 | `the command matches the denied action <动作> (<段>). Do not try another way around it; tell the user if the task needs it.` |
| 写到范围外 | `<路径> is outside the directories this session may write. Do not try …` |
| 只读会话 | `this session is read-only; no file may be written. Do not try …` |
| 路径说不清 | `the path <路径> cannot be resolved, so it is not written.` |
| 缺参数 | `<工具> was called without a <字段>.` |
| 未知工具 | `<工具> is not a tool this session's access allows.` |
| 没有 UI | `<工具> needs the user's confirmation and no one can answer one here.` |
| 子代理里要确认 | `<工具> needs the user's confirmation, which a subagent cannot ask for. Leave this step to the main session: say in your result what it should do.` |
| 用户拒绝 | `the user declined this <工具> call.` |

### 12.4 子代理

子代理以 `-e <policy/index.ts>` 加载同一个扩展，环境带着父进程的 `PF_PI_POLICY`（`childEnv` 继承；
隔离 worktree 的子代理在 `files: workspace` 下以自己的 worktree cwd 为写入根，见 §8）。父进程的 `subagents/rpc-child.ts`
从不回答子 Pi 的 `extension_ui_request`，所以环境里 `POLYFORGE_SUBAGENT=1` 时，需要确认的调用一律拦下（理由见上表），
不会挂住；deny、写入范围、未知工具照常。把确认转到父会话的对话框是以后的事。

### 12.5 命令匹配与 Claude 规则的差异

分段器与匹配器各只有一份，站点直接引用 `policy/guard-rules.ts` 和 `policy/match.ts`。命令按 `&& || ; | &` 与换行切段，去掉 `cd` 段、前缀赋值与
`command/builtin/exec/env/nice/sudo/timeout/nohup` 包装，每段的词以一个空格连起来，整段对每条 glob 匹配（`*` 是唯一通配符）。
Claude 会话同一组 glob 编译成 `Bash(<glob>)`，由 Claude 自己匹配。两侧用同一份命令 fixture
（`packages/session/test/fixtures/access-commands.json`）对拍；已知或未核实的差异：

| 命令 | Pi（本扩展） | Claude |
|---|---|---|
| `FOO=1 git push`、`env GIT_TRACE=1 git push`、`sudo apt-get install -y jq` | 去掉赋值与包装后命中 | 未核实 |
| `echo $(git push)` | 命令替换平铺扫描，命中 | 未核实 |
| `bash -c 'git push'`、`python merge.py`、`xargs rm -rf < list.txt` | 看不见 | 看不见 |
| `git -C repo push` | v1 glob 不覆盖 | 同左 |
| `npm install`（不带包名） | v1 表只有 `npm install *`，不算安装 | 同左 |
