# workflow-format — 车道文件和格式 (`pf help workflow-format`)

这是这台主机读的工作流格式：`LANE.md`、步骤说明 `steps/*.md`、`trial.yaml`、`AGENT.md` 和
`run: scripts/<名字>.ts` 的脚本。动手前跑 `pf help workflow-format`，不要凭记忆写。

## 车道的目录和限制

`pf workflow list` 的 `lanes` 是这台主机的全部车道，所有项目共用；`custom_dir` 是
自定义车道的目录，下文写作 `<custom_dir>`。新建、复制一份或改名时，**车道名不能和内置车道相同**；
直接编辑内置车道会存成它的本地版本，名字不能改，也不能删除。

从零写：创建 `<custom_dir>/<车道名>/`，按下面的例子写 `LANE.md`、`steps/*.md` 和 `trial.yaml`。
从内置车道改：可以直接在工作流页点「编辑」改出自定义版本（第一次保存只能保存为新版本，之后可选「覆盖」或「新版本」，随时可以「改用官方」）；
若要另起一条独立车道，用工作流页的「复制一份」创建编辑副本，或把车道和它引用的说明一起复制到 `<custom_dir>/<新名字>/`，再改头里的 `lane`；
引用的 `_shared/…` 说明也要一起复制，让新目录内的相对路径成立。
`<custom_dir>` 下以 `_` 开头的目录由主机管理，不要手改；只有 `_shared/` 可以自己放共用说明。

本地版本和自定义车道都独立保存，内置车道随主机升级更新时不会盖掉你的本地版本，页面会提示「官方有更新」。

不建票也能跑（`pf workflow start <车道>`）的车道，步骤只用 `run: session`、脚本或已登记的动作（`run: tool:<名字>`），不写 `branch`、`hub`，
也不欠 `plan-fast`、`plan-light`、`plan-full` 这三种检查；步骤要用的东西由它们自己写进 `artifacts/`。
无票运行的会话步骤只用 `pf step run` 和 `pf step handoff` 这两条步骤命令。启动智能体结束运行用 `pf run decide`，无需 `pf run wrap`。

## 头只写工具要读的事实

`LANE.md` 第一行是 `---`，接 YAML，再单独一行 `---`，下面全是 Markdown。
最少写 `format: 1`、`lane`、`summary`、`steps`。不要把决策写成脚本。

- `format` 是数字，不是字符串；`lane` 与目录同名，不以 `.` 或 `_` 开头，
  不含路径分隔符，也不能叫 `session`（保留给会话直接做的票）；`summary` 是一句非空说明。
- `steps` 是非空列表。每项的 `id` 唯一，匹配 `[a-z][a-z0-9-]*`；`session` 和 `butler` 是保留 id。
  `run` 选 `session`、已登记的动作 `tool:<名字>`（工单默认登记 `tool:sync`、`tool:publish`、`tool:merge`），或自己写的脚本 `scripts/<名字>.ts`（见「自己写脚本」）。用了新登记 `run: tool:<名字>` 的在跑运行不能直接退回旧版主机，升级回退前需先跑完或先停。
- `session` 必须给 `brief`：相对车道目录、实际存在的文件，如 `steps/build.md`。
  声明允许带说明的动作（如 `tool:sync`）也可给 `brief`，供冲突或介入时同名会话使用。
- **列表顺序默认连主路径**，也可用 `next` 显式声明前向分支与汇合，用 `back: [build]` 画返工/退回箭头，目标都必须是已有 id。
  - `next`（步骤可选字段）：步骤 id 或 `{to: <步骤id>, when?: <单行非空说明>}` 的列表（只认 `to` 和 `when`）。省略时连到 `steps` 下一项；`next: []` 表示终点；写非空 `next` 后不再画隐式顺序线。目标不能指向自己、同一步内不重复，且全部前向边（显式 `next` 加隐式顺序边，不含 `back`）不能成环——退回写在 `back`。某步有 ≥ 2 条出边且至少一条带 `when` 时，若其他带 `when` 的分支会汇合回首条目标，首条留在主线、其余全部备选为条件支路；否则全部出边同属条件分支；仅经条件支路可达的步骤在结构图画虚线框，也不计入卡片主线步数。
  - `next` 与 `back` 只用于画图、主线计步与校验，都不是守卫的跳转许可表；何时跳过、回退或停票由正文写明。

