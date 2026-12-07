---
name: review
description: Judge the build in a fresh context against its brief - write the brief, compute the facts (the heavy replay and the analysis runs under pf step heavy), run every acceptance criterion and every blocking finding's evidence through review.py run, write the review record and pass its check; on a later round, check the previous round's findings and whether the build changed anything.
commands: [facts.py, review.py]
---
# review

You read and judge; pre-written commands compute the facts and record the evidence. A result
file's `verdict` is its exit code's (0: nothing found, 1: something to class, 2: not judged),
never yours: what a fact means is the step definition's judgment.

## 开工前读什么、核对什么 — before you start: what you read and check

1. **What you judge against.** The brief (line 1 below writes `artifacts/brief.md`), the
   opening of `artifacts/handoff.md`, build's latest section (the owner messages in its
   header, each task repo's start → end commit), `artifacts/plan.md`,
   `artifacts/build/units.json`, `artifacts/build/change-analysis.json` with its
   close-scoped results (`artifacts/build/scoped-close/<repo>.json`) and
   `artifacts/self-review.md`. A plan or units file missing, or a units file that does not
   parse, is a blocking `project_rule` finding (the hand-off does not hold).
2. **A later round: did the build change anything?** When `artifacts/handoff.md` carries an
   earlier `review` section, its header stamps the heads that round judged, and
   `artifacts/review.md` — as that round left it; read it before you rewrite it — carries its
   `units.json sha256:` line and its numbered findings. When every task repo's
   `git -C repos/<name> rev-parse HEAD` equals the head that round judged and
   `sha256sum artifacts/build/units.json` equals that line, the build changed nothing: do not
   run the facts again; read build's 回应上一轮 — a finding it shows was wrong is withdrawn
   with the reason in the record; one left unanswered, or answered without evidence, stands as
   a residual: redo, naming each and "the build changed nothing". When the command refuses the
   `fail` because the rewind budget is spent, `pf step ask` the owner.

## Procedure

1. **Run these lines as written**, from the capsule root — no argument added or removed, no
   Bash timeout:
   `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/facts.py" brief --json --out artifacts/facts/brief.json`
   `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/facts.py" plan-conformance --json --out artifacts/facts/plan-conformance.json`
   `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/facts.py" carries --json --out artifacts/facts/carries.json`
   `pf step heavy -- "$PF_PYTHON" "$PF_SHARED_DIR/scripts/facts.py" build --replay --isolation host --json --out artifacts/facts/build.json`
   `pf step heavy -- "$PF_PYTHON" "$PF_SHARED_DIR/scripts/facts.py" analysis --json --out artifacts/facts/analysis.json`
   Exit 2 is not judged: read the result's `summary` (for `build`, each unit's
   `replay_error`) and run that line again at once, at most twice more; still 2 — hand off
   `blocked`, the summary and the log's tail in the body. `pf step heavy` exiting 75 is a
   wait, not a result: run the same line again (its place is kept); it spends no retry.
2. **Run the evidence.** Every acceptance criterion `AC<n>`, and every blocking finding
   `F<n>` you keep, through:
   `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/review.py" run --id <AC<n>|F<n>> --expect '<what it should show>' -- <command> [args]...`
   — a test run or a replay as `-- pf step heavy -- <command>`. It writes
   `artifacts/review/runs/<id>.json`; a failure is run twice and only one that fails alike
   both times is evidence (exit 1). Exit 2 on a finding: it did not reproduce — drop it, or
   find the command that does show it.
3. **Class the facts** by the definition: the hand-off gate's items (`build.json`'s unit
   resolution, commits and replay; `carries.json`'s problems; `analysis.json`'s entries;
   `plan-conformance.json`'s `undeclared` and `unchanged_obligations`) are non-blocking unless
   the gate's result at the judged HEAD did not carry them (blocking `project_rule`). A unit
   whose replay is `not_runnable` or was killed at its own limit has no red evidence: the same
   gate item, never made up for by reading the code. A unit declared `pre_existing_red` (its
   reproduction test already exists and is red before the change) carries no `test_commit`: its
   `replay` runs on the tree of the change's base, and red there is its red evidence; a replay
   that exited 0 there (the test was green before the change, so it was not already red) is the
   same gate item. Read every `test_weakened[]` hunk against
   build's 关键决定和理由.
4. **Write the record** `artifacts/review.json`:
   `{"schema": "pf-review/1", "round": <n>, "verdict": "merge|fixup|redo",`
   ` "findings": [{"id": <n>, "severity": "blocking|non-blocking", "class": "<one of the five>",`
   ` "ac_id": "<for ac_gap>", "where": "<path:line>", "detail": "…", "expected": "…",`
   ` "evidence": "artifacts/review/runs/F<n>.json", "fix_scope": ["<path>", …]}],`
   ` "acceptance": [{"ac_id": "AC<n>", "result": "pass|fail|undetermined|unreachable",`
   ` "evidence": "artifacts/review/runs/AC<n>.json", "missing": "<for unreachable>"}],`
   ` "documents": ["<each document the doc-impact check compared>"]}`
   — every criterion of the brief once; `fix_scope` on a fixup's findings.
5. **Check it**: `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/review.py" record --fixup-max 5 --json --out artifacts/review/record.json`
   renders `artifacts/review.md` and judges the record; exit 1 names each hit — fix the record
   (or the evidence) and run it again. Exit 0 names the status to hand off
   (`details.status`): the daemon refuses any other.

## A later round: the two faces and the round contract

You always run fresh: what you inherit is the latest earlier round's findings (its
`artifacts/review.md`, read before you rewrite it, and its section). Run two faces over the
current tree:

- **Checklist face** — each finding of the latest earlier round: fixed, or still present.
  A **blocking** finding still present is a **residual**: report it blocking, named by its
  place (`r<round>#<k>`) **without re-deriving it**, with its original class.
- **Fresh face** — the definition's judgment from your fresh context. The fix surface is
  each task repo's first-parent, non-merge commits since the head the latest earlier round
  judged: `git -C repos/<name> log --first-parent --no-merges -p <head>..HEAD` — never
  `git diff <head>..HEAD`: a sync may have merged the base branch since.

From the second round on, a blocking finding is one of: a residual; a new defect on the fix
surface; a `bug` anywhere in the change; a `project_rule` violation anywhere (a bypassed
hand-off gate included). Every other hit is non-blocking. An owner message quoted in a header
that settles a finding is not re-raised: cite it.

## 交接要写什么 — what your hand-off carries

- **Status.** The one `review.py record` names: `done` (merge), `fixup` or `fail` (redo);
  `blocked` when a facts line stayed at exit 2 after its retries.
- **结论**: the verdict, the count of blocking and non-blocking findings, each criterion's
  result.
- **回应上一轮** (a later round): each earlier finding `r<n>#<k>` — fixed, a residual, or
  withdrawn with its reason; whether the build changed anything.
- **发现的问题和风险**: each blocking finding — its number, class (and criterion), what is
  wrong and where, its command and expected outcome — concrete enough that the next step does
  not have to guess.
- **Evidence**: `artifacts/review.json`, `artifacts/review.md`,
  `artifacts/review/record.json`, the run files and the facts result files.

## Never

Write or edit a file under `artifacts/facts/`, `artifacts/review/runs/` or
`runtime-state/asks.jsonl`; type a run's output into the record yourself; run a test, a replay
or a build outside `pf step heavy`; end a turn that needs the owner without `pf step ask`; run
a command in the background and poll it, or give it a timeout or deadline of your own.
