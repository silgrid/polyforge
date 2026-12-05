# pi-extensions — 来源、版本与许可证

本目录是主机随 Bundle 发布的两个 Pi 扩展（`bg-tasks/`、`subagents/`）及其共用模块 `common.ts`，
外加访问策略扩展 `policy/`（`PROTOCOL.md` §12）。
打包进 ZIP 的 `station/pi-extensions/`，只在主机启动原生 Pi 会话时用 `-e` 加载，不安装进
`~/.pi/agent`。与主机的协议见同目录 `PROTOCOL.md`。

下表的 sha256 是移植时上游文件的字节（2026-12-01 取得），用来核对来源；本目录文件已改写，
不与上游逐字节相同，也不被任何 contract test 锁定。

## 1. 后台任务 `bg-tasks/` ← pi-web 内联扩展

上游：本仓 `pi-web/` 子树（fork 自 `agegr/pi-web`，见 `pi-web/PROVENANCE.md`；
`pi-web/package.json` 版本 `0.2.0-dev.0`）里 polyforge#172/#173/#189 写的内联扩展
`pi-web-bg-tasks`。`pi-web/` 已在 polyforge#286 dev.30 移出本仓，本文件里的 `pi-web/…` 路径
以 v0.3.0-dev.29（3287f318）为准。

| 本目录文件 | 上游文件 | 上游 sha256 |
|---|---|---|
| `bg-tasks/supervisor.ts` | `pi-web/lib/bg-supervisor.ts` | `282a338a0b9a1cbe205322b8389bab97009004b4c5037bed2fe7dbe84ce38953` |
| `bg-tasks/protocol.ts` | `pi-web/lib/bg-protocol.ts` | `968940268416e701536a7206d4625e7d9d7dafb2a62c7f5a365545b394ba9c38` |
| `bg-tasks/runtime.ts` | `pi-web/lib/bg-runtime.ts` | `3feada7ce69b51f504df10413d43f96265ea46cbda5be66242027e5d02ef0b39` |
| `bg-tasks/index.ts` | `pi-web/lib/bg-tools.ts` | `1fdad5be4d14b4372d25333a6265642939d99fab906fa8403c61f14dcc52db63` |
| `test/bg-supervisor.test.ts` | `pi-web/lib/bg-supervisor.test.mjs` | `5a432c23c08fc710cbe3768aebe7a5d3dbb8a5646bdb2e94e716281d933a012b` |

本地修改（相对上游）：

- `supervisor.ts`：包装进程源码（`WRAPPER_SOURCE` 模板正文）与上游逐字节相同；启动包装进程改用
  `common.ts` 的 `spawnGroupLeader`（与 `subagents/guard.ts` 共用）：用 Pi 自己的 Node（`nodeExecutable()`）
  以独立进程组启动，记下包装进程的 starttime（`/proc/<pid>/stat` 第 22 字段），就绪等待 10 秒封顶；
  停止时只在 pid 的 starttime 仍然一致时才按 pid 发信号；包装进程启动中途收到 SIGTERM 也记为
  `stopped`；删去无任务对象的 `stopBgTaskGroup`。
- `protocol.ts`：去掉 pi-web 的页面端快照（`bgTaskClientSnapshot`）和重启拒绝码；记录加
  `toolCallId`、`wrapperPid`、`wrapperStart`，去掉 `pgid`；消息与 entry 类型改到 `polyforge.`
  命名空间（`polyforge.bg-task-notification`、`polyforge.bg-task`），不与 pi-web 的
  `pi-web:bg-task-notification` 重名。工具名 `bg_run`/`bg_status`/`bg_output`/`bg_stop` 与 pi-web
  相同：两者不会在同一个 Pi 里加载（pi-web 不加载本目录，本目录也不装进全局扩展目录）。
