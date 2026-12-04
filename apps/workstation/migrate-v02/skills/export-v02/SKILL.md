---
name: export-v02
description: Exports one workspace's data into a migration package (pf-v02-export/1) for the v0.3 import (左侧工作空间「⋯ → 导入」). Works on a v0.2.4 workstation, on a v0.3 host and on a bare-metal pf (pf and its daemon straight on a machine). Use when the user says 导出 / 导出数据 / 迁移到 v0.3 / 打包旧数据 / export my data / migrate to v0.3, or when a v0.3 「⋯ → 导出」 session starts with this skill. Lists every kind of data, asks the user category by category what to export, then packs the chosen ones. You only orchestrate and talk; the bundled script export-v02.mjs does every read and write.
---

# export-v02：导出一个工作空间的数据

你只负责编排和对话：讲解、逐类询问、停住工单、汇报。读取和打包都由脚本 `export-v02.mjs` 完成。

## 禁止动作

- 只运行 `node <脚本> probe|build …` 和第 5 步列出的 pf 命令。不要自己读、拷贝、打包、cat、grep 用户数据（会话、工作区、数据库）；不要打开 `aihub.db`（不跑 sqlite3、python）。
- 不要读、也不要打印凭据文件（`~/.pi/agent/auth.json`、`~/.claude/.credentials.json`、`~/.config/polyforge/cli*.toml`、`~/.ssh/` 等）。包里本来就不会有它们。
- 不要改 `export-v02.mjs`，也不要用别处的副本。脚本报 `sha-mismatch` 时停下，请用户重新获取导出工具。
- 没有默认集合：每一类数据、每一个 scratch 条目都要问用户，不要替用户决定。用户没答完，就不执行 build。
- 不要加 `--allow-running`，除非用户明确同意「这些在跑的工单不带进度」。
- 导出后不要在原机器上 `pf resume` 或 `pf ops auto on`（会和包里的进度分叉），除非用户决定放弃迁移。

## 三种环境

| 环境 | 怎么认出来 | 导出什么 |
|---|---|---|
| v0.2.4 工作站 | 用户在 Pi Web 里开会话让你导出；没有 `PF_STATION_STATE` | 整台工作站：`/workspace`、HOME 里的 Pi 和 Claude 会话、本机 AIHub（内置模式） |
| v0.3 主机 | 会话由左侧工作空间「⋯ → 导出」创建；环境变量 `PF_STATION_STATE` 已设置 | 当前工作空间：会话的 cwd 就是它；只导出 cwd 在它里面的会话，以及内置 AIHub |
| 裸机 pf | pf 和 daemon 直接跑在这台机器上（没有工作站容器，也不是 v0.3 主机）；用户在要导出的工作空间里开会话 | pf 登记过的、会话 cwd 所在的那个工作空间；只导出 cwd 在它里面的 Pi 和 Claude 会话；AIHub 一律按团队 AIHub（`external`）处理 |

三种环境的命令完全一样，脚本会自己识别。识别结果见 probe 输出的 `source.environment`（`v0.2-workstation`、`v0.3-host` 或 `bare-metal`）。

## 脚本位置

- v0.2 和裸机：`export-v02.mjs` 和本 SKILL.md 在同一目录（导出工具的布局，装在 `~/.pi/agent/skills/export-v02/` 或 `~/.claude/skills/export-v02/`）。
- v0.3：在 Bundle 的 `station/migrate-v02/export-v02.mjs`，即本 SKILL.md 所在目录的 `../../migrate-v02/export-v02.mjs`。
- 源码树：`../../export-v02.mjs`。

下面用 `<脚本>` 指代它的绝对路径。

## 步骤

1. **探查**：运行 `node <脚本> probe`。
   - probe 和 build 都在本会话自己的工作目录里运行：不要先 cd 到别处。v0.2 的包会写在这个目录下，v0.3 和裸机的工作空间也由它判定；v0.3 上不要加 `--workspace`。
   - 裸机报 `workspace-unchosen`：会话目录不在 pf 登记的任何工作空间里（`error.message` 列出了登记的工作空间），或 pf 没答出登记（daemon 没起来）。问用户导出哪一个，之后 probe 和 build 都加 `--workspace <路径>`；daemon 没起来就请用户先 `pf daemon ensure`，再重跑 probe。
   - stdout 是一个 JSON。`ok:false` 时把 `error.message` 讲给用户，然后停止。