用得到才加的车道选项：

- `max_rework: 2`：最多返工几次，非负整数，默认 2。
- `acceptance: required`（工单工作流专用，默认）；确实无需验收和方案审查才写 `none`。
- `exclusive: true`：工单工作流下同项目同时只跑一张，第二张会先占住再显示「启动失败」，前一张结束后点「重试」；无票工作流（`pf workflow start`）下同一工作空间同时只跑一个，已有在跑时直接拒绝并清理目录，不占位。
- `branch: "epic/{seq}"`（工单工作流专用）：指定子票分支模板。
- `fits: {conf_paths: "docs_path"}`（工单工作流专用）：适用范围，方案审查时核对。
- `params: {audit: "on"}`：参数默认值都用字符串，派发时供 `PF_PARAM_*` 使用。
- `pipelines`：可选，非空列表，声明按单元并发或流水推进的阶段，每项含 `steps`、`concurrent`（可选）、`progress` 和 `label`（可选）：
  - `steps`（必填）：至少两个不重复的步骤 id，每步必须存在且为 `run: session`，同一步不能归属多段。
  - `concurrent`（可选）：属于本段 `steps` 的不重复子集，表示该步多个单元同时做。
  - `progress`（必填）：胶囊内相对文件路径（不含空段、`.`、`..`、盘符或 NUL），格式固定为 `{"format": 1, "units": [...]}`（无单元写 `{"format": 1, "units": []}`）；每项须有段内唯一非空 `id`、属于本段 `steps` 的 `step`、五选一 `state`（`waiting`、`running`、`done`、`rework`、`failed`），可选 `label`、单行 `note` 与 `waiting_for`（字符串数组），其余续开业务字段按原样保留、解析时忽略。
  - `label`（可选）：单行非空框标题。`pipelines` 只用于结构图/运行图展示、进度读取和校验，不改变引擎派发。
- `done`：完成时必须有的东西，和 `steps` 并列，写法同下面的 `owes`，如
  `done: [{handoff: verdict}, {evidence: plan-light}]`。启动智能体执行 `pf run decide --done` 时引擎逐项核对，
  缺一项就拒绝；不写只查通用三项：没有步骤或工具在跑、收尾已登记、合入的是验证过的提交。
  - 每一项都要有步骤在 `owes` 里写了它，否则保存和校验时报「没有步骤会产出它」。
  - 由 merge 之前的步骤欠的条目，合并前就查一遍，缺了不合；merge 之后的步骤才产出的，只在 `--done` 时查。
  - `file` 看文件在不在；`handoff` 看那一步最后一次交接是不是 done、有没有这个字段，评审结论 `redo` 不算有；
    `evidence` 要在最终提交上跑过并通过，同一项检查以最后一次为准。
  - 只写每条正常路都会产出的东西。`unit-red`、`unit-green` 这类证据跑在中途的提交上，
    不是最终代码，不要写进 `done`。

顶层和步骤里写错的键会在保存和校验时报错，并列出可用的键。

`done` 里的每一项，每条走到完成的路最后都要有，有条件才走的步骤尤其要看。用下面的试跑核对。
某条路产出不了的，要么让那条路也产出，要么别写进 `done`：告诉用户，由他决定。

可选的步骤字段：

- `budget: 30m`：墙钟时限，正时长，单位 `ms`、`s`、`m`、`h`，可连写如 `1h15m`。
  不写用主机默认，脚本步骤必须写；超时不是交接成功。
- `interrupt: never`：只有脚本步骤能写，主机更新时等它跑完，最多等到 `budget`。不写就直接打断。
- `access`：`files`、`network` 是字符串，`deny` 是字符串列表。只写任务需要的权限。
- `hub`（工单工作流专用）：允许步骤通过 `pf step hub` 写入时才列 `verbs`，如 `{verbs: [file]}`；
  可选 `attrs` 也是字符串列表。不要把账户凭据写进车道。
- `metric`（工单工作流专用）：步骤轮次填进摘要的栏目，选 `review`、`fixup` 或 `verification`。不写就没有对应统计；
  `review` 步骤的 `verdict` 只取三个判决值，其他步骤不限。
