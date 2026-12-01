# Pi 扩展与主机之间的协议（protocol 1）

两个扩展：`bg-tasks`（后台 shell 任务）和 `subagents`（`Agent` 子代理）。本文件是扩展一侧的约定，
供主机（`adapters/pi.ts`、`pi-extensions.ts`、`host.ts`）和页面对接。来源与许可证见 `SOURCE.md`。

## 1. 加载

- Bundle 里的位置：`station/pi-extensions/bg-tasks/index.ts`、`station/pi-extensions/subagents/index.ts`
  （从源码运行时是 `workstation/service/pi-extensions/…`，同一相对路径）。
- 只由主机在**原生** Pi 会话上用 `-e <绝对路径>` 加载；不装进 `~/.pi/agent`。`-ne/--no-extensions`
  不影响显式的 `-e`。
- `--tools` 白名单会挡掉扩展工具，所以原生会话的白名单必须加上这 5 个名字：
  `bg_run,bg_status,bg_output,bg_stop,Agent`。
- 兼容：Pi 1.4.0 与 1.7.0 都实测过（`test/native.test.ts`）。扩展只用两版类型定义里都有的 API：
  `registerTool`（`name/label/description/promptSnippet/promptGuidelines/parameters/executionMode/execute`，
  参数用普通 JSON Schema）、`on('session_start'|'session_shutdown')`、`sendMessage(…, {deliverAs:
  'followUp', triggerTurn: true})`、`appendEntry`、`getThinkingLevel`；上下文上的 `cwd`、`mode`、`model`、
  `isIdle()`、`ui.notify`、`sessionManager.getSessionId()`。不引入 Pi 以外的依赖（只用 Node 内置模块）。
- 扩展不注册任何命令（命令会出现在 `get_commands`，进而出现在页面的斜杠菜单里）。

## 2. 握手

`session_start` 时，**仅在 RPC 模式**下，每个扩展发一条 `ctx.ui.notify(text, 'info')`，主机收到
`extension_ui_request{method:'notify', message:text}`，`text` 是 JSON：

```json
{"polyforgeExtension":"bg-tasks","protocol":1,"version":"1.0.0","tools":["bg_run","bg_status","bg_output","bg_stop"]}
{"polyforgeExtension":"subagents","protocol":1,"version":"1.0.0","tools":["Agent"]}
```

Pi 在读 stdin 之前跑完 `session_start`，所以两条握手都先于第一条 RPC 响应到达。主机吞掉它们，
不转给页面。`protocol` 变了表示本文件有不兼容的改动。

## 3. 数据目录

根目录固定为 `~/.pi/agent/polyforge/`（`HOME` 下；主机启动 Pi 前删掉了 `PI_CODING_AGENT_DIR`）。
所有路径段（Pi 会话 id、任务 id、agent id）都校验为单个普通段 `^[A-Za-z0-9][A-Za-z0-9._-]*$`。

```text
~/.pi/agent/polyforge/
├── bg-tasks/<piSessionId>/<taskId>/
│   ├── task.json        任务记录（BgTaskInfo，含 notified）
│   └── log              stdout+stderr，上限 64 MiB
└── subagents/<piSessionId>/<agentId>/
    ├── <时间戳>_<agentId>.jsonl   子 Pi 的会话文件（子会话记录）
    └── agent.json       仅后台 agent：记录（与 entry 相同）
```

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
| `wrapperStart` | number\|null | 包装进程 starttime（`/proc/<pid>/stat` 第 22 字段） |

写入时机：`bg_run` 在包装进程装好 SIGTERM 处理后写 `running`；结束写终态；`session_start` 把本会话
遗留的 `running` 记录（包装进程已不在）写成 `interrupted`（不唤醒）；`session_shutdown` 把仍在跑的
写成 `stopped`（不唤醒）。

### 4.2 `polyforge.subagent`（键：`agentId`，只用于后台 agent）

| 字段 | 类型 | 说明 |
|---|---|---|
| `agentId` | string | UUID，也是子 Pi 的 `--session-id` |
| `sessionId` | string | 父 Pi 会话 id |
| `toolCallId` | string | 启动它的 `Agent` 调用 |
| `description` | string | 3–5 词的描述 |
| `subagentType` | `general-purpose`\|`explore` | |
| `status` | `running`\|`completed`\|`failed`\|`stopped`\|`interrupted` | |
| `startedAt` / `endedAt` | number / number\|null | |
| `sessionFile` | string\|null | 子会话文件（子 Pi 首行宣布后才知道；`running` entry 一般已带上） |
| `childPid` | number | 守护进程 pid（也是进程组 id）；主机停止时发 SIGTERM 给它 |
| `childStart` | number\|null | 守护进程 starttime |
| `error` | string\|null | 失败/停止的原因（≤1 KiB） |

