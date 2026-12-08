---
name: export-v02
description: Exports one workspace's data into a migration package (pf-v02-export/2) for the v0.3 import (the new host's 「数据迁移」). Works on a v0.2.4 workstation, on a v0.3 host and on a bare-metal pf (pf and its daemon straight on a machine). Use when the user says 导出 / 导出数据 / 迁移到 v0.3 / 打包旧数据 / export my data / migrate to v0.3, or when a v0.3 「⋯ → 导出」 session starts with this skill. Lists every kind of data, asks the user category by category what to export, then packs the chosen ones. You only orchestrate and talk; the bundled script export-v02.mjs does every read and write.
---

# export-v02：导出一个工作空间的数据

你只负责编排和对话：讲解、逐类询问、停住工单、汇报。读取和打包都由脚本 `export-v02.mjs` 完成。

## 禁止动作

- 只运行 `node <脚本> probe|build …` 和第 5 步列出的 pf 命令。不要自己读、拷贝、打包、cat、grep 用户数据（会话、工作区、数据库）；不要打开 `aihub.db`（不跑 sqlite3、python）。
- 不要读、也不要打印凭据文件（`~/.pi/agent/auth.json`、`~/.claude/.credentials.json`、`~/.config/polyforge/cli*.toml`、`~/.ssh/` 等）。包里本来就不会有它们。
- 不要改 `export-v02.mjs`，也不要用别处的副本。脚本报 `sha-mismatch` 时停下，请用户重新获取导出工具。
- 没有默认集合：每一类数据、每一个 scratch 条目都要问用户，不要替用户决定。用户没答完，就不执行 build。
- 能重建的内容（依赖、构建产物、缓存、镜像和归档、测试临时目录、日志、仓库声明的 `rebuild_dir`）脚本一律排除，用户说「全部带」也一样；不要想办法把它们塞进包里。
- 不要加 `--allow-running`，除非用户明确同意「这些在跑的工单不带进度」。
- 导出后不要在原机器上继续这些工单（旧版的 `pf resume`、新版的 `pf answer`）或 `pf ops auto on`（会和包里的进度分叉），除非用户决定放弃迁移。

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
   - 能重建、不进包的：`rebuildable`（文件数 `files`、字节 `bytes`，`reasons` 按原因分：`dependencies` 依赖、`build-output` 构建产物、`cache` 缓存、`archive` 镜像和归档、`test-temp` 测试临时目录、`log` 日志（`logs/` 目录里只有报告类文档 md、html、图片、pdf、drawio 会带，其余原始输出都不带，只带文档时也一样）、`repository` scratch 里的仓库（它的未推送提交随「仓库」一类走）、`rebuild-dir` 仓库声明的可重建目录）。到新主机按仓库的环境声明重建。
   - 要在新主机重新登录的凭据：`credentials`，每项 `name` 和 `purpose`；`source` 为 `declared` 的是仓库的环境声明要求的，`found` 的是这台机器上找到的凭据文件（只报名字，内容不进包）。
   - 环境快照：`environment`（工具链数 `tools`、系统软件包数 `systemPackages`、镜像数 `images`、装了的 Harness `harnesses`）。这份快照总会进包，导入后新主机的「重建环境」页在各项旁边显示旧主机的版本；`unavailable` 列出这台机器上没有应答的命令（没装 docker、dpkg 等），那几类就是空的。