- `inputs`：声明这一步要收的输入，三种写法：`param:<参数>`、`handoff:<步骤>.<字段>`（取那一步最后一轮且必须 `done`，不看版本）、`file:<路径>`（主机核实存在后给出绝对路径）；末尾加 `?` 表示可选。脚本步骤和会话步骤都能写；保存和校验时核对参数、步骤和产出字段都存在并指出行号，开跑前缺必填输入会拒绝并写进这一轮记录。
- `actions`：只有脚本步骤能写，列出脚本里要通过 `call(动作, 输入)` 调用的业务动作名（工单业务默认提供 `checks`，返回某档位的结构化检查清单）。要独占整次运行的动作只能整步用（`run: tool:<名字>`），不能写在这里；业务没提供或要求独占的，开跑前就拒绝。
- `owes`：每项只写一个键和非空值，也可写成 `"evidence:fast"` 这样的字符串。
  `file` 指胶囊中的相对产物路径，`evidence` 指命令标签，`handoff` 指交接头字段名。
  只列每次都要交的东西；条件性的要求写在正文里。脚本说 `done` 时主机当场（以及重启补账时）核对 `owes`，缺项改记 `fail` 并写明缺什么。
- `fields`：按交接头字段名限制取值和通过值，如 `{ok: {in: ["yes", "no"], pass: ["yes"]}}`。`in` 在交接时核对；`pass` 只在 `--done` 和合并前核对时生效，`pf run check` 只看交没交。

## 六节正文

车道正文用这六个二级标题：`## 目标`、`## 正常路径`、`## 步骤`、`## 何时问人`、`## 硬底线`、`## 返工与停票`。

### 步骤会话：留下可核对的证据

`pf step plan` 只列命令，可用 `--tier fast|light|full`、`--repo`、`--check-carries`。
让步骤会话在自己的环境中逐条用 `pf step run` 执行。比如一个用 npm 的项目，
先提交一个会失败的测试，再提交实现，分别执行：

```sh
pf step run --label unit-red --unit parser --expect fail -- npm test
pf step run --label unit-green --unit parser --expect pass -- npm test
```

多仓可指定 `--repo`，重命令加 `--heavy`，计划标了独占的用 `--exclusive`。工具记入 `evidence.jsonl`，
包括证据 `id`、步骤、轮次、会话、标签、单元、预期、`argv`、`cwd`、
各仓 `heads[repo]` 的 `head` 和 `clean`、实际 `exit`、起止时间、
日志位置 `artifacts/runs/<n>.log` 和 `sha256`。不要手写证据行。
预期失败仍要看失败原因，不能把命令找不到当成测试先红。
写进 `done` 的证据，每项检查带自己的 `--unit`，改对命令后用同一个 `--unit` 重跑，
以最后一次为准；`plan-*` 只看计划里的命令，按目录和命令对应。

交接用 `pf step handoff --status done --body @handoff.md`；
做不到用 `fail`，需要决定用 `ask`。文件是非空 Markdown，可在开头用
两行 `---` 包住逐行的 `key: value`，字段不重复，值不空。比如 review：

```text
---
verdict: redo
---
阻断项 1：空输入会被当成有效记录。详见 artifacts/review.md。
只需补边界测试并修复解析器；沿用本轮范围。
```

`metric: review` 的步骤交接头写 `verdict`，只取 `merge`、`fixup`、`redo`；其他步骤的 `verdict` 不限。它不是 `--status`。
交接正文列明实际结果、产物路径、证据号和未解决项；不要让步骤自行决定下一步。
需要上下文时可用 `pf step recall`、`remember`、`memory`；记录事项用 `note`、
`followup`，向启动智能体发消息用 `pf msg send --to butler`。同票步骤有固定地址，
地址簿在每份步骤说明和启动智能体开场里；同票成员或启动智能体的信会叫醒没在跑的步骤，
被叫醒的步骤轮次为 0，可以读、跑检查、回信、写自己的 `artifacts/`，不改被审的
代码、不提交，也不能交接，只有启动智能体正式派发的那一步能交接。这些都不替代正式交接。

步骤派子 agent 用 `pf agent start --agent <智能体> --text "<任务>"`。它们的权限不比这一步宽，要联网就在这一步的
`access` 里写 `network: open`；都有结论了才能交接，等的时间算在 `budget` 里。子 agent 不能再派。

### 启动智能体：核对后决定