- `runtime.ts`：删去会话包装器、重开会话、liveness provider、删除闸门和 HMR 的 globalThis
  状态；任务活不过启动它的 Pi 进程；唤醒改为等 `ctx.isIdle()` 后 `pi.sendMessage(…, {deliverAs:
  'followUp', triggerTurn: true})`；每次状态变化写一条 `pi.appendEntry('polyforge.bg-task', …)`；
  数据目录改为 `~/.pi/agent/polyforge/bg-tasks/<piSessionId>/<taskId>/`，路径段一律校验；
  session_start 只恢复本会话的记录，且包装进程仍在（pid + starttime 一致）时不动；`bg_run` 等包装
  进程装好 SIGTERM 处理后才写 running entry；结束通知写完整任务 id（上游只写前 8 位，`bg_*` 工具却要
  完整 id）；模型自己 `bg_stop` 停掉的任务照常记 `stopped`，但不再唤醒模型（上游会唤醒）。
- `index.ts`：由 pi-web 的 `InlineExtension` 改为 `export default (pi) => …` 的扩展工厂；参数改用
  普通 JSON Schema（不再依赖 `typebox`）；去掉 pi-web 专有的 `exposure`；加握手和生命周期。

许可证：pi-web 子树以 **MIT** 发布（`pi-web/LICENSE`，下面是其正文的逐字复制）。

```
MIT License

Copyright (c) 2026 agegr

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## 2. 子代理 `subagents/` ← Pi 官方示例扩展

上游：npm 包 `@earendil-works/pi-coding-agent` **1.7.0** 随包发布的
`examples/extensions/subagent/`（仓库 `https://github.com/earendil-works/pi` 的
`packages/coding-agent`）。同一示例在 1.4.0 包里的 `index.ts` sha256 是
`1d11858d163e2a3a258af51c1923fc55ad825813acd6224462fd25ad61f5401b`，与 1.7.0 不同，本目录以 1.7.0 为准。

| 本目录文件 | 上游文件（1.7.0） | 上游 sha256 |
|---|---|---|
| `subagents/runtime.ts`、`subagents/guard.ts` | `examples/extensions/subagent/index.ts` | `530aeb84f0d5de60716c50b267bbe53a3b28824fab9534964f339b19b74ecfa0` |
| `subagents/profiles.ts`（`explore` 提示词） | `examples/extensions/subagent/agents/scout.md` | `3b84e8e01c6e05c8dfbff1c845c0c6371f4f16350735d4d1dbd02bfa98b1d4e6` |
| `subagents/profiles.ts`（`general-purpose` 提示词） | `examples/extensions/subagent/agents/worker.md` | `ca2b2298fcbd8bfafcfe61977dc8075001a64b9c4d8c289c3b5eaa896efe6238` |

取自示例的部分：每次调用起一个子 Pi 进程、从 stdout 逐行读 JSON 事件
（`message_end` 的最后一条 assistant 文本为结果）、`getPiInvocation` 的启动方式（本目录的
`piInvocation`）、结束状态的判定顺序、停止的最后手段先 SIGTERM 再 SIGKILL。

重写的部分（相对上游）：

- 工具改为 `Agent{description, prompt, subagent_type?, run_in_background?}`（pi-web 与 Claude
  `Agent` 的公共子集），去掉 parallel/chain 模式和 TUI 渲染；
- 两个内置 profile（`general-purpose`、`explore`）之外，自定义类型只从 Polyforge 自有目录
  `~/.pi/agent/polyforge/agents/*.md` 读（SA3，PROTOCOL.md §10；不读示例的 `~/.pi/agent/agents/` 和项目目录）。
  格式是本仓自定、Pi 与 Claude Code 共用的 frontmatter（`pi-tools`/`claude-tools` 分键），解析器 `subagents/agent-files.ts`
  本仓新写（YAML 子集，不依赖示例或 Pi 的 `parseFrontmatter`，以便主机复用）；内置名不可覆盖、坏文件只报告不加载，
  做法参考 pi-web `lib/subagents.ts` 的 `parseProfileFile`/`saveSubagentProfile`（保留未知 frontmatter 键）与
  `lib/subagent-profile-precedence.ts`（pi-web 允许文件覆盖内置，这里相反）；选模型与「模型已删回退父会话」
  在 `subagents/model-choice.ts`（本仓新写）；
- 子进程从示例的 `--mode json -p <prompt>` 改为 `--mode rpc`（`subagents/rpc-child.ts`，本仓新写，按 Pi 包内
  `docs/rpc.md`、`docs/rpc-commands.md`）：prompt 作为 RPC 命令发出，可以插话（`steer`，Pi 自己的队列，
  当前一步结束后送达）和中止（`abort`）；结束时由扩展关 stdin（Pi 的有序退出）；插话与主机 inbox 见
  `subagents/steer.ts`（本仓新写）；