3. **逐类问**：对 `categories[]` 里 `available:true` 的每一类，报数量 `count` 和大小 `bytes`，问「要不要导出」，一次问一类。`bytes` 为 null 的几类读自同一个 AIHub，总量约为 `estimate.dbBytes`。

   | name | 怎么说 |
   |---|---|
   | `sessions` | 会话（聊天记录），导入后在会话列表里能续聊 |
   | `files` | 工作空间文件（不含 `capsules/`、`scratch/`、`.repo/`） |
   | `repos` | git 仓库：只带远端没有的提交（含打在这些提交上的 tag）、本地改动、未跟踪文件；远端已有的只记地址、分支和提交号，导入时从远端克隆到同一提交。`capsules/`、`scratch/` 下的仓库只带未推送的提交（`repos[].into` 是导入时放进的那个 `.repo/<名>`）；同一个仓库的多个 worktree 只带一份，worktree 的 `repos[].of` 是带它提交的那个仓库。`repos[].stashes` 是 stash 条数：stash 不随包，有的要告诉用户先处理（提交或丢弃）。`repos[].offBranchTags` 的 `count` 大于 0 时单列一行：「N 个 tag 指向不在任何分支上的提交，无法离线判断是否已推送，已随包带上（约 X MB）」（X 由 `bytes` 换算）。「是否已推送」按旧环境本地记下的远端分支判断，导出不联网：远端分支可能过期，提醒用户导出前先在各仓库 `git fetch --prune` 一次（不加 `--prune`，远端已删掉的分支在本地还留着记录，只在这些分支上的提交会被当成已推送而不进包，导入时就取不到） |
   | `work-items` | 工单，连同评论、依赖、历史和运行记录（已关闭的工单只作参考） |
   | `memories` | 记忆 |
   | `messages` | 团队消息 |
   | `capsules` | 未完成工单的进度，导入后能从中断处续跑；必须同时选 `work-items` |

   然后对 `scratch[]` 的每一项，报 `id`、`ageDays` 天前更新，以及两种带法的大小：全带 `bytes`/`files`、只带文档 `docs.bytes`/`docs.files`（md、html、svg、图片、pdf、txt、csv、json、yaml、toml、drawio）；`rebuildable` 是其中能重建、不会带的部分。问「全带、只带文档，还是不带」，建议用 `suggested`（`raw/` 下的批次建议只带文档）。用户明确说「全部带」「全部只带文档」或「全部不带」时照办。记下选中的类别名和 scratch 的 `id` 及带法，原样使用：全带写 `<id>:full`，只带文档写 `<id>:docs`（只写 `<id>` 等于按 `suggested`）。

   再对 `harness[]`（本地记忆与用户级规则）的每一项，报 `id`、文件数 `files`、大小 `bytes`，问「带不带」，问法同 scratch（没有默认集合）：

   | `id` | 怎么说 |
   |---|---|
   | `claude/memory` | 这个工作空间的 Claude 自动记忆（`~/.claude/projects/<编码>/memory/`），导入后放到新工作空间对应的位置 |
   | `claude/AGENTS.md`、`claude/CLAUDE.md`、`pi/AGENTS.override.md`、`pi/AGENTS.md`、`pi/CLAUDE.md` | 用户级规则，对这台机器上所有工作空间生效（Pi 只读其中第一个存在的，顺序 `AGENTS.override.md`、`AGENTS.md`、`CLAUDE.md`）；导入时新主机已有的保留，导入的另存 `.v02`（新主机已有自己的 Pi 规则文件时，导入的 Pi 规则全部另存 `.v02`） |
   | `claude/skills/<名字>`、`pi/skills/<名字>` | 用户自己装的 skill |

   `settings.json` 和凭据从来不在其中；主机自带的 skill（`polyforge`、`output-format`、`import-v02`、`export-v02`，`excluded` 里的 `bundle-skill`）、指到别处的链接（`skill-link`）也不带。记下选中的 `id`，原样使用。

   external 模式另外讲 `externalWorkItems.items`：本机做过、还没完成的团队工单（slug、状态、lane、当前步、是否已暂停）。问用户要不要交给新主机续跑。
   `externalWorkItems.hubQueried` 为 `false` 时告诉用户：团队 AIHub 的工单列表没读到或没读全（stderr 的 `[export-v02]` 行写了原因），这份清单可能不全，导入时会再查一次团队 AIHub。
4. **停住工单**：只在两种情况下做——local 模式选了 `capsules`；或者 external 模式下用户同意交给新主机。
   1. `pf ops auto off`（裸机上这会停掉整台机器的自动领取，包括这个 daemon 服务的其他工作空间：先告诉用户）
   2. `pf --json ops status`：`jobs[]` 里 `status` 不是 `paused`/`done`/`end_pending` 的，逐个 `pf pause <work_item_id>`。
   3. 再跑 `pf --json ops status`，直到没有在跑的 job，且 `queue.pending` 为 0。pending 的 submit 让用户决定：取消，或者等它开始后再 pause。
   4. 暂停被拒（例如 DAEMON-409）时，照 pf 的提示处理，或者问用户。

   顺带说明怎么续跑：local 模式下，已暂停工单的进度会打进包；external 模式下，导入后由项目维护者在新主机上 `pf ops end-session` + `pf submit` 续跑。