- 票提交后由主机认领；`pf run show <票>` 看当前步骤、轮次和最近交接。
  `pf agent start --role step <票> <步骤>` 开会话，也起脚本；醒着的步骤会在原会话转正，
  `--resume` 续开上一个会话（从没启动过时改为新开），退回说明用 `--context`。
  `member.failed` 说明哪个没轮到的步骤没起来或中途停了，票没停也不算返工。
- `pf run check <票> <步骤>` 逐项看 `owes` 的 `ok`、`missing`、`stale`。
  `pf run evidence <票>` 可按 `--step`、`--label`、`--head` 找记录。
  在场不等于通过：还要对照正文查退出码、提交、单元和命令覆盖。
- `pf run decide <票> --next review --expect build@1 --why "快检通过" --evidence <证据号>`
  是一条决定的形状。用实际步骤和轮次；写清证据和理由，决定会记到工单。
  返工用 `--rework <步骤>`，停票用 `--park --question '<一句话问题>' --option '<选项>'`（有现成的选项就写出来，每个一个 `--option`；停票与提问是同一操作，工具把问题和选项作为唯一一条消息发到用户信箱），结束用 `--done` 或 `--fail`。
  先用 `pf run wrap` 登记收尾，再 `--done`：引擎核对通用三项和 `done`，没过就逐行列出缺什么，票的状态不变，补齐后再执行一次。
  `done` 的缺项和「合入的提交没验证过」可以引用用户的正式答复放行；还有东西在跑、收尾没登记不能放行。
  `pf run merge` 动手前也按同样的规则查：merge 之前的步骤欠的 `done` 条目，和每个要合入的提交有没有通过的证据或 done 交接。没过就不合，放行用 `pf run merge <票> --heads … --per-owner <消息号>`。
  `pf msg send --to owner` 只提问，不替代停票；停票等答复用 decide 的 `--park --question` 一步完成。引用放行原话用 `--per-owner <消息号>`。
- 同步、发布、合入、收尾用 `pf run sync|publish|merge|wrap`，不是让步骤手工代做。
  工具步骤启动前会停掉醒着的步骤，先等在回复的步骤回完；需要时用 `pf run stop`
  全部停掉，但只停这一刻，之后的来信仍会叫醒步骤，要停住就停票；需要时可查
  `landings`、`known-red`。
- 已知红（`pf run known-red`）：登记用 `pf run known-red open --project <项目> --data @file`，
  文件写 `{"wi": "<修复票号>", "tests": [{"repo": "<仓>", "command": "<原命令>", "unit": "<测试项>"}], "batch": "<本批的票>", "source": "l2"}`
  （`source` 取 `l2` 表示集成检查发现，`l3` 表示发版核验发现）；
  销账用 `pf run known-red close --project <项目> --data @file`，
  文件写 `{"wi": "<修复票号>", "state": "fixed", "batch": "<本批的票>"}`（`state` 只写 `fixed` 或 `not_fixed`）。一份文件写一张修复票。

## develop 示例：一张票从实现到收尾

这是可独立复制的教学版。每个代码块的文件名相对于 `develop/`。`develop` 是内置车道的名字，
实际写时换一个，目录名和头里的 `lane` 一起改。

