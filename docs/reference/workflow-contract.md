## 车道格式 1

每个车道目录有 `LANE.md`，开头用两行 `---` 包围 YAML，下面是 Markdown。头的契约是 `@polyforge/contract` 的 `LaneHeader`，其他版本拒读。例：

```yaml
---
format: 1
lane: sample
summary: 提交前检查
steps:
  - id: check
    run: session
    brief: steps/check.md
    budget: 30m
    owes: [{file: artifacts/report.md}, {evidence: fast}, {handoff: verdict}]
  - id: align
    run: tool:sync
    brief: steps/conflict.md
    back: [check]
---
```

| 键 | 格式与作用 |
|---|---|
| `lane`, `format`, `summary`, `steps` | 必填：目录名、整数 1、摘要、非空步骤列表。 |
| `max_rework`, `exclusive` | 非负整数（默认 2）；布尔，是否同项目独占。 |
| `acceptance`, `fits` | `required`（默认）或 `none`（不要求验收与分析）；`{conf_paths: micro_path}` 指定适用范围。 |
| `branch`, `params` | 子票分支模板；参数名到字符串默认值的映射。 |
| `steps[].id`, `run` | 必填，唯一 `[a-z][a-z0-9-]*`；`session`、`tool:sync`、`tool:publish` 或 `tool:merge`。 |
| `brief`, `budget` | 会话必填相对文件路径，sync 可带冲突说明；时限如 `1h30m`（h/m/s/ms），省略用主机设置。 |
| `back` | 目标 id 数组，供画返工箭头、管家参考，守卫不判。主路径按列表顺序。 |
| `owes` | 单键对象数组（也可 `file:路径` 等字符串）：`file` 文件，`evidence` 证据标签，`handoff` 交接头字段。 |
| `access`, `hub` | 权限 `files`、`network`、`deny`；`hub.verbs` 列步骤可用动词，`hub.attrs` 列可写属性。 |

正文按 `## 目标`、`## 正常路径`、`## 步骤`、`## 何时问人`、`## 硬底线`、`## 返工与停票` 写；校验不判断正文和顺序是否合理。
步骤在会话内用 `pf step plan` 取计划、`pf step run` 留带标签和提交的证据、`pf step handoff` 交接（done/fail/ask）；管家用 `pf run check` 核对 owes，不拿正文自述当证据。

工作空间 `.polyforge/workflows/<lane>` 优先。安装生成用户副本，恢复删除副本或重新安装，不合并；认领时冻结 `LANE.md` 和说明文件。出厂共享说明路径 `_shared/steps/…` 相对工厂根，复制或快照后相对车道根。

# Workflow contract — reference (contract 2)

For the `LANE.md` format 1 example and its accompanying briefs see
[lane-authoring](../../skills/lane-authoring/SKILL.md). Its six sections guide
the butler; only the header and its references undergo format validation.

