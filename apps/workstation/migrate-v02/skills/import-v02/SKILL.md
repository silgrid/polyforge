---
name: import-v02
description: Imports a migration package (pf-v02-export/2, or /1 from an older export kit; from a v0.2 workstation or another v0.3 host's 导出) into this v0.3 workspace, and undoes such an import. Use when the first message says 用 import-v02 skill 导入 v02-import/<包8>/import.json, or the user says 导入 v0.2 数据 / 导入旧数据 / 撤销 v0.2 导入 / undo the v0.2 import. You only orchestrate and talk; the bundled script import-v02.mjs does every read, write, id mapping, journal entry and undo.
---

# import-v02 — 把 v0.2 的数据导入 v0.3

你只做编排和对话：讲清要导入什么、逐项问冲突、执行、汇报、给续跑清单。解析、写入、新旧 id 对照、journal、撤销全由脚本 `import-v02.mjs` 完成。

## 禁止动作

- 只运行 `node <脚本> inspect|apply|resume|undo …`，以及用户同意后 `RESUME.md` 里列出的命令（补仓库、外部模式的 end-session、machines primary 与 submit）。内置模式的续跑一律用 `node <脚本> resume`，不要自己跑 `pf submit --adopt-capsule`。
- 不自己读写包里的内容（含 `records/*.jsonl` 工单、记忆记录），不解包，不手动 `pf file create` / `pf remember` / `pf file comment` 补数据。
- 不执行包里的任何东西：不运行其中的脚本，不 `git apply` 其中的 diff。
- 不改、不删 `v02-import/<包8>/` 下脚本写的文件和 `<state>/imports/<importId>/` 下的 journal；不自己写 `import.json`，不读、不打印令牌文件。
- 冲突不替用户决定。用户没答完，不执行 apply。只有用户明确说「全部保留」或「全部另存」时才用 `default`。
- 续跑、撤销都要先得到用户同意。

## 脚本位置

本 SKILL.md 所在目录记作 `<skill>`（先 realpath：它是 Bundle 里 `station/skills/import-v02` 的链接）。脚本是 `<skill>/../../migrate-v02/import-v02.mjs`；源码树里是 `<skill>/../../import-v02.mjs`。下面用 `<脚本>` 指代它的绝对路径。

## 找到 import.json

- 首条消息里写了 `v02-import/<包8>/import.json`（相对当前工作空间），直接用。
- 用户说「导入」或「撤销」但没给路径：列出 `<工作空间>/v02-import/*/import.json`。只有一个就用它；有多个就按 `package.name` 和 `createdAt` 让用户选。
- `v02-import/` 下有包文件（`*.tar.gz`）却没有对应的 `import.json`：这个包主机还没有登记过。请用户在这个工作空间的「⋯ → 导入」打开「数据迁移」，确认 `v02-import/` 里只有这一个包，点「导入」；主机会新开一个导入对话，在那个对话里继续。不要自己登记、不要自己写 `import.json`：导入会话用的令牌只能由主机发。

## 步骤

1. **预览**：`node <脚本> inspect <import.json>`。stdout 是一个 JSON。`ok:false` 时按文末的错误表处理。
   - `already` 是 `done`：告诉用户这个包已经导入过，可以看 `v02-import/<包8>/RESUME.md`，或者撤销。
   - `already` 是 `applying`：上次没做完，直接从第 4 步继续（同一条命令会接着做）。
2. **讲解**（用用户的语言，简短，先说结论）：
   - 包从哪来：照 `origin` 说——v0.2 工作站的导出、v0.2 裸机 pf 的导出（pf 直接跑在机器上，没有工作站容器；AIHub 是团队 AIHub），或另一台 v0.3 主机的导出（都是同一种包，导入方式相同），以及导出时的版本（v0.2 工作站：镜像、组件、pf；裸机：只有 pf；v0.3：镜像及其基础层、Bundle、pf）。`origin` 里写「未知」的就说未知，不要猜。
   - `recordsSource.schemaVersions` 只用来补充说明来源库的版本状态（例如「v0.2.1–v0.2.4 的结构都在」），不影响导入。
   - 来源 `source.mode`：`local` 是 v0.2 的内置 AIHub，工单、评论、记忆会作为新记录写进这里绑定的项目，id 会变，原作者和原时间写在正文开头；`external` 是团队 AIHub，工单和记忆本来就在服务器上，这里只导入会话、文件和仓库。
   - 包里带了多少条记录，用 `recordCounts`（导出端写的各类条数）；会导入什么，用 `counts`：会话数、新文件数、与现有文件相同的文件数、冲突数、仓库数、scratch 条目数、未完成工单数、评论数、运行记录条数（`notes`，未完成工单的）、记忆数；只作参考的已关闭工单数、其他项目的记忆数、团队消息会话数。包里有运行记录时要说明：它们不会成为这台主机 AIHub 的运行记录，每张导入的工单上加一条评论原样抄录，参考资料里每张工单也有「运行记录」一节；要处理的在评论里处理。
   - 没带过来的，照 `notCarried` 逐条说（含「可重建的内容自动排除」和「scratch 只带了文档」的几项）；`excluded` 里 `reason` 为 `credential` 的只报名字，说明凭据文件不会迁移，需要在 v0.3 重新登录或配置。
   - 要重新登录的凭据：`credentials` 每项报 `name` 和 `purpose`（`declared` 是仓库的环境声明要求的）。只有新格式（`package.format` 为 `pf-v02-export/2`）的包有这份名单。
   - 仓库：`repos[]` 每个仓库一行，按 `action` 讲：`clone` 从 `from`（旧主机记下的远端）克隆到旧主机的同一提交，再套上包里远端没有的提交；`fetch` 仓库已存在，旧主机的分支取到 `refs/heads/v02/*`（`capsules/`、`scratch/` 下的仓库取到 `into` 那个仓库的 `refs/heads/v02/<原路径>/*`（路径里以 `.` 开头的段改成 `_`，例如 `.repo/app` 的 `main` 是 `refs/heads/v02/_repo/app/main`）），不自动合并；`worktree` 是 capsule 里的 worktree，它检出的分支随 `of` 那个仓库的提交一起来（落在 `into`），不重建目录；`reference` 只把 bundle 放进 `v02-import/<包8>/` 供参考；`skip` 不动。克隆要用这台主机的 git 凭据。
   - `environment` 不为 null：包里有旧主机的环境快照，导入后放在 `v02-import/<包8>/environment-snapshot.json`。
   - 写到哪里：`target.target`（AIHub 与项目）。`target.problems` 里：
     - `unbound`：停下，请用户先在设置里给这个工作空间绑定项目，再重新运行预览；
     - `target-required`：把 `target.candidates` 列给用户，问写进哪一个；
     - `server-mismatch`（external）：说明续跑需要绑定 v0.2 用的那个 AIHub 和项目，会话和文件照样可以导入。
   - 续跑能力，用 `resume`：每张工单一行，`resumable` 为 true 的说「能从步骤 X 接着做」，false 的照 `reason` 说为什么不能，null 的说「要到提交时才知道」。external 模式的候选要和用户逐张确认是不是 v0.2 工作站上暂停的那张。
   - 缺仓库：`target.repoFix` 不为 null 时，说清缺哪些仓库（`repoFix.missing`），以及补法 `repoFix.command`。这条命令用 `--repos-json` 整体替换项目的仓库清单（已含现有仓库及其说明），要项目维护者或管理员执行；`<url>` 处要用户提供地址。不补就续跑的话，领取会报 DAEMON-507、工单进 blocked，所以这些工单先导入为登记工单。
   - 本地记忆、用户级规则与 skill：`harness[]` 每个文件一行，`target` 是它在本机的落点（`~` 为当前用户的家目录；Claude 记忆放在**这个**工作空间对应的项目目录下）。按 `status` 讲：`new` 新放入；`same` 本机已有一模一样的，跳过；`v02` 本机已有不同的，保留本机的，导入的另存 `<落点>.v02`（Pi 的规则文件 `AGENTS.override.md`、`AGENTS.md`、`CLAUDE.md` 算一组：本机已有自己的任何一个时，导入的这几个都另存 `.v02`，免得 Pi 改读导入的那个）；`blocked` 落点或其上级是链接或非目录（例如主机自带 skill 的链接），不往里写，只把导入的那份放到 `v02-import/<包8>/harness/…` 供参考。这几类不用问用户，撤销时会删掉本次放入的文件和 `.v02`。
   - `notes` 照说，尤其是「撤销时导入的记忆会被永久删除」。
3. **逐项问冲突**：`conflicts[]` 每一项报路径、现有大小 `existingSize`、包里的大小 `newSize`，问选哪个：
   - `keep` 保留现有，不导入这一份；
   - `v02` 另存一份 `<路径>.v02`，现有的不动；
   - `overwrite` 用包里的覆盖（只有 `choices` 里有它时才能选；撤销时能恢复原文件）。

   一次问一项。把答案写进 `v02-import/<包8>/decisions.json`：

   ```json
   { "target": { "profile": "<profile>", "project": "<项目>" },
     "files": { "<路径>": "keep" },
     "default": null }
   ```

   `target` 只在第 2 步问过用户时写；`default` 只在用户明确说「全部保留」（`"keep"`）或「全部另存」（`"v02"`）时写。
4. **执行**：和用户确认后运行 `node <脚本> apply <import.json> --decisions v02-import/<包8>/decisions.json`（没有冲突、也不用选目标时可以不带 `--decisions`）。中途失败时，修好原因后**原样重跑同一条命令**：脚本按 journal 接着做，不会重复写。导入做完以后再运行同一条命令，只重试上次因为网络、凭据或远端不可达没导入成功的仓库（回答里 `already: "imported"`，`retried` 是这次的结果）。
5. **汇报**：用返回的 `report`：
   - 会话：`sessions.imported` 个已出现在会话列表，可以打开、继续聊；`sessions.unusable` 里的会话主机读不了，原文件留在 `reference` 路径；
   - 文件：写入、相同跳过、保留现有、另存 `.v02`、覆盖、跳过（`skipped`，导入途中路径被占用或不安全）各多少；
   - 本地记忆、规则与 skill（`harness`）：新放入 `written`、相同跳过 `same`、另存 `.v02` 的 `v02` 各多少，`blocked` 里的只放在 `v02-import/<包8>/harness/` 供参考；新会话才会读到放入的规则和 skill；
   - 仓库：新 clone 几个（停在旧主机的同一提交）、取了分支的几个；已存在的仓库，旧主机的分支放在 `refs/heads/v02/*`，没有自动合并；远端在导出后前进、和旧主机分叉的分支，克隆停在远端的版本，旧主机的版本在 `refs/heads/v02/<原路径>/<分支>`（`repos.notes` 有写真实的名字）；远端前进了而旧主机没有新提交的分支，停在远端更新的提交上，`repos.notes` 写了两边的提交号，要照说；`repos.notes` 照说；`repos.failed` 每行是没导入成功的仓库、原因 `reason`、`retry` 和 `bundle`（未推送提交的 bundle 拷到了这里）：`retry` 为 true 的（网络、凭据、远端暂时不可达）请用户修好后让你再运行一次第 4 步的命令，只重试这些；为 false 的（缺依赖的提交，重试没用）照 RESUME.md 里的步骤手工从 bundle 取回；
   - 凭据：`credentials` 逐项提醒用户在这台主机重新登录（`RESUME.md` 末尾也列了）；
   - 环境快照：`environment.snapshot` 不为 null 时，告诉用户旧主机装了什么记在这个文件里；
   - 工单、评论、记忆各写了多少条，运行记录抄成了几条评论（`noteComments`）；参考资料在 `paths.output`；
   - 续跑清单：`paths.resume`（即 `RESUME.md`），把 `resume[]` 每张票一行讲给用户。
   - 最后一步，重建环境：导入只带数据，开发环境要按各仓库的声明在这台主机上重建。请用户在工作空间菜单打开「⋯ → 重建环境」，看清单、勾选后执行（这一页只有用户能操作，你不能替他执行）；有环境快照时，页面在各项旁边显示旧主机的版本。再提醒一遍上面要重新登录的凭据。
6. **续跑**（每张都先问用户）：照 `RESUME.md` 逐张处理。
   - **local**：如果有「先补仓库」，先请用户（或项目维护者）执行那条命令。然后运行 `node <脚本> resume <import.json> <新工单 slug>`：
     - 脚本提交后会只读核对接链是否真正落定（最多约 90 秒）：本机已领取、链是导入的那条（`evidence`：`capsule_adopted` 或 `execution`）才答成功（`confirmed: true`、`placement: "claimed"`）。本机的自动领取抢先领走时也走同一套核对。
     - 只有成功时才告诉用户「已续跑」；`adopt-failed`、`adopt-pending`、`adopt-unconfirmed` 都不是成功（见错误表）。
     - 同一张票再运行一次会回答 `already: "resumed"`。
     - 失败码见文末错误表；`adopt-lane-unfit`、`adopt-chain-not-empty`、`adopt-damaged` 都是终局，不要再试。
   - **external**：先 `pf ops end-session <wi> --reason "v0.2→v0.3 迁移"`（要 AIHub 管理员或项目维护者，没有权限就请维护者执行），再 `pf machines primary <本机 machine id>`（`RESUME.md` 里写好了本机的 id），最后 `pf submit <wi>`。
     - `machines primary` 把这台主机设为用户的主主机：工单只在执行人的主主机上领取，从 v0.2 迁来的人主主机通常还是旧工作站，不设的话 `pf submit` 会被拒（`waits for the primary host`）。执行前讲清：设一次就够，之后用户执行的工单只在这台主机上领，旧主机不再领。
     - `RESUME.md` 里写的是 `<本机 machine id>` 时，先运行 `pf --profile <cell> ops status`，第一行 `daemon:` 后面的第一个词就是本机 id。
   - `RESUME.md` 末尾的「依赖」要等两张票都绑定 lane 之后再建。
7. **撤销**（用户说「撤销 v0.2 导入」时）：先讲清会删什么、留什么——删掉本次导入写入且之后没被改动的文件、会话、仓库 clone、记忆（永久删除）、未开始续跑的登记工单（取消）；改动过的、已开始续跑的、作者不是本人的一律保留并点名；导入前就有的东西不动；迁来的包和 `import.json` 留着，以后可以重新导入。用户同意后运行 `node <脚本> undo <import.json>`，把 `counts` 和 `kept` 讲给用户。`already: "undone"` 表示早就撤销过。

## 错误（`ok:false` 的 `code`）

| code | 怎么办 |
|---|---|
| `pkg-format` / `pkg-exporter` | 包是别的版本的导出脚本写的（这个版本只认 `pf-v02-export/1` 和 `/2`）：请用户按这台主机「数据迁移」页给出的提示词，在旧环境上用它的导出 skill 重新导出 |
| `pkg-corrupt` / `pkg-truncated` / `pkg-digest-mismatch` / `pkg-missing-member` / `pkg-unlisted-member` / `pkg-no-manifest` / `pkg-bad-manifest` | 包损坏或不完整：请用户重新推送；不要尝试修包 |
| `pkg-unsafe-member` / `pkg-ratio` | 包里有不允许的内容，已整包拒绝：请用户重新导出，并告诉维护者 |
| `no-space` | 磁盘不够：告诉用户需要的空间，腾出后重跑 |
| `pkg-records-format` | 包里工单、记忆记录的格式这个版本不认：请用户按这台主机「数据迁移」页给出的提示词重新导出 |
| `pkg-bad-records` | 某条记录不符合包里的 `records/schema.json`（缺必需字段或类型不对，`detail` 点名文件、行与字段），或文件条数与 `records.counts` 不符：包损坏，请用户重新导出 |
| `binding-required` / `target-required` | 回到第 2 步：先绑定项目，或问用户选目标 |
| `decisions-missing` / `decisions` | 回到第 3 步，补问 `extra.conflicts` 里的路径 |
| `pf-missing` | 本机找不到 pf：请用户检查主机安装 |
| `pf-failed` | 把 `detail` 告诉用户（含 pf 的错误码）；修好后原样重跑同一条命令 |
| `token` / `host-refused` / `host-unreachable` | 主机的导入接口不可用或令牌已失效：请用户把 `v02-import/<包8>/package/` 里的包拷一份到 `v02-import/`，在「数据迁移」里再点一次「导入」（同一个包主机只留一份，发新令牌，并新开一个导入对话），在新对话里重跑 |
| `repos-missing` | 目标项目缺 capsule 需要的仓库（`extra.missing`）：把 `extra.command` 讲给用户，由项目维护者或管理员执行后，再运行一次 resume |
| `adopt-lane-unfit` | 本机装的 lane 续跑不了这条链（`extra.missing_steps` 或 `extra.contract`）：这张票保持登记工单，不再重试 |
| `adopt-chain-not-empty` | 这张票在 AIHub 上的链已有别的历史，脚本绝不覆盖：点名告诉用户，它已进 blocked，只能 `pf cancel` |
| `adopt-damaged` | capsule 损坏：保持登记工单，参考 `work-items/` 下的记录重新做 |
| `adopt-lane-mismatch` | 这张票被手动绑了别的 lane：告诉用户，不要再试 |
| `adopt-failed` | 领取被接受了，但接链失败，工单已进 blocked：把 `detail` 里的原因（例如主机没有 git 身份）告诉用户；修好后按提示运行 `pf answer <新工单> --text "继续"`，再运行一次本命令核对 |
| `adopt-pending` | 已提交，在本机排队，接链要等领取时才发生：告诉用户还没开始续跑，稍后再运行一次本命令核对（不会重复提交） |
| `adopt-unconfirmed` | 等了上限时间仍核对不到它在本机接链运行（或被别的机器领走）：把 `detail` 告诉用户，等一会儿再运行一次本命令，或用 `pf watch <新工单> --once` 看状态 |
| `not-resumable` / `unknown-work-item` / `external-resume` | 照 `detail` 说明：不能续跑的原因、清单里没有这张票，或外部模式要照 `RESUME.md` 执行 pf 命令 |
| `apply-unfinished` | 导入还没做完：先原样重跑 apply |
| `undo-unfinished` | 上一次撤销没做完：先再运行一次 undo |
| `not-imported` | 这个包还没导入过，没有可撤销的 |
| `import-json` / `usage` | 路径或参数不对：重新确认 `import.json` 的位置 |