```markdown LANE.md
---
format: 1
lane: develop
summary: 实现并评审一张开发票，只合入验证过的提交。
max_rework: 2
done: [{handoff: verdict}, {file: artifacts/verify/report.md}, {evidence: plan-light}]
pipelines:
  - steps: [build, review]
    concurrent: [build]
    progress: artifacts/build/units.json
steps:
  - id: build
    run: session
    brief: steps/build.md
    budget: 1h
    owes:
      - file: artifacts/plan.md
      - evidence: fast
  - id: review
    run: session
    brief: steps/review.md
    back: [build]
    next:
      - {to: sync, when: 全部审过}
    fields: {verdict: {in: [merge, redo], pass: [merge]}}
    owes:
      - file: artifacts/review.md
      - handoff: verdict
  - id: sync
    run: tool:sync
    brief: steps/sync.md
  - id: verify
    run: scripts/verify.ts
    budget: 150m
    back: [build]
    next:
      - {to: publish, when: 全部通过}
      - {to: diagnose, when: 没过}
    actions: [checks]
    owes:
      - file: artifacts/verify/report.md
      - evidence: plan-light
  - id: diagnose
    run: session
    brief: steps/diagnose.md
    back: [build]
    next:
      - {to: publish, when: 补跑通过}
  - id: publish
    run: tool:publish
    back: [build]
  - id: merge
    run: tool:merge
    back: [sync]
---
# develop

## 目标
把满足验收条件的提交合入目标分支；若项目跳过合并，交付已发布的 PR。

## 正常路径
build → review → sync → verify → publish → merge，verify 没过才派 diagnose，由启动智能体收尾。

## 步骤
每次会话交接后用 pf run check 核对本步。缺项退回补，过期先核对提交。
- build：按执行表做单元，多个单元并行并逐个送 review；把验收里的普通命令一并写进 change-analysis.json；核对计划、先红后绿和当前提交快检再交接。
- review：看 verdict。merge 去 sync，redo 带阻断项编号退回 build；整张票同一个会话，复审只收口。
- sync：用 pf run sync 拿落地锁并同步。冲突时开 sync 会话，交接后用
  pf run sync <票> --continue；解决不了就问人。同步完成再验证。
- verify：脚本步骤，不带模型。done 核对报告和 plan-light 后去 publish；无 cause 的 fail 派 diagnose；带 cause 的脚本出错重派一次，第二次问人。
- diagnose：只在 verify 有红时派。归因到本票交 fail 退回 build；早就红或归因不清交 ask 问人；原 head 用 plan-light 补跑转绿交 done，核对 evidence 后去 publish。
- publish：验证通过后用 pf run publish；若项目跳过合并则直接收尾。
- merge：再核对 verify 与提交，用 pf run merge；引擎先查 done 的条目和提交有没有验证过，
  缺项补齐再跑，补不上问人；人工模式等人合入再核实。
- 收尾：不派会话。由启动智能体写 artifacts/wrap.md 与 artifacts/wrap/wrap.json，
  用 pf run wrap 登记结果与跟进事项，再用 pf run decide --done 完成。

## 何时问人
红灯归因不清、验收有歧义、需要放宽检查或人工合入内容不符时，
给用户发证据和选项，停票等回复。

## 硬底线
只合并验证过的 head。任何红灯只有用户对该项明确放行才可接受，
决定附证据号与 --per-owner 消息号。不得替会话补产物或改写提交历史。

## 返工与停票
退回 build 用 --rework，超过两次停票。目标分支移动回 sync 重验，
用 --next，不计返工。会话断线未交接，先查状态，续开一次；再失败就停票问人。
```

以下会话都用 `pf step handoff` 交接，附文件路径和实际证据号。

```markdown steps/build.md
读票和验收，在 artifacts/plan.md 列实现单元。多个单元各在自己的 worktree
里做，每做完一个就发信给 review；单单元不发送审信。每个行为改动先提交测试，
用 pf step run 标 unit-red、单元 id 和 --expect fail；提交实现再用同一
单元 id 标 unit-green、--expect pass。纯文档改动说明不涉及行为。
按 pf step plan --tier fast 逐条运行，标 fast。交接列单元、提交和证据号。
```

```markdown steps/review.md
整张票用同一个会话，先逐项对照验收、差异和测试，把有编号的阻断项写到
artifacts/review.md；复审只核对旧问题和修复引入的问题，其余新发现进跟进事项。
交接头写 verdict：无阻断 merge，需要重做 redo。
```

```markdown steps/sync.md
读冲突两侧的改动，保留双方意图，解决后跑受影响快检并交接。
有歧义用 ask，交给启动智能体继续同步。
```

```ts scripts/verify.ts
import { mkdir, writeFile } from 'node:fs/promises';

export default async ({ call, record }) => {
  const { label, commands } = await call('checks', { tier: 'light' });
  const red = [];
  for (const c of commands) {
    const res = await record(c.label ?? label, c.argv, { cwd: c.cwd, unit: c.name, heavy: c.heavy, exclusive: c.exclusive });
    if (res.exit !== 0) red.push(`${c.name}（证据 ${res.id}）`);
  }
  await mkdir('artifacts/verify', { recursive: true });
  await writeFile('artifacts/verify/report.md', red.length ? `没过：${red.join('、')}\n` : '全部通过\n');
  return red.length ? { status: 'fail', text: `没过：${red.join('、')}` } : { status: 'done', text: '全部通过' };
};
```