5. **打包**：先加 `--dry-run` 跑一次同样的命令：`node <脚本> build --dry-run --expect-sha <probe 的 exporter.sha256> --categories <类别1,类别2,…|none> --scratch <id1:docs,id2:full,…|none> --harness <id1,id2,…|none>`，需要时加 `--project <名字>`。它什么也不写，只回答预计大小：`estimate.bytes`（未压缩）和 `estimate.compressedBytes`（按抽样的压缩比估的包大小）。把这两个数和 `rebuildable` 告诉用户，用户同意后去掉 `--dry-run` 再跑一次，正式打包。被拒时（两次都可能）：

   | `error.code` | 怎么办 |
   |---|---|
   | `auto-on` / `jobs-running` / `queue-pending` | 回到第 4 步 |
   | `categories-unchosen` / `category-unknown` / `category-unavailable` / `category-conflict` | 回到第 3 步（名字原样来自 probe；`capsules` 要和 `work-items` 一起选） |
   | `project-unchosen` | 回到第 2 步问项目（裸机：这个工作空间绑了多个项目），加 `--project` |
   | `workspace-unchosen` | 裸机：回到第 1 步问导出哪个工作空间，加 `--workspace`；或请用户先 `pf daemon ensure` |
   | `scratch-unchosen` / `scratch-unknown` | 回到第 3 步（id 原样来自 probe） |
   | `scratch-mode` | 带法只能是 `:full` 或 `:docs`：回到第 3 步 |
   | `harness-unchosen` / `harness-unknown` | 回到第 3 步问本地记忆与规则（id 原样来自 probe 的 `harness[]`） |
   | `sha-mismatch` | 停止：脚本被改过，或者不是同一版本，请用户重新获取导出工具 |
   | `no-space` | 告诉用户需要多少空间，问一个空间够的目录，加 `--out <目录>` 重跑 |
   | `source-changed` | 导出过程中有文件变短了，直接重跑 build |
   | `verify-failed` | 回读核对不一致，重跑一次；再失败就停下报告 |

6. **汇报并交给用户**：
   - 说明选了哪些类别、包的路径 `package`、大小 `bytes`、`sha256`、计数 `counts` 和 `records`、排除摘要 `excluded` 和能重建、没带的 `rebuildable`。
   - 回答里的 `offBranchTags` 每项照第 2 步那句单列一行（仓库 `path`、条数 `count`、大小 `bytes`）。
   - 把第 2 步的凭据名单再说一遍：凭据不进包，到新主机要重新登录或另行搬运。
   - 告诉用户包和旁边的 `.sha256` 文件都在 `package` 那个目录里，并把 `package` 的**完整路径**给用户（新主机的「数据迁移」会列出找到的数据包；列不出时，用户输入这个路径）。包留在原处，不用下载、不用拷走：
     - v0.2：包在**本会话工作目录**下的 `pf-v02-export/<时间>-<8位>/` 里。不要加 `--out` 把包放到别处（「数据迁移」在容器的 `/workspace`、`/root`、`/home` 下，机器本身则在登录用户的家目录和这三处下，往下找十层，跳过 `node_modules`、`.git`、`.cache`）。
     - v0.3：包在工作空间的 `scratch/raw/<时间>-v02-export-<8位>/` 里。
     - 裸机：包在工作空间的 `scratch/raw/<时间>-v02-export-<8位>/` 里。`scratch/raw/` 只保留 3 天（`pf doctor --prune-scratch` 会清），请尽快迁移。
   - 迁移与导入：在新主机要迁到的工作空间行点「⋯ → 导入」打开「数据迁移」，来源选这台机器（v0.2 工作站或 v0.3 主机再选它的容器），选中这个包开始传输；传完点「导入」，会话列表里会出现导入对话，在那里继续。
   - 提醒用户：
     - 包里有聊天记录和工作区文件，请当作私密文件保管；
     - 导入完成前，不要在原机器上恢复这些工单。