The normative contract between a workflow lane and the daemon that runs
it — since dev.29 (polyforge#286) the execution engine inside the host's
station process; the socket (`daemon.sock`), the `PF_DAEMON_*` variables,
the `DAEMON-*` codes and the `[daemon]` keys keep the name, and so does this
page: what a lane may declare, how the one loader judges it, how a step
talks to the daemon, the typed errors and how a contract version is
deployed. The bundle-authoring chapter, [bundles.md](../bundles.md),
teaches the format with a worked example; this page is the rule. The
registry behind every table here is `internal/common/workflow`
(`registry.go`, `contract.go`), pinned by
`internal/common/workflow/testdata/contract.v2.golden`; the tables below
are held equal to it by `internal/common/workflow/contract_doc_test.go`.
The lane file's JSON Schema, `workflows/_schema/workflow-2.schema.json`,
is generated from the same registry ([The lane](#the-lane)).

This is contract **2**. The daemon does four things: it claims a work
item, dispatches the lane's steps in order (holding their admission and
locks), reacts to the status each dispatch hands off, and wraps the work
item. It never judges a step's content and never reads the owner's words
for a meaning. A step and the daemon meet in exactly two places: one
command, `pf step` ([The step interface](#the-step-interface)), and one
document, `artifacts/handoff.md` ([handoff.md](#handoffmd)). A lane's
structure is a YAML file of its own, `workflow.yaml` (the prose in
`README.md`; the earlier releases kept it as a `workflow.md`'s
frontmatter), and a step may read a long var from a file of the lane
(`vars_files`). The step's declared I/O (`inputs`, `verifies`, `outputs`,
`verdicts`), the aihub writes the daemon applied for a step (`effects`,
`handoff`), step `attrs`, `on_fail.charge`, the integration lane's
`fix_lane`, the output schema of a step definition and the result
envelope `pf result submit` delivered were removed before contract 1.
What a step reads and verifies
first, and what it hands off, its step definition and skill now say in
prose; what the daemon and other programs read stays structured (the
status, the evidence paths, the hub writes). A lane declares the version
it targets (`contract: 2`); the daemon implements exactly one version and
reads the one before it through an adapter
([Versions and the drain](#versions-and-the-drain)).

## The lane

A lane is a directory under the daemon's workflows dir
(`<data-dir>/release/current/workflows/<lane>/`, a built-in lane) or under
a workspace's `.polyforge/workflows/<lane>/` (a user lane, [User
lanes](#user-lanes)) holding `workflow.yaml`, one YAML mapping that is the
lane's whole structure, and `steps/<id>.md`, one definition per step. Its
`README.md` is the lane's narrative: the daemon never reads it. A step
without its own definition falls back to the shared `_shared/steps/<id>.md`
beside the lanes; fragments live in `_shared/<name>.md`, skills in
`<lane>/skills/<name>.md`, else `_shared/skills/<name>.md`, and a long var
in a file of the lane a step's `vars_files` names (by convention
`fragments/<name>.md`). A directory whose name begins with `_` (`_shared`,
`_schema`, `_archive`) is not a lane.

A lane that is still a `workflow.md` — the lane file of the earlier
releases, its frontmatter the lane keys — is refused: alone it is `WFC-101` (the
version it declares, this daemon's and the rewrite), beside a
`workflow.yaml` it is `WFC-110`. The rewrite: the frontmatter (the YAML
between the `---` fences) becomes `workflow.yaml` with `contract: 2`, the
body becomes `README.md`, and `workflow.md` is deleted.

**The schema.** `workflows/_schema/workflow-2.schema.json` (JSON Schema
draft-07) is generated from the registry (`go generate
./internal/common/workflow`; a test regenerates it and fails on any
difference, and validates the shipped lanes against it). It states each
key's own value; the rules across keys, the definitions, the skills and
the placeholders are the loader's alone. A shipped lane points an editor
at it with its first line, a YAML comment the loader ignores:
`# yaml-language-server: $schema=../_schema/workflow-2.schema.json` (a
user lane names the installed release's copy).

**One loader.** Every reader of a lane — the driver, the claim check,
`pf file create`, the model-candidate composition, `pf workflows validate`
and `pf doctor` — reads it through `workflow.Load` (a user lane through
`workflow.LoadUser`, the same loader over the built-in shared tree), and
nothing else parses a lane. The loader decodes strictly: an unknown or
removed key at any level and a duplicate key are defects. It resolves and
renders every definition and skill the lane needs and reports every defect
at once, each with its code, file, line and YAML path.

### Lane keys

| Key | Rule |
|---|---|
| `contract` | int, required; the daemon's version, or the one before it, read through an adapter ([Versions and the drain](#versions-and-the-drain)) (`WFC-100` missing, `WFC-101` a newer version and a lane that is a `workflow.md`, `WFC-102` an older one) |
| `name` | string, required; `^[a-z][a-z0-9-]{0,39}$` and equal to the lane's directory name (`WFC-113` missing, `WFC-120` otherwise) |
| `description` | string, required, non-empty (`WFC-121`) |
| `max_rewinds` | int ≥ 0; the lane's one automatic rewind budget across every gate; required when any step declares `on_fail` (`WFC-113`), refused when none does (`WFC-112`); `0` = every gate FAIL parks the work item |
| `uncounted_rewinds` | a map holding `reason_contains` and `max` ([uncounted_rewinds keys](#uncounted_rewinds-keys)): the lane-declared class of gate-FAIL rewinds charged to no budget — a gate FAIL whose one-line hand-off `--reason` carries `reason_contains` rewinds without spending `max_rewinds`, counted on its own toward `max` (the default 2 when the lane declares none; `0` = every matching FAIL parks the work item, exactly like a spent `max_rewinds`); allowed only when a step declares `on_fail`, refused otherwise (`WFC-112`) |
| `exclusive` | bool, default `false` ([Properties](#properties)): `true` holds the lane to one unfinished work item per project — a create on it reaches aihub exclusive, refused `CORE-409` `OPEN_ON_BUNDLE` while another work item of the project on the lane is not done, failed or canceled; a built-in lane, an installed public lane and a user lane alike (the station's create proxy adds `"exclusive": true` for each); any other value is `WFC-112` |
| `fits` | map `{conf_paths, paths, max_files}`, each optional, default none ([Properties](#properties)): the machine-checkable part of what the lane fits — every path the pre-submit analysis expects the change to touch lies inside the paths each touched repository declares under the `.polyforge/verify-scope.conf` key `conf_paths`, matches one of the lane's own `paths` globs (repository-relative, no `..`), and the files number at most `max_files` (≥ 1); a malformed value is `WFC-112`. A work item bound to a lane it does not fit is a question for a person; the description stays the analysis's reading of what else the lane is for |
| `acceptance` | `required` or `none`, default `required` ([Properties](#properties)): whether a work item on the lane must list an acceptance criterion (`## Acceptance` or `## 验收`) before it runs; `none` is a lane with no criterion to list — the shipped integrate and release lanes declare it, develop and micro do not; a built-in lane and a user lane alike; any other value is `WFC-112` |
| `children_branch` | a branch-name template, one string (`WFC-112` any other shape): it must carry `{seq}` (the parent's seq — polyforge#1 → `epic/1`), may carry `{project}` (the parent's project name); the rest is literal and the substituted name must be a legal git branch ref ([Properties](#properties)). A sub-ticket of a work item whose parent runs on the lane has its task repos checked out on the substituted branch: the first claim fixes it into `runtime-state/target-branch.json`, every (re-)claim checks the fixed value out, and a claim that cannot read the parent or its lane is refused; a parent bound to no lane declares nothing the same way — the claim keeps the default branch |
| `epic` | bool, default `false` ([Properties](#properties)): the lane's own work items are epics — each works on the children branch of its own seq (`children_branch`, which the lane must declare with the key, `WFC-112` otherwise) and merges into the origin's default branch; a built-in lane and a user lane alike; any other value is `WFC-112` |
| `resume_reset` | a step id, one string (`WFC-112` any other shape): the step an owner-resumed epic's changed-children marker resets the lane to ([Properties](#properties)) — required when the lane declares `epic`, refused without it, and it must name a step of this lane; a built-in lane and a user lane alike |
| `landing_lock` | a map holding `enter` and `exit` ([landing_lock keys](#landing_lock-keys)): the closed step interval in which the daemon holds the server landing lease of the ticket's repositories at its target branch; optional — absent means no interval and today's behaviour |
| `defaults` | a map holding `model_candidates`, `access` and the retired `tiers` ([defaults keys](#defaults-keys)) |
| `steps` | a non-empty list of step entries, in execution order (`WFC-113` missing or empty) |

### defaults keys

| Key | Rule |
|---|---|
| `model_candidates` | a list of `<harness>:<model>[:<effort>]` candidates (`WFC-198`): the chain's last level — the workspace yaml's `steps.<project>.default.models` and then the host default chain (`[step_tiers]` `default`) outrank it (polyforge#286; [config.md](config.md), "`steps:`") |
| `tiers` | retired (polyforge#316): a mapping is accepted and never read (`WFC-112` when it is not a mapping); `pf workflows check` warns `WFL-172`. The capability tier is gone — delete the key; a step that needs its own models names them in its `model_candidates` |
| `access` | a map holding `files`, `network` and `deny` ([access keys](#access-keys)); default none: the lane's layer under every step's own `access` — a step takes each key it does not declare itself from here |

### Step keys

Every step is an agent step: its definition is the prompt a harness
process runs.

| Key | Rule |
|---|---|
| `id` | string, required, `^[a-z][a-z0-9-]{0,39}$`, unique, not `session` — the current step a work item shows while a session holds it by hand (`pf submit --session`) (`WFC-130`) |
| `access` | a map holding `files`, `network` and `deny` ([access keys](#access-keys)); default none: the step's tool surface — which files its file tools may write, whether it gets the web tools, which actions are refused. Each key comes from the nearest layer that declares it: this map, else `defaults.access`, else the built-in default (files `any`, network `off`, no deny — the tool surface a step has without the key). `autonomy`, `confirm` and `enforce` are a session's keys and `WFC-112` here, the message saying how to rewrite them |
| `gate` | bool; only a gate may hand off `fail` |
| `on_fail` | `{target}`, only on a gate (`WFC-140`) |
| `waivable` | bool, default false; only a gate declaring `waivable: true` may hand off `waive` (`WFC-112` on a non-gate) |
| `skippable` | bool, default false (`WFC-112` otherwise): a project may switch the step off with `steps.<project>.<step>.skip: true` in its workspace yaml ([config.md](config.md)); the switch is fixed when the work item is first claimed, and a switched-off step is never dispatched (its execution status is `skipped`). A step not declaring it runs on every round of the work item — a `rewind_only` declaration alone can hold a step's first round back |
| `rewind_only` | bool, default false (`WFC-112` otherwise): the step runs only after a rewind covers it. The first round records it skipped without a dispatch (a `step_skipped` event, no model session, no artifacts — nothing before the covering gate may rely on its output in the first round); once any rewind that covers it resets it to pending it runs, on that round and on every later round another rewind resets it to — a gate FAIL's rewind (automatic or `--per-owner`) and an owner's rewind record the same archives on the step's own attempts, so any of them activates it. A project skip of the step (a `skippable` it declares) wins over the declaration. The loader refuses a `rewind_only` step no gate's `[on_fail target, gate)` range covers (`WFC-112`, naming the step): without a covering gate it would never run. When every gate covering it is switched off for a project, the step does not run on that project's work items |
| `fixup_only` | bool, default false (`WFC-112` otherwise): the step runs only when the gate right before it hands off `fixup` — that gate's pass with a targeted fix owed. The gate's pass writes the decision in the same write: a `fixup` leaves the step pending (also when an earlier round had settled it), any other pass records it skipped (a `step_skipped` event, no dispatch). The loader refuses the key unless the step right before is a gate declaring `on_fail` and the step itself is a gate declaring `on_fail` (its own `fail` sends the work back like any gate FAIL, charged to `max_rewinds`) |
| `human_mergeable` | bool, default false (`WFC-112` otherwise): a project may declare the step's work done by a person with `steps.<project>.<step>.by: human` in its workspace yaml ([config.md](config.md)); the declaration is fixed when the work item is first claimed, and a claim of a lane that does not declare the step `human_mergeable` is refused naming it — the mode never reaches a lane that does not ask for it |
| `wrap` | bool, default false: the lane's wrap step. Before its dispatch the daemon marks the work item wrapping (the session stays this machine's); the step writes the run's conclusion (`wrap_attrs`), marks the run notes, reports the follow-ups and writes the wrap summary, and may hand off only `done` or `blocked` (a blocked wrap parks the work item; its resume runs the wrap step again). It must be the lane's last step, no gate and never skipped (`skippable`, `rewind_only`, `fixup_only`), and a lane has at most one (`WFC-112`). A lane without one wraps up when its last step ends; see [The wrap step](#the-wrap-step) |
| `budget` | `{wall_minutes, tool_minutes}` |
| `model_candidates` | the step's own candidates (`WFC-198`) |
| `model_tier` | retired (polyforge#316): a string is accepted and never read (`WFC-112` when it is not a string); `pf workflows check` warns `WFL-172`. Delete the key; the step runs on its own `model_candidates`, else the workspace yaml's lists, else the host default chain |
| `vars` | a map of strings filling the definition's `{{placeholders}}` (`WFC-195`) |
| `params` | a map of parameter name (`^[a-z][a-z0-9_]{0,63}$`) to its lane-default value, a single-line string of at most 256 bytes (`WFC-112`); a name held by a var (`vars` or `vars_files`) or shadowing a fragment is `WFC-195`; a parameter no placeholder uses is allowed (a script reads it). Unlike `vars` — fixed text of the lane — a parameter's final value is composed at every dispatch: the lane default, overridden by the project's `steps.<project>.<step>.params.<name>` in its workspace yaml ([config.md](config.md); it applies only on a lane that declares the parameter for the step), overridden by the work item's `pf override <wi> --step <id> --param <name>=<value>`. The final value fills the definition's `{{<name>}}` and reaches the step's scripts as `PF_PARAM_<NAME>` ([Scripts](#scripts)) |
| `vars_files` | a map of var name to a file of the lane (`fragments/<name>.md`): a relative path that stays inside the lane directory and names a regular file reached through no symbolic link (`WFC-112` otherwise). The file's text is the var's value, exactly as if written in `vars`; a var is declared in `vars` or in `vars_files`, not both (`WFC-112`) |
| `skill` | a skill name: `<lane>/skills/<name>.md`, else `_shared/skills/<name>.md`, rendered into the prompt (`WFC-200`) |
| `resources` | `{admission, locks}`: what the daemon takes for each dispatch |
| `hub` | `{verbs, attrs}` ([hub keys](#hub-keys)): what this step may call through `pf step hub`; default none |
| `wrap_attrs` | the wrap attrs this step registers, a list of names (`^[a-z][a-z0-9_]{0,63}$`), each at most once; default none (`WFC-112`). Its round's `pf step handoff --status done` is refused until each was registered with `pf step hub wrap-attrs <name> @<file>`, so a record the wrap must carry cannot be forgotten; listing one grants the step `wrap-attrs`. When the steps at the lane's end are skipped (`skippable` steps a project switched off), their `wrap_attrs` pass to the last step that runs: it is granted `wrap-attrs` and its done is refused until it registered them |
| `fast_check_proof` | `{result, command}` ([fast_check_proof keys](#fast_check_proof-keys)); default none. The step's `done` is refused unless every task repo whose HEAD it moved has a `pf-step-result/1` result at `result` (with `{repo}` replaced by the repo's name) whose `verdict` is `pass` and whose `heads` carries that repo at its current HEAD; a repo at its round's start commit, and a fast-forward (no commit on HEAD that no remote-tracking ref carries), needs none, a start commit the round did not record needs the result like a changed repo. The daemon only reads the file; the refusal names the repo, the failing check and the line `command` writes. A red the change did not cause — the default branch already red, an `error`/`partial` result, or a lane that planned no check — is the owner's: park the work item (`blocked --park approval`), and on the release hand off `done` with `--per-owner <the message's at>` and `--accepts` naming the result files (the release then holds for later steps over exactly those reds); the section's header records it (the same release a spent rewind budget gives a gate's `fail`) |
| `facts_proof` | `{result, command}` ([facts_proof keys](#facts_proof-keys)); default none. The step's `done` is refused unless every task repo whose HEAD it moved has a `pf-step-result/1` result at `result` (with `{repo}` replaced by the repo's name) whose `verdict` is `pass` and whose `heads` carries that repo at its current HEAD — the mechanical facts summary `facts.py handoff` writes (polyforge#241). The same exemptions as `fast_check_proof` apply (an unchanged repo, a fast-forward, a round start the record does not carry), the refusal names every hit the result carries beside the result file (each hit one line, the tail clipped and named), and `--per-owner` releases a red the change did not cause |
| `record_proof` | `{result, command}` ([record_proof keys](#record_proof-keys)); default none. The step's own record check: its `done`, `fixup` and `fail` are each refused unless `result` is a `pf-step-result/1` file whose `verdict` is `pass`, whose `heads` carry every task repo at its current HEAD and whose `details.status` names the status handed off — so the record and the hand-off cannot disagree. `--per-owner` releases it like the other proofs |

### fast_check_proof keys

| Key | Rule |
|---|---|
| `result` | string, required, the `pf-step-result/1` file's path relative to the capsule, carrying `{repo}` (`WFC-112` otherwise: absolute, a `..` segment, or no `{repo}` is refused): `<repo>` is the task repo's name under `repos/` |
| `command` | string, required, one line carrying `{repo}` (`WFC-112` otherwise: empty, more than one line, or no `{repo}` is refused): the command a refusal quotes, so the step re-runs the check and hands off again |

### facts_proof keys

| Key | Rule |
|---|---|
| `result` | string, required, the `pf-step-result/1` file's path relative to the capsule, carrying `{repo}` (`WFC-112` otherwise: absolute, a `..` segment, or no `{repo}` is refused): `<repo>` is the task repo's name under `repos/` |
| `command` | string, required, one line carrying `{repo}` (`WFC-112` otherwise: empty, more than one line, or no `{repo}` is refused): the command a refusal quotes, so the step re-runs the mechanical facts summary and hands off again |

### record_proof keys

| Key | Rule |
|---|---|
| `result` | string, required, the `pf-step-result/1` file's path relative to the capsule, one file for the step (`WFC-112` otherwise: absolute or a `..` segment is refused) |
| `command` | string, required, one line (`WFC-112` otherwise: empty or more than one line is refused): the command a refusal quotes, so the step writes a fresh record and hands off again |

### on_fail keys

| Key | Rule |
|---|---|
| `target` | an earlier step id, required |

A FAIL handed off without `--per-owner` is charged to `max_rewinds`; one
handed off with `--per-owner` (the owner said so) is not. A FAIL whose
reason falls in the lane's `uncounted_rewinds` class is charged to no
budget either and counted on its own — [below](#uncounted_rewinds-keys).

### uncounted_rewinds keys

| Key | Rule |
|---|---|
| `reason_contains` | string, required, non-empty (`WFC-113` missing, `WFC-112` blank): the substring a gate FAIL's one-line hand-off reason carries when its rewind falls in the class — the stable substring of the failing step's script summary, a wording every base the failure can be about carries (a prefix is one); the rest of the line varies |
| `max` | int ≥ 0, default 2 (`WFC-112` otherwise): the class's own rewind budget, spent exactly like `max_rewinds` — once the class's uncounted rewinds reach it, a matching FAIL parks the work item; `0` = every matching FAIL parks it |

The class is the lane's own declaration: the driver matches the declared
substring against the FAIL's one-line `--reason` and names no lane, project
or failure of its own. A matching FAIL rewinds charged to nothing and
counted apart (the rewind ledger's `uncounted` class, `pf watch`'s
`uncounted` tally); every other FAIL — a FAIL whose reason falls outside
the class, or a lane without the declaration — is charged to
`max_rewinds` as before. The cap keeps an ever-moving base branch (the
default branch, a sub-ticket's fixed target branch alike) from looping a
work item for ever: past it the next such FAIL parks the work item,
exactly like a spent `max_rewinds`.

### landing_lock keys

| Key | Rule |
|---|---|
| `enter` | a step id of this lane, required (`WFC-113` missing, `WFC-112` not a step): the interval's first step and its re-entry point after a release |
| `exit` | a step id of this lane, required: the interval's last step (the same step is a legal one-step interval); it may not precede `enter` (`WFC-112`) |

The interval is closed: the driver takes the server landing lease of the
ticket's repositories at its target branch before the `enter` step first
dispatches, holds it across the interval's dispatches (the daemon renews
it on the server clock) and releases it when the `exit` step is done or
the workflow leaves the interval. A lease loss releases the group and
re-enters at `enter`, charged to no rewind budget. A gate's own `blocked`
hand-off inside the interval (verification's waiver, the human merge's
person) parks with the lease released; its resume dispatches that gate
again in place, so the owner's decision is not preceded by another
sync/verification round (owner ruling 2026-11-24, 1A — the narrowing
applies to gates only); any other park inside the interval re-enters at
`enter`. The resumed dispatch takes the lease again first. A
step inside the interval takes no single-step `resources: {locks: [merge]}`
of its own: the interval's lease is the one lock. A wait for the lease is a
`merge_lock_queued` fact, never a stall. The server lease
is generic (`kind: landing`): its key, FIFO order, 300 s lease, 30 s
renewal, 5 s poll and server-side identity normalization live in
[uds-routes.md](uds-routes.md)'s lease routes; the lane only declares the
interval and names no step in the Go code. Develop and epic declare
`sync..merge`.

### resources keys

| Key | Rule |
|---|---|
| `admission` | `none` (the default) or `heavy`: the dispatch takes a heavy-run admission slot before its process starts and gives it back when the process is gone. A step that runs only some heavy commands declares none and wraps each in `pf step heavy --` (the same queue, one command at a time; [`pf step`](#pf-step)) |
| `locks` | a list holding `merge` at most once: the dispatch takes the server landing lease of every task repo for its dispatch (the single-dispatch merge lock micro's merge and the integration lane's land hold — the same key and before-merge check as a declared `landing_lock` interval). `bar` is `WFC-112` with its rewrite: "the bar lock is gone; delete `bar` from resources.locks (a step that runs heavy commands declares `resources: {admission: heavy}`)" |

Admission first, the lock after, all or nothing; released in reverse
order when the dispatch ends. A daemon without the binding a declared
resource needs parks the step blocked naming it.

### hub keys

| Key | Rule |
|---|---|
| `verbs` | the `pf step hub` verbs this step may call, a list of `get`, `list`, `file`, `wrap-attrs`, `batch`, each at most once; default none (`WFC-112` for an unknown or repeated verb). A `batch` holds the step to its verbs and attrs keys for every write inside it |
| `attrs` | the top-level attrs keys this step may write with `pf step hub attrs <wi> --set <key>`, a list of keys (`^[a-z][a-z0-9_]{0,63}$`), each at most once; default none (`WFC-112`). Listing one grants the step `attrs`; the daemon refuses a write of any key not listed (`DAEMON-403`) |

For example, the integrate lane's full-gate step: `hub: { verbs: [get, list, batch, file], attrs: [known_red, claim_for] }`.

Two attrs keys are reserved and refused to every step whatever its
`hub.attrs` says (`DAEMON-403`): `current_step` (the holding daemon writes
`{step, since, machine, last?}` as each step starts, `last`
`{step, outcome, ended_at}` being how the step before it ended — `done`,
`fixup`, `fail` or `rewind`, absent for a driver's first step since its
start; AIHub copies each mark into its `attrs_written` event, so the
events replay the step history, the last step's end being the session's;
AIHub clears it when the session ends) and `parked_seal` (AIHub's own). A third, `claim_for`
(`{user, reason: "fixes:<id>"}`, the user a fix ticket is to be claimed
for: its executor while it has no assignee, so only that user's primary
host claims it), is a step's only when its `hub.attrs` lists it, as any key; AIHub
checks its shape, takes it only on a work item in preparation and clears
it at the claim. Two more, `components` (`["<repo>:<component>", …]`,
deduplicated and sorted, at most 32) and `foundational` (a boolean), are
the facts a ticket's analysis round found: AIHub takes them only through
`PUT /work-items/{id}/analysis-facts`, both at once, signed by the
machine holding the ticket's live analysis lease (another machine is
`CORE-409 ANALYSIS_LEASE_NOT_HELD`); a create, an attrs write (a step's
included, whatever its `hub.attrs` says) and a session end carrying
either key are refused `CORE-400 ANALYSIS_FACTS_RESERVED`. The station
writes them when an analysis task finishes, from the report's item 1:
its `组件：N 个（<repo>:<component>、…）` line and its `底层：是|否（<reason>）`
line (foundational: the change alters a shared interface, a state name,
a wire protocol or a storage schema others build on); a report without
both writes neither. Item 4's `依赖：after #N[, after #M]` line becomes
the edges "#N blocks this ticket" when the ticket is made ready, written
before the ready move. The route is
not step-reachable: a step holds no AIHub key and no machine key. The
ready queue's items view carries both on each row. AIHub's claim reads
them, in the claim's own transaction so that two hosts claiming at once
cannot both start conflicting work: within a project a ready work item
is held while one of its components is taken by a running, wrapping or
paused work item, while it is not foundational and a ready or in-flight
foundational work item shares a component with it (unless that one waits
on it, directly or through others), and while the project's running and
wrapping work items reach its `max_running` (a project field, default
8). Before these, only the executor's primary host claims a work item
(the executor: its assignee, else its `claim_for` user, else its
reporter). A held claim is refused `CORE-409 CLAIM_HELD`; the items view
asked for a machine says why on the row as `held_by`, and a pull
(`pf ops pull`) skips such a row. A work item a step files (`pf step hub
file`) is stamped `source: ai` — save a step whose `hub.attrs` lists
`claim_for` on a work item the butler filed, whose filings keep `butler`
and need no person's approval — and starts `draft` like any other. Its `--relation KIND:ID` edges (`relations:
[{kind, from}]` in a batch, `from` an id, a slug or `key:<K>`) are written
with the create; a kind outside `blocks`, `supersedes`, `related`, `fixes`,
`follows_up` or an empty work item refuses the call `DAEMON-400`.

### access keys

A step's `access` and the lane's `defaults.access` take the same three
keys; the loader refuses anything else with `WFC-112`.

| Key | Rule |
|---|---|
| `files` | `any`, `workspace` or `read-only` (`WFC-112` otherwise); the built-in default `any`: where the step's file tools may write — `workspace` inside its capsule, `read-only` never under the capsule's `repos/` (`artifacts/` stays writable, so a hand-off and its evidence are still written) |
| `network` | `open` or `off` (`WFC-112` otherwise); the built-in default `off`: `open` offers the step its harness's web tools (Claude's WebFetch and WebSearch; a Pi step has none, so the value changes nothing there). The model endpoint is not network here |
| `deny` | a list of actions, each at most once (`WFC-112` for another shape or a repeated action): a built-in action class — `push` (a remote write: git push, gh pr create/merge, gh release create), `destructive` (rm -r, git reset --hard, git clean, git branch -D and the like) or `install` (installing a package) — or `cmd:<glob>`, a command glob with `*` its only wildcard, matched command segment by command segment (`cmd:` with no command, or a glob holding a control character, is `WFC-112`; the glob is kept trimmed, its blank runs folded to one space). A refused action ends its tool call with the reason; a layer's list replaces the next layer's whole — a step's `deny: []` drops the lane's |

A session's other keys have no meaning in a step, each refused with its
rewrite: `autonomy` (a step runs unattended and asks nobody before it acts
— delete it; to keep a step from an action, list the action in `deny`),
`confirm` (nobody answers a step's confirmation — move its actions to
`deny`, or delete it) and `enforce` (a step has no hard isolation: the
isolated worker runs no shell, and a step needs one). Every value is soft:
`files` and `network` hold the step's file and web tools only, a shell
command goes around them, and `deny` matches a command's usual spellings,
so the key keeps an honest step from an accident rather than enclosing it.
The key is lane text like any other — generic action classes and command
globs, no project's names.

For example:

```yaml
defaults:
  access: { network: off }
steps:
  - id: review
    access: { files: read-only, deny: [push] }
  - id: build
    access: { deny: [push, "cmd:docker push *"] }
```

### budget keys

| Key | Rule |
|---|---|
| `wall_minutes` | int > 0 |
| `tool_minutes` | int > 0 and ≤ 180, and ≤ `wall_minutes` when both are declared (`WFC-112`): the step's own supervision tool window, carried by every step process as `PF_TOOL_WINDOW_MS` (a pre-written command derives its deadline from it) |

### Definition keys

The frontmatter of `steps/<id>.md`, a step's definition:

| Key | Rule |
|---|---|
| `name` | string, required, equal to the file's name (`WFC-191`) |
| `description` | string, required, non-empty (`WFC-191`) |

A missing definition is `WFC-190`; an unknown frontmatter key or an empty
body is `WFC-191`. A definition still carrying `output` is refused with
its rewrite ([Removed keys](#removed-keys)).

### Removed keys

These were removed before contract 1; each is still `WFC-111` — a definition's `output` is `WFC-191` — with its rewrite in the message:

| Removed key | Rewrite |
|---|---|
| `step.inputs` | delete it: the step reads `artifacts/handoff.md` and the files its definition or skill names |
| `step.verifies` | delete it: write the check into the skill's read-and-verify-first section |
| `step.outputs` | delete it: the skill names the files it writes; evidence paths ride `pf step handoff --evidence` |
| `step.verdicts` | delete it: a gate passes with `--status done` and fails with `--status fail`; a `defer` becomes `done` with the reason in the body |
| `step.effects` | delete it: the skill runs `pf step hub file`, `attrs` or `batch`; list the verbs in `hub.verbs` and the attrs keys in `hub.attrs` |
| `step.handoff` | delete it: the skill runs `pf step hub wrap-attrs <name> @<file>`; declare `wrap_attrs: [<name>]` |
| `step.attrs` | delete it: write the behaviour into the step definition, or a `vars` entry |
| `on_fail.charge` | delete it: an automatic FAIL is charged; one handed off with `--per-owner` is not |
| `definition.output` | (`WFC-191`) delete the schema: the definition's body says what the hand-off carries |

Any other key of an earlier release is an unknown key (`WFC-111`, no
rewrite). Contract 2 removed the lane key `owner_asks` and the step key
`protected_stop` (a step no longer asks the owner at run time): a contract
2 lane carrying either is `WFC-111`, while a contract 1 lane has them
dropped by its adapter ([Versions and the drain](#versions-and-the-drain)).


## Properties

| Property | Read by |
|---|---|
| `acceptance` | whether a work item on the lane must list an acceptance criterion (`## Acceptance` or `## 验收`) before it runs (absent = required; none = the lane has no criterion to list): pf submit refuses an item without one only on a lane that requires it, the daemon's auto claim skips such an item only there, pf queue marks it only there, and pf file create prints the carried-by hint only there; the pre-submit analysis check (a `## 分析` / `## Analysis` section with content) applies on the same lanes — refused by pf submit, skipped by the auto claim, marked 需要交互：未分析 by pf queue; a lane the reader cannot load counts as required; an execution ticket in preparation or parked has its analysis re-scheduled with `pf file analysis redo`, the old `## 分析` text kept verbatim in `## 历次分析` and the new draft unconfirmed again, with the strong guarantee local to that daemon |
| `children_branch` | the branch-name template the daemon's claim of a sub-ticket reads from the PARENT's lane (the lane of the work item its `parent_id` names — never the sub-ticket's own): {seq} is the parent's seq and {project} its project name; the sub-ticket's first claim fixes the substituted branch into runtime-state/target-branch.json before the task repos are cloned, every (re-)claim checks the fixed value out (the carrier restore included) and the daemon creates the branch on each origin from the default branch tip with a non-forced push when the remote does not carry it; a claim that cannot read the parent or its lane is refused naming why; a parent whose lane declares none leaves the sub-ticket untouched |
| `epic` | the lane's own work items are epics: the lane must also declare children_branch and resume_reset (the loader refuses the key without them, WFC-112); a first claim fixes the children branch substituted with the work item's own seq into runtime-state/target-branch.json as the record's checkout key — no target key, so every reader keeps its default-branch logic and the epic merges into the origin's default branch — and snapshots the item's children into runtime-state/children.json, which the driver re-checks against aihub before every dispatch; a sub-ticket's claim reads the parent's lane exactly as before |
| `resume_reset` | the step id an owner-resumed epic's changed-children marker (runtime-state/epic-resume.json) resets the lane to — required when the lane declares epic and refused without it (WFC-112), and it must name a step of this lane: the runtime writes it into the marker and the driver lands it as one owner-class rewind, charged to no budget; the Go code names no step id (workflow contract ⑥) |
| `exclusive` | one unfinished work item per project on the lane: the daemon's data-plane proxy reads it in the project's lane set (the host's installed lanes, the workspace's user lanes) and forwards a work-item create on the lane (`pf file create --bundle <lane>`) to aihub exclusive, refused CORE-409 OPEN_ON_BUNDLE while another work item of the project on the lane is not done, failed or canceled; nothing else reads it |
| `fits` | the machine-checkable part of what the lane fits: the station's preparation checks the analysis's expected paths and file count against it (the conf key's declared paths of each touched repository, the lane's globs, max_files) and makes a work item bound to a lane it does not fit a question for a person; the analysis prompt lists it beside each lane's description when it suggests a lane; nothing else reads it |

A property is a declaration the code reads, never a lane's name: nothing
finds a lane by its name. The `integration: true` marker was removed
before contract 1, with its last readers (`pf ops integrate`, the daemon's integrate
status face and trigger); a `workflow.yaml` still carrying it is `WFC-111`.
Which lane a batch's fix tickets go to is the integrate skill's `--lane`,
and the pool and the hub writes are `pf step hub` verbs any step may be
granted.

## Placeholders

| Form | Renders |
|---|---|
| `{{<var>}}` | the step's `vars` (and `vars_files`) |
| `{{<param>}}` | the step's `params`, at the dispatch's final value |
| `{{<fragment>}}` | `_shared/<fragment>.md`, inserted verbatim, never re-scanned |

Every placeholder is checked at load: one no var, no param and no fragment
resolves, a var no placeholder uses, a name both a var and a param hold
and a var or param that shadows a fragment are `WFC-195` (a param no
placeholder uses is allowed). A fragment may carry advisory text that a step
applies in its own judgment: develop's build renders `readability_checklist.md`,
and no gate, status or result reads it. Vars and fragments are fixed text of the
lane; a param is the one placeholder whose value is taken at dispatch
time — the load renders it with its lane default, each dispatch with its
final value (lane default < project < work item, [Step keys](#step-keys)).
At the claim, each step's definition, rendered with its vars, params and
fragments as the step's own prompt carries it, is written to the capsule's
`workflows/_rendered/<id>.md` (read-only, recorded in the snapshot's
marker): the copy a step's sub-agent reads. Each dispatch rewrites it with
the parameters' final values of that dispatch, so the snapshot marker's
content hash vouches for the claim's rendering only (at the lane
defaults); a rewritten file no longer matches it, and nothing re-checks
it after the claim.

## Skills

A skill is a markdown file of the lane snapshot a step names with
`skill: <name>`. Its frontmatter is the closed set below; its body is
prompt text, rendered after the step definition with the standing rule to
run each command line exactly as written (never a timeout of the agent's
own), route on the exit codes it names and do nothing it forbids. A skill
that resolves nowhere, a frontmatter outside the set or an empty body is
`WFC-200`.

### Skill keys

| Key | Rule |
|---|---|
| `name` | string, required, equal to the file's name |
| `description` | string, required, non-empty |
| `commands` | a list of command names (one word each), required; `[]` when the skill runs none |

A skill says what its step reads and verifies before it acts and what its
hand-off carries; every built-in skill (or, for a step without one, its
definition) has a section for each — `## 开工前读什么、核对什么` (what it
reads and checks before it starts) and `## 交接要写什么` (what its hand-off
carries) — which a test checks (the loader does not). A command
the skill runs writes a result file of one shape (`pf-step-result/1`,
[commands.md](commands.md), its JSON Schema in [Scripts](#scripts)): the
verdict is the exit code's. A value a later script needs (a version, a
head) is read from that result file, never copied out of a hand-off body;
the result file's path is the hand-off's `--evidence`.

## Scripts

A lane's scripts are commands the workflow carries itself: a shared one
is `_shared/scripts/<name>.py`, a lane's own `<lane>/scripts/<name>.py`.
They are part of the lane snapshot — the claim copies them into the
capsule with the rest of the lane (regular files, mode 0444, no symlink
followed) — so a script changes with its workflow, never with a pf
release. The daemon never runs, reads or judges a script; a skill runs it
on a command line written out in full, and a skill's `commands:` names it
by its file name (`commands: [verify.py]`).

**Invocation.** A script runs as

```
"$PF_PYTHON" "$PF_SHARED_DIR/scripts/<name>.py" --<flag> <value> …
"$PF_PYTHON" "$PF_LANE_DIR/scripts/<name>.py" --<flag> <value> …
```

never through its execute bit or a shebang (the snapshot is read-only and
a shebang names one machine's interpreter). Its flags are `--flag` only (a
script parses with `argparse`; Go's single-dash `-flag` is not promised),
and `--help` is its full reference: a skill does not repeat it.

**The environment.** Beside the step environment
([Environment](#environment)), every step process carries:

| Variable | Value |
|---|---|
| `PF_CAPSULE` | the capsule root |
| `PF_LANE_DIR` | `<capsule>/workflows/<lane>`: the lane snapshot the step runs |
| `PF_SHARED_DIR` | `<capsule>/workflows/_shared`: the shared tree beside it |
| `PF_PYTHON` | the interpreter's absolute path: `[daemon] python` ([config.md](config.md)), else `python3` on the daemon's `PATH`, resolved once at the daemon's start; a missing one or one older than 3.12 refuses the start, naming why (`pf doctor`'s `python3` row judges the same rule) |
| `PF_CONTAINER_ENGINE` | the container backend a verification container runs on: the daemon-resolved `[daemon] container_engine` ([config.md](config.md)), `docker` or `podman`; a step's scripts pick their container backend by it, an unset variable meaning their docker default (polyforge#159) |
| `PF_PARAM_<NAME>` | one per parameter the step declares (`params`, [Step keys](#step-keys)): its final value of this dispatch, the name upper-cased (`image` → `PF_PARAM_IMAGE`) |
| `PF_CELL` | the Cell the work item belongs to: `default`, else the named Cell's profile |
| `PF_CELL_SERVER` | that Cell's server as configured |
| `PF_DEPLOY_ENV` | the deploy configuration file that Cell's deploys read |
| `PF_CELL_TARGETS` | every serving Cell of this machine, one line each: its profile, its server and its deploy configuration file, tab-separated |
| `PF_COMMIT_TRAILER` | a step's signature line, `Co-Authored-By: <model> via <harness> <noreply@polyforge.invalid>` (the dispatched candidate's model without its provider, `default model` when none is pinned): the step ends every commit message with it; the commit's author is the git identity the station's `HOME` gives for the repository's remote (设置 › 主机 › Git 与 GitHub). `branch_push.py` refuses to push a commit without such a line, `facts.py handoff` (D19) and `facts.py fixup` (X5) fail on one; unset (a run outside a dispatch), none of them checks |
| `TMPDIR` | `/tmp/pf-<uid>/<12 hex>`, a short link to `<capsule>/artifacts/downloads/tmp/` (a unix socket path must fit 107 bytes), made with the directory before the harness starts; the files stay capsule-local, distinct between capsules. Where `/tmp/pf-<uid>` is not this user's own `0700` directory the step gets the capsule path itself |

A step's `TMPDIR` is daemon-owned for the process it starts. The daemon does not fall back to the host's shared `/tmp` when creation fails; spawn fails instead. A tool or configuration that explicitly overwrites `TMPDIR` is outside this guarantee. Shell background processes end with their tool call, so a later tool call must never wait for one; long commands run in the foreground and use `$TMPDIR` or `artifacts/downloads/` for temporary files.

**Python.** A script is Python 3.12 or newer and the standard library
only: no third-party package, no virtual environment. An entry script
opens with

```python
import os
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from pfstep import result
```

(a lane's own script inserts `os.path.join(os.environ["PF_SHARED_DIR"],
"scripts")` instead): no `__pycache__` lands in the capsule's snapshot, and
the shared library is imported from the snapshot by path, never installed.
A test refuses an entry script without this opening. Every regular
expression is `re.ASCII`, so `\b`, `\d` and `\w` are ASCII as in Go's RE2
(Python's `\s` still takes a vertical tab, RE2's does not: write
`[\t\n\f\r ]` where that matters).

**The shared library** `_shared/scripts/pfstep/` holds what every script
does the same way: the result file (`result`) and the atomic write under
it (`atomic`: a temp file, fsync, rename, the directory's fsync), JSON in
the order it was built (`jsonout`), the step environment and its defaults
(`stepenv`), the step's progress file (`progress`: every progress line a
script says — `Invocation.say`, `gate.py`'s and `verify.py`'s own say —
appended to `runtime-state/progress/<step>.log` of the capsule as it is
printed, one line per say, so a reader watching the capsule (`tail -f` in
the host's terminal) follows a command that has not ended; outside a step
nothing is written, and a write that fails is dropped), the deadline
(`deadline`), Go duration strings (`duration`),
one command in its own process group (`proc`: the group killed whole at
the timeout, exit 124; a signal death 128+n), one hardened git call
(`git`: `-c core.fsmonitor=false -c core.hooksPath=/dev/null
--no-optional-locks --literal-pathspecs`, every inherited `GIT_*` dropped,
`GIT_CONFIG_NOSYSTEM=1`, `LC_ALL=C`, a timeout), a private TMPDIR whose
leftovers a killed run's successor sweeps (`tmpdir`), the secret
shapes a text is masked by (`secretpat`), and one command in a task
repo — `bash -c <line>` in `<capsule>/repos/<repo>`, on the host or in the
repo's verification container, killed at its deadline (exit 124), its log
`command.log` (`runner`) — with the container itself (`container`): the
image `pf-verify-<repo>:<hash>` built from the repo's
`.polyforge/Dockerfile.verify` at HEAD alone — or, when a script's
`--image` / the step's `PF_PARAM_IMAGE` names one, a prepared image
resolved to its local ID and started by it, never built, never pulled — the `pf.verify.*` labels
(owner `pf-step` — `gate.py`'s `pf-gate` — a fresh boot nonce, work item
`PF_WI_ID`, run, repo, `expires`), the limits a script passes (CPUs
min(8, cores), memory 16g, pids 4096 when it passes none), the clone and a
named cache volume as its only mounts, an allowlisted environment, and a
keep-alive that ends the container by itself five minutes after its
deadline, one script invocation — its flags parsed (`--flag` forms only),
its usage errors, its result written atomically and printed (`invoke`) —
the step's hub reads, `pf --json step hub <args>` on the `pf` of the
step's `PATH`, a typed refusal raised as such (`hub`), and the merge
mechanics the shared `sync.py`, `merge.py` and `land.py` run (`gitmerge`:
git and gh as the lane's own identity, a repository's integrate.conf, the
default branch merged in place with its mechanical conflicts resolved, the
landing rules, and the in-process projection a
projected pin is computed under, POSIX regexes leftmost-longest as sed's).
Beside them, `gotext`, `goglob` and `godecode`
keep what the scripts that took over Go step commands keep of Go's
behaviour: Go's whitespace, `%q` and `path` functions, `path.Match` and
the scope engine's shell-case glob (never `fnmatch`), and JSON read into a
typed shape as `encoding/json` reads it. The shared scripts are
`_shared/scripts/sync.py`, `merge.py`, `land.py`, `run.py` and
`published.py`
([commands.md](commands.md#step-scripts--syncpy-mergepy-landpy-runpy)),
and `facts.py` and `integrate.py`
([commands.md](commands.md#workflow-scripts--factspy-integratepy)), and
`fast_checks.py`
([commands.md](commands.md#builds-checks--fast_checkspy)).
Build's close and its per-unit fast checks triage a red that survived
their flaky re-run on the change's baseline — the same judgment
`verify.py`'s pre-existing phase runs (`workflows/_shared/scripts/pfstep/preexisting.py`,
one entry): the reds classified `pre_existing` / `this_change` /
`undetermined` in the result file, a selection whose only reds are
pre-existing standing as green-equivalent evidence. The close's own run
runs in the repository's declared verification image when its HEAD
carries `.polyforge/Dockerfile.verify` — the same container machinery
(`container`) verification's boxes use, the engine asks, the selected
commands, the re-runs and the baseline's base worktree all in the one
container — and on the host otherwise, the result's `details.isolation`
recording which ran; the per-unit fast checks stay on the host, a boxed
close consumes no `--reuse` green evidence, and a container the close
cannot build, start or keep is the run's error, never a red of the
change's, never a host stand-in. The close's order is fixed: the scoped
selection green, then the facts, then the self-review, then the hand-off;
once the scoped selection has run, a step that changes no code does not
re-run it (the reuse key is the command text, the root's subtree tree hash
and the declared prerequisites — artifacts alone are no code change) while
a changed tree re-runs only itself and on a host close reuses the untouched roots by `--reuse` (a boxed close consumes none), and a
red is reported from the result file's own baseline record, never
reproduced by hand on the base worktree. The close leaves a command a
`release_check=` declaration selected to verification (which runs it on
the host) and records its `reuse_basis` — head, working tree and
environment — for verification's `--reuse`: a command the close ran green
is not run again when the sync merged nothing and the environment
(`_shared/scripts/env-fingerprint`, the one definition of the umask, user,
HOME, container engine and declared tools a result holds for) is equal. The
step runner applies the umask a repository declares with `env_umask=` to
every command it runs.
The plan's decided rulings are judged by the same entry:
`facts.py plan-conformance` reads the work item's verbatim content
(`runtime-state/work-item.json`) and requires every item of every section
opening `## 已定` — numbered across the sections in order of appearance —
mapped in the plan's `## 已定对照` section to a unit or a stated `none`
reason; an unmapped ruling is red, named with its number and text, and
build's close and review run the one same line. A ticket without such a
section asks for no mapping section; the rule reads the ticket's own
writing only and names no project.
Its unit tests are
`_shared/scripts/tests/` (`python3 -m unittest discover -s
workflows/_shared/scripts -t workflows/_shared/scripts`); the local gate
(`tools/gate/`) runs them under Python 3.12, with `mypy --strict
--python-version 3.12`.

**A pattern a lane file hands a script** is a Python regular expression
compiled with `re.ASCII` and searched in each line: units.json's `marker`,
which `verify.py --unit-runs` matches against a unit's output, was Go's
RE2 before. What reads differently: RE2-only syntax (`\z`,
the POSIX classes `[[:alpha:]]`, `\pL`) is an error or another pattern in
Python, Python's `\s` also takes a vertical tab, and `$` also matches
before a line's final newline (an output line carries none). `verify.py`
fails a unit whose marker is empty, blank, no regular expression or one
the empty string matches (`.*`, `^`, `a*`) without running it: exit 0
alone proves nothing.

**The result file.** A script that judges or acts writes one result file
of schema `pf-step-result/1` — the shape the Go step commands wrote —
atomically to its `--out` path, and prints the same document on stdout
with `--json`. Its JSON Schema is
`_shared/scripts/schema/pf-step-result-1.json`: one object of exactly
these keys, in this order —

| Key | Value |
|---|---|
| `schema` | `pf-step-result/1` |
| `command` | the command or script that ran |
| `version` | the build that ran |
| `argv` | its arguments as given, the name excluded |
| `round` | `PF_ROUND` as the step environment carried it (`""` outside a step) |
| `started_at`, `ended_at` | RFC 3339, UTC, whole seconds |
| `exit_code` | the exit code |
| `verdict` | the exit code's: 0 `pass`, 1 `fail`, 3 `partial`, any other `error` (2: not judged) |
| `heads` | each repository it ran in → its HEAD commit |
| `summary` | one line |
| `details` | an object, the command's own |
| `logs` | the log files it wrote, capsule-relative inside the capsule |

The daemon never reads a result file: the hand-off's status and its
`--evidence` paths are what it records.

**Rules.**

- A process a script starts keeps `PF_WI_ID` and `PF_DAEMON_ID`: the
  daemon's sweep at a step's end finds the step's processes by them
  (`pfstep.proc` adds them back to an environment that dropped them).
- A script reads none of the daemon's private records: not
  `runtime-state/execution.json` (a test scans every file under a lane's
  `scripts/`).
- A value a later script needs (a head, a version, what was run) is read
  from the earlier script's result file — reused only from the current
  round (`round` equal to `PF_ROUND`) — never from a hand-off's prose.
- A script's deadline is the step environment's tightest bound
  (`PF_TOOL_WINDOW_MS`, and a claude step's `BASH_MAX_TIMEOUT_MS`) less two
  minutes, or less half the bound when that is smaller; 25 minutes without
  either — the rule of the Go step commands — so it ends, its processes
  killed and its result written, before the daemon judges the call hung.
- A script that starts containers first makes SIGTERM and SIGHUP raise
  (`pfstep.runner.raise_on_termination()`), so its `finally` removes them.
  One killed outright cannot: its container ends by itself five minutes
  after its deadline, and the next run's start removes every container of
  its owner whose `pf.verify.expires` has passed (`container.sweep_expired`).
- A command that could not run as asked — the container engine missing or
  not answering (`runner.EnvironmentNotSatisfied`; the selected backend,
  `[daemon] container_engine`), no Dockerfile in a container run, an
  image or container not had, a container lost mid-command
  (`runner.ExecutorError`) — is never an exit code or a verdict: the
  script exits 2 and its summary says why.

## The step interface

### Environment

The daemon starts every step process with `PF_WI_ID`, `PF_DAEMON_ID`,
`PF_DAEMON_SOCKET`, `PF_ROUND`, `PF_STEP`, `PF_SPAWN`, `PF_COMMIT_TRAILER` and
`PF_TOOL_WINDOW_MS` ([config.md](config.md), "the step environment"), with
the four a step's scripts run from: `PF_CAPSULE`, `PF_LANE_DIR`,
`PF_SHARED_DIR` and `PF_PYTHON` ([Scripts](#scripts)), and with the work
item's Cell facts: `PF_CELL`, `PF_CELL_SERVER` and `PF_DEPLOY_ENV` (the
deploy configuration file that Cell's deploys read; a deploy procedure
reads it when set, refusing when it is missing —
[release.md](release.md), the deploy configuration section), and every serving Cell's facts: `PF_CELL_TARGETS` (one line per Cell; a deploy procedure derives its deploy targets from it). With `[daemon]
command_path` set, its `PATH` is the daemon's own `pf` directory, its
harness binary's directory and that command PATH — the one the daemon's
own git and gh run under — each entry once, so a script's commands
resolve what the daemon's resolve and neither `pf step` nor the harness's
interpreter is lost; unset, it inherits the `PATH` the station hands its
engine — `$HOME/.local/bin` first
([config.md](config.md), `command_path`) — and with the daemon-resolved
container backend `PF_CONTAINER_ENGINE` (`[daemon] container_engine`,
[config.md](config.md); unset outside a Host — the scripts' own docker
default), and with `PF_STEP_TOKEN`, the dispatch's token (`pfst_…`, minted
for this work item, step, round and spawn): `pf step` sends it as
`Authorization: Bearer`, and it is the step's identity to the daemon
([`pf step`](#pf-step)). It lives in the daemon's memory only — never on
disk, in a log, an event or the capsule — and is revoked when the dispatch
ends (its hand-off accepted, its process gone, a seal, a pause, a wrap, a
cancel, a newer spawn of the step); a daemon restart revokes every token, so an orphaned
step's call is refused and the restart reconciliation re-dispatches the
step. A one-shot task agent is started the same way with `PF_TASK_ID` and
its own token, `PF_TASK_TOKEN` (`pftk_…`). A pi step whose lane declares
`access` also carries `PF_STEP_ACCESS`, the step's access compiled for the
guard (JSON, set only when there is something to enforce: files
`read-only` or `workspace`, or a denied command); it is no credential and
opens no entry point — only the guard reads it (below). A Claude step
carries its access in its arguments instead ([config.md](config.md),
`claude_bin`). A step's own copy of any of them never reaches it. A pi step and a pi task also carry the owner's Pi variables (the host's 设置 › Harness › 环境变量, polyforge#326): each name that is not a `PF_*` or `POLYFORGE_*` one, under every variable above, so none of those is replaced; a Claude step and task carry the `env` block of the operator's `~/.claude/settings.json`, which Claude Code applies itself and the same page edits. Both reach every step of that harness, a secret included. `TMPDIR` is a short link under `/tmp/pf-<uid>/` to `<capsule>/artifacts/downloads/tmp/`, created before the harness starts; failure to create the directory rejects the spawn rather than falling back to shared `/tmp`, and a link root that is not this user's private directory leaves the step the capsule path. A tool or configuration that explicitly overwrites `TMPDIR` is outside this daemon guarantee. The complete variable table is in [Scripts](#scripts), while this section describes process inheritance and `PATH`.

A pi step process also loads the daemon-owned step guard from its dedicated agent directory (`extensions/guard/`, polyforge#214): before a `bash` tool call runs, the guard blocks a command that starts a background job this call does not wait for (`&` with no later `wait` or `kill` in the same call, `nohup`, `setsid`, `disown`) or sleeps more than 3 s in one go — the tool result is an error whose text starts with `step guard: blocked` and names the sanctioned shape (foreground with a logged exit code, or a bounded wait inside the same call). In the `build` step (every lane whose step id is `build`) it also blocks a whole-suite test command — a full-phase test command of the repository's own `verify-scope --full --json` declaration at the command's effective directory, run against the whole tree — with the reason naming the written fast-check form (`fast_checks.py --repo <name> --close-scoped …`, run from the capsule root) and the test runner's own name filter; a command the declaration puts in a cheaper phase (fast, scoped or a base setup), a `fast_checks.py` command, and a targeted or filtered test run pass, and a projection that cannot be read fails open. After an `edit` or `write` of a `.go`/`.ts`/`.tsx`/`.mts`/`.cts`/`.js`/`.mjs`/`.cjs`/`.py`/`.json` file, a fast syntax check of that file runs and its finding is appended to the tool result; the check never blocks or fails the edit, and a type without a checker is returned untouched. Before those rules the guard enforces the step's access from `PF_STEP_ACCESS`: `files: read-only` blocks an `edit` or `write` under `<capsule>/repos/` (`artifacts/` stays writable), `files: workspace` blocks one outside the capsule (each target judged where its symlinks lead), and a `bash` command one of the denied actions matches — segment by segment, by the station's own matcher — is blocked; every such refusal starts with `step access: blocked` and names the access that refused it, and a `PF_STEP_ACCESS` the guard cannot read refuses every write and every command but `pf step`. Only the main agent's file-tool writes and direct commands are judged: a write a command makes, a script or `bash -c` is not seen, nor what the daemon-owned worker does (`pi_subagents: on`; it starts without extensions). `network: open` has no pi form (pi has no web tool, and its shell reaches the network either way): it is recorded as not enforced, never refused. Claude steps run no guard (`--safe-mode` skips hooks): a Claude step's access is compiled into its own arguments — the rules into its `--settings`, the web tools onto its tool list ([config.md](config.md), `claude_bin`) — and Claude Code refuses a denied call under the step's `dontAsk`. What a step's tools may touch is declared by its lane's [`access`](#access-keys).

### The prompt

Every dispatch's prompt is six parts, in this order, and nothing else:

1. **Identity and facts**: the work item, step, round and dispatch; the
   language to work in; the capsule root; the facts of this dispatch (a
   pi build uses the daemon-owned worker only when `pi_subagents: on` and that dispatch's startup checks pass (the full built-in resource set, guard included, and the Pi extension self-check: the installed pi, started with only the step agent's extensions, loads them and reports their handshakes before its first command, under one 10-second budget — [config.md](config.md), `pi_subagents`); off or empty keeps the main-agent path and checks nothing; a failing check refuses that dispatch with a classified reason and the prompt is built only from the verified capability, and every resume shape of such a dispatch (the full prompt, the short ended-without-hand-off reminder and the short owner-message resume — a changed value, the same value twice, an on→off or off→on change alike) restates the capability this dispatch verified and says it replaces the one stated earlier, so no conversation keeps acting on a stale switch; where downloads go); the lane's step
   order as it stands for this dispatch, its skipped steps and the last
   step that runs marked — the opening of `artifacts/handoff.md`
   carries the claim-time copy, so a mid-run `pf override --step <s>
   --skip` reaches the restated order only (polyforge#47). The language
   is `[daemon] agent_language` (`en` or `zh-CN`), fixed per dispatch: a
   new conversation takes the value in effect when it is dispatched; a
   dispatch that resumes the previous conversation keeps that
   conversation's language. The dispatch's spawn-journal line records it
   (`language`). A step whose lane declares `access` also has its access
   stated here: the access in effect, that a refused call is not to be
   retried or worked around (hand off `blocked` when the step cannot
   finish without it), and each value this harness does not enforce
   (recorded, never refused); the spawn-journal line records the same
   (`access`: `files`, `network`, `deny`, `degraded`). A dispatch that
   resumes a conversation whose access has changed since restates it, in
   every resume shape, replacing the one stated earlier.
2. **Prohibited actions**: unless the step's own
   definition explicitly requires it, never read or write the daemon's
   data or config, never create or change a `.claude/settings*.json`, a
   hook or a command-running git config key, never touch another work
   item's capsule or a workspace file outside the capsule, never kill a
   process the agent did not start. A soft mitigation (owner, 2026-11-10):
   nothing enforces it. Its text is `harness.stepProhibitedActions`; a
   lane cannot change it. Beside the list rides the concise
   output-discipline rule — `harness.ConciseRule`, the one short rule the
   harness context files and every task input also carry; a lane cannot
   change it either.
3. **The step header** (`_shared/step-header.md`): read
   `artifacts/handoff.md` first and how; end with exactly one `pf step
   handoff` and when to use each status; where the claim's recalled
   memories are (`recalled-memories.json`) and the memory policy to write
   by (`runtime-state/memory-policy.json`); take values for scripts from
   result files; leave `runtime-state/execution.json` to the daemon; batch
   independent reads and searches in one reply; the tool-name
   rule — no MCP server exists, the available tools are the built-in list
   (named per harness), and a `Tool … not found` reply means a wrong name
   to retry with the exact one and keep working until the hand-off, not
   an environment fault.
4. **The step definition** (vars and fragments rendered at load, params at the dispatch's final values).
5. **The skill**.
6. **On a resumed dispatch only**: the owner's undelivered messages, or
   "your last run exited without `pf step handoff`".

The daemon renders no input list, verification duties, output schema,
rewind input, prior round, rewind budget, memory text or delivery
contract: all of it is in `handoff.md` and the capsule's files.

### `pf step`

A step's one entry to the daemon. It works only in a step process: every
subcommand is one `POST /step/call` (`{verb, args}`), and the daemon
resolves the caller by the dispatch token it carries (`PF_STEP_TOKEN`,
[Environment](#environment)), never by what the call claims: a call with no
token, a task's token, or a token that names no live dispatch is
`DAEMON-403`. Every call is first appended to the call
ledger `runtime-state/step-calls.jsonl`, then run; a call whose arguments
are wrong exits non-zero at once, naming why. The command's flags are
[commands.md](commands.md)'s.

| Subcommand | Kind | What the daemon does |
|---|---|---|
| `pf step handoff --status <s> --body @<file> [--evidence <path>]… [--to <step>] [--per-owner <at>] [--reason "<line>"] [--park <kind>] [--accepts <result file>]…` | async: the ledger is the truth, the socket notice best-effort | checks the call, stamps the section's header, appends it to `handoff.md` and reacts to the status ([The daemon's reactions](#the-daemons-reactions)) |
| `pf step recall` / `pf step memory show` / `pf step remember` | sync | the step's own project's memories through the daemon (the step holds no aihub key) |
| `pf step hub <verb> …` | reads sync; writes pending | below |
| `pf step heavy [--] <command>…` | sync (`heavy.enter`, `heavy.wait`, `heavy.renew`, `heavy.release`) | takes one slot of the Host's heavy-run queue for the command — the queue `admission: heavy` waits in — and runs it once granted; a dispatch already holding a slot re-enters at once; the slot ends with the command, 90 s after a killed command's last renewal, or with the dispatch's accepted hand-off; nothing is judged while it waits, and past half the shell-call bound it exits 75 with its place kept ([commands.md](commands.md)) |
| `pf step env deploy <env>` | sync (`env.deploy`), answered when the run ended | deploys one environment the project's repositories declare at the work item's commits (each capsule clone's HEAD) with this host's values, and appends the outcome to the work item's attrs `env_deploy`; the step names the environment only and gets the outcome and the redacted tail, never a value, an address or a host path. `personal`: deploy and health; `shared`: deploy, health and e2e under the project's AIHub lease of kind `env` (one run across every host), then teardown whatever came of it; `production` is refused. A host without the values answers `skipped` (exit 0, nothing run); a held shared environment is asked again until half the shell-call bound, then exit 75 ([commands.md](commands.md)). The develop lane's `build` runs it at its close when its `env_smoke` parameter names an environment (evidence, never a gate); the integrate lane's `gate.py` when the full gate's `e2e_env` does (a red e2e is a red gate) |
| `pf step note --kind <k> --title "<line>" [--evidence "<…>"]… <why>` / `note list` / `note mark <id> --as <mark>` | sync, made at once | a run note on the step's own work item (any step, no `hub` declaration): a revocable choice (`decision`), a doubt passed on the safest default (`question`), something to watch (`notice`), a finding outside the work item (`out-of-scope`), a `risk`. The daemon takes the work item from the token and stamps the time; the note is kept whatever status the dispatch hands off with. When the lane wraps, every note still open gets its kind's default mark (`decision` → `handled`; every other kind → `follow_up`); `note mark` sets one earlier (`handled`, `follow-up`, `dropped`). Nobody concludes a note afterwards |
| `pf step followup --title "<line>" [--area A] [--severity S] [--note <id>] [--recurs <fu id>] [<text>]` / `followup list [--mine]` | sync, made at once | the lane's wrap step only (any other step is `DAEMON-403`): one item its work item leaves for later, reported to the project's follow-up ledger through AIHub's signed report (the machine must hold the session while the work item wraps up). Items with the same fingerprint are one row; the same report again adds nothing; an unclaimed item reported a second time files a draft work item (source `ai`, following up this one, claiming the item) to encode it as a check, named in the answer. `followup list` reads the project's items (`--mine`: those this work item reported) |

**Statuses.**

| `--status` | Who | Meaning |
|---|---|---|
| `done` | any step | the step is finished (a gate: it passes) |
| `fixup` | a gate whose next step declares `fixup_only` | the gate passes with a targeted fix owed: that step runs before the lane goes on |
| `fail` | a gate only | the gate does not pass: rewind to `on_fail.target` |
| `blocked` | any step | stuck; a person is needed. `--park` names why: `question` (a decision only a person can take), `human-gate` (a planned person's checkpoint: a merge, a look at a deliverable), `approval` (loosening a gate or passing a red nobody can place), `env` (the machine, a tool, an outside service; the default) |
| `cancel` | with `--per-owner` | the owner ended the work item |
| `waive` | with `--per-owner`, a `waivable` gate only | the owner waived this FAIL: go on as if passed |
| `rewind` | with `--per-owner` and `--to <step>` | the owner sent the work back to `<step>` (`--to` the step itself = run it again) |

**Checks at the call** (a refused call changes nothing):

- one hand-off per dispatch; the process should end after it;
- `--park` belongs to `blocked` only and names one of its four kinds;
- once charged rewinds have sent the work back to the same step twice
  (and the latest charged rewind did), that step's `done` is refused
  (unless it cites the owner) until `artifacts/rework/premises.json` is a passing
  `pf-step-result/1` of this round: the shared script `premises.py` runs
  each premise's check itself (`run --id <ID> --premise "<line>" --
  <command>`, `drop --id <ID> --why "<line>"`) and `record` writes the
  file — passing when one premise holds and none still relied on is
  broken;
- `--per-owner <at>` names a message of `runtime-state/asks.jsonl` sent to
  this step in this round; the daemon checks that it exists, never what it
  says, and copies it verbatim into the section's header;
- `--accepts <result file>…` goes with `--per-owner` on `done` or `waive`:
  the owner's message releases the reds those files name — a fast-checks
  result's `details.reds[]`, a verification result's failing
  `details.checks[]` (each failing unit, or the check itself), a run's
  failing `details.runs[]` — each a check `<repo>:<command>` and a failure
  signature. Citing a message of this step and round, the daemon records the
  release for the whole work item (`runtime-state/accepted-reds.jsonl`:
  the step, the round, the message, the reds); a later step may then cite
  that same message with `--accepts`, accepted only when its files name
  exactly the released reds — any red added or gone is refused, naming
  them, so the step parks (`blocked --park approval`) and asks again. The
  section's header quotes the message; the ledger records `accepts` and,
  for a cited earlier release, `accepted_from` (the step that took it); the
  done close writes every release into `attrs.released_reds` (the step, the
  owner's words, who wrote them, the message's stamp, the reds) and a
  waiver resting on one names that step in its `accepted_from`;
- `fail` from a non-gate is refused (use `blocked`); a gate's `fail` on a
  spent budget is accepted — the daemon parks the work item (below);
- `fixup` from a step that is no gate, or whose next step does not
  declare `fixup_only`, is refused; a `done`, `fixup` or `fail` from a
  step declaring `record_proof` is refused unless its record result passes
  at every task repo's HEAD and names that status in `details.status`;
- a `done` from a step whose lane declares `facts_proof` is refused
  unless every task repo its round moved has a `pf-step-result/1` result at
  the declared path (verdict `pass`, `heads` carrying that repo at its
  HEAD) — the mechanical facts summary `facts.py handoff` writes: its
  items (a unit's commits and red-state replay, an undeclared write, an
  unchanged coupled obligation, an unmapped decided ruling, an e2e suite
  without `carries:`, a listed test that does not exist, a `carries:` change
  after the test commit, an existing test changed outside the plan's write
  set; the close's reconcile file, pinned tests and test-quality lines; an
  added fixed wait, non-hermetic test line or swallowed error; a relaxed gate
  without the sign-off its `pf-relax:` line cites; the branch not pushed at
  HEAD after each unit; a failing `handoff_check=`; a secret-shaped literal
  under `.polyforge/envs/` or an environment declaration `pf-env/1` refuses
  (an address-shaped literal only a notice); a sub-item not judged —
  `docs/reference/commands.md`, facts.py) refuse the hand-off and are returned
  one line each; the same exemptions as `fast_check_proof` apply, and
  `--per-owner` releases a red the change did not cause;
- a `done` from a step whose lane declares `fast_check_proof` is refused
  unless every task repo its round moved has a `pf-step-result/1` result at
  the declared path (verdict `pass`, `heads` carrying that repo at its
  HEAD); a repo at its round's start commit, and a fast-forward — no commit
  on HEAD that a remote-tracking ref does not carry — needs none, while a
  round start the record does not carry is no exemption. The refusal names
  every failing repo, the failing check and the declared line that writes a
  fresh result; the daemon only reads the file (and git). A `done` citing an
  owner message of the round with `--per-owner` is the owner's explicit
  release of that red (the default branch already red, an `error`/`partial`
  result, or no planned check): the gate is skipped, the at is checked like
  every `--per-owner`, and the section's header records it;
- the body carries the template's seven sections ([handoff.md](#handoffmd))
  in the language the dispatch was told (its spawn-journal line; a line
  without one reads `en`), plus the re-entry heading (Reply to the
  previous round / 回应上一轮) when this step handed off before, in at most 6,000
  characters (Unicode code points, counted over the entire body;
  detail goes into files; the body names their paths);
- every `--evidence` is an existing file inside the capsule.

**Hub verbs** — only aihub's generic routes, on the step's own project,
each granted by the step's `hub:` (any other is `DAEMON-403`). aihub keeps
no lane's business rules: what a lane's record may hold, and how it moves,
is the lane's scripts' to judge.

| Verb | Kind | aihub |
|---|---|---|
| `get <wi>` | read | `GET /work-items/{id}` |
| `list [--status <s>] [--bundle <lane>] [--attr <path>=<value>]… [--limit <n>]` | read | `GET /work-items` with its filters; each `--attr` is `attr=<path>:<value>` — the attr at the dot path (`^[a-z0-9_]+(\.[a-z0-9_]+)*$`, e.g. `integration.state`) is that string |
| `file --key <k> --lane <lane> --goal <text> --content <text\|@file> [--priority <p>] [--label <l>]…` | write | `POST /work-items`, not submitted; the body carries the marker line `integration-ticket-key: <k>`, and a work item already carrying it is answered instead |
| `attrs <wi\|key:K> --set <key> <json\|@file> [--if <path>=<value>]… [--per-owner <at>]` | write | `PATCH /work-items/{id}/attrs` (a signed machine route; any status, a terminal work item included): the top-level attrs key `<key>` — one of the step's `hub.attrs` — replaced whole by the JSON value (`null` deletes it). Each `--if` fences the write (compare and swap): the attr at the path must be the string value (in a `batch`, `if` maps a path to any JSON value; an absent path reads as `null`), else aihub refuses it `CORE-409` `ATTRS_IF_MISMATCH` and nothing is written — a refusal whose key already holds the value written is no failure (a replay). `--per-owner` names the owner message to this step in this round the write carries out, checked as a hand-off's is; the daemon copies that message's words, writer and stamp verbatim as the write's `owner_message`, recorded in its aihub event (`attrs_written`: the key, the signing machine, the owner message) |
| `wrap-attrs <name> <json\|@file>` | write, at the wrap | merged into the work item's attrs by its wrap |
| `batch <@ops.json\|->` | write | a JSON array of `file`, `attrs` (`{"verb": "attrs", "target", "name": <key>, "value", "if"?, "per_owner"?}`) and `wrap-attrs` writes, in order; an empty array is accepted and records nothing |

A write is never made at the call. It is recorded **pending** on the
ledger for the step's round — a dispatch that dies before its hand-off
leaves its writes to the next dispatch of the round — and made only when
the round hands off `done`, in declaration order, through the daemon's own
credentials; each write's outcome (a filed work item's id included) is
appended to the ledger. An `attrs` write names a work item filed by a
pending `file` of the same round as `key:<k>` — as its target or as any
string inside its value — resolved when the write is made. A round that ends `fail`, `blocked`, `cancel`, `waive` or `rewind`
drops its pending writes (the ledger records each `dropped`; aihub sees
nothing). A write that fails parks the work item (`parked`), kind
`write_failed`; an owner message (`pf answer`) replays the writes not
yet done, each idempotent, then the lane goes on. A step-end process
cleanup that cannot prove the step's processes gone parks the work item
the same way, kind `cleanup_failed` (polyforge#200), after its path's
own records are written: a received hand-off stays on the call ledger
(the resume re-runs the sweep and settles it without re-running the
step), a failed dispatch keeps its failure record and retry ladder (the
resume re-runs the sweep and retries the step), an open ask keeps
standing (the resume re-runs the sweep and re-enters it); no successor
dispatches, the reason says which continuation applies, and a sweep
that still fails on the resume parks again.
A landing record is a `wrap-attrs`: the work item's own record rides its
wrap. Security, one line: the hub
proxy gives an agent indirect aihub writes, bounded by each step's `hub:`
verbs and attrs keys (the owner's soft-mitigation policy, 2026-11-10).

### The call ledger

`runtime-state/step-calls.jsonl` is append-only, one JSON object per line,
fsynced per append; a torn last line is skipped. Every line has `seq`,
`at`, `kind` and the dispatch (`step`, `round`, `spawn`) as the daemon
resolved it. A `call` line carries the `verb` and its `args` as they
arrived; a `result` line names its call (`call`) and the `outcome` —
`ok`, `refused` or `failed`, with `code` and `error` — and, for an
accepted hand-off, `handoff` (`status`, `to`, `per_owner`, `reason`,
`evidence`, the task repos' `heads`, `candidate`, `started_at`), for a
hub write the `pending` writes, each with its id `<call seq>.<n>`; an
`exec` line names a pending write (`op`) and its outcome — `done` (with
`ref` for a filed work item), `failed` or `dropped`. The daemon's view of a step is this ledger, never
`handoff.md`: a step that edits the document changes no recorded status.

## handoff.md

`artifacts/handoff.md` is the work item's one hand-off document,
append-only. Only the daemon writes it — the opening, every section's
header and every event — and `pf step handoff`, which adds a section's
body. Every step, the owner and the panel read it (the daemon's
`GET /jobs/{wi}/artifact` serves it).

| Part | Written by | Holds |
|---|---|---|
| opening | the daemon, at the claim | the work item, its goal, the acceptance list verbatim, the lane's step order (each step the work item skips noted `skipped`, the last step that runs noted as the last step) |
| section header | the daemon | step, round, dispatch, start, end, duration, model, status; the access the dispatch ran under when its step declares one (its spawn-journal line: the access in effect and what its harness did not enforce); the events of the step's round (a model switch, a re-dispatch); the owner's messages to the step this round, verbatim; the message `--per-owner` cites, verbatim; each task repo's start and end commit and diff stat; the evidence paths |
| section body | the step, `--body` | the template's seven sections in the dispatch's language, plus the re-entry heading on a re-run |
| event | the daemon | a rewind (the steps to redo, why, the count n/`max_rewinds`, and the lane-declared uncounted class's own n/cap beside it once it has a rewind); an owner command; the wrap |

**Stamp language** (`[daemon] agent_language`, `en` or `zh-CN`). Every
label the daemon writes is in one language, English or Simplified
Chinese (`## <step> · round N · dispatch M · <status>` /
`## <step> · 第 N 轮 · 派发 M · <status>`; `## Event · Rewind` /
`## 事件 · 回退`, `## Event · Close` / `## 事件 · 收尾`). A section's
header takes the language its dispatch was told (prompt part 1, recorded
on its spawn-journal line; a line without one reads `en`), so a running
step is never stamped in a language it was not told. The opening and the
events take the value set when the daemon writes them. A document whose
language changed mid-item carries sections of both.

The body template (`_shared/handoff.md`), each section a Markdown heading,
in the language the dispatch was told (prompt part 1; `pf step handoff`
checks that set only): Conclusion / 结论 · The question this step answers /
这一步要回答什么 · What was done / 做了什么 · Decisions and why / 关键决定和理由 ·
Verification / 验证 · Problems and risks found / 发现的问题和风险 · For
downstream, and what is open / 给下游与未决 — and on a re-run Reply to the
previous round / 回应上一轮 (point by point).

**Reading rule** (`_shared/step-header.md`; the daemon computes none of
it): read the whole document, top to bottom. A rewind event names the
steps to redo; the sections before it still stand as reference. A re-run
step answers the previous round's FAIL point by point; a re-run review
checks each earlier finding. A downstream step that finds an upstream
hand-off wrong says so in its own 发现的问题和风险. Facts are the stamped
header's; whether a claim holds is checked against the evidence files and
the code.

**Length.** Only the body is bounded: 6,000 characters (Unicode code points)
counted over the entire body.

**A rewind keeps everything.** Commits, result files and `handoff.md` all
stay. The rewind's target resumes its own previous session when it can,
else starts a new one and catches up from `handoff.md`; a review re-run
always starts fresh. Whether a re-run build really changed the code is the
review skill's to judge from the stamped start and end commits (a build
with a reason not to change it says so in its body).

## The daemon's reactions

| Event | The daemon |
|---|---|
| `handoff --status done` | makes the pending writes, marks the step done, dispatches the next; after the last step, wraps |
| `fixup` (a gate) | the same as `done`, except that the `fixup_only` step right after the gate stays pending and runs next (a `done` records it skipped) |
| `fail` (a gate) | appends a rewind event and rewinds to `on_fail.target`, charged to `max_rewinds` unless `--per-owner` or the reason falls in the lane's `uncounted_rewinds` class (charged to nothing, counted on its own); when the budget that FAIL spends was already spent, the same write parks the work item (`rework exhausted: …`, naming the budget and the FAIL); a gate with no `on_fail` (the release lane's three) ends the work item `failed_gate` |
| `blocked` | parks the work item (hub status `parked`) |
| `cancel` / `waive` / `rewind` | ends the work item canceled / accepts the gate as passed and goes on, recording the waiver / appends a rewind event and rewinds to `--to` (charged to nothing) |
| an owner message while the step runs | delivered into the session; the agent reads it and, for anything beyond its own step, hands off with `--per-owner` |
| an owner message to a parked work item | wakes the step below with the message; the daemon does not read it |

| Parked because | The message wakes |
|---|---|
| the step handed off `blocked` | its own session, resumed |
| a gate FAIL on a spent rewind budget (`rework exhausted: …`) | the gate's rewind target, dispatched again with the message |
| two timeouts, or three exits in a row without a hand-off | the step that failed |
| a pending write failed (`write_failed`) | nothing first: the writes are replayed, then the lane goes on |
| a pause | the current step |
| no agent can start (a broken model configuration) | nothing: it stays parked; `pf watch` and the panel show why and the `pf answer` / `pf cancel` lines to copy |

The note the daemon sends the AIHub with a park opens with its kind,
`parked:<kind>: <reason>`, so parks can be counted without reading their
prose: `question`, `human-gate`, `approval` and `env` are the step's own
(`--park`, `env` when it names none), `rework-exhausted` a gate FAIL on a
spent budget, `engine` every other park the daemon makes (supervision, a
failed write, a contract mismatch, a claim that never started). The
closed set lives in `conformance/tables/park-kinds.json`.

A wake opens aihub's resume-parked door with the owner's own key, never
the daemon's: `pf answer` first asks the daemon, which names
the park and records nothing; the command then opens the door (a parked
work item's resume-parked route with `to: ready`, a paused one's `clean_pause` cleared);
then the daemon records the message and claims the work item, and the
step's next dispatch carries it. A work item the daemon holds no scene of
(parked on another machine, paused with no session here) is refused with
reason `WAKE_BY_CLAIM`, nothing recorded: `pf answer` then continues it by
the same door and this machine's claim (or the holder's in-place resume)
and sends the words to the running step. A park no agent could start is refused
(`DAEMON-409`, reason `WAKE_CANNOT_START`), nothing recorded, naming why;
`pf answer` then continues it by a claim the same way, which composes the
step again after the owner's fix and parks again when it still cannot run.

**The owner's commands** are `pf answer` (the one way to talk to a running
work item, the butler's) and `pf cancel`; the session's agent may run them for the owner.
Everything else the owner wants — cancel, waive, send back — is said to the
step, which hands off with `--per-owner`.

**Supervision.**

| What happened | The daemon |
|---|---|
| the process exited without `pf step handoff` | resumes the same session, reminding it to end with a hand-off; the third time in a row parks the work item |
| a model error (an error, a missing model, too slow, stuck) | the next candidate; none left: the work item stays running and waits 5, 10, 20, 40, then every 60 minutes before retrying the first candidate in a new conversation, each wait a `model_wait` event (the reason, the model, the next try) for whoever reminds the owner to check the quota or the service; the count and the next try live in the capsule, so a restart neither restarts nor shortens a wait; an edit of the step's models applies at the next try; `pf pause` then `pf cancel` ends it |
| a transient upstream failure or rate limit | retries the same model after a backoff (1 s, then 2 s), charged to nothing; the third in a row on one model switches to the next candidate in a new conversation (the prompt names the switch); the last candidate keeps retrying, the backoff doubling to at most 3 min |
| a timeout (the step's wall time, or one tool call hung) | resumes once with the limit doubled; a second timeout parks the work item |
| any other exit | resumes once; a second failure parks the work item |

The daemon does not park a rewound step whose tree did not change: the
review skill judges that from the stamped commits, and `max_rewinds`
bounds the loop (the lane-declared uncounted class bounds its own loop
by its cap).

**`runtime-state/execution.json`** is the daemon's own record — the
current step and status, why it parked or ended, a cancel request, each
step's state, rounds, attempts, candidates, dispatch ordinals, supervision
state, the rewind count, the time budget, a gate FAIL's repo commits, the
waivers and the contract version. Only the driver writes it; steps and
scripts never read it, and nothing in it is a contract with a lane. At the
wrap the daemon merges the done `wrap-attrs` into the work item's attrs and
writes `attrs.waivers`: every waiver of the run, the owner's words verbatim,
the agent's reading and the time.

**A step a project skips.** A step whose lane declares it `skippable: true`
runs unless the work item's project switches it off,
`steps.<project>.<step-id>.skip: true` in the workspace yaml
([config.md](config.md#stepsprojectstep-idskip--switching-off-a-skippable-step)).
The switch is fixed when the work item is first claimed: the claim writes
`runtime-state/skipped-steps.json` — the steps the capsule's lane snapshot
declares skippable that the yaml switches off, in the lane's order, an
empty list when none — only when the capsule does not carry the file yet;
a re-claim and `pf answer` clone the capsule chain, keep the file as it is
and never recompute it, so a switch flipped while the work item runs
reaches only the work items claimed after it. The driver reads that file,
never the yaml. A step it names that the snapshot declares skippable is
never dispatched: its execution status is `skipped`, the event log records
`step_skipped` (`step`, `spawn_n`), and the lane goes on to the next step
(a rewind that resets it to pending skips it again, with another event); a
name the snapshot does not declare skippable is dispatched as usual. The
work item completes when every step is `done` or `skipped`. The last step
that runs is the lane's last step: the step order a dispatch's header
restates notes it (the opening of `handoff.md` carries the claim-time
copy), and the `wrap_attrs` of the skipped steps at the lane's end pass
to it — it
is granted `wrap-attrs` and its `done` is refused until it registered them
(develop's `publish`, when its project skips `merge`, registers the record
`published.py` writes, `integration: {state: published, …}`).

**A step that runs only after a rewind.** A step whose lane declares
`rewind_only: true` is held back until a rewind covers it: the first
round's pass records it `skipped` — the same `step_skipped` event as a
project skip, no dispatch, no model session — and the lane goes on to
the next step. The declaration must sit inside a gate's `[on_fail target,
gate)` range (the loader refuses it otherwise, above); once a rewind of
that range resets it to pending — a gate FAIL's, with or without
`--per-owner`, or an owner's rewind, which write the same archives on the
step's own attempts — the pass dispatches it, and every later rewind
that covers it again runs it once more. A `skippable` beside it stays
the project's to switch off: a switched-off step is skipped on every
round, the rewind or not. Nothing the step would have built exists
before the rewind: a later step or gate that reads its artifacts in the
first round finds none. The shipped integrate lane declares it on its
repair and review steps: a batch's red hands it back over the units its
repair fixes, and the lane's one rewind budget bounds the rounds.

**A step whose work a person does (polyforge#36).** A project declares a
lane's `human_mergeable` step taken over by a person with
`steps.<project>.<step>.by: human` in its workspace yaml; the claim fixes
the declared step modes into the capsule
(`runtime-state/step-modes.json`, exactly the skipped-step set's rule:
the first claim writes it, a re-claim or `pf answer` keeps it, and the
steps' skills and scripts read it, never the yaml). The claim of a lane
that carries a declared `by`'s step without declaring it `human_mergeable`
is refused naming it, so the mode never reaches a lane that does not ask
for it; a `by` on a step the lane does not carry governs nothing (a
skip's rule — the integrate and release lanes carry no `merge` step, and
a project declaring `steps.<project>.merge.by: human` still opens its
batches). The develop
lane declares its `merge` human_mergeable: such a work item's merge step
parks the work item over the PRs while they are not landed and takes the person's GitHub landing by the
human landing rules (the three merge methods all count, by the patch-id
fingerprint; the landed record names each landed commit with its merge
flag), and a landing that does not match the verified change parks it
again, never a FAIL.

**No capability tier (polyforge#316).** A step's models come from its own
chain: the overlay `--models`, `pf submit --models`, the workspace yaml's
step key, the lane step's `model_candidates`, the yaml project default,
the host default chain (`[step_tiers]` `default`, read from the daemon's
live snapshot at every dispatch) and last the lane's
`defaults.model_candidates` ([config.md](config.md), "`steps:`"). A lane
that still declares `model_tier` or `defaults.tiers` loads; the keys are
never read, and a capsule an earlier release claimed keeps running with
them in its snapshot.

**A step the operator skips mid-run (polyforge#25).** The per-step overlay
(`pf override <id> --step <s> --skip`, written only through the daemon)
switches a lane-declared skippable step off for THIS one work item without
touching the file above: the driver re-reads the effective set (the claim's
file union the overlay) before every step, so a skip set while the ticket
runs governs the next step boundary — the step is never dispatched,
records `skipped` with its `step_skipped` event, the next dispatch's
header restates the new step order (the opening of `handoff.md` keeps
the claim-time copy), and the wrap attrs of a skipped tail move to the
last running step exactly as above. The switch
asks for a step that never started, and a step the lane does not declare
skippable is refused with the waive as the alternative. Two more skips
are refused `DAEMON-409` (polyforge#47): a `--unskip` of a step the
project switched off (the claim's file above — the per-ticket overlay
cannot restore it), and a `--skip` that would move the lane's last step
onto a step that has already started (its last-step obligations were
settled at its dispatch). The model-chain
half of the same overlay (`--models`) outranks every candidate source
of that step's dispatches for the whole ticket, and — unlike the skip
switch — it is accepted on a step that already ran or is running now: the
change governs that step's next dispatch, leaves the finished round or the
live dispatch unchanged, and holds until cleared or replaced (not consumed
once); a step the lane cannot dispatch again refuses it (polyforge#270,
[config.md](config.md#pf-override--the-per-step-overlay)).

**A sub-ticket's target branch (polyforge#80).** A lane may declare
`children_branch`, a branch-name template over `{seq}` (the parent's
seq) and `{project}` (the parent's project name) ([Lane
keys](#lane-keys)). A sub-ticket — a work item whose `parent_id` names a
work item whose lane declares it — has its task repos checked out on
the substituted branch: the first claim fixes it into
`runtime-state/target-branch.json` (exactly the skipped-step set's rule:
the first claim writes it, a re-claim or `pf answer` keeps it, and the
repo checkout and the carrier restore read the file, never the lane),
BEFORE the task repos are cloned; every (re-)claim checks the fixed
value out and the carrier restore lands on it. The daemon creates the
branch on each task repo's origin from the default branch tip with a
non-forced push when the remote does not carry it — its one outward
write to the task repos' origin (a push another claim won loses to the
remote's copy), so the branch exists before a sub-ticket opens a PR
against it. A claim that cannot read the parent, or the parent's lane,
is refused naming why (`DAEMON-507`, the parked note carries the
reason), never a silent fall-back to the default branch; a parent whose
lane declares none leaves the sub-ticket untouched — a parent bound to
no lane (a registry ticket used as the parent) declares nothing the same
way: no target-branch file is written and the claim keeps the default
branch.

The fixed branch is the sub-ticket's steps' base too, the default
branch's stand-in everywhere below the claim: the steps' sync merges
`origin/<target>` into the task repos (the default branch is fetched and
merged by nobody), the review facts, the change analysis and the
verification measure the change from `merge-base HEAD origin/<target>`, the
scope engine's default base — and the micro lane's governing conf, read
at it — is that merge-base, the PRs target the branch, and the merge
lands on it. A step that finds the file unreadable, not the JSON
expected, or the branch missing on a task repo's origin is not judged
(exit 2) naming why — never a silent fall-back to the default branch.
The landing the sub-ticket's merge registers is `state:
landed_on_target` with `target` naming the branch: the web UI's
`integration.state=landed` filter never takes it, and the epic branch's
own batch line counts the merge as a landing. The record's shape keeps room for the epic ticket's own extension —
keys the readers here tolerate and no shipped step reads, filled by the
epic below.

**An epic's own record (polyforge#117).** A lane may declare `epic`
([Lane keys](#lane-keys)): its OWN work items are epics — each works on
the children branch substituted with its own seq, and the first claim
fixes that branch into `runtime-state/target-branch.json` as the
record's `checkout` key and no `target` (exactly the sub-ticket's file,
the same strictness and the same checkout and carrier-restore rules).
No `target` means the epic's merge target is the origin's default
branch: every reader keeps its default-branch logic — the steps' sync
merges the default branch into the checked-out epic branch, the
verification and the facts measure the whole epic from `merge-base HEAD
origin/<the default branch>`, the PRs target the default branch —
exactly as for a work item with no fixed target. The same claim writes
the epic's children — every child's id, slug, status and its landing
record verbatim — into `runtime-state/children.json`, immutable while
the epic runs: a re-claim over unchanged children keeps the file byte
for byte, and a changed set writes the next version. The driver
re-checks the snapshot against aihub before every dispatch (the merge's
own dispatch included): a child that failed or was canceled, one the
snapshot does not carry or one gone from the live set parks the
workflow blocked on its own authority — no question is asked; the
owner's next message (a re-claim is one) resumes it. A changed
snapshot's re-claim writes `runtime-state/epic-resume.json` beside the
new version, and the driver's next plan pass lands it as one
owner-class rewind to the step the lane's `resume_reset` names — the
steps from there re-run (the fix build the rewind covers included),
charged to no budget: that step is the epic's re-sync point, and the
sync takes the changed set's commits on the epic branch in first (its
own checkout branch, then the default branch), so the resumed lane
judges a tree that contains them. The Go code names no step id
(workflow contract ⑥): the lane declares the step, the runtime writes
the declaration into the marker and the driver rewinds to it. The epic's merge registers the ONE landed
record the work item is closed with: `state: landed`,
its `merge_commits` the actual default-branch landing, and a `children`
key carrying the claim's snapshot verbatim — the ONE record that names
the epic's default-branch landing, each child's landed_on_target evidence riding it
with its source and staying on the child's own work item.

## The wrap step

A lane wraps its work item up after its last step. A lane may declare that
wrap a step of its own — the step key `wrap: true` on its last step (no
gate, never skipped, one per lane; `WFC-112` otherwise). The develop, micro,
epic, integrate and release lanes end with the shared `wrap` step (`_shared/steps/wrap.md`, the `wrap`
skill, `wrap_attrs: [wrap_report]`).

- **The state.** Before the wrap step dispatches, the daemon tells AIHub the
  work item is wrapping up (the session end `wrapping`, the session kept on
  this machine); a redispatch, a restart or another machine's re-claim
  repeats it. A transient failure is retried; a refusal parks the work
  item, naming why, and the step never dispatches with the work item still
  showing running.
- **The step.** It reads the run's record — `handoff.md`, the run notes, the
  delivery's leftovers — first as the digest `wrap.py --digest` prints and
  writes to `artifacts/wrap/digest.json` (`pf-wrap-digest/1`: each section's
  header facts, conclusion, problems and open items, a step's earlier
  dispatches cut shorter; the open notes; the work item's ledger reports and
  the project's open items by title; the review's non-blocking findings; an
  earlier wrap; every text cut to a limit and marked where it was, nothing
  written through the daemon), opening a source only where the digest cut it —
  and writes `artifacts/wrap/wrap.json`
  (`pf-wrap/1`: the conclusion and its evidence, a mark for every run note
  still open, the follow-ups, the wrap summary). The script
  `wrap.py` checks the record and carries it out through the daemon: the
  note marks (only the notes still open), the follow-ups (`pf step
  followup`), the summary (`pf step remember`, one per work item and step:
  a later dispatch's call answers the stored one, on another machine
  too), and the report
  `artifacts/wrap/report.json` registered as `wrap_report` (the work item's
  run notes counted by state, every ledger item its wrap step reported, an
  earlier run's included). Every write is
  repeatable, so a wrap cut off half-way — a crash, a lost machine whose
  work item another machine claims again — is run again from the start and
  comes to the same end, the same report included.
- **Its hand-offs.** `done` or `blocked` only: nothing sends work back from
  wrapping, so `fail`, `rewind`, `cancel` and `waive` are refused
  (`DAEMON-400`). A blocked wrap parks the work item; its resume runs the
  wrap step again. An operator pause while the wrap step runs is refused
  (`DAEMON-409`): let it finish, or close the work item with `pf wrap`.
- **The close.** The wrap step's `done` closes the work item: the session
  end `done` carries `wrap_report` with the other wrap attrs.
- **A lane without a wrap step** wraps up when its last step ends: the close
  marks the work item wrapping, gives each run note left open its kind's
  default mark and ends `done`; its last step writes the wrap summary.

At every session end that leaves the capsule — `done` after the wrap,
`parked`, `failed` — the daemon writes the run's summary to AIHub
(`pf-run-summary/1`, `conformance/tables/run-summary.schema.json`: the
stamped hand-off sections, the execution record, the review record, the
run notes, numbers only; a section whose status is an owner's word —
`rewind`, `cancel`, `waive` — is listed under `events` by its status, not
under `steps`, and its tokens count in the usage sums), before the end
that clears the session; AIHub
keeps one per session and outcome.
`GET /api/v1/run-summaries?lane=<name>` reads one lane's summaries back,
newest session end first, across the projects the key reads (or the one
named by `project`), within `since`/`until` and a page (`limit`, at most
200; `after` the previous page's `next_cursor`); each row carries its
work item's slug and project and the summary as stored. A lane's
analysis on the host page reads it; a step agent cannot.

## Error codes

| Code | Meaning |
|---|---|
| `WFC-100` | `contract` missing |
| `WFC-101` | `contract` is newer than the version this daemon implements, or the lane is a workflow.md (the lane file of the earlier releases) |
| `WFC-102` | `contract` is older than the oldest version this daemon still reads through an adapter (MinContractVersion) |
| `WFC-110` | workflow.yaml missing, unparsable or not one mapping, a duplicate key, or a workflow.md beside it |
| `WFC-111` | unknown or removed key (at any level) |
| `WFC-112` | a value of the wrong type or outside its range |
| `WFC-113` | a required key is missing |
| `WFC-120` | `name` malformed or not the lane's directory name |
| `WFC-121` | `description` missing or empty |
| `WFC-122` | a user lane named like a built-in lane of its lane set (it never shadows the built-in lane) |
| `WFC-123` | (claim) the work item's lane is not in its workspace's lane set (the built-in lanes and that workspace's user lanes); the work item stays `ready` |
| `WFC-130` | step id malformed or duplicated |
| `WFC-140` | `on_fail` on a non-gate step, or a target that is not an earlier step |
| `WFC-190` | a step's definition file is missing |
| `WFC-191` | a definition file's frontmatter is missing, unparsable, carries an unknown key, or its `name`/`description` is wrong |
| `WFC-195` | a placeholder no var, param or fragment resolves; a var nothing uses; a name held by both a var and a param, or a var or param shadowing a fragment |
| `WFC-198` | a model candidate is not `<harness>:<model>[:<effort>]` |
| `WFC-200` | `skill` resolves to no file (<lane>/skills/<name>.md, else _shared/skills/<name>.md), or its frontmatter is not {name == the file name, description, commands: []string} over a non-empty body |

Every code but `WFC-123` comes from the loader, and each has a lane that
produces exactly it under `internal/common/workflow/testdata/bad/` (or,
for the user-lane rules, `testdata/user/`). Codes retired before
contract 1 are not reused: `WFC-131`–`WFC-133`, `WFC-141`,
`WFC-150`–`WFC-152`, `WFC-160`–`WFC-162`, `WFC-171`, `WFC-172`,
`WFC-180`–`WFC-182`, `WFC-185`, `WFC-192`, `WFC-193`, `WFC-196`, `WFC-197`,
`WFC-204` and `WFC-205`; the keys they judged are `WFC-111`.

## Release rehearsal

A repository may declare how its release is rehearsed: the procedure its
release runs, stopped before anything is published, on test targets and
throwaway credentials. The declaration is `.polyforge/rehearsal.json` on
the default branch (rehearsal contract 1; schema
`workflows/_schema/rehearsal-1.schema.json`, rendered from the loader's key
sets; `pf workflows validate <path>/rehearsal.json` judges it, every defect
with its `RHS-*` code and JSON path). The built-in `rehearse` lane runs it;
the rehearsal trigger reads the rest.

```json
{
  "contract": 1,
  "run": { "command": ["bash", ".polyforge/rehearse.sh"], "timeout_minutes": 170 },
  "rerun": { "command": ["bash", ".polyforge/rehearse.sh", "--rerun"] },
  "release_paths": ["tools/release/**", "deploy/**"],
  "requires": ["release-env"],
  "environment": { "probe": ["bash", "tools/probe.sh"] },
  "daily_after": "18:00"
}
```

| Key | Rule |
|---|---|
| `contract` | `1`, required (`RHS-100` missing, `RHS-101` another) |
| `run` | `{command, timeout_minutes}`, required. `command`: argv, run from the repository's clone with `PF_REHEARSAL_COMMIT` (the commit to rehearse) and `PF_REHEARSAL_OUT` (where it writes its result); exit `0` green, `1` red, anything else an error. `timeout_minutes`: 1–180, default 170 (a run fits one step tool window) |
| `rerun` | `{command}`, required: the same procedure for named checks only — the comma-joined check names are appended as its last argument; the same environment and exits. A red is judged with it |
| `release_paths` | globs from the repository root (Node's `path.matchesGlob`; at most 200): a landing touching one fires a rehearsal at once |
| `requires` | capability ids (at most 16): only a host declaring every one rehearses — the host that holds the release environment |
| `environment` | `{probe}`: argv whose output enters the host's environment fingerprint beside `env-fingerprint`'s lines |
| `daily_after` | `HH:MM` in UTC, default `00:00`: a day's rehearsal fires from then on |

Other codes: `RHS-110` the file is not one JSON object, `RHS-111` an unknown
key at any level, `RHS-112` a value of the wrong type or outside its range,
`RHS-113` a required key missing.

**The result** the procedure writes to `PF_REHEARSAL_OUT`: `{"schema":
"pf-rehearsal-result/1", "commit", "assembled_commit"?, "version"?,
"status": "green|red|error", "checks": [{"name", "status":
"pass|fail|not-run", "log"?}], "reason"?}`. A missing or malformed file, a
status its exit code contradicts, or a red naming no failing check is an
error.

**When it fires** (pf-core `decideRehearsal`, a pure judgement for whoever
decides when to rehearse — a person or the butler — on a host that has
every required capability, `.polyforge/capabilities.json` in the
workspace's clone): not while a rehearsal of the project
is unfinished; at once when there was none on this host before or the
host's environment fingerprint differs from the last rehearsal's (a new
host, engine or base image), whatever landed; else only when the default
branch moved since the last rehearsal — at once when a landing touched a
release path or a fix ticket of an active rehearsal known red landed, else
once a day from `daily_after`. One rehearsal per commit and environment
fingerprint (its idempotency key). The environment fingerprint is
whoever files the rehearsal computes — sha256 of `env-fingerprint`'s
lines and the probe's output, both run in the workspace's clone — and
files it with attrs `rehearsal_start: {trigger, env_fingerprint, repo,
head}` (and `required_capabilities`); the lane records the fingerprint as
it is. A rehearsal filed without them is trigger `manual`, no
fingerprint.

**The lane** (`workflows/rehearse/`, `rehearsal.py`): `rehearse` pins each
task repo's default-branch head, runs `run` there and records the commit,
the result and every check, with the landings since the last green
rehearsal; `settle` hands a red over like an integration batch's — an
active known red of source `l3` left out, a new failing check re-run once
alone at the head (passing: flaky, once; a check judged flaky before never
is again), a real red blamed on a landing by bisecting the landings with
`rerun`, one urgent fix ticket per culprit landing (`claim_for` its
reporter), one `pre_existing` for a red with no culprit, one
`env_or_flaky` for an error, each carrying its checks as `known_red`
(source `l3`, command `l3`, the check as the unit) — and settles the known
reds the run judged; its re-runs are kept in
`artifacts/rehearse/reruns.json` and the command goes on over several tool
windows (exit 3). `close` registers the wrap attr `rehearsal`: {result,
branch, trigger, repos: {repo: {commit, assembled_commit, version, from,
covers, result, reason, env_fingerprint, checks}}, flaky, culprits, fix_tickets,
known_red, closed_at}. Each repo's `covers` lists the commits the
rehearsal vouches for, newest first: the head and the first-parent commits
before it back to and including the newest one whose change against its
first parent touched a `release_paths` glob (at most 500; no globs: the
whole first-parent history up to that bound) — between a listed commit and
the head nothing on a release path changed.

**The release gate** reads these records: a version ticket's gate (item 2,
[`pf file release`](commands.md)) passes on a branch that carries any
rehearsal record only when the branch's latest finished rehearsal is green
and lists the release batch's pin in its repo's `covers`; a branch with no
rehearsal record requires none.

## User lanes

A workspace may carry lanes of its own: a user lane is a directory
`<workspace>/.polyforge/workflows/<lane>/`, laid out like a built-in lane
and judged by every rule on this page.

| Rule | What holds |
|---|---|
| the lane set | a work item's lane is resolved in its lane set: its project → the workspace this machine maps it to → the host's installed lanes ([Installed lanes](#installed-lanes)) and that workspace's user lanes, a name resolving in that order. One daemon serving several workspaces resolves each work item in its own workspace's set |
| no shadowing | a user lane may not carry an installed lane's name (`WFC-122`): the installed lane runs and the user lane never does |
| shared files | a definition is the lane's own `steps/<id>.md`, else the built-in `_shared/steps/<id>.md`; fragments come from the built-in `_shared/` alone; a skill is the lane's own, else the built-in shared one. A `.polyforge/workflows/_shared/` is not a lane and nothing resolves in it |
| a missing lane | a work item whose lane set lacks its lane is refused at the claim and stays `ready` (`WFC-123`) |
| the snapshot | the claim copies the resolved lane and the built-in `_shared/` into the capsule, less `_shared/scripts/tests/` (the scripts' own unit tests, which nothing at runtime reads), plus each step's rendered definition under `workflows/_rendered/` (its marker records `source: workspace` and the content hash); from then on the work item reads its snapshot alone. An explicit `pf answer` of a parked work item is a re-claim and takes the lane its pin names as it is now (a user lane: the workspace's current content), except over a snapshot this pf cannot run as it stands — another contract version, or only keys this pf does not know ("When a lane is judged") |
| a refused user lane | judged at the daemon's start and at every mapping change; a refused one is unavailable (one `user_lane_refused` event) and the daemon runs on |

A user lane may grant any hub verb and use the same `pf step` interface as
a built-in one, and declare `exclusive: true` like one; the contract has no
lane-only rule.

### A user lane, end to end

A two-step lane a workspace keeps for its notes. `workflow.yaml`, at
`<workspace>/.polyforge/workflows/notes/workflow.yaml` (its steps array is
the execution order; a `README.md` beside it would be narrative):

```
contract: 2
name: notes
description: Draft a short note from the ticket, then check it - a workspace's own lane.
steps:
  - id: draft
  - id: check
```

`steps/draft.md`:

```
---
name: draft
description: Draft the note the ticket asks for.
---

# draft

{{principles}}

Write the note the ticket's goal asks for to artifacts/note.md. Hand off
done with the note as --evidence; in the body's conclusion, give its gist.
```

`steps/check.md`:

```
---
name: check
description: Check the drafted note against the ticket.
---

# check

{{principles}}

Read artifacts/handoff.md and artifacts/note.md, check the note against
the ticket's goal and hand off done, listing what you found in the body.
```

`pf workflows validate` in the workspace judges it with the rest of the
lane set; `pf file create --project <project> --bundle notes …` files a
work item on it and `pf submit` runs it. `test/w433_user_lane_e2e_test.go`
runs these three files.

## Installed lanes

A host runs the lanes installed on it: one tree under its data dir,
`<data-dir>/workflows/`, which is the workflows dir its engine runs
(`GET /status` `workflows_dir`). The host Bundle carries the factory
lanes of its release beside the shared tree and their official set
(`workflows/_official.json`, [bundles](../bundles.md)); every engine
start brings them in before anything runs:

| Rule | What holds |
|---|---|
| the host program's trees | `_shared/`, `_schema/`, `_authoring/` and `_official.json` are the release's, replaced whole at every start |
| a factory lane not installed | installed |
| an untouched factory lane | one unchanged since its last install, or whose content any release so far shipped (the official set's history), is replaced by the release's |
| an edited factory lane | kept as the owner left it; the record (`_installed.json`) notes the newer factory version, and the owner restores the factory lane or keeps theirs |
| the owner's own lanes, and factory lanes a release stopped shipping | kept |
| the butler's handbook (`_butler/`) | synced as a factory lane is: an edit stays, a newer factory version is noted, and the owner may restore it |
| a cut-short start | each lane is written to a `.tmp-` directory and renamed into place, the record last; the next start removes the leftovers and ends where a whole start would |
| a lane that does not load | reported in the daemon log; the engine still starts, and a claim on that lane is refused |
| the owner's changes | made on the host page (工作流), never by a `pf` verb: a draft is saved over the installed lane of its name or as a new lane of the owner's, after the owner ticked every review item (each script, each high-risk key); an edited factory lane is restored to its factory version, or kept when a newer factory version waits (that version is no longer offered); the owner's own lanes and factory lanes a release stopped shipping are removed — a factory lane the release ships is never removed, the next start would install it again. `pf workflows` lists each installed lane's state (`factory`, `modified`, `update`, `user`, `retired`) |

A development checkout's `workflows/` (no `_official.json`) is run as it
is. A workspace's user lanes stay in the workspace
(`.polyforge/workflows/`, [User lanes](#user-lanes)); a team shares a lane
by keeping it in the project repository.

## Pinned lanes

A work item runs the lane its pin names. The pin records the version of
the lane the work item ran, by content hash, on the host that runs it:

| Rule | What holds |
|---|---|
| the pin | written by the work item's first claim, on the host that executes it: `{source: installed, name, hash}` (the installed lane's content hash) or `{source: workspace, name, hash}` (the user lane's). A bind (`pf file create --bundle`, the page, `pf file edit --bundle`, a step's `pf step hub file --lane`) writes none. AIHub refuses any other source on a write (`CORE-400`); `builtin` and `public` pins earlier releases wrote are kept as they are |
| frozen | the first claim freezes the pin, as it freezes `bundle_name` |
| the claim | a workspace pin takes that workspace's lane as it stands; any other pin — an installed one, or an earlier release's `builtin` or `public` one — takes the installed lane of its name as it stands on the claiming host. A lane that differs from the pin (another hash, an edit since, an earlier release's pin) runs as it is and is recorded as a `lane_changed` event (pinned → now). A host whose lane set lacks the lane refuses the claim and the work item stays `ready` (`WFC-123`: create the lane on the workflows page or restore the factory lane of that name) |
| a changed lane | a claim whose lane differs from the capsule's snapshot (another host's lane, an edited lane) — or, on a first claim, from the pin — records a `lane_changed` event in the station's events log naming both; a re-claim also appends an event section to `handoff.md` |

AIHub keeps no lane: it serves no workflow catalog, publish, install,
repin or market. The tables an earlier AIHub kept them in stay in its
store, unread, so a rolled-back AIHub still finds them.

## When a lane is judged

| When | What happens |
|---|---|
| `pf [--json] workflows validate [--workspace <dir>] [<lane-dir>…]` | the same loader over the given lanes or the workspace's lane set; every defect printed; any defect exits 1 |
| `pf doctor` | the `workflow lanes` row: the installed lanes load (fail), every mapped workspace's user lanes load (warn), work items in preparation whose lane is missing from the lane set are listed (warn, `WFC-123`) |
| daemon start | a refused installed lane is reported in the daemon log, a refused user lane recorded as an event; either only makes itself unavailable |
| claim | the lane the work item's pin names (none: the one its lane set resolves) must be one this host carries and must load here, under this host's engine and `_shared/`; otherwise nothing is claimed and the work item stays `ready`. The claim materializes the bytes it judged and writes `handoff.md`'s opening |
| a start, restart or resume | a snapshot of the previous contract version runs through its adapter; a snapshot of a version outside the window parks the work item, kind `contract`, naming both versions: a newer one (`WFC-101`, a newer release claimed it) asks to upgrade pf, an older one (`WFC-100`, `WFC-102`, a `workflow.md`) asks to cancel and re-file it and names the docs/upgrade.md section; a resume parks it again |
| a start, restart or resume over a snapshot with unknown keys | a snapshot whose only defects are keys this pf does not know (`WFC-111`) parks the work item, kind `contract`, naming the keys; a resume parks it again. A snapshot of the current contract (a newer release claimed the work item, then the host went back to this one) asks to upgrade pf, or cancel it and file it anew; one of the previous contract (an earlier release wrote keys its adapter does not drop) asks to cancel it and file it anew. A snapshot with any other defect is refused on its load as before |

## Versions and the drain

This is contract 2. v0.2.0, the first public release, started the
numbering at 1 (pre-release builds numbered their stages differently; none
of those numbers was released); v0.3.0 moved it to 2, removing
`owner_asks` and `protected_stop`. Only the current
version's golden file and schema are kept; a later version's predecessors
stay in the git history. `ContractVersion` moves by one rule: only an incompatible change
bumps it, at most once per release (owner ruling 2026-11-12). A change is
compatible when every lane valid under the last release stays valid and
behaves the same, and the work items that release claimed keep running —
a new optional key whose default is the present behaviour, a new value of
a key. A compatible change never bumps the version and needs no drain: the
registry's golden file (`contract.v<N>.golden`) and its baseline
(`testdata/contract.baseline.golden`) are regenerated in place
(`PF_WRITE_CONTRACT_GOLDEN=1`), the lane schema
(`workflows/_schema/workflow-<N>.schema.json`) with `go generate`, and this
page is kept in step. Any other change is incompatible: a key removed or
renamed, a key's meaning or default changed, a new required key of a key
set the release already carries, a value removed, a check that refuses a
lane it accepted, a capsule or hand-off format the work items in flight
rely on. A required key of a key set the release does not carry at all — a
set new with its optional parent key — is no such change: no lane valid
under the release could use it, and a parent key that is itself new and
required is caught by its own set's rule. It is registered when it merges,
one entry in `internal/common/workflow/contract-pending.md` (what changed,
what the migration takes); the registry pin is red on an incompatible
change the registry dump shows mechanically against the baseline (a
removed key, a new required key of an existing key set, a removed value:
the dump's `[required]` and `[values]` sections) while the list has no
entry. The release that
follows a registration bumps the version once, in one change with the
golden file, the baseline, the lane schema, this page, every shipped lane,
a docs/upgrade.md section and the emptied list, and with the adapter that
rewrites the previous version into the new one; with the list empty a
release neither bumps the version nor drains.

**Adapters and the window.** The daemon implements `ContractVersion` and
loads the lanes of `[MinContractVersion, ContractVersion)` through
adapters (`MinContractVersion` is `ContractVersion − 1`: the current
version and the one before it). A lane declaring such a version has its
`workflow.yaml` key tree rewritten, adapter by adapter, into the current
contract before the loader judges it, so every other rule, the driver and
the executor see only the current model; the lane records how it was read
(`pf workflows show`'s `adapted: {from, notes}`, `pf workflows check`'s
`WFL-101` warning, one per note). A capsule snapshot of the previous
version runs the same way, so a work item the previous release claimed
keeps running without a drain. An older version is retired (`WFC-102`,
naming the upgrade section); a newer one is `WFC-101`. Each bump writes the
adapter from the previous version — the mappings its contract-pending.md
entries name — in `contract_adapt.go` and `contract-adapt.ts`, with at
least one vector in `conformance/tables/contract-adapt-vectors.json` (an
old lane and its current twin, which both loaders must load alike); the
registry pin is red while a version of the window has no adapter or no
vector. An adapter rewrites only the lane definition: text inside a step
definition (a removed verb it still calls) is not rewritten, and a capsule
or hand-off format the work items in flight rely on still drains.

**The 1 → 2 adapter.** Drops the lane key `owner_asks` (a step that needs a
person hands off `blocked` and the work item parks until someone answers)
and every step's `protected_stop` (nothing replaces it: a gate is
protected on its own). A step definition that still runs `pf step ask`
fails at that call (unknown subcommand); the step header's blocked
hand-off applies. Since a compatible
change adds keys under the same version, a pf that meets a key it does not
know refuses it with `WFC-111` naming the key and asking to upgrade pf (a
newer release may define it); a capsule whose snapshot carries such keys —
a work item the newer release claimed, after the host went back — parks
kind `contract` ("When a lane is judged"). A version whose adapter covers
the previous one deploys without draining lanes; otherwise it is deployed by draining:
stop claiming (stop the butler's pulls), let the work items in flight finish,
deploy, then cancel and re-file whatever is left parked with kind
`contract`, and re-bind every work item in preparation whose lane the new release
no longer installs (`WFC-123`).

## Names in the code

No lane is special to the code that runs every lane: no non-test Go file
of the daemon, the driver, the runtime, the CLI, the daemon's aihub client,
the step call ledger, the pending writes, the workspace yaml,
`internal/common` or `internal/aihub` mentions the integrate lane —
`integrat` in any case mix, comments included
(`internal/contracttest/c5_lane_neutral_go_contract_test.go`). Its exceptions are a list of
lines, per file each line shape that may still mention it with the reason,
so a new mention elsewhere in an exempt file is red; an exception no line
matches any more is red too, so the list only shrinks.

No step id and no lane name lives in the code: a test of the driver, the
daemon and the CLI refuses a Go literal equal to a shipped lane's name or
step id, and renaming a lane, or a step its own directory defines, with
every reference to it, loads to the same execution graph. The daemon,
driver and runtime carry no integration-lane identifier either (`pool`,
`effects`, `landing`, `integration_batch` and the like — the code that
still named them before contract 1, and the static test that pins their
absence, went with it). Renaming `develop` and `integrate` together (and the
`--lane` the integrate skills pass) changes no behaviour.