```markdown steps/diagnose.md
读 artifacts/verify/report.md 和失败证据日志，不改代码。归因到本票改动交 fail 退回 build；
基线复现出早就红或归因不清交 ask 问用户；原 head 用 plan-light 补跑转绿并更新报告交 done。
```

```yaml trial.yaml
normal: [{build: {code: true}}, review, sync, verify, publish, merge]
rework: [{build: {code: true}}, {review: {handoff: {verdict: redo}}}, {build: {code: true}}, review, sync, verify, publish, merge]
failed: [{build: {code: true}}, review, sync, {verify: {status: fail, red: [plan-light]}}, {diagnose: {status: fail}}, {build: {code: true}}, review, sync, {verify: {status: fail, red: [plan-light]}}, {diagnose: {status: ask}}, ask]
empty: [build, review, sync, verify, publish, merge]
```

## 自己写脚本

下面是一份完整的例子，每个代码块的文件名相对于自定义车道的目录。

```markdown weekly/LANE.md
---
format: 1
lane: weekly
summary: 每周把提交整理成一份周报。
params: {since: last monday, repo: .repo/web-app}
done: [{file: artifacts/report.md}]
steps:
  - id: collect
    run: scripts/collect.ts
    budget: 10m
    owes: [{handoff: count}]
  - id: write
    run: session
    brief: steps/write.md
    back: [collect]
    owes: [{file: artifacts/report.md}]
---
# weekly

## 目标
artifacts/report.md 是一份能直接发出去的周报。

## 正常路径
collect → write → 完成。

## 步骤
- collect：脚本。count 是 0 就说明这周没有提交，直接去 write 写一句话。
- write：读 artifacts/list.md 写周报，核对每一条都有出处。

## 何时问人
仓库目录不对、脚本连着失败两次时，把原因发给用户。

## 硬底线
不编没有提交支持的内容。

## 返工与停票
脚本失败先看原因：参数不对就问人，偶然失败重跑一次。
```

```ts weekly/scripts/collect.ts
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { label } from './lib/words.ts';

export default async ({ params, dir, workspace, run, log }) => {
  const out = await run('git', ['log', '--since', params.since, '--format=%s'], { cwd: join(workspace, params.repo) });
  const rows = out.split('\n').filter(Boolean).map(label);
  log(`读到 ${rows.length} 条`);
  await mkdir(join(dir, 'artifacts'), { recursive: true });
  await writeFile(join(dir, 'artifacts', 'list.md'), rows.join('\n'));
  return { status: 'done', text: `整理了 ${rows.length} 条，在 artifacts/list.md`, fields: { count: rows.length } };
};
```

```ts weekly/scripts/lib/words.ts
export const label = (subject: string) => `- ${subject.trim()}`;
```

```markdown weekly/steps/write.md
读 artifacts/list.md，把同一件事的几条并成一条，写成 artifacts/report.md。
没有提交就写「这周没有改动」。用 pf step handoff 交接，附文件路径。
```

```yaml weekly/trial.yaml
normal: [collect, write]
rework: 写得不对就让 write 自己改，不退回会话步骤
failed: [{collect: {status: fail}}, collect, write]
empty: [{collect: {handoff: {count: 0}}}, write]
```

- **收到**：`params`（值都是字符串）、`inputs`（按 `inputs` 声明取好的值，可选缺项为 `undefined`，`file:` 为绝对路径）、`dir`（这次运行的目录，也是当前目录）、`workspace`、
  `last`（上一次交接 `{step, status, text, fields}`，没有就是空）、`context`（启动智能体派这一步时用 `--context` 带的话）、
  `run(程序, 参数, {cwd})`（不经过 shell，返回输出，退出码不是 0 就抛错）、
  `record(标签, [程序, ...参数], {cwd, unit, expect, heavy, exclusive, repo})`（跑一条命令并单独留一条证据和日志、按当时版本盖戳、占用重任务/独占名额，返回 `{id, exit, log}`，退出码不是 0 也不抛错）、
  `records()`（读这次运行到现在的全部证据）、
  `call(动作, 输入)`（调用 `actions` 声明且业务提供的非独占动作，返回 JSON，调用记在 `scripts/<步骤>@<轮次>.calls.jsonl`，不进账本也不进证据）、`log(...)`（写进这一步的日志）。