- 子进程参数加 `--no-extensions --no-skills --no-prompt-templates --no-mcp --no-approve --offline`，
  用 `--session-dir <每个 agent 自己的目录> --session-id <agentId>` 保留会话文件（详情页读它），
  不再用 `--no-session` 和临时提示词文件；
- 子进程环境加 `POLYFORGE_SUBAGENT=1`，扩展在带这个变量的进程里什么都不注册（子代理不能再起子代理）；
- `isolation: "worktree"` 与 `input_files`（SA4，PROTOCOL.md §11）：`subagents/input.ts` 移植自 pi-web
  `lib/subagent-input.ts`（MIT，许可证正文见 §1；上游 sha256 `41684a62712250b4c69ae4f9b43554bdf21d73745f02de57e98b0e1b54eb65e3`），
  限额（8 个、512 KiB、上下文窗口约 1/10）与 `<documents>` 格式相同，改为放在任务前面、拒绝含 NUL 的文件、读前先查大小；
  `subagents/worktree.ts` 本仓新写，参考 pi-web `lib/worktree.ts`（sha256 `60516b11b4e12cbc06d05f7a80b4f026fa29bbdf4a4ce9673434f9134e1efa3c`）
  的 `git worktree add -b`/`worktree remove` 与「有改动不删」做法；位置（工作站根下 `.polyforge-worktrees/`）、分支名、
  脏仓库拒绝、按改动决定保留与主机移除路由是本仓自定；
- 子进程由守护进程（`guard.ts`，与 `bg-tasks` 包装进程同一做法，启动骨架共用 `common.ts` 的 `spawnGroupLeader`）启动：自成进程组，父 Pi 死亡或
  收到 SIGTERM 时先 SIGTERM 子 Pi、宽限后 SIGKILL 整组；子 Pi 的 stdout/stderr 由守护进程转发，
  子 Pi 的 stdin 继承守护进程的 stdin（扩展写 RPC 命令的管道，守护进程自己不读）；
  扩展读的那条流只有守护进程一个写者，它自己的就绪/退出报告总是独占一行；这条流按行读，单行上限
  32 MiB（与主机读 Pi RPC 相同），超过即停掉子 agent；
- 新增后台模式：立即返回 `agentId`，状态变化写 `polyforge.subagent` entry，结束时发
  `polyforge.subagent-notification` 唤醒（通知写完整 `agentId`）；每会话最多 4 个（示例的 `MAX_CONCURRENCY`）；
- 前台进度的 `details` 改为主机 `subagentProjection` 能校验的形状，并控制在 6 KiB 内。

pf 的 `packages/pf-engine/stepagentassets/extensions/subagent/` 是同一示例的另一份 fork，
本目录只参考了它的停止逻辑，不共用文件。

许可证：上游以 **MIT** 发布：包的 `package.json` 声明 `"license": "MIT"`、
`"author": "Mario Zechner"`。npm 包内**没有**随附独立的 LICENSE 文件；下面的正文是标准 MIT 文本，
著作权人取自 `package.json` 的 `author` 字段，不是从包内某个 LICENSE 文件逐字复制。上游仓库根目录
的 LICENSE 文件是该许可的权威文本。

```
MIT License

Copyright (c) Mario Zechner

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## 3. 本目录自己的代码

`common.ts`、`PROTOCOL.md` 与 `test/` 的其余文件是本仓新写的，随本仓许可证（`LICENSE`、`NOTICE`）。

`policy/index.ts`、`policy/policy.ts` 也是本仓新写的：思路（在 `tool_call` 上先问或拦下）参照 Pi 官方示例
`examples/extensions/permission-gate.ts`，没有复制它的代码。`policy/guard-rules.ts` 与 `policy/match.ts` 是本仓
`packages/pf-engine/stepagentassets/extensions/guard/rules.ts` 与 `packages/harness/src/access/match.ts` 的逐字节副本
（`test/policy-copies.test.ts`），不是上游代码。