2. **讲解**（用用户的语言，简短）：
   - 来源 `source.environment` 和模式 `source.mode`：
     - `local`（内置 AIHub）：工单、记忆、团队消息、工单进度都在本机，可以带走；
     - `external`（团队 AIHub）：工单和记忆本来就在团队服务器上，不用带。
   - local 模式下 `source.project` 为 null，说明 AIHub 里有多个项目：把 `projects` 列给用户，问哪个是这个工作空间的项目，之后 probe 和 build 都加 `--project <名字>`。
   - 裸机（`bare-metal`）：模式恒为 `external`，工单、记忆、工单进度都留在团队 AIHub 上，不进包。`source.project` 为 null 而 `projects` 不空，说明这个工作空间绑了多个项目：问工作要在哪个项目里继续，之后 probe 和 build 都加 `--project <名字>`。`source.server` 为 null 且 `projects` 为空：pf 没读到这个工作空间的绑定，新主机就列不出可续跑的工单（会话和文件照样迁）；请用户确认 daemon 在跑、工作空间已绑定，再重跑 probe。
   - 不进包的凭据文件：`excluded.credentials`，只报名字。同时说明：聊天记录和 scratch 里如果夹带了密钥，脚本不检测，会原样带走。
   - 其他排除：`excluded.counts`，例如符号链接 `symlink`、工单步骤的转录 `step-transcripts`、特殊会话 `session-kind`、裸机上其他目录的会话 `other-workspace`（只计数，不列路径；裸机上 cwd 正好是 capsule 根目录的 Claude 会话算 `step-transcripts`）。
3. **逐类问**：对 `categories[]` 里 `available:true` 的每一类，报数量 `count` 和大小 `bytes`，问「要不要导出」，一次问一类。`bytes` 为 null 的几类读自同一个 AIHub，总量约为 `estimate.dbBytes`。

   | name | 怎么说 |
   |---|---|
   | `sessions` | 会话（聊天记录），导入后在会话列表里能续聊 |
   | `files` | 工作空间文件（不含 `capsules/`、`scratch/`、`.repo/`） |
   | `repos` | git 仓库：未推送的分支、本地改动、未跟踪文件 |
   | `work-items` | 工单，连同评论、依赖和历史（已关闭的工单只作参考） |
   | `memories` | 记忆 |
   | `messages` | 团队消息 |
   | `capsules` | 未完成工单的进度，导入后能从中断处续跑；必须同时选 `work-items` |

   然后对 `scratch[]` 的每一项，报 `id`、大小、文件数、`ageDays` 天前更新，问「带不带」。用户明确说「全部带」或「全部不带」时照办。记下选中的类别名和 scratch 的 `id`，原样使用。

   再对 `harness[]`（本地记忆与用户级规则）的每一项，报 `id`、文件数 `files`、大小 `bytes`，问「带不带」，问法同 scratch（没有默认集合）：

   | `id` | 怎么说 |
   |---|---|
   | `claude/memory` | 这个工作空间的 Claude 自动记忆（`~/.claude/projects/<编码>/memory/`），导入后放到新工作空间对应的位置 |
   | `claude/AGENTS.md`、`claude/CLAUDE.md`、`pi/AGENTS.md` | 用户级规则，对这台机器上所有工作空间生效；导入时新主机已有的保留，导入的另存 `.v02` |
   | `claude/skills/<名字>`、`pi/skills/<名字>` | 用户自己装的 skill |

   `settings.json` 和凭据从来不在其中；主机自带的 skill（`polyforge`、`import-v02`、`export-v02`，`excluded` 里的 `bundle-skill`）、指到别处的链接（`skill-link`）也不带。记下选中的 `id`，原样使用。

   external 模式另外讲 `externalWorkItems.items`：本机做过、还没完成的团队工单（slug、状态、lane、当前步、是否已暂停）。问用户要不要交给新主机续跑。