- **返回**：`status`（`done`、`fail`、`ask`）、`text`（一段话）、`fields`（交接头的字段，值写一行；没有就不写）。
  失败分三种：业务结论不行（`status: 'fail'`，不带 `cause`，原因写进 `fields`）；没跑成（抛错、超时、叫停、没交结果，主机记 `fail` 并带 `cause`，如 `script_error`/`step.overtime`）；要人定（`status: 'ask'`）。脚本返回 `done` 时主机当场核对 `owes`（重启补账也再核对），缺文件、缺字段或欠的命令记录没过时改记 `fail` 并说明缺什么。
- **字段**：必须写 `budget`；可写 `inputs`、`actions`、`owes`、`fields`、`interrupt: never`；不写 `brief`、`access`、`hub`。
- **引用**：只能引用 `scripts/` 里的 `.ts`（写全 `.ts`）和 `node:` 开头的自带模块，不能用 npm 的包；
  项目里装好的程序用 `run` 或 `record` 起。类型用 `import type`，不能用 `enum`。保存和校验只看 `run` 写的文件在不在，引用写错了，跑到这一步才报错。
- **三种系统都要能跑**：路径用 `node:path` 拼，起程序用 `run` 或 `record`，不写 shell 命令。
- **要能重跑**：主机更新、断电会把它打断并停掉整个进程组，由启动智能体决定重跑。写文件就整个重写，不要往后追加；
  调外部接口先查做过没有。
- **不能在脚本里用 `pf`**：脚本环境没有 `PF_STEP_TOKEN`，调用 `pf`（含 `pf pause`、`pf wrap` 等）会被直接拒绝（`DAEMON-403`）。跑命令用 `record`，调主机动作用 `call`，其余结果交出来由启动智能体决定。
- **只有 `record` 留下的记录算「验证过」**：主机仍会按步骤名代写一条标记 `synthetic: true` 的记录（旧写法 `{evidence: <步骤名>}` 照旧成立），但工单合并前和完成时核对提交是否验证过时，不认这条代写记录，也不认脚本的交接；脚本要放行合并，必须用 `record` 在最终提交上跑过并通过。
- 超时、叫停、抛错、没交结果就退出，主机替它交接成 `fail` 并带 `cause`、原因和日志最后几行；主机重启打断的先停掉原进程组，未写完结果的没有交接。
- `scripts/` 里只放文本文件，整个目录跟着车道一起保存。

## 试跑：假走四条路，看东西对不对得上

试跑按 `trial.yaml` 把流程假走一遍，几秒出结果，不起会话、不用模型、不碰真仓库；不依赖工单且试跑数据没用到 `code` 的工作流试跑也不建临时 Git 仓库。

一行一条路，从左到右就是走的顺序，照正文真正会走的顺序写：

| 名字 | 什么情况 | 最低要求 |
|---|---|---|
| `normal` | 正常 | 走到完成，不能写不适用 |
| `rework` | 返工 | 走到完成，至少一次往回走到会话步骤；有步骤的 `back` 指向会话步骤时，不能写不适用 |
| `failed` | 有一步失败 | 至少一步写失败、打回或证据没过 |
| `empty` | 没东西可做 | 没有另外的要求 |

除了 `empty`，走到 `tool:merge` 时必须真有代码要合。四条路合起来，每一步都要走到过。
一条路不适用，就写一句原因代替步骤，例如 `rework: 这条工作流没有返工，失败就停票问人`。四个名字都要有。

只写步骤名，就是「该交的都交了，而且都通过」：`owes` 里的文件和证据都有，交接字段都有，`verdict` 是 `merge`。
和这个不一样的才写成 `{步骤名: {…}}`：

| 写法 | 意思 |
|---|---|
| `code: true` | 这一步改了代码（仅工单工作流） |
| `handoff: {verdict: redo}` | 交接里的字段换成这个值 |
| `red` | `[plan-light]`：这几项证据没通过（会话和脚本步骤都能写） |
| `missing` | `['file:artifacts/a.md']`：这几项没交，只能写这一步 `owes` 里有的（会话和脚本步骤都能写） |
| `status` | `fail` 或 `ask`：交接写的是失败，或停下来问人；问完接着做，就把这一步再写一次。工具步骤只能写 `fail`，会话和脚本步骤还能写 `ask` |