写入时机：工具返回前写 `running`（已带 `sessionFile`）；结束写终态；`session_start` 写
`interrupted`；`session_shutdown` 写 `stopped`。

### 4.3 映射到 `background_task`（`tool-projection.ts` 的 `backgroundTask()`）

| entry | `taskId` | `kind` | `label` | `status` 映射 | `detail` |
|---|---|---|---|---|---|
| `polyforge.bg-task` | `id` | `bash` | `command` | running→running，succeeded→completed，stopped→stopped，failed/interrupted→failed | `output` |
| `polyforge.subagent` | `agentId` | `agent` | `description` | running/completed/stopped 原样，failed/interrupted→failed | `transcript` |

`toolKey` 由主机按 `toolCallId` 找到对应卡片。只要某条工作的最新 entry 是 `running`，就说明运行时
里还有后台工作（`permissionsBusy()`）。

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
- 后台 agent 的工具立即返回，`details.background === true`、`status === 'running'`；之后的进度只走 entry。

## 6. 扩展 → 模型：唤醒

后台任务或后台 agent 结束时（含被停止；不含 `interrupted` 和 shutdown），扩展等到 `ctx.isIdle()`
（每 500 ms 查一次，最多 10 分钟），再 `pi.sendMessage({customType, content, display: true, details},
{deliverAs: 'followUp', triggerTurn: true})`。空闲时这会**开一轮新的 run**（`agent_start` 之前没有主机的
prompt）；10 分钟后会话仍忙则作为 follow-up 排队。每条工作只唤醒一次。

| customType | `details` | 正文 |
|---|---|---|
| `polyforge.bg-task-notification` | `{taskId, status}` | `Background task \`<id8>\` succeeded\ncommand: … · exit code 0 · duration 1.2s · log: …` |
| `polyforge.subagent-notification` | `{agentId, status}` | `Background agent \`<id8>\` (<type>) completed: <description>\nduration … · transcript: …\n\nResult:\n<≤32 KiB>` |

主机收到的是 `message_start/message_end{message:{role:'custom', customType, content, display, details}}`；
页面应把它投影成一行 notice，作为新一轮的起点。

## 7. 主机 → 扩展：停止与读取

- **停止**：主机先读 `/proc/<pid>/stat` 第 22 字段，与 entry 的 `wrapperStart` / `childStart` 一致才向
  `wrapperPid` / `childPid` 发 **SIGTERM**（只发给这个 pid，不发给进程组）。
  - 后台任务：包装进程上报 `stopped` 并 SIGKILL 整组 → 扩展写 `stopped` entry 并唤醒模型，与模型自己调用
    `bg_stop` 相同。
  - 后台 agent：守护进程把 SIGTERM 转给子 Pi（Pi 会先停掉自己的工具进程），5 秒宽限后 SIGKILL 整组 →
    `stopped` entry 并唤醒。
  - 发信号前 starttime 对不上，表示进程已结束、pid 已被复用：不要发。
- **读日志**：`logPath` 的尾部，格式同 `bg_output`（≤8 KiB）。
- **读子会话**：`sessionFile` 是普通 Pi 会话 JSONL，只读。

不走 RPC 命令（`prompt "/…"`）：命令会进斜杠菜单。

## 8. 生命周期

- 后台工作活不过启动它的 Pi 进程：包装进程/守护进程每 250 ms 比较父 pid，Pi 一死就杀掉整组；
  `session_shutdown`（退出、reload、换会话）停掉全部并写 `stopped`。
- 每会话最多 4 个后台任务、4 个后台 agent。
- 子 Pi 的参数：`--mode json -p --session-dir <agent 目录> --session-id <agentId> --no-extensions
  --no-skills --no-prompt-templates --no-mcp --no-approve --offline --tools <profile> --model
  <父会话模型> --thinking <父会话思考等级> --append-system-prompt <profile 提示词> -- <prompt>`。
  `--no-extensions` 保证子代理既不能再起子代理，也拿不到后台任务。
- profile：`general-purpose`（`read,bash,edit,write,grep,find,ls`，默认）、`explore`
  （`read,grep,find,ls,bash`，提示词要求只读）。