4. **停住工单**：只在两种情况下做——local 模式选了 `capsules`；或者 external 模式下用户同意交给新主机。
   1. `pf ops auto off`（裸机上这会停掉整台机器的自动领取，包括这个 daemon 服务的其他工作空间：先告诉用户）
   2. `pf --json ops status`：`jobs[]` 里 `status` 不是 `paused`/`done`/`end_pending` 的，逐个 `pf pause <work_item_id>`。
   3. 再跑 `pf --json ops status`，直到没有在跑的 job，且 `queue.pending` 为 0。pending 的 submit 让用户决定：取消，或者等它开始后再 pause。
   4. 暂停被拒（例如 DAEMON-409）时，照 pf 的提示处理，或者问用户。

   顺带说明怎么续跑：local 模式下，已暂停工单的进度会打进包；external 模式下，导入后由项目维护者在新主机上 `pf ops end-session` + `pf submit` 续跑。
5. **打包**：`node <脚本> build --expect-sha <probe 的 exporter.sha256> --categories <类别1,类别2,…|none> --scratch <id1,id2,…|none> --harness <id1,id2,…|none>`，需要时加 `--project <名字>`。被拒时：

   | `error.code` | 怎么办 |
   |---|---|
   | `auto-on` / `jobs-running` / `queue-pending` | 回到第 4 步 |
   | `categories-unchosen` / `category-unknown` / `category-unavailable` / `category-conflict` | 回到第 3 步（名字原样来自 probe；`capsules` 要和 `work-items` 一起选） |
   | `project-unchosen` | 回到第 2 步问项目（裸机：这个工作空间绑了多个项目），加 `--project` |
   | `workspace-unchosen` | 裸机：回到第 1 步问导出哪个工作空间，加 `--workspace`；或请用户先 `pf daemon ensure` |
   | `scratch-unchosen` / `scratch-unknown` | 回到第 3 步（id 原样来自 probe） |
   | `harness-unchosen` / `harness-unknown` | 回到第 3 步问本地记忆与规则（id 原样来自 probe 的 `harness[]`） |
   | `sha-mismatch` | 停止：脚本被改过，或者不是同一版本，请用户重新获取导出工具 |
   | `no-space` | 告诉用户需要多少空间，问一个空间够的目录，加 `--out <目录>` 重跑 |
   | `source-changed` | 导出过程中有文件变短了，直接重跑 build |
   | `verify-failed` | 回读核对不一致，重跑一次；再失败就停下报告 |

6. **汇报并交给用户**：
   - 说明选了哪些类别、包的路径 `package`、大小 `bytes`、`sha256`、计数 `counts` 和 `records`、排除摘要。
   - 告诉用户包和旁边的 `.sha256` 文件都在 `package` 那个目录里，并把这个完整路径给用户：
     - v0.2：包在**本会话工作目录**下的 `pf-v02-export/<时间>-<8位>/` 里。Pi Web 的文件浏览器只显示会话工作目录（以及 HOME 下登记过的目录），本会话的目录一定看得到，所以就在这个目录下载这两个文件。不要加 `--out` 把包放到别处（例如 `/workspace` 下还没有会话时，Pi Web 浏览不了它）。
     - v0.3：包在工作空间的 `scratch/raw/<时间>-v02-export-<8位>/` 里。
       - 告诉用户**工作空间相对路径**：把 `package` 开头的 probe `source.workspace` 去掉，例如 `scratch/raw/20261203T120000Z-v02-export-1a2b3c4d/pf-v02-export-….tar.gz`。
       - 同目录还有 `<包名>.sha256`，也要告诉用户。
       - 让用户在主机的文件页找到这两个文件，点「下载」。
     - 裸机：包在工作空间的 `scratch/raw/<时间>-v02-export-<8位>/` 里，把 `package` 的完整路径给用户。用户把包和 `.sha256` 拷到要打开 v0.3 客户端的电脑上（`scp`/`rsync`，或机器上的 v0.2 Pi Web 文件浏览器：会话工作目录就在这个工作空间里）。`scratch/raw/` 只保留 3 天（`pf doctor --prune-scratch` 会清），请尽快拷走。
   - 导入：在 v0.3 左侧对应工作空间点「⋯ → 导入」，选这个包。会话列表里会自动出现导入对话，在那里继续。
   - 提醒用户：
     - 包里有聊天记录和工作区文件，请当作私密文件保管；
     - 导入完成前，不要在原机器上恢复这些工单。