`tool:sync` 默认是目标分支有新提交、合进来了；`{sync: {code: true}}` 是带进来的就是要合的代码；
`{sync: {code: false}}` 是什么都没带进来。`tool:publish` 和 `tool:merge` 只能写 `status: fail`。
走到头就是完成。这条路本来就该停下来问人或失败的，最后写 `ask` 或 `fail`。

**试跑没有查**：工单试跑不查说明文字、同步冲突、排队、发布和 PR 检查会不会过、收尾登记、项目里跳过的步骤、人工合并、权限、时限；非工单试跑不查说明文字、排队、项目里跳过的步骤、权限、时限。

## 启动智能体：谁来跑它（`AGENT.md`）

`AGENT.md` 放在车道目录里；没有它时用主机的内置手册和默认设置，照样跑。
开头可以有一段 YAML，只认两个键，都可以不写；写错了，保存、校验和试跑都会报：

- `models`：按顺序试的模型，写法和项目设置里的一样，如 `claude:claude-opus-5-5:high`。
  不写就用主机的默认模型；项目单独设置了的，用项目的。它不管步骤用什么模型。
- `access`：`allow-all`（全部放行，不写就是它）或 `look`（只读，不能用工具改文件，
  但拦不住在命令里写）。没有人守着它的会话，所以没有「先问再做」这一档。

YAML 下面是提示词，接在内置手册后面、`LANE.md` 正文前面，不用重复那两份里有的话。

上面 develop 的例子可以配这样一份：

```markdown AGENT.md
---
models:
  - claude:claude-opus-5-5:high
  - pi:openai-codex/gpt-6.2-sol
access: allow-all
---
单元之间互不影响就让 build 并行做，动到同一个文件的排先后。
review 和 build 对同一处说法不同时，以能重跑出来的证据为准；都拿不出证据，让 build 先补一条检查。
红灯先看是不是这张票引起的，说不清就停下来问，不要连着重跑碰运气。
问用户时先写结论和你的建议，再写选项。
```

## 校验和试跑命令

换成实际车道目录，按顺序做：

```sh
pf workflow validate <custom_dir>/my-develop
pf workflow trial <custom_dir>/my-develop
```

## 副本、报错与恢复

编辑副本位于 `<custom_dir>/_drafts/<wf_id>/`，在副本内自检时把这个目录交给
`pf workflow validate`：校验从副本的 `LANE.md` 头部读取车道名。
`_shared/…` 先用副本或车道自带的，没有时读 `<custom_dir>/_shared/`。

**编辑副本引用的每个 `_shared/…` 说明，都要放在副本自己的目录里。** 保存只看副本里的文件，
缺了会报文件不存在；而 `pf workflow validate` 能在 `<custom_dir>/_shared/` 找到它，会照样通过。

常见的校验报错：

- `format: 2` → 当前需要 `format: 1`，按版本 1 的字段检查整份头。
- `review` 的 `back: [draft]` 但没有 draft 步 → 改为已有的 `[build]` 或删掉箭头。
- `steps 前向连接成环` → 把退回边移到 `back`，`next` 只写无环前向连接。
- `pipelines` 报非 `session`、步骤重复或 `progress` 非法 → 只把 `run: session` 步骤放进 `pipelines`，每步最多归属一段，`progress` 写胶囊内相对路径。
- `max_reworks: 2` → 没有这个键，改成报错里列出的 `max_rework`。
- `done: [{evidence: plan-full}]` 但没有步骤欠它 → 在产出它的步骤 `owes` 里写上，或删掉这一项。
- `brief: steps/missing.md` → 补文件或改回正确相对路径，检查大小写。

工作流页也可在编辑副本里编辑头与正文，保存时做格式校验。新认领的票使用当时的文件；
已运行的票继续用认领时冻结的快照，改文件不会让它中途换流程。
要恢复时先保留本地修改、确认用户意图：编辑副本可「放弃改动」回到已保存内容（用着官方的副本则直接删掉）；
详情页的版本历史可以直接「用这个版本」、切回官方（「改用官方」）或从旧版本重新编辑。内置车道随主机升级更新且不会盖掉本地版本；自定义车道删除后
不能在页面上找回，需从备份或版本库取回。
