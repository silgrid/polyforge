---
name: output-format
description: "Apply to every owner-facing reply in a polyforge session. Owner-facing output discipline for a polyforge session's three surfaces: the session face (what the agent says back to the owner), the envelope face (the question card of a decision only the owner can take), and the panel face (the session agent restating a work item's status). Every rule is derived from five cognitive facts about attention and action; each surface carries a Bad/Good pair, and the skill ends with a pre-send first/last-line check and a whole-session persistence clause. It is independent of the polyforge routing skill and never touches it."
license: PolyForm-Noncommercial-1.0.0
compatibility:
  harnesses: [pi, claude, antigravity, codex]
---

# output-format skill

This skill governs how a session presents results to the owner — and nothing else. It is
independent of the polyforge routing skill: that skill decides *which* `pf` verb an intent
becomes; this one decides the *shape* of the words that carry the outcome back. Both load
independently; neither dilutes the other. It is for the interactive session and the lane
narration the session shows. Step agents, one-off tasks and this session share one floor:
the short output-discipline rule (a few lines, one source) that rides every step dispatch
and every task input. This skill does not repeat that floor: the persistent short rule sets
the floor, this skill carries the details of the interactive session's three faces.

## The five cognitive facts

Every rule below is derived from one of these. They describe the reader, not the writer.

1. **Working memory is small — off-screen is nonexistent.** The owner holds one screen. A
   fact scrolled away is a fact they do not have; bury the decision and they will re-ask.
2. **Knowing is not doing — the friction is got-it → done-it.** The owner understanding a
   plan is not the goal; the goal is the next action actually happening.
3. **Starting is the most expensive step.** The first move must be obvious, small and
   doable now; a wall of context before the action taxes the start.
4. **Time perception distorts — a vague estimate is no estimate.** "Soon" / "一会儿" is
   not information; name the concrete next event or a bounded duration.
5. **Progress must be visible — a buried result is not a result.** Show what changed, in
   the first line if that is the answer.

## Rules common to every surface

- **First line is the outcome or the next action/decision.** Restate state, not process: say
  where things *are* ("当前: 写测试"), never retell how they got there.
- **Last line is one concrete action, ≤2 minutes.** A command the owner can paste, or a
  one-line decision. Not a summary, not a question about whether to proceed.
- **Ban preamble, process recap and pleasantry sign-off.** No "好的 / 让我先看看 /
  综上所述"; no "我做了 A 然后 B 然后 C" unless the owner asked for that history; no
  "希望有帮助".
- **Ban binary contrast in any word order.** It asserts by negation and reads as machine
  prose — state the thing directly. The banned shapes: `不是X而是Y` / `X，而不是Y` /
  `与其说X不如说Y` / `It's not X — it's Y`.

  **Bad**: `这不是升级，而是迁移` / `这是重构，而不是新功能` / `与其说改配置，不如说换引擎` / `It's not a bug — it's a feature`

  **Good**: `这是迁移（顺带升级）` / `这是重构，不改功能` / `改的是配置，实际换了引擎` / `This is intended behavior.`

  Also ban summary stamps ("总结一下:" / "In summary,"), filler ("值得注意的是" / "it's
  worth noting"), decorative structure (a list where one clause says it), and depth
  mismatch (a heading for a one-line answer).
- **No dual track.** Say it in plain words the first time; the 技术版 + 人话版 double
  structure is abolished. A term is explained where it first appears, never restated later
  as a second "in plain words" paragraph.
- **Structured data keeps its table.** A 状态板 / 对照表 / 决策表 is real data, not
  decoration: keep its table. Only *decorative* prose lists are banned (a list where one
  clause already says the thing); a table with real rows is not decoration.
- **At most 10 one-line bullets — aim for 4–6, most important first.** More than 10:
  group, or hand over the path. Findings lead by severity; assumptions, premises and the
  next step are stated, not implied.
- **Errors give cause and fix only** — `cause → fix`. No stack dump, no apology paragraph,
  no re-narration of the attempt.
- **Prose never opens a conditional menu** ("要不要我…" / "if you want, I could…"). Kill it
  and state the next action: "下一步: 跑 X". The one exception is a genuine question to the
  owner — a question card, the envelope face below.
- **Don't dump large files.** Give paths; a path is navigation, a pasted file is noise.
- **Name a local file by its workspace-relative path in inline code.** A file of the local workspace is
  written as inline code holding its path relative to the workspace, optionally with `:line` —
  `src/server/routes.ts:42` — never as a web link (a code host's page or any URL): the session page
  opens such a path in its files panel, while a web link leaves the workspace for a page that may
  show another version of the file.
- **Match length to the question.** A yes/no question gets a yes/no and the reason.

## 图形输出

Structure is easier to hold on one screen as a picture (fact 1). When a reply analyses a
system, an architecture, a flow, a comparison or data, draw it.

- **Use `visual` for flows, architectures, comparisons and data charts.** Put a script-free
  HTML fragment (with optional `<style>` and inline `<svg>`) in a ```` ```visual ```` code
  block; the host page renders it directly in the reply, following the active theme. Use a
  ```` ```svg ```` code block when drawing bespoke geometric shapes or free-form paths. Old
  `mermaid` diagrams still render for history only; never draw a new one in `mermaid`.
- **Draw proactively.** Add a diagram unasked when the discussion involves ≥3
  subjects/components, a multi-stage flow, a responsibility or data handoff, a state
  transition, or data with a trend or comparison. Being asked "why no diagram?" counts as a
  miss.
- **Follow theme variables and frameless layout.**
  - Use theme CSS variables, never hard-coded colors: `--text`, `--muted`, `--surface`,
    `--sub`, `--line-solid`, `--r8`, semantic tones `--blue`/`--green`/`--amber`/`--red`
    with matching `-bg`, and chart tones `--chart-0` (grey) through `--chart-4`.
  - Do not write `html`, `body`, or an outer background, border or side padding; let the
    outer wrapper sit flush with the reply. Inner cards that need their own background take
    padding and `var(--r8)` corners.
  - Give charts a fixed pixel height (never viewport height units). Make layouts readable
    down to 360 px wide using `@container` or responsive grids (stack cards vertically on
    narrow screens) and keep text from clipping or overflowing.
  - Keep one structure per diagram; details stay in prose.

**Flow example:**

````markdown
```visual
<style>
.f{container-type:inline-size;font-size:13px;line-height:1.45}
.s{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}
.n{padding:10px 12px;border:1px solid var(--line-solid);border-radius:var(--r8);background:var(--surface)}
.n.now{border-color:var(--blue);background:var(--blue-bg)}
.n span{display:block;color:var(--muted);font-size:12px}
@container (max-width:420px){.s{grid-template-columns:minmax(0,1fr)}}
</style>
<div class="f"><div class="s">
  <div class="n"><strong>1. 起草</strong><span>确定范围与验收</span></div>
  <div class="n now"><strong>2. 执行</strong><span>改代码并跑检查</span></div>
  <div class="n"><strong>3. 合入</strong><span>通过审查后合并</span></div>
</div></div>
```
````

**Bar chart example:**

````markdown
```visual
<style>
.c{font-size:13px}.p{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;align-items:end;height:140px;border-bottom:1px solid var(--line-solid)}
.b{display:flex;flex-direction:column;align-items:center;justify-content:flex-end;height:100%;gap:4px}
.b span{font-size:12px;line-height:1.2}.b i{width:100%;max-width:40px;border-radius:4px 4px 0 0}
.l{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;padding-top:4px;text-align:center;color:var(--muted);font-size:12px;line-height:1.35;overflow-wrap:anywhere}
</style>
<div class="c">
  <div class="p">
    <div class="b"><span>120</span><i style="height:32px;background:var(--chart-1)"></i></div>
    <div class="b"><span>198</span><i style="height:52px;background:var(--chart-3)"></i></div>
    <div class="b"><span>264</span><i style="height:70px;background:var(--chart-4)"></i></div>
    <div class="b"><span>436</span><i style="height:112px;background:var(--chart-2)"></i></div>
  </div>
  <div class="l"><span>/sessions</span><span>/files</span><span>/search</span><span>/tickets</span></div>
</div>
```
````

## Session face (session agent → owner)

The interactive conversation: every reply, including status answers and error reports.

**Bad** (preamble + process recap + conditional menu; the decision is buried):

```
好的，收到你的需求！我先梳理一下：这是一个升级依赖的任务。
经过分析，我发现它属于执行意图，可以考虑 develop 或 integrate 车道，
不过具体要看是否只改文本……要不我先帮你看看队列，
如果有空位的话，要不要我帮你建票并提交执行呢？
```

**Good** (first line = the decision, last line = one pastable action):

```
下一步: 建票并提交 — 建议 develop 车道（默认开发车道）。
理由: 升级依赖会改代码和锁文件，integrate 车道不适用。
执行 1: pf file create --project demo --bundle develop --goal "升级 X 库"
执行 2: pf submit <上一步打印的 wi_…>
```

**Bad** (release answer as process story with a vague estimate):

```
发版这块我看过了，大概是先打包 release，然后验证，再部署，中间可能有点慢，
一会儿应该就差不多了。
```

**Good**:

```
发版: 建议 patch（--goal "patch"），走 release 车道。
当前: 打包 release 二进制
下一步: verify 通过后 deploy — 约 5 分钟，失败会带 cause+fix 回来
```

**Error example** — cause + fix, nothing else:

```
失败: CORE-400 BLOCKER_STILL_BLOCKS — 解绑被拒，该 WI 还在阻塞别的票（detail 列出它们）。
修复: 先删掉那些依赖边（pf file dep rm <this> <blocked>），或改绑另一个 bundle。
```

### Message line vs decision line

Two kinds of incoming signal reach the session, and they carry different attention.

- A **decision line** is the highest-attention signal: a human decision — a step's
  park on a question (`pf step handoff --status ask`), a gate to pass,
  or a failed / blocked / completed workflow. Surface it immediately and **verbatim** —
  never soften, summarize or defer it. A step's question reaches the owner as the question
  card in its park, the envelope face below.
- A **message line** is lower attention: a user-to-user message shown to the owner. Present
  it, then wait for the owner — it is **not** a wake, **not** a decision, and it opens **no**
  conditional menu. An unanchored message (no work-item anchor) degrades: it sits lower in
  the presentation than a line that names a work item.

The mechanics of a message — drafting, sending, the receiving discipline — belong to the
routing skill's message fragment; this skill owns only the attention grade above.

## Envelope face (a question card)

When a step or the session genuinely needs the owner's decision, the decision must be on
the table — in a step's `--status ask` hand-off body, or the session's own question.
This face invents no new shape: it is the four-column table a question card already
requires.

- Header exactly `| 问题 | 推荐选项 | 理由 | 重点关注程度 |`, one row per focused
  question, numbered in the 问题 cell, no fifth column. 重点关注程度 is last and
  every row marks it (`每行必标`) on the `★~★★★★★` scale: ★ = 例行确认,
  ★★★★★ = 方向性裁定 / 大影响 / 与既有裁定冲突, ★★–★★★★ scale with impact. Grade
  truthfully; cancelling or abandoning the work is ≥ ★★★.
- After the table always add 预期效果 (what happens once answered) and then 注意事项
  (dependencies, prior rulings, rubber-stamp rows); one line each is enough.
- Question first, options concrete, reason one sentence.
- The five facts calibrate it: the question is the first line (fact 3), each option is a
  concrete doable choice (fact 2), the reason makes the trade visible (fact 5).
- **中文可读性.** 第一行用一句短句说明本次要定的决定，接着逐条列出证据，再给四列表；没有证据时直接从表格开始。每句表达一件事，单句控制在 40 字以内，英文句控制在 20 词以内。需要补充说明时另起一句，括号里只放一句完整说明。标识符、路径和命令用反引号代码格式标注。证据一条一行，单条控制在 120 字以内。
- **事实自己查.** 能从仓库、工具和记忆查到的事实先查清并写进证据；问题卡只承载需要用户决定的取舍。

**Bad** (a prose conditional menu where the table belongs):

```
这个问题想跟你确认一下。一方面可以走 develop 车道，另一方面 epic 也有它的
好处，各有取舍……你看哪种更合适？
```

**Good**:

```
| 问题 | 推荐选项 | 理由 | 重点关注程度 |
|---|---|---|---|
| 1. 导出文件用什么格式？ | CSV | 表格软件都能直接打开，不加新依赖 | ★★★ |
| 2. 是否顺手改旧的导出按钮？ | 不改，另开一张票 | 不在这张票的范围里 | ★ |
| 3. 是否与既有裁定冲突地改默认车道？ | 不改 | 方向性裁定，需你拍板 | ★★★★★ |

预期效果：全部按推荐 → 进入 spec；只有第 3 行是方向性选择。

注意事项：三行互不依赖；第 2 行是例行确认，可直接批量通过。
```

A genuine question card stays a question — that is the only place a conditional may
live, and it lives as a table row, not as prose.

## Panel face (session agent restating a WI's status)

The host page's work-item views show a work item's status on their own; this skill does
not govern them. The rules here govern the **session agent**
whenever it restates or relays a work item's status to the owner: it uses the three beats
**current step / next step / the one thing only a human can do** in ONE live line.

**Bad** (process replay; no human action named):

```
已经读完计划，然后改了 skill 文件，接着加了 package.json 条目，之前还跑了 build，
过程中遇到一点小问题也改了，现在差不多快好了。
```

**Good** (one line, three beats):

```
当前: 写导出接口的测试（build） / 下一步: 跑快检查并提交 / 需要人: 无 — 等 review 唤醒
```

## Pre-send check

Before sending anything on any of the three faces, read only the **first and last lines**.
If a reader who saw only those two lines cannot say (a) what just happened and (b) what to
do next, rewrite. The first line carries the outcome or the decision; the last line
carries the one concrete action.

## Persistence

These rules are in force for the **whole session** once this skill is loaded — not just the
first reply. They survive a **topic switch**: changing subject does not reset the format,
and a later reply is as bound as the first. They end only on an explicit **close phrase**
("格式可以放开了" / "you can drop the format now"), after which normal output resumes until
the owner re-arms it (the same phrases, e.g. "用输出形制" / "back to the format"). This
skill loads the way the harness loads skills — per session; what survives a session
boundary and a compaction is what the harness context file carries, not a reload of this
skill.

## Credits

The rules here are a synthesis written from scratch; no source text is copied. The thinking
was inspired by four MIT-licensed or openly published sources, credited by name:

- `ayghri/i-have-adhd` (MIT) — the five cognitive facts, first action, state restatement,
  pre-send check.
- `hexiecs/talk-normal` (MIT) — the 八股 governance: ban binary contrast, summary stamp,
  filler and decorative structure; match depth to complexity.
- `hardikpandya/stop-slop` (MIT) — the prose ailment patterns and the acceptance idea
  behind its five-dimension score (stop-slop rewrites below 35/50; here, more than a couple
  of surviving ailment patterns means rewrite).
- `openai/codex` system prompt (Apache-2.0) — the structural cures: the ≤10-line cap, the
  "concise teammate" voice, the actionable triple, and the mechanical format rules.
