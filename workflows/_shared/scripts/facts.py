"""facts.py — the facts a review reads about a build's delivered tree,
written to a result file (schema pf-step-result/1, command ``facts.py``).

Usage (from the capsule root, or with --capsule; a default input is the
capsule's file, a given path is taken as given):

  facts.py plan-conformance [--capsule DIR] [--plan artifacts/plan.md]
      [--units artifacts/build/units.json] [--json] [--out PATH]
  facts.py build [--capsule DIR] [--units artifacts/build/units.json]
      [--replay [--isolation container|host]] [--unit-timeout D] [--deadline D]
      [--log-dir DIR] [--json] [--out PATH]
  facts.py analysis [--capsule DIR] [--analysis artifacts/build/change-analysis.json]
      [--unit-timeout D] [--deadline D] [--log-dir DIR] [--json] [--out PATH]
  facts.py carries [--capsule DIR] [--units artifacts/build/units.json] [--json] [--out PATH]
  facts.py handoff [--capsule DIR] [--plan artifacts/plan.md]
      [--units artifacts/build/units.json] [--analysis artifacts/build/change-analysis.json]
      [--isolation host|container] [--cite TEXT] [--unit-timeout D] [--deadline D]
      [--log-dir DIR] [--json] [--out PATH]
  facts.py micro-bounds [--capsule DIR] --plan artifacts/fix/evidence.json [--json] [--out PATH]
  facts.py brief [--capsule DIR] [--brief artifacts/brief.md] [--json] [--out PATH]
  facts.py fixup [--capsule DIR] [--review artifacts/review.json]
      [--record artifacts/review/record.json] [--units artifacts/fixup/units.json]
      [--analysis artifacts/build/change-analysis.json] [--unit-timeout D]
      [--deadline D] [--log-dir DIR] [--json] [--out PATH]

The task repos are capsule.json's (the claim's) present under repos/;
units.json is the build's `[{id, pre_existing_red?, timeout?,
test_commit?, impl_commit, run{repo, cwd, argv}, marker}]` (absent for plan-conformance
and carries = no unit; required for build). D is a duration (10m, 90s,
1h30m). A unit may instead declare `pre_existing_red: true` — its
reproduction test already exists and is red before the change (an
integration fix ticket: the test came with the batch, the fix is the
change) — and then reports no test_commit.

plan-conformance — the plan's `## Units` declarations (`Touched files:`
writes and their `Coupled obligations:`) against the delivered diff (each
task repo's commits since its merge-base with the fetched origin default
branch), both ways, and the plan's `## 已定对照` section against the
work item's decided rulings (every section of its verbatim content —
`runtime-state/work-item.json`'s `content` — that opens `## 已定`:
each item, numbered across the sections in order of appearance, mapped
to a unit — an id of units.json, or a bold id of the plan's `## Units`
when there is no units file — or `none — <reason>`); the units' test
files count as declared. A declared path is repository-root relative, and
a path relative to a nested project root — a directory carrying its own
tracked `.polyforge/verify-scope.conf` — names that root's file when the
change base's or HEAD's committed tree holds it under exactly one such
root: a repository-root file wins over the relative path, and a relative
path no single root holds (none, or two roots alike) stays undeclared.
Details:
  {plan, units_file, unavailable, work_item, decided, unmapped_decided,
   declared_writes: [{path, obligations: [{path, note}], none_reason}],
   undeclared, unchanged_obligations, unchanged_writes, released}
Exit 0: nothing changed undeclared and no declared coupled obligation left
unchanged (an unchanged plain write and a lapse are listed, not judged),
and every decided ruling mapped (a ticket without a `## 已定` section
asks for no mapping section; a work item the daemon has not
materialized reads as no decided ruling).
Exit 1: a difference to class (an unmapped decided ruling is named, its
number and text). Exit 2: the plan or the work item is unreadable, or
the diff could not be read (`unavailable` says why).

build — the units resolved against the task repos (the one repo holding
their commits; the test commit's files), each commit pair's test-first
shape (test_commit one commit of test paths alone, a proper ancestor of
impl_commit, which HEAD holds), the `test_weakened` hunks (a unit's test
files changed after its test commit) and, with --replay, each unit's run
replayed on the tree of its test commit — a detached worktree under the
clone's .git, removed afterwards — each bounded by its own limit — the
unit's self-reported `timeout` in units.json, else --unit-timeout (10m) —
under the whole deadline (--deadline, else the step's tool window less two
minutes). A run its own limit kills is an evidence problem, never a
verdict: exit 1, the problem naming the unit and its limit (a red-state
run did not exit non-zero within its limit) — only a kill by the whole
run's deadline stays not judged (exit 2). Each unit's ``replaying`` start
line is closed by an end line
(``unit <id>: replay <verdict> (exit <n>, <duration>)``). A unit declared
``pre_existing_red: true`` (no test_commit, no test-first shape) resolves
on its implementation commit alone and replays on the tree of the
change's base (merge-base HEAD origin/<default>): red there is its red
evidence — the details' replay records the commit it ran on — and a run
that exited 0 there fails the unit (the test was green before the change,
so it was not already red). Where it replays: --isolation container (the repo's verification
container: its HEAD must carry .polyforge/Dockerfile.verify, else exit 2),
--isolation host (the host, under the step's PATH), or, without the flag,
the container when the repo's HEAD carries the Dockerfile, else the host.
Logs go to --log-dir, else logs/ beside --out, else the capsule's
runtime-state/facts/<n>. Details:
  {units_file, replay: {unit_timeout, deadline}, units: [{id, repo,
   pre_existing_red, test_commit, impl_commit, test_files, unresolved,
   commits, run: {repo,
   cwd, argv}, replay: {exit_code, red, commit, not_runnable: {toolchain,
   rule, line}, setup: {because, first_log, commands: [{command, exit_code,
   timed_out, log}]}, timed_out, not_started, duration_ms, log, image,
   container, host, worktree, cwd, line, output_tail}, replay_error}],
   test_weakened: [{unit, repo, path, reason, hunk}]}
A replay is red only when its run failed on its assertions: a non-zero
exit whose output has a line of NOT_RUNNABLE_RULES (a Go package's
[setup failed] or [build failed], an embed pattern without files, a
compile error, a missing package, a Node module not found, a Python import
error) or of the repository-declared `not_runnable_rule=` lines of the
conf governing the run's cwd (a toolchain's own preflight text, for
example — the stack-generic rules are built in, a repository's own lines
are its conf's) is `not_runnable` — the rule and the first such line — and
carries no red evidence. Such a run is prepared once and replayed again when the
test commit's .polyforge/verify-scope.conf declares `base_setup=` lines:
each runs at the worktree's root, in order, the way the run does (same
isolation, environment and time limit), the first run's logs kept under
first/, each line's under setup/<k>/; the run replayed again decides. A
line that fails makes the unit `not_runnable` by rule `base-setup`.
Every structural check — the units file's shape, a unit's resolution,
its commits' test-first shape and, with --replay, its run declaration
(a run that is missing or records no argv, or one naming a repo other
than the one holding its commits) and a pre_existing_red unit's change
base — runs to completion before any replay: any failure among them
exits before a replay is made, whatever other units are sound.
Exit 0: every unit resolves, its commits are test-first and, when
replayed, its run is red at the test commit — or the ticket is docs-only
and reports no unit (units.json `[]` or absent; details.docs_only): every
criterion of the judged list covered `doc` in the plan's `## Coverage`,
every changed path under docs/ or a *.md file. Exit 1: no unit is
reported otherwise (the summary says why it is no docs-only ticket),
a unit does not resolve, its commits are not test-first, or its replay
exited 0 (for a pre_existing_red unit: on the tree of the change's base —
the test was green before the change, so it was not already red) or was
not runnable. Exit 2: units.json is unreadable, or a
replay could not run (a container not had, a worktree not added, the
deadline, an exit 126/127) — `replay_error` names it. A `test_weakened`
hunk moves no exit code.

analysis — the build close's own check of the change analysis
(``artifacts/build/change-analysis.json``), the same shared validator
verification's ``--analysis`` check calls (``pfstep/analysis.py``: the
one implementation, never a second copy — polyforge#112). The file's
shape is judged over every entry (``read_analysis``); then, per the
supplement cap (the first entries in listed order run, the cut tail
named in the result), each taken entry's static rules — its repo a task
repo of the claim, its run's shape (argv, cwd, marker), its file a
tracked file at HEAD, its name inside it — and its run: executed once
per distinct (repo, cwd, argv) on the host under the step's PATH, at
the repo's HEAD working tree, each bounded by ``--unit-timeout`` under
``--deadline``, and judged by its marker under ``--unit-runs``' own
rules; an entry that cannot run as written, does not exist or whose
run does not show its marker is a red the build must fix before its
hand-off, its summary naming the entry and the rule it violates. A
missing or malformed analysis file is the invocation's (exit 2, exactly
verification's treatment of the same file).
Exit 0: every taken entry passes. Exit 1: an entry fails. Exit 2: not
judged — no capsule, an unusable analysis file, a run not started or
killed by the whole run's deadline, an infrastructure failure.

carries — every e2e suite the build added or changed in a task repo
declares `carries:` in its opening comment block, and one it added or a
unit's run names matches a non-test path the build touched under the
suite's project root. Details:
  {units_file, repos: [{name, unit_repo, problems}], problems}
Exit 0: no problem. Exit 1: a suite without, or with a malformed or
non-matching, declaration — or a touched repo whose diff cannot be judged.

micro-bounds — every changed path (both sides of a rename) lies inside the
`micro_path=` lines of the repo's .polyforge/verify-scope.conf at the
change's base (`*` within one segment, `**` across `/`; AGENTS.md and
CLAUDE.md never), and the credential plan — the evidence lines of --plan
(a JSON array [{repo, line}]) for the repo, then each declared
`micro_check=` it omitted — is not empty. Details:
  {plan, in_bounds, reason, repos: [{name, base, changed_paths,
   declared_paths, commands: [{repo, command}]}]}
Exit 0: in bounds. Exit 1: out of bounds (`reason` lists every refusal).
Exit 2: the plan is unreadable.

brief — the work item's short brief (pfstep/brief.py, the one
implementation): its goal, its acceptance criteria with their ids, its
decided rulings and its approved plan (the analysis once confirmed, the
plan section), written to --brief (default artifacts/brief.md). Details:
  {brief, criteria: [{id, text}], decided: [{n, text}],
   plan: {source, unconfirmed}}
Exit 0: written. Exit 2: the work item is unreadable or the brief could
not be written.

fixup — the targeted fix after a review's fixup verdict: every blocking
finding of the review record (artifacts/review.json, verdict fixup) has a
fix unit (artifacts/fixup/units.json, units.json's shape, its id the
finding's `F<n>`) whose commits are test first and whose run replays red
at its test commit (the build kind, in-process); every fix unit's test
file is an entry of the change analysis and every analysis entry's run
passes at HEAD (the analysis kind's entries); and every file the fix
changed since the heads the review judged (artifacts/review/record.json's
heads) lies in the findings' declared fix scope or is a fix unit's test
file. Details:
  {checks: {<kind>: <exit>}, hits: [{item, repo, unit, path, reason}],
   not_judged: [{item, reason}], findings, judged_heads}
Exit 0: no hit. Exit 1: a hit (X1 a finding without its fix unit, X2 a
unit's test-first shape or red replay, X3 an analysis entry missing or
failing, X4 a change outside the declared scope, X5 a commit of the fix
without the signature line — pfstep/signature.py). Exit 2: the review
record, its proof or the fix units are unreadable, or the review's
verdict is not fixup.

Every kind's result carries `heads` (each task repo's HEAD) and, for build
--replay, the replays' logs. No kind writes a task repo; git runs hardened
(pfstep.git). Exit 2 also for an unusable invocation.

handoff — the mechanical facts a build's done gate reads (polyforge#241):
one `pf-step-result/1` summarising the existing kinds in-process (the one
implementation, never a second copy) — `build --replay` (D1: a unit's
commits, its red-state replay), `plan-conformance` (D2: an undeclared
write, an unchanged coupled obligation, an unmapped decided ruling),
`carries` (D3) and `analysis` (D4) — plus the deterministic
`test_weakened` marker (D5: "changes the `carries:` header" of an e2e
suite, with no `cite` finding), the plan's write set against the
existing test files the diff changed (D6), and the close's own records
and the change's added lines (pfstep/reconcile.py, pfstep/handoffgate.py):
  D7  artifacts/build/reconcile.json's acceptance table: every criterion
      of the judged list (the work item's, else the plan's) once, with
      its check and a pass (or manual, with its reason) result;
  D8  a behavior-changing criterion names units the replay saw red;
  D9  its behavior-change table (or a stated none), every changed
      `golden_path=` file named;
  D10 the plan's `## Pinned tests` (or a stated none), each one listed in
      the change analysis so verification runs it;
  D11 every unit's test-quality lines (Observes, Expected from, Catches,
      Stays green on);
  D12 a fixed wait added to an e2e suite; D13 an added test line that is
      not hermetic (a host path or port, the real home, /etc, the
      locale); D14 an added swallowed error or skipped prerequisite;
  D15 a relaxed gate (a skip, a raised timeout or budget, a lint
      suppression or downgrade, a loosened selection rule, an added line
      of a `relax_path=` file) — and every `pf-relax:` exception, which
      must cite an approval: a decided ruling of the work item or a run
      note a maintainer agreed to;
  D16 the feature branch on origin at HEAD, every unit's implementation
      commit inside a recorded push (artifacts/build/pushes.jsonl);
  D17 each `handoff_check=` the repository declares;
  D18 every file the change leaves under `.polyforge/envs/`: a
      secret-shaped literal, or a declaration pf-env/1 refuses (an
      address-shaped literal is only a notice, `env_notices`);
  D19 every commit of the change (no merge, none the daemon authored)
      ends with a signature line of PF_COMMIT_TRAILER's shape
      (pfstep/signature.py; not judged when the variable is unset).
Rules and conf keys: pfstep/handoffgate.py; the conf is read at the
change's base. Details:
  {checks: {<kind>: <exit>}, hits: [{item, repo, unit, path, reason}],
   relaxations: [{repo, path, line, family, rule, text, reason, until, by,
   approval, problem}], test_weakened: [<the build kind's hunks>],
   conf_problems?: [<a malformed gate key line>],
   env_notices?: [{repo, path, notice}]}
Exit 0: no hit. Exit 1: a hit — every item listed in `hits`, the summary
naming each one (clipped). A sub-item that cannot be judged (its exit 2,
an unreadable diff or record) is a hit too: going on past a missing
prerequisite proves nothing.
"""

import os
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import argparse  # noqa: E402
import datetime  # noqa: E402
import io  # noqa: E402
import json  # noqa: E402
import re  # noqa: E402
import secrets  # noqa: E402
import shutil  # noqa: E402
import time  # noqa: E402
from typing import Any, Callable, Collection, Dict, List, Mapping, Optional, Sequence, Set, Tuple  # noqa: E402

from pfstep import container, deadline, duration, git, goglob, gotext, layout, runner, secretpat  # noqa: E402
from pfstep import brief as briefdoc  # noqa: E402
from pfstep import handoffgate, reconcile, signature, targetbranch  # noqa: E402
from pfstep.analysis import read_analysis, selected_problem, static_problem  # noqa: E402
from pfstep import godecode as gd  # noqa: E402
from pfstep.gotext import clip_list, clip_runes, clip_text, fields, quote, short, trim_space  # noqa: E402
from pfstep.invoke import Invocation, Parser  # noqa: E402
from pfstep.unitruns import DEFAULT_UNIT_LIMIT, argv_line, limit_note, marker_matches, unknown_repo_problem, unit_limit_ns  # noqa: E402

COMMAND = "facts.py"

PLAN_CONFORMANCE = "plan-conformance"
BUILD = "build"
ANALYSIS = "analysis"
CARRIES = "carries"
MICRO_BOUNDS = "micro-bounds"
HANDOFF = "handoff"
BRIEF = "brief"
FIXUP = "fixup"
KINDS = (PLAN_CONFORMANCE, BUILD, ANALYSIS, CARRIES, MICRO_BOUNDS, HANDOFF, BRIEF, FIXUP)

DEFAULT_PLAN = "artifacts/plan.md"
DEFAULT_UNITS = "artifacts/build/units.json"
DEFAULT_ANALYSIS = "artifacts/build/change-analysis.json"
DEFAULT_BRIEF = "artifacts/brief.md"
DEFAULT_REVIEW = "artifacts/review.json"
DEFAULT_RECORD = "artifacts/review/record.json"
DEFAULT_FIXUP_UNITS = "artifacts/fixup/units.json"
DEFAULT_UNIT_TIMEOUT = DEFAULT_UNIT_LIMIT

VERIFY_SCOPE_CONF = ".polyforge/verify-scope.conf"
CAPSULE_JSON = "capsule.json"

# GIT_READ_TIMEOUT bounds one git read; WORKTREE_TIMEOUT a worktree's add or
# remove (seconds).
GIT_READ_TIMEOUT = 10.0
WORKTREE_TIMEOUT = 120.0

OUTPUT_TAIL_LINES = 40

# Go RE2's \s (no vertical tab) and its POSIX [[:space:]] (with it).
_S = r"[\t\n\f\r ]"
_POSIX_SPACE = r"[\t\n\v\f\r ]"


def _ci(word: str) -> str:
    """A word matched as RE2's (?i) matches it: ASCII case, plus the two
    non-ASCII simple folds of ASCII letters (U+017F for s, U+212A for k)."""
    out = []
    for c in word:
        if c.isalpha():
            extra = {"s": "ſ", "k": "K"}.get(c.lower(), "")
            out.append("[" + c.upper() + c.lower() + extra + "]")
        else:
            out.append(re.escape(c))
    return "".join(out)


# ---------------------------------------------------------------------------
# git and file reads


def run_git(directory: str, *args: str, timeout: float = GIT_READ_TIMEOUT) -> Tuple[str, Optional[str]]:
    """One hardened git read: (stdout, None), or (stdout, why) when it failed."""
    c = git.run(directory, *args, timeout=timeout)
    out = c.stdout.decode("utf-8", "replace")
    if c.exit_code == 0:
        return out, None
    if c.timed_out:
        msg = "timed out after %gs" % timeout
    elif c.error:
        msg = c.error
    else:
        msg = gotext.trim_space(c.stderr.decode("utf-8", "replace")) or "exit status %d" % c.exit_code
    return out, "git %s: %s" % (" ".join(args), msg)


def read_text(path: str) -> str:
    with open(path, "rb") as f:
        return f.read().decode("utf-8", "replace")


def loads(text: str) -> Any:
    """JSON as Go reads it: no NaN or Infinity."""

    def refuse(name: str) -> Any:
        raise ValueError("invalid character in literal %s" % name)

    return json.loads(text, parse_constant=refuse)


def task_repo_names(repos_dir: str) -> List[str]:
    """The task repos under repos_dir (sorted): every directory not starting
    with a dot."""
    try:
        ents = os.listdir(repos_dir)
    except OSError:
        return []
    return sorted(e for e in ents if not e.startswith(".") and os.path.isdir(os.path.join(repos_dir, e)) and not os.path.islink(os.path.join(repos_dir, e)))


IDENTITY = gd.Struct(
    {"work_item_id": gd.STR, "capsule_id": gd.STR, "project": gd.STR, "bundle_name": gd.STR, "repos": gd.Map(gd.STR), "created_at": gd.STR}
)


def claim_repos(capsule_dir: str) -> List[str]:
    """capsule.json's repos (the claim's), sorted; [] when unreadable."""
    try:
        doc = loads(read_text(os.path.join(capsule_dir, CAPSULE_JSON)))
    except (OSError, ValueError):
        return []
    idn, err = gd.decode(doc, IDENTITY)
    if err is not None:
        return []
    return sorted((idn["repos"] or {}).keys())


def origin_default_ref(directory: str) -> str:
    """The fetched origin default branch (refs/remotes/origin/HEAD, else
    origin's main or master); "" when none is known."""
    out, err = run_git(directory, "symbolic-ref", "-q", "refs/remotes/origin/HEAD")
    if err is None:
        return trim_space(out)
    for b in ("main", "master"):
        _, err = run_git(directory, "rev-parse", "--verify", "-q", "refs/remotes/origin/" + b)
        if err is None:
            return "refs/remotes/origin/" + b
    return ""


def capsule_of_repo(directory: str) -> str:
    """The capsule root that owns a task repo directory
    (<capsule>/repos/<name>): the fixed target branch's home — the
    runtime-state file is read there."""
    return os.path.dirname(os.path.dirname(os.path.abspath(directory)))


def base_ref(capsule_dir: str, directory: str) -> Tuple[str, str]:
    """The ref the change is measured against: the capsule's fixed target
    branch's origin ref when the capsule carries one (read strictly, the
    ref checked to exist on origin), else the fetched origin default
    branch; ("", why) when neither can be named — never a silent
    fall-back to the default branch behind a fixed target."""
    try:
        target = targetbranch.read(capsule_dir)
    except targetbranch.TargetBranchError as err:
        return "", str(err)
    if target:
        ref = "refs/remotes/origin/" + target
        _, missing = run_git(directory, "rev-parse", "--verify", "-q", ref)
        if missing is not None:
            return "", ("origin has no branch %s — the capsule's fixed target branch is missing on origin" % target)
        return ref, ""
    ref = origin_default_ref(directory)
    if not ref:
        return "", "the fetched origin default branch is unknown"
    return ref, ""


def target_base_problem(capsule_dir: str, directory: str) -> str:
    """Why the capsule's fixed target branch cannot name this repo's
    change base ("" = it can, or the capsule carries no target at all):
    the file unreadable, or the branch missing on origin — the reason the
    judged kinds answer with not judged (exit 2). A capsule without a
    target keeps its own judgment: its default-branch problem is the
    caller's finding, never this not-judged reason."""
    try:
        target = targetbranch.read(capsule_dir)
    except targetbranch.TargetBranchError as err:
        return str(err)
    if not target:
        return ""
    _, missing = run_git(directory, "rev-parse", "--verify", "-q", "refs/remotes/origin/" + target)
    if missing is not None:
        return "origin has no branch %s — the capsule's fixed target branch is missing on origin" % target
    return ""


def change_base(directory: str) -> Tuple[str, str]:
    """The tree a unit declared pre_existing_red was already red on: the
    repo's change base (merge-base HEAD origin/<base> — the capsule's
    fixed target branch when its capsule carries one, else the origin
    default branch), or why it cannot be read."""
    ref, unknown = base_ref(capsule_of_repo(directory), directory)
    if not ref:
        return "", unknown
    out, err = run_git(directory, "merge-base", "HEAD", ref)
    if err is not None:
        return "", "git merge-base HEAD %s failed: %s" % (ref, err)
    base = trim_space(out)
    if not base:
        return "", "git merge-base HEAD %s names no commit" % ref
    return base, ""


def repo_head(directory: str) -> str:
    out, err = run_git(directory, "rev-parse", "--verify", "--quiet", "HEAD^{commit}")
    return "" if err is not None else trim_space(out)


def list_or_none(xs: Sequence[str]) -> str:
    return ", ".join(clip_list(xs, 8)) if xs else "none"


def dedupe(xs: Sequence[str]) -> List[str]:
    seen = set()
    out = []
    for x in xs:
        if x not in seen:
            seen.add(x)
            out.append(x)
    return out


def rel_to(root: str, p: str) -> str:
    """p relative to root (slash form) when it lies inside, else absolute."""
    a = os.path.abspath(p)
    rel = os.path.relpath(a, root)
    if rel == ".." or rel.startswith(".." + os.sep):
        return a
    return rel.replace(os.sep, "/")


# ---------------------------------------------------------------------------
# units


UNIT_RUN = gd.Struct({"repo": gd.STR, "cwd": gd.STR, "argv": gd.List(gd.STR)})
UNIT_DECL = gd.Struct({"id": gd.STR, "pre_existing_red": gd.BOOL, "timeout": gd.STR, "test_commit": gd.STR, "impl_commit": gd.STR, "run": gd.Ptr(UNIT_RUN), "marker": gd.STR})


class UnitsError(Exception):
    pass


def read_units(path: str) -> List[Dict[str, Any]]:
    """A units.json file (UnitsError names why it is unusable)."""
    try:
        text = read_text(path)
    except OSError as err:
        raise UnitsError(gotext.os_error("open", err)) from None
    shape = "a JSON array of {id, [pre_existing_red,] [timeout,] [test_commit,] impl_commit, run{repo, cwd, argv}, marker}"
    try:
        doc = loads(text)
    except ValueError as err:
        raise UnitsError("%s is not %s: %s" % (path, shape, err)) from None
    units, derr = gd.decode(doc, gd.List(UNIT_DECL))
    if derr is not None:
        raise UnitsError("%s is not %s: %s" % (path, shape, derr))
    for i, u in enumerate(units or []):
        t = trim_space(u.get("timeout", ""))
        if t != "":
            _, why = unit_limit_ns(t)
            if why:
                raise UnitsError("%s is not %s: unit %d: %s" % (path, shape, i, why)) from None
    return list(units or [])


def run_json(run: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    """A unit's run as the details carry it (cwd omitted when empty)."""
    if run is None:
        return None
    out: Dict[str, Any] = {"repo": run["repo"]}
    if run["cwd"]:
        out["cwd"] = run["cwd"]
    out["argv"] = run["argv"]
    return out


_FULL_SHA = re.compile(r"[0-9a-f]{40}(?:[0-9a-f]{24})?", re.ASCII)
_HEX_REV = re.compile(r"[0-9a-f]{7,64}", re.ASCII)


class Unit:
    """One reported unit resolved against the task repos."""

    def __init__(self, uid: str) -> None:
        self.id = uid
        self.repo = ""
        self.test_commit = ""
        self.impl_commit = ""
        self.pre_existing_red = False
        self.test_files: List[str] = []
        self.why = ""

    def as_dict(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {"id": self.id}
        if self.pre_existing_red:
            out["pre_existing_red"] = True
        for k, v in (("repo", self.repo), ("test_commit", self.test_commit), ("impl_commit", self.impl_commit)):
            if v:
                out[k] = v
        if self.test_files:
            out["test_files"] = list(self.test_files)
        if self.why:
            out["unresolved"] = self.why
        return out


def units_of(repos_dir: str, repos: Sequence[str], decls: Sequence[Dict[str, Any]]) -> List[Unit]:
    """Each declared unit resolved: the repo of the claim holding its
    commits and, for an ordinary unit, the files test_commit changed (a
    pre_existing_red unit resolves on its implementation commit alone)."""
    opened: Dict[str, Repo] = {}

    def repo_of(name: str) -> "Repo":
        if name not in opened:
            opened[name] = Repo(repos_dir, name)
        return opened[name]

    out = []
    for d in decls:
        u = Unit(d["id"])
        u.pre_existing_red = bool(d.get("pre_existing_red"))
        if u.pre_existing_red and trim_space(d["test_commit"]):
            u.why = "a pre_existing_red unit reports no test_commit — its reproduction test already exists at the change's base, and no test commit is asked of it"
        elif u.pre_existing_red:
            u.repo, u.impl_commit, u.why = resolve_pre_existing_commit(repos, trim_space(d["impl_commit"]), repo_of)
        else:
            u.repo, u.test_commit, u.impl_commit, u.why = resolve_unit_commits(
                repos, trim_space(d["test_commit"]), trim_space(d["impl_commit"]), repo_of
            )
        if not u.why and not u.pre_existing_red:
            files, err = run_git(os.path.join(repos_dir, u.repo), "diff-tree", "-r", "--no-commit-id", "--name-only", "--no-renames", u.test_commit)
            if err is not None:
                u.why = "its test commit's files are unreadable: " + err
            for p in files.split("\n"):
                p = trim_space(p)
                if p:
                    u.test_files.append(p)
        out.append(u)
    return out


def unit_test_files(units: Sequence[Unit]) -> List[str]:
    seen = set()
    out = []
    for u in units:
        for f in u.test_files:
            if f not in seen:
                seen.add(f)
                out.append(f)
    return out


def resolve_pre_existing_commit(
    repos: Sequence[str], ic: str, repo_of: Callable[[str], "Repo"]
) -> Tuple[str, str, str]:
    """A pre_existing_red unit's implementation commit resolved alone: the
    one repo of the claim holding it, and its full name."""
    if not ic:
        return "", "", "impl_commit is required"
    hits = []
    for name in repos:
        sha = repo_of(name).commit(ic)
        if sha:
            hits.append((name, sha))
    if not hits:
        return "", "", "impl_commit %s is no commit of one task repo of the claim (%s)" % (
            clip_text(ic), ", ".join(repos))
    if len(hits) > 1:
        return "", "", "impl_commit %s names commits in several task repos (%s) — report full shas" % (
            clip_text(ic), ", ".join(name for name, _ in hits))
    return hits[0][0], hits[0][1], ""


def resolve_unit_commits(
    repos: Sequence[str], tc: str, ic: str, repo_of: Callable[[str], "Repo"]
) -> Tuple[str, str, str, str]:
    if not tc or not ic:
        return "", "", "", "test_commit and impl_commit are both required"
    hits = []
    repo = t_sha = i_sha = ""
    for name in repos:
        r = repo_of(name)
        t, i = r.commit(tc), r.commit(ic)
        if t and i:
            hits.append(name)
            repo, t_sha, i_sha = name, t, i
    if not hits:
        return "", "", "", "test_commit %s and impl_commit %s are not both commits of one task repo of the claim (%s)" % (
            clip_text(tc), clip_text(ic), ", ".join(repos))
    if len(hits) == 1:
        return repo, t_sha, i_sha, ""
    return "", "", "", "test_commit %s and impl_commit %s name commits in several task repos (%s) — report full shas" % (
        clip_text(tc), clip_text(ic), ", ".join(hits))


class TestPathRules:
    """Which repo-relative paths are test paths: the scope engine's test
    files (goglob.is_test_file), a testdata/, __tests__/ or e2e/ directory
    and the declared go_harness's directory, the conf read at the change's
    base (a change cannot widen its own test paths)."""

    TEST_DIRS = ("testdata", "__tests__", "e2e")

    def __init__(self, harness_dir: str = "", globs: Optional[List[str]] = None) -> None:
        self.harness_dir = harness_dir
        self.globs = list(globs or [])

    @classmethod
    def at(cls, directory: str) -> "TestPathRules":
        rules = cls()
        conf = ""
        # the change base: the capsule's fixed target branch when its
        # capsule carries one (a target that cannot be named reads no conf
        # here — the kinds that judge, changed_files and change_base among
        # them, refuse on it — never the default branch's conf)
        ref, _unknown = base_ref(capsule_of_repo(directory), directory)
        if ref:
            base, err = run_git(directory, "merge-base", "HEAD", ref)
            if err is None:
                conf, _ = run_git(directory, "show", trim_space(base) + ":" + VERIFY_SCOPE_CONF)
        for line in conf.split("\n"):
            line = line.lstrip(" \t")
            if not line or line.startswith("#"):
                continue
            key, sep, val = line.partition("=")
            if not sep:
                continue
            val = trim_space(val)
            if key == "test_glob" and val:
                rules.globs.append(val)
            elif key == "go_harness" and val and not rules.harness_dir:
                d = gotext.path_dir(gotext.path_clean(val))
                if d not in (".", "/"):
                    rules.harness_dir = d
        return rules

    def is_test(self, p: str) -> bool:
        p = gotext.path_clean(p)
        if goglob.is_test_file(p, self.globs):
            return True
        if self.harness_dir and p.startswith(self.harness_dir + "/"):
            return True
        return any(d in self.TEST_DIRS for d in p.split("/")[:-1])

    def describe(self) -> str:
        parts = ["*_test.go, *.test.*, *.spec.*, test_*.py, *_test.py", "test/ tests/ testdata/ __tests__/ e2e/"]
        if self.harness_dir:
            parts.append(self.harness_dir + "/ (go_harness)")
        if self.globs:
            parts.append("test_glob " + " ".join(self.globs))
        return ", ".join(parts)


class Repo:
    """One task repo's lazily read facts."""

    def __init__(self, repos_dir: str, name: str) -> None:
        self.name = name
        self.dir = os.path.join(repos_dir, name)
        self._rules: Optional[TestPathRules] = None

    def commit(self, rev: str) -> str:
        """rev's full commit name ("" when it names none; a value that is
        not hex is never resolved, so no ref or option syntax reaches git)."""
        if not _HEX_REV.fullmatch(rev):
            return ""
        out, err = run_git(self.dir, "rev-parse", "--verify", "--quiet", rev + "^{commit}")
        if err is not None:
            return ""
        s = trim_space(out)
        return s if _FULL_SHA.fullmatch(s) else ""

    def ancestor(self, a: str, b: str) -> bool:
        return run_git(self.dir, "merge-base", "--is-ancestor", a, b)[1] is None

    def test_rules(self) -> TestPathRules:
        if self._rules is None:
            self._rules = TestPathRules.at(self.dir)
        return self._rules

    def check_unit_commits(self, t: str, i: str) -> str:
        """One unit's commit pair judged ("" = test-first)."""
        if t == i:
            return "test_commit and impl_commit are the same commit — commit the test files alone first"
        parents, err = run_git(self.dir, "rev-list", "--parents", "-n", "1", t)
        if err is not None:
            return "test_commit is unreadable: " + err
        n = len(fields(parents)) - 1
        if n != 1:
            return "test_commit %s has %d parents — it is one ordinary commit holding the unit's test files" % (short(t), n)
        if not self.ancestor(t, i):
            return "test_commit %s is not an ancestor of impl_commit %s — the test is committed red before the implementation" % (
                short(t), short(i))
        if not self.ancestor(i, "HEAD"):
            return "impl_commit %s is not in HEAD's history" % short(i)
        files, err = run_git(self.dir, "diff-tree", "-r", "--no-commit-id", "--name-only", "--no-renames", t)
        if err is not None:
            return "test_commit's diff is unreadable: " + err
        paths, bad = [], []
        rules = self.test_rules()
        for p in files.split("\n"):
            p = trim_space(p)
            if not p:
                continue
            paths.append(p)
            if not rules.is_test(p):
                bad.append(p)
        if not paths:
            return "test_commit %s changes no file" % short(t)
        if bad:
            return "test_commit %s touches non-test paths %s (test paths here: %s) — the test commit holds the unit's test files alone" % (
                short(t), ", ".join(clip_list(bad, 5)), rules.describe())
        return ""

    def check_pre_existing_commits(self, i: str) -> str:
        """A pre_existing_red unit's single reported commit judged ("" =
        fine): its implementation commit is in HEAD's history — no
        test-first shape is asked of it (its reproduction test already
        exists at the change's base, and no test commit is asked of it)."""
        if not self.ancestor(i, "HEAD"):
            return "impl_commit %s is not in HEAD's history" % short(i)
        return ""

    # carries -------------------------------------------------------------

    def check_e2e_carries(self, unit_repo: bool, bindings: Sequence["Binding"]) -> List[str]:
        """The e2e suites the build added or changed in this repo judged
        ([] = fine): each declares carries:, and one it added or a unit's
        recorded run (units.json) names covers the change."""
        ref, unknown = base_ref(capsule_of_repo(self.dir), self.dir)
        if not ref:
            if not unit_repo and not self._local_commits():
                return []
            return ["repos/%s: %s, so the e2e suites this build changed cannot be judged" % (self.name, unknown)]
        out, err = run_git(self.dir, "merge-base", "HEAD", ref)
        if err is not None:
            return ["repos/%s: the diff base is unresolvable, so the e2e suites this build changed cannot be judged: %s" % (self.name, err)]
        base = trim_space(out)
        status, err = run_git(self.dir, "diff", "--name-status", "-z", "-M", base + "..HEAD")
        if err is not None:
            return ["repos/%s: the build's diff is unreadable, so the e2e suites it changed cannot be judged: %s" % (self.name, err)]
        touched, present, added = diff_name_status(status)
        roots: Dict[str, CarriesRoot] = {}
        problems: List[str] = []
        for p in present:
            root = self._carries_root_of(base, gotext.path_dir(p), roots)
            rel, ok = root.rel(p)
            if not ok or not root.is_suite(rel):
                continue
            src, err = run_git(self.dir, "show", "HEAD:" + p)
            if err is not None:
                problems.append("e2e suite repos/%s/%s is unreadable at HEAD: %s" % (self.name, p, err))
                continue
            globs, malformed = carries_header(src)
            if malformed:
                problems.append("e2e suite repos/%s/%s has a malformed `carries:` declaration (an empty value, or a `carries` line without its colon)" % (self.name, p))
                continue
            if not globs:
                if rel in self._carries_graph_of(root):
                    continue  # a helper a suite imports
                problems.append(
                    "e2e suite repos/%s/%s declares no `carries:` in its opening comment block — open it with `// carries: <glob>, ...` (`# carries:` where comments start with `#`) naming the paths it covers; the non-test paths this build touched under %s: %s"
                    % (self.name, p, root.label(), list_or_none(self._covered_paths(root, touched)))
                )
                continue
            if p in added:
                which = "which this build added"
            elif suite_bound(bindings, self.name, p, rel):
                which = "which a unit's recorded run names"
            else:
                continue  # an edited suite owes only its declaration
            covered = self._covered_paths(root, touched)
            if not covered or matches_any(globs, covered):
                continue
            problems.append(
                "e2e suite repos/%s/%s, %s, declares `carries: %s`, which matches none of the non-test paths this build touched under %s: %s — its `carries:` names the paths the suite covers, by which verification selects it (docs/contributing.md, \"Carries\")"
                % (self.name, p, which, ", ".join(globs), root.label(), list_or_none(covered))
            )
        return problems

    def _local_commits(self) -> bool:
        refs, err = run_git(self.dir, "for-each-ref", "--count=1", "refs/remotes")
        if err is not None or not trim_space(refs):
            return False
        out, err = run_git(self.dir, "rev-list", "-n", "1", "HEAD", "--not", "--remotes")
        return err is None and trim_space(out) != ""

    def _covered_paths(self, root: "CarriesRoot", touched: Sequence[str]) -> List[str]:
        out = []
        for p in touched:
            rel, ok = root.rel(p)
            if not ok or self.test_rules().is_test(p) or carries_doc_path(rel) or root.excluded(rel) or root.forces_full(rel):
                continue
            out.append(rel)
        return out

    def _carries_root_of(self, base: str, d: str, cache: Dict[str, "CarriesRoot"]) -> "CarriesRoot":
        if d in (".", "/"):
            d = ""
        if d in cache:
            return cache[d]

        def read(rel: str) -> str:
            return run_git(self.dir, "show", base + ":" + gotext.path_clean(_join(d, rel)))[0]

        conf, err = run_git(self.dir, "show", base + ":" + gotext.path_clean(_join(d, VERIFY_SCOPE_CONF)))
        if err is None:
            root = read_carries_root(d, conf, read)
        elif d == "":
            root = read_carries_root(d, "", read)
        else:
            root = self._carries_root_of(base, gotext.path_dir(d), cache)
        if root.dir == d and root.analyzer == "?":
            root.analyzer = self._manifest_analyzer(base, d)
        cache[d] = root
        return root

    def _manifest_analyzer(self, base: str, d: str) -> str:
        tree = base + ":" + d if d else base
        out, err = run_git(self.dir, "ls-tree", "-z", "--name-only", tree)
        if err is not None:
            return ""
        has = set(out.split("\x00"))
        found = []
        for analyzer, a, b in (("go", "go.mod", ""), ("npm", "package.json", ""), ("python", "pyproject.toml", "requirements.txt"), ("rust", "Cargo.toml", "")):
            if a in has or (b and b in has):
                found.append(analyzer)
        return found[0] if len(found) == 1 else ""

    def _carries_graph_of(self, root: "CarriesRoot") -> Dict[str, bool]:
        """The root's import graph at HEAD as the engine reads it: every
        root-relative file an edge reachable from a suite candidate targets."""
        if root.graph is not None:
            return root.graph
        g: Dict[str, bool] = {}
        root.graph = g
        scope = ["ls-tree", "-r", "-z", "--name-only", "HEAD"]
        if root.dir:
            scope += ["--", root.dir]
        listed, err = run_git(self.dir, *scope)
        if err is not None:
            return g
        exists = set()
        frontier: List[str] = []
        for p in listed.split("\x00"):
            rel, ok = root.rel(p)
            if ok and p:
                exists.add(rel)
                if root.is_suite(rel):
                    frontier.append(rel)
        words = {"npm": ["from", "import", "require"], "python": ["import"], "rust": ["mod"]}.get(root.analyzer, [])
        args = ["grep", "-z", "-I", "-F"]
        for w in words:
            args += ["-e", w]
        args.append("HEAD")
        if root.dir:
            args += ["--", root.dir]
        out, _ = run_git(self.dir, *args)  # exit 1 = no line
        lines: Dict[str, List[str]] = {}
        for rec in out.split("\n"):
            name, sep, line = rec.partition("\x00")
            if not sep:
                continue
            if name.startswith("HEAD:"):
                name = name[len("HEAD:"):]
            rel, ok = root.rel(name)
            if ok:
                lines.setdefault(rel, []).append(line)

        def has(p: str) -> bool:
            return p in exists

        seen = set(frontier)
        while frontier:
            nxt: List[str] = []
            for f in frontier:
                targets: List[str] = []
                if root.analyzer == "npm" and js_module(f):
                    targets = js_imports(f, lines.get(f, []), has)
                elif root.analyzer == "python" and f.endswith(".py"):
                    targets = py_imports(f, lines.get(f, []), has)
                elif root.analyzer == "rust" and f.endswith(".rs"):
                    targets = rs_mods(f, lines.get(f, []), has)
                for t in targets:
                    g[t] = True
                    if t not in seen:
                        seen.add(t)
                        nxt.append(t)
            frontier = nxt
        return g


def _join(d: str, rel: str) -> str:
    return d + "/" + rel if d else rel


# ---------------------------------------------------------------------------
# test_weakened

_ASSERTION_LIKE = re.compile(
    "(?:" + _ci("assert") + "|" + _ci("expect") + "|" + _ci("require") + r")|Error|Fatal|\bt\.|===|!==", re.ASCII
)
_SKIP_ADDED = re.compile(
    r"\bt\.Skip|\.skip\(|\bxit\(|\bxdescribe\(|\btest\.skip|@pytest\.mark\.skip|@unittest\.skip|#\[ignore\]", re.ASCII
)
_CARRIES_LINE = re.compile(r"\bcarries:", re.ASCII)
_FINDING_CITE = re.compile(r"\bs[1-9][0-9]*#[1-9][0-9]*\b", re.ASCII)

HUNK_LINES_MAX = 16
HUNK_LINE_RUNES = 160


def _carries_suite(repos_dir: str, repo_name: str, cache: Dict[str, Callable[[str], bool]], path: str) -> bool:
    """Whether path is an e2e suite of repo_name: its `carries:` line is a
    suite declaration, not a comment — an npm, python or rust suite, or a
    `*_test.go` under a Go repository's declared `go_harness` directory
    (AGENTS.md, polyforge#111); a Go test file outside the harness directory
    is no suite. Read at the change base; a base that cannot be read treats
    the file as a suite, so D5 never silently drops a hit (fail-closed,
    polyforge#241 review r2 N15, r3#1)."""
    if repo_name not in cache:
        repo = Repo(repos_dir, repo_name)
        base, _why = change_base(repo.dir)
        rules = TestPathRules.at(repo.dir)
        roots: Dict[str, CarriesRoot] = {}

        def check(p: str) -> bool:
            if not base:
                return True  # fail-closed: no base, no silent D5 drop
            root = repo._carries_root_of(base, gotext.path_dir(p), roots)
            rel, ok = root.rel(p)
            if ok and root.is_suite(rel):
                return True
            return bool(rules.harness_dir) and p.startswith(rules.harness_dir + "/") and p.endswith("_test.go")

        cache[repo_name] = check
    return cache[repo_name](path)


def weakened_facts(repos_dir: str, units: Sequence[Unit], summary: str) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    """The test_weakened facts of the units (and the ones summary cites)."""
    cite = ""
    m = _FINDING_CITE.search(summary)
    if m:
        cite = m.group(0)
    weakened: List[Dict[str, Any]] = []
    cited: List[Dict[str, Any]] = []
    suite_cache: Dict[str, Callable[[str], bool]] = {}
    for u in units:
        if u.why or not u.test_files:
            continue
        args = ["diff", "--no-color", "--no-ext-diff", "--no-renames", "-U0", u.test_commit, "HEAD", "--"] + u.test_files
        diff, err = run_git(os.path.join(repos_dir, u.repo), *args)
        if err is not None:
            weakened.append({"unit": u.id, "repo": u.repo, "path": ", ".join(u.test_files),
                             "reason": "the diff since the test commit is unreadable: " + err})
            continue
        for path, header, lines in diff_hunks(diff):
            reason = weakening_reason(lines, _carries_suite(repos_dir, u.repo, suite_cache, path))
            if not reason:
                continue
            f: Dict[str, Any] = {"unit": u.id, "repo": u.repo, "path": path, "reason": reason}
            hunk = clip_hunk(header, lines)
            if hunk:
                f["hunk"] = hunk
            if cite and (path in summary or gotext.path_base(path) in summary):
                f["cite"] = cite
                cited.append(f)
                continue
            weakened.append(f)
    return weakened, cited


def diff_hunks(diff: str) -> List[Tuple[str, str, List[str]]]:
    out: List[Tuple[str, str, List[str]]] = []
    path = ""
    cur: Optional[List[str]] = None
    for line in diff.split("\n"):
        if line.startswith("diff --git "):
            cur = None
            i = line.rfind(" b/")
            if i >= 0:
                path = line[i + 3:]
        elif line.startswith("--- ") or line.startswith("+++ "):
            pass
        elif line.startswith("@@"):
            cur = []
            out.append((path, line, cur))
        elif cur is not None and (line.startswith("+") or line.startswith("-")):
            cur.append(line)
    return out


def weakening_reason(lines: Sequence[str], carries_in_suite: bool = True) -> str:
    reasons: List[str] = []
    deleted = asserts = 0
    for line in lines:
        body = line[1:]
        if line[0] == "-":
            deleted += 1
            if _ASSERTION_LIKE.search(body):
                asserts += 1
        if line[0] == "+" and _SKIP_ADDED.search(body):
            reasons.append("adds a skip")
        if carries_in_suite and _CARRIES_LINE.search(body):
            reasons.append("changes the `carries:` header")
    if deleted > 0:
        r = "deletes or changes %d line(s)" % deleted
        if asserts > 0:
            r += ", %d of them assertion-looking" % asserts
        reasons.insert(0, r)
    return "; ".join(dedupe(reasons))


def clip_hunk(header: str, lines: Sequence[str]) -> str:
    out = [header]
    for i, line in enumerate(lines):
        if i == HUNK_LINES_MAX:
            out.append("\n… (%d more line(s))" % (len(lines) - HUNK_LINES_MAX))
            break
        out.append("\n" + clip_runes(line, HUNK_LINE_RUNES))
    return "".join(out)


# ---------------------------------------------------------------------------
# plan conformance

_UNITS_HEADING = re.compile("^##" + _S + "+" + _ci("units") + r"\b", re.ASCII)
_NONE_DECL = re.compile("^" + _ci("none") + r"\b", re.ASCII)


def changed_files(repos_dir: str) -> Tuple[Optional[Dict[str, List[str]]], str]:
    """Every task repo's committed diff against its change base (the
    capsule's fixed target branch when it carries one, else the origin
    default branch): repo -> changed repo-relative paths; a reason when
    it cannot be read."""
    capsule_dir = os.path.dirname(os.path.abspath(repos_dir))
    names = task_repo_names(repos_dir) if repos_dir else []
    if not names:
        return None, "no task repo is materialized under repos/"
    out: Dict[str, List[str]] = {}
    for name in names:
        d = os.path.join(repos_dir, name)
        ref, unknown = base_ref(capsule_dir, d)
        if not ref:
            return None, "repo %s: %s, so the diff base cannot be resolved" % (name, unknown)
        base, err = run_git(d, "merge-base", "HEAD", ref)
        if err is not None:
            return None, "repo %s: git merge-base HEAD %s failed: %s" % (name, ref, err)
        diff, err = run_git(d, "diff", "--name-only", "--no-renames", trim_space(base) + "..HEAD")
        if err is not None:
            return None, "repo %s: git diff --name-only failed: %s" % (name, err)
        for p in diff.split("\n"):
            p = trim_space(p)
            if p:
                out.setdefault(name, []).append(p)
    return out, ""


def clean_repo_path(v: Any) -> str:
    s = trim_space(v) if isinstance(v, str) else ""
    if not s:
        return ""
    s = gotext.path_clean(s)
    if s.startswith("repos/"):
        s = s[len("repos/"):]
    return s


def repo_trees(repos_dir: str, changed: Optional[Dict[str, List[str]]]) -> Tuple[Optional[Dict[str, Dict[str, Any]]], str]:
    """Each changed repo's nested project roots and the files its committed
    trees (the change base's and HEAD's) hold: the context a plan's
    subproject-relative paths resolve against. Only committed trees count —
    an untracked conf neither makes a root nor moves one. (None, why) when
    a tree cannot be read."""
    capsule_dir = os.path.dirname(os.path.abspath(repos_dir))
    out: Dict[str, Dict[str, Any]] = {}
    for name in sorted(changed or {}):
        d = os.path.join(repos_dir, name)
        ref, unknown = base_ref(capsule_dir, d)
        if not ref:
            return None, "repo %s: %s, so the change base cannot be resolved" % (name, unknown)
        base, err = run_git(d, "merge-base", "HEAD", ref)
        if err is not None:
            return None, "repo %s: git merge-base HEAD %s failed: %s" % (name, ref, err)
        files: Dict[str, bool] = {}
        for commit in (trim_space(base), "HEAD"):
            listed, err = run_git(d, "ls-tree", "-r", "-z", "--name-only", commit)
            if err is not None:
                return None, "repo %s: %s" % (name, err)
            for p in listed.split("\x00"):
                if p:
                    files[p] = True
        suffix = "/.polyforge/verify-scope.conf"
        roots = sorted({p[: -len(suffix)] for p in files if p.endswith(suffix)})
        out[name] = {"files": set(files), "roots": roots}
    return out, ""


def declared_identities(d: str, repos: Sequence[str],
                        trees: Optional[Dict[str, Dict[str, Any]]]) -> List[str]:
    """The identities a plan declaration names besides itself: a path
    relative to a nested project root names that root's file when exactly
    one root of its repository (or of the repository its `<repo>/` prefix
    names) holds it. A path that is itself a repository-root file names
    only that file — the explicit path wins — and one no single root holds
    names nothing, so an ambiguous relative path authorizes no file."""
    if trees is None:
        return []
    scope, rel = "", d
    for name in repos:
        if d.startswith(name + "/"):
            scope, rel = name, d[len(name) + 1:]
            break
    out: List[str] = []
    for name in ([scope] if scope else list(repos)):
        t = trees.get(name) or {}
        files = t.get("files") or set()
        canonical = ""
        if rel in files:
            canonical = rel
        else:
            hits = [r + "/" + rel for r in t.get("roots") or [] if (r + "/" + rel) in files]
            if len(hits) == 1:
                canonical = hits[0]
        if canonical:
            out.append(name + "/" + canonical if scope else canonical)
    return out


def declaration_changed(d: str, touched: Collection[str], repos: Sequence[str],
                        trees: Optional[Dict[str, Dict[str, Any]]]) -> bool:
    """Whether a declared path's file (its explicit identity or the one
    nested root that owns it) is in the changed set."""
    return d in touched or any(c in touched for c in declared_identities(d, repos, trees))


def fold_plan_conformance(touched_files: Sequence[Any], authored: Sequence[str],
                          changed: Optional[Dict[str, List[str]]], unavailable: str,
                          trees: Optional[Dict[str, Dict[str, Any]]] = None) -> Dict[str, Any]:
    """The pure fold: the declared set against the changed files, a
    declaration's subproject-relative identity resolved through `trees`
    (the changed repos' committed trees; None = no nested roots, the old
    repository-root-only reading). The answer's lists are None where the
    Go fold left them nil."""
    obligations_out: List[Dict[str, Any]] = []
    pc: Dict[str, Any] = {"unavailable": unavailable, "declared_writes": None, "undeclared": None,
                          "unchanged_obligations": None, "unchanged_writes": None, "released": None}
    declared: Dict[str, bool] = {}
    writes: List[str] = []
    obligations: List[str] = []
    parents: Dict[str, List[str]] = {}
    for it in touched_files:
        f = it if isinstance(it, dict) else {}
        if f.get("intent") != "write":
            continue
        p = clean_repo_path(f.get("path"))
        if not p:
            continue
        dw: Dict[str, Any] = {"path": p}
        obs: List[Dict[str, Any]] = []
        lst = f.get("coupled_obligations")
        for o in lst if isinstance(lst, list) else []:
            om = o if isinstance(o, dict) else {}
            if om.get("none") is True:
                r = om.get("reason")
                dw["none_reason"] = r if isinstance(r, str) else ""
                continue
            op = clean_repo_path(om.get("path"))
            if op:
                parents.setdefault(op, []).append(p)
                note = om.get("note")
                ob: Dict[str, Any] = {"path": op}
                if isinstance(note, str) and note:
                    ob["note"] = note
                obs.append(ob)
                if not declared.get(op):
                    obligations.append(op)
                declared[op] = True
        out_w: Dict[str, Any] = {"path": p}
        if obs:
            out_w["obligations"] = obs
        if dw.get("none_reason"):
            out_w["none_reason"] = dw["none_reason"]
        obligations_out.append(out_w)
        if not declared.get(p):
            writes.append(p)
        declared[p] = True
    if obligations_out:
        pc["declared_writes"] = obligations_out
    for a in authored:
        p = clean_repo_path(a)
        if p:
            declared[p] = True
    if unavailable:
        return pc
    changed = changed or {}
    repos = sorted(changed)
    for d in list(declared):
        for c in declared_identities(d, repos, trees):
            declared[c] = True
    touched = set()
    undeclared: List[str] = []
    for name in repos:
        for p in changed[name]:
            touched.add(p)
            touched.add(name + "/" + p)
            if declared.get(p) or declared.get(name + "/" + p):
                continue
            undeclared.append(name + "/" + p if len(repos) > 1 else p)
    released: List[str] = []
    unchanged_obligations: List[str] = []
    for p in obligations:
        if declaration_changed(p, touched, repos, trees):
            continue
        if not any(declaration_changed(w, touched, repos, trees) for w in parents.get(p, [])):
            released.append("`%s` — lapsed: no write that declares it is in the diff" % p)
        else:
            unchanged_obligations.append(p)
    unchanged_writes = [p for p in writes if not declaration_changed(p, touched, repos, trees)]
    pc["undeclared"] = undeclared or None
    pc["unchanged_obligations"] = unchanged_obligations or None
    pc["unchanged_writes"] = unchanged_writes or None
    pc["released"] = released or None
    return pc


def conformant(pc: Dict[str, Any]) -> bool:
    return (not pc["unavailable"] and not pc["undeclared"]
            and not pc["unchanged_obligations"] and not pc.get("unmapped_decided"))


def plan_touched_files(md: str) -> List[Dict[str, Any]]:
    """A develop plan's `## Units` declarations in the plan step's
    touched_files shape (the whole plan without a `## Units` heading)."""
    lines = md.split("\n")
    frm, to = 0, len(lines)
    for i, line in enumerate(lines):
        if _UNITS_HEADING.search(trim_space(line)):
            frm, to = i + 1, len(lines)
            for j in range(i + 1, len(lines)):
                s = trim_space(lines[j])
                if s.startswith("## ") or s.startswith("# "):
                    to = j
                    break
            break
    out: List[Dict[str, Any]] = []
    last: List[Dict[str, Any]] = []
    for line in lines[frm:to]:
        kv = plan_line(line)
        if kv is None:
            continue
        key, val = kv
        if key == "touched files":
            last = []
            for e in split_plan_entries(val):
                path, paren = plan_entry(e)
                if not path or gotext.equal_fold(e.strip("() "), "no file edits"):
                    continue
                intent = "read" if gotext.equal_fold(paren, "read") else "write"
                f: Dict[str, Any] = {"path": path, "intent": intent}
                out.append(f)
                if intent == "write":
                    last.append(f)
        elif key == "coupled obligations":
            obs: Optional[List[Dict[str, Any]]] = None
            v = trim_space(trim_space(val).strip("`"))
            if _NONE_DECL.search(v):
                obs = [{"none": True, "reason": trim_space(v[4:]).lstrip("—-–:, ")}]
            else:
                for e in split_plan_entries(val):
                    path, note = plan_entry(e)
                    if path:
                        obs = obs or []
                        obs.append({"path": path, "note": note})
            for f in last:
                f["coupled_obligations"] = obs
    return out


def plan_line(line: str) -> Optional[Tuple[str, str]]:
    t = trim_space(line).lstrip("-*+ ").lstrip("*_")
    k, sep, v = t.partition(":")
    if not sep:
        return None
    k = gotext.to_lower(trim_space(k).strip("*_"))
    if k not in ("touched files", "coupled obligations"):
        return None
    return k, trim_space(v).lstrip("*_ ")


def split_plan_entries(v: str) -> List[str]:
    out = []
    depth, tick, start = 0, False, 0
    for i, r in enumerate(v):
        if r == "`":
            tick = not tick
        elif r == "(" and not tick:
            depth += 1
        elif r == ")" and not tick and depth > 0:
            depth -= 1
        elif r == "," and not tick and depth == 0:
            out.append(trim_space(v[start:i]))
            start = i + 1
    out.append(trim_space(v[start:]))
    return out


def plan_entry(e: str) -> Tuple[str, str]:
    path = ""
    i = e.find("`")
    if i >= 0:
        j = e.find("`", i + 1)
        if j >= 0:
            path = e[i + 1:j]
    if not path:
        fs = fields(e)
        if fs and not fs[0].startswith("("):
            path = fs[0]
    paren = ""
    i = e.find("(")
    if i >= 0:
        j = e.rfind(")")
        if j > i:
            paren = trim_space(e[i + 1:j])
    return trim_space(path), paren


# ---------------------------------------------------------------------------
# the ticket's decided rulings (## 已定)

WORK_ITEM_DOC = "runtime-state/work-item.json"
_DECIDED_SECTION = "## 已定"
_DECIDED_HEADING = "## 已定对照"
_DECIDED_ITEM = re.compile(r"^(?:[-*+]|\d{1,9}[.)])\s+(.+)$", re.ASCII)
_DECIDED_MAP_LINE = re.compile(r"^已定\s*(\d{1,9})\s*[:\uff1a]\s*(.*)$", re.ASCII)
_BOLD_ID = re.compile(r"\*\*([^*\n]+)\*\*", re.ASCII)


def _md_section(md: str, heading: str) -> Optional[List[str]]:
    """One `##` section's content lines, or None when the plan carries
    no such heading (the section runs to the next `## `/`# ` heading).
    A heading is a line starting with the given text, so `## 已定` also
    takes `## 已定（补充）` while `### 已定` and a mid-line mention are
    not headings."""
    lines = md.split("\n")
    for i, line in enumerate(lines):
        if line.startswith(heading):
            out: List[str] = []
            for j in range(i + 1, len(lines)):
                if lines[j].startswith("## ") or lines[j].startswith("# "):
                    break
                out.append(lines[j])
            return out
    return None


def work_item_content(capsule_dir: str) -> Tuple[str, str, str]:
    """The ticket's verbatim content and how it was read: (content,
    state, error). State "" the file was read, `absent` the daemon has
    not materialized it (treated as no decided ruling); error "" or why
    the run must not judge (unreadable, not valid JSON, not the JSON
    object expected)."""
    try:
        with open(os.path.join(capsule_dir, WORK_ITEM_DOC), "rb") as f:
            doc = json.loads(f.read().decode("utf-8", "replace"))
    except FileNotFoundError:
        return "", "absent", ""
    except OSError as err:
        return "", "", gotext.os_error("open", err)
    except ValueError as err:
        return "", "", "not valid JSON: %s" % err
    if not isinstance(doc, dict):
        return "", "", "not the JSON object expected"
    content = doc.get("content")
    return (content if isinstance(content, str) else ""), "", ""


def decided_items(content: str) -> List[Dict[str, Any]]:
    """Every decided ruling the ticket's content carries: each item of
    every section opening `## 已定`, numbered across the sections in
    order of appearance (a top-level list item, its indented children
    and continuation lines folded into it; a non-empty paragraph that
    is no list is one item, so prose rulings cannot slip past)."""
    out: List[List[str]] = []
    section = False
    cur = -1
    for line in content.split("\n"):
        if line.startswith(_DECIDED_SECTION):
            section, cur = True, -1
            continue
        if line.startswith("## ") or line.startswith("# "):
            section, cur = False, -1
            continue
        if not section:
            continue
        t = line.strip()
        if not t:
            cur = -1
            continue
        m = _DECIDED_ITEM.match(line)
        if m is not None:
            out.append([m.group(1)])
            cur = len(out) - 1
        elif cur >= 0:
            out[cur].append(t)
        else:
            out.append([t])
            cur = len(out) - 1
    items: List[Dict[str, Any]] = []
    for lines in out:
        text = " ".join(" ".join(lines).split())
        if text:
            items.append({"n": len(items) + 1, "text": text})
    return items


def decided_mapping(plan_md: str) -> Optional[Dict[int, Dict[str, Any]]]:
    """The plan's `## 已定对照` section: decided n -> what the plan maps
    it to (its unit ids, or `none — <reason>`). None when the plan
    carries no such section (a ticket without a decided ruling asks
    for none). An entry no unit or reason fills is kept as it stands —
    the fold names its ruling unmapped."""
    lines = _md_section(plan_md, _DECIDED_HEADING)
    if lines is None:
        return None
    mapping: Dict[int, Dict[str, Any]] = {}
    for line in lines:
        t = trim_space(line).lstrip("-*+ ").strip()
        m = _DECIDED_MAP_LINE.match(t)
        if m is None:
            continue
        rest = trim_space(m.group(2))
        n = int(m.group(1))
        if _NONE_DECL.search(rest):
            mapping[n] = {"none": True, "reason": trim_space(trim_space(rest[4:]).lstrip("\u2014-\u2013:, \u3010 \u3011"))}
        else:
            mapping[n] = {"units": [u for u in (trim_space(p).strip("`*_") for p in rest.split(",")) if u]}
    return mapping


def decided_targets(decls: Sequence[Dict[str, Any]], plan_md: str) -> List[str]:
    """The unit ids a decided ruling may name: units.json's own ids, or
    — no units file — the bold ids of the plan's `## Units`."""
    ids = {trim_space(d.get("id", "")) for d in decls}
    ids.discard("")
    if not ids:
        lines = _md_section(plan_md, "## Units") or []
        ids = {m.group(1).strip() for m in _BOLD_ID.finditer("\n".join(lines))}
        ids.discard("")
    return sorted(ids)


def fold_decided(items: Sequence[Dict[str, Any]], mapping: Optional[Dict[int, Dict[str, Any]]],
                 targets: Sequence[str]) -> List[Dict[str, Any]]:
    """Each decided ruling the plan leaves unmapped: its number, its
    text and why (no mapping section, not mapped, `none` without a
    reason, or an id no unit of the plan or units.json carries)."""
    out: List[Dict[str, Any]] = []
    for it in items:
        n = it.get("n")
        m = (mapping or {}).get(n) if isinstance(n, int) else None
        if m is None:
            why = ("the plan carries no `## 已定对照` section" if mapping is None
                   else "not mapped to a unit or a reason")
        elif m.get("none"):
            why = "" if m.get("reason") else "mapped `none` without a reason"
        else:
            bad = [u for u in m.get("units") or [] if u not in targets]
            why = ("names %s — no unit of the plan or units.json carries it" % bad[0]) if bad else ""
        if why:
            out.append({"n": n, "text": it.get("text", ""), "why": why})
    return out


def _decided_note(items: Sequence[Dict[str, Any]], unmapped: Sequence[Dict[str, Any]]) -> str:
    """The summary's decided segment: empty when the ticket carries no
    decided ruling; the unmapped rulings named (their number and text)
    when any; the mapped count when all are."""
    if not items:
        return ""
    if unmapped:
        return "; %d of %d decided ruling(s) unmapped — %s" % (
            len(unmapped), len(items),
            "; ".join(clip_list(["已定 %d (%s): %s" % (u["n"], clip_runes(u["text"], 64), u["why"])
                                      for u in unmapped], 3)))
    return "; %d decided ruling(s), all mapped" % len(items)


# ---------------------------------------------------------------------------
# carries


class Binding:
    """A unit's recorded run in a repo (units.json `run`, its argv joined);
    the words of its command may name a suite."""

    def __init__(self, repo: str, command: str) -> None:
        self.repo = repo
        self.command = command


class CarriesRoot:
    """One project root's conf facts, read at the diff base."""

    def __init__(self, d: str) -> None:
        self.dir = d
        # analyzer: npm, python, rust or go; "" none; "?" the manifests decide
        self.analyzer = "?"
        self.suite_glob: List[str] = []
        self.excludes: List[str] = []
        self.forced: List[str] = []
        self.runners: Dict[str, bool] = {}
        self.graph: Optional[Dict[str, bool]] = None

    def rel(self, p: str) -> Tuple[str, bool]:
        if not self.dir:
            return p, True
        if p.startswith(self.dir + "/"):
            return p[len(self.dir) + 1:], True
        return p, False

    def label(self) -> str:
        return self.dir + "/" if self.dir else "the repo root"

    def excluded(self, rel: str) -> bool:
        return globs_match_path_or_base(self.excludes, rel)

    def forces_full(self, rel: str) -> bool:
        if rel == VERIFY_SCOPE_CONF or globs_match_path_or_base(self.forced, rel):
            return True
        base = gotext.path_base(rel)
        a = self.analyzer
        if a == "go":
            return rel in ("go.mod", "go.sum")
        if a == "npm":
            if rel in ("package.json", "package-lock.json", "npm-shrinkwrap.json", "tsconfig.json"):
                return True
            return (goglob.case_match("tsconfig.*", base) or goglob.case_match("eslint.config.*", base)
                    or base == ".eslintrc" or goglob.case_match(".eslintrc.*", base))
        if a == "python":
            if rel in ("pyproject.toml", "setup.py", "setup.cfg", "pytest.ini", "tox.ini"):
                return True
            return goglob.case_match("requirements*.txt", rel) or base == "conftest.py"
        if a == "rust":
            if rel in ("Cargo.toml", "Cargo.lock", "build.rs", "rust-toolchain", "rust-toolchain.toml"):
                return True
            return rel.startswith(".cargo/")
        return False

    def has_carries_layer(self) -> bool:
        return self.analyzer in ("npm", "python", "rust")

    def is_suite(self, rel: str) -> bool:
        if not self.has_carries_layer():
            return False
        found = False
        if self.suite_glob:
            for g in self.suite_glob:
                found = found or goglob.case_match(g, rel)
        else:
            d, base = gotext.path_dir(rel), gotext.path_base(rel)
            if self.analyzer == "npm":
                found = d == "e2e" and base.endswith(".mjs")
            elif self.analyzer == "python":
                found = ((rel.startswith("e2e/") or rel.startswith("tests/e2e/")) and base.endswith(".py")
                         and (base.startswith("test_") or base.endswith("_test.py")))
            elif self.analyzer == "rust":
                found = d == "tests" and base.endswith(".rs")
        return found and not self.excluded(rel) and not self.runners.get(rel, False)


PACKAGE_JSON = gd.Struct({"scripts": gd.Map(gd.ANY)})


def read_carries_root(d: str, conf: str, read: Callable[[str], str]) -> CarriesRoot:
    """A root's carries keys from its conf text, as the engine reads them."""
    root = CarriesRoot(d)
    runner_line = ""
    for line in conf.split("\n"):
        line = line.lstrip(" \t\r\v\f")
        if not line or line.startswith("#"):
            continue
        key, sep, val = line.partition("=")
        if not sep:
            continue
        v = val.rstrip(" \t\r\v\f")
        if key == "stack":
            if root.analyzer == "?":
                if v in ("go", "npm", "python", "rust"):
                    root.analyzer = v
                elif v == "none":
                    root.analyzer = ""
        elif key == "suite_glob":
            if v:
                root.suite_glob.append(v)
        elif key == "exclude":
            if val:
                root.excludes.append(val)
        elif key == "forced_full":
            if val:
                root.forced.append(val)
        elif key == "e2e_runner":
            if not runner_line:
                runner_line = v
    words = fields(runner_line)
    if len(words) >= 3 and words[0] == "npm" and words[1] == "run":
        try:
            pkg, err = gd.decode(loads(read("package.json")), PACKAGE_JSON)
        except ValueError:
            pkg, err = None, "not JSON"
        if err is None and pkg is not None:
            cmd = (pkg["scripts"] or {}).get(words[2])
            if isinstance(cmd, str):
                words += fields(cmd)
    for w in words:
        if w.startswith("./"):
            w = w[2:]
        if w:
            root.runners[w] = True
    return root


def globs_match_path_or_base(globs: Sequence[str], rel: str) -> bool:
    base = gotext.path_base(rel)
    return any(goglob.case_match(g, rel) or goglob.case_match(g, base) for g in globs)


def diff_name_status(out: str) -> Tuple[List[str], List[str], Dict[str, bool]]:
    """`git diff --name-status -z -M`: every touched path (a rename's both
    sides), the paths present at HEAD and those added."""
    added: Dict[str, bool] = {}
    touched: List[str] = []
    present: List[str] = []
    f = (out[:-1] if out.endswith("\x00") else out).split("\x00")
    i = 0
    while i < len(f):
        st = f[i]
        if not st:
            i += 1
            continue
        if st[0] in "RC":
            if i + 2 >= len(f):
                break
            touched += [f[i + 1], f[i + 2]]
            present.append(f[i + 2])
            i += 3
            continue
        if i + 1 >= len(f):
            break
        p = f[i + 1]
        touched.append(p)
        if st[0] != "D":
            present.append(p)
        if st[0] == "A":
            added[p] = True
        i += 2
    return touched, present, added


def _bound_word(c: str) -> bool:
    return ("a" <= c <= "z") or ("A" <= c <= "Z") or ("0" <= c <= "9") or c in "._/-"


def suite_bound(bindings: Sequence[Binding], repo: str, p: str, rel: str) -> bool:
    for b in bindings:
        if b.repo != repo:
            continue
        cur: List[str] = []
        words = []
        for c in b.command:
            if _bound_word(c):
                cur.append(c)
            elif cur:
                words.append("".join(cur))
                cur = []
        if cur:
            words.append("".join(cur))
        for w in words:
            if w.startswith("./"):
                w = w[2:]
            if w == p or w == rel:
                return True
    return False


_JS_IMPORT = re.compile(
    "(from|import|require)" + _POSIX_SPACE + r"*\(?" + _POSIX_SPACE + r"*['\"](\.\.?/[^'\"]+)['\"]", re.ASCII
)
_PY_IMPORT = re.compile(r"^[ \t]*import[ \t]+", re.ASCII)
_PY_FROM = re.compile(r"^[ \t]*from[ \t]+([.A-Za-z0-9_]+)[ \t]+import[ \t]+", re.ASCII)
_PY_MOD = re.compile(r"[A-Za-z_][A-Za-z0-9_.]*", re.ASCII)
_PY_NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_]*", re.ASCII)
_RS_MOD = re.compile(r"^[ \t]*(pub(\([^)]*\))?[ \t]+)?mod[ \t]+([A-Za-z_][A-Za-z0-9_]*)[ \t]*;", re.ASCII)
_RS_TOP_TEST = re.compile(r"tests/[^/]*\.rs", re.ASCII)


def js_module(f: str) -> bool:
    return gotext.path_ext(f) in (".mjs", ".js", ".cjs", ".ts", ".tsx", ".mts", ".cts", ".jsx")


def parent_dir(p: str) -> str:
    i = p.rfind("/")
    return p[:i] if i >= 0 else ""


def norm_rel(d: str, spec: str) -> str:
    segs: List[str] = []
    for s in (d + "/" + spec).split("/"):
        if s in ("", "."):
            continue
        if s == "..":
            if not segs:
                return ""
            segs.pop()
            continue
        segs.append(s)
    return "/".join(segs)


def js_imports(f: str, lines: Sequence[str], exists: Callable[[str], bool]) -> List[str]:
    out = []
    for line in lines:
        for m in _JS_IMPORT.finditer(line):
            t = norm_rel(parent_dir(f), m.group(2))
            if not t:
                continue
            for c in (t, t + ".mjs", t + ".js", t + ".cjs", t + ".ts", t + ".tsx", t + ".mts", t + ".jsx",
                      t + "/index.mjs", t + "/index.js", t + "/index.ts", t + "/index.tsx"):
                if exists(c):
                    out.append(c)
                    break
    return out


def _first_word(s: str) -> str:
    s = s.lstrip(" \t")
    for i, c in enumerate(s):
        if c in " \t":
            return s[:i]
    return s


def py_imports(f: str, lines: Sequence[str], exists: Callable[[str], bool]) -> List[str]:
    d = parent_dir(f)

    def res(p: str) -> str:
        if exists(p + ".py"):
            return p + ".py"
        if exists(p + "/__init__.py"):
            return p + "/__init__.py"
        return ""

    out: List[str] = []

    def emit(r: str) -> None:
        if r and r != f:
            out.append(r)

    def absimp(m: str) -> None:
        p = m.replace(".", "/")
        r = res(p)
        if not r:
            r = res("src/" + p)
        if not r and d:
            r = res(d + "/" + p)
        emit(r)

    for line in lines:
        i = line.find("#")
        if i >= 0:
            line = line[:i]
        m = _PY_IMPORT.search(line)
        if m:
            for part in line[m.end():].split(","):
                part = _first_word(part)
                if _PY_MOD.fullmatch(part):
                    absimp(part)
            continue
        mf = _PY_FROM.search(line)
        if mf is None:
            continue
        base = mf.group(1)
        names = []
        rest = line[len(mf.group(0)):].replace("(", " ").replace(")", " ").replace("\\", " ")
        for nm in rest.split(","):
            nm = _first_word(nm)
            if _PY_NAME.fullmatch(nm):
                names.append(nm)
        if not base.startswith("."):
            absimp(base)
            for nm in names:
                absimp(base + "." + nm)
            continue
        mod = base.lstrip(".")
        pdir, ok = d, True
        for _ in range(1, len(base) - len(mod)):
            if not pdir:
                ok = False
                break
            pdir = parent_dir(pdir)
        if not ok:
            continue  # climbs out of the root: unresolvable
        prefix = pdir + "/" if pdir else ""
        mod = mod.replace(".", "/")
        if mod:
            r = res(prefix + mod)
            if not r:
                continue
            emit(r)
            for nm in names:
                emit(res(prefix + mod + "/" + nm))
            continue
        for nm in names:
            emit(res(prefix + nm))
        emit(res(prefix + "__init__"))
    return out


def rs_mods(f: str, lines: Sequence[str], exists: Callable[[str], bool]) -> List[str]:
    cdir = f[:-3] if f.endswith(".rs") else f
    b = gotext.path_base(f)
    if b in ("lib.rs", "main.rs", "mod.rs") or _RS_TOP_TEST.fullmatch(f):
        cdir = parent_dir(f)
    prefix = cdir + "/" if cdir else ""
    out = []
    for line in lines:
        m = _RS_MOD.search(line)
        if m is None:
            continue
        name = m.group(3)
        if exists(prefix + name + ".rs"):
            out.append(prefix + name + ".rs")
        elif exists(prefix + name + "/mod.rs"):
            out.append(prefix + name + "/mod.rs")
    return out


def _is_word_start(s: str) -> bool:
    c = s[0]
    return c == "_" or "0" <= c <= "9" or "a" <= c <= "z" or "A" <= c <= "Z"


def carries_header(src: str) -> Tuple[List[str], bool]:
    """A suite's opening comment block parsed like the engine: every
    `carries:` line's globs; malformed for an empty value or a `carries`
    line without its colon."""
    globs: List[str] = []
    malformed = False
    for line in src.split("\n"):
        t = trim_space(line)
        if not t:
            continue
        if not t.startswith("//") and not t.startswith("#"):
            break
        c = t.lstrip("/#")
        if c.startswith("!"):
            c = c[1:]
        c = c.lstrip(" \t")
        if not c.startswith("carries"):
            continue
        rest = c[len("carries"):]
        r = rest.lstrip(" \t")
        if r.startswith(":"):
            v = r[1:]
            fs = [x for x in re.split(r"[, \t\r]", v) if x]
            if not fs:
                malformed = True
            globs += fs
            continue
        if not rest or (rest[0] != "-" and not _is_word_start(rest)):
            malformed = True
    return globs, malformed


def carries_doc_path(rel: str) -> bool:
    if gotext.path_ext(rel) in (".md", ".markdown", ".rst", ".txt"):
        return True
    return rel.startswith("docs/") or rel.startswith("doc/")


def matches_any(globs: Sequence[str], paths: Sequence[str]) -> bool:
    return any(goglob.case_match(g, p) for g in globs for p in paths)


# ---------------------------------------------------------------------------
# micro bounds

MICRO_HARD_EXCLUDED = ("AGENTS.md", "CLAUDE.md")
MICRO_REASON_HEAD = "out of bounds for this verification-less lane: "


def micro_decls(conf: str) -> Tuple[List[str], List[str]]:
    """A conf's micro_path= and micro_check= lines (the engine's rules)."""
    paths: List[str] = []
    checks: List[str] = []
    for line in conf.split("\n"):
        line = line.lstrip(" \t")
        if not line or line.startswith("#"):
            continue
        key, sep, val = line.partition("=")
        if not sep:
            continue
        if key == "micro_path":
            val = val.rstrip(" \t\r")
            if not micro_path_valid(val) or val in paths:
                continue
            paths.append(val)
        elif key == "micro_check":
            val = val.rstrip("\r")
            if not trim_space(val) or val.startswith("$(") or val.startswith("`"):
                continue
            checks.append(val)
    return paths, checks


def micro_path_valid(p: str) -> bool:
    if not trim_space(p) or p.startswith("/") or p.startswith("./"):
        return False
    return ".." not in p.split("/")


def changed_paths_z(out: str) -> List[str]:
    f = (out[:-1] if out.endswith("\x00") else out).split("\x00")
    paths: List[str] = []

    def add(p: str) -> None:
        if p and p not in paths:
            paths.append(p)

    i = 0
    while i < len(f):
        status = f[i]
        if status:
            n = 2 if status[0] in "RC" else 1
            j = 0
            while j < n and i + 1 < len(f):
                i += 1
                add(f[i])
                j += 1
        i += 1
    return paths


def micro_bounds_of(repos_dir: str, evidence: Sequence[Dict[str, str]]) -> Dict[str, Any]:
    """Every task repo under repos_dir judged, and the credential plan."""
    repos_out: List[Dict[str, Any]] = []
    problems: List[str] = []

    def refuse(repo: str, why: str) -> None:
        problems.append("repos/" + repo + ": " + why)

    if not repos_dir:
        problems.append("the capsule's task repos are unknown")
    capsule_dir = os.path.dirname(os.path.abspath(repos_dir)) if repos_dir else ""
    not_judged = False
    for name in task_repo_names(repos_dir):
        d = os.path.join(repos_dir, name)
        # a fixed target that cannot name the base is not judged (exit 2,
        # its reason kept): never a bounds verdict over a stand-in
        # default branch; a capsule without a target keeps its own
        why = target_base_problem(capsule_dir, d)
        if why:
            refuse(name, "%s, so the diff cannot be read" % why)
            not_judged = True
            continue
        ref, unknown = base_ref(capsule_dir, d)
        if not ref:
            refuse(name, "%s, so the diff cannot be read" % unknown)
            continue
        base_out, err = run_git(d, "merge-base", "HEAD", ref)
        if err is not None:
            refuse(name, "the diff base (merge-base HEAD " + (ref[len("refs/remotes/"):] if ref.startswith("refs/remotes/") else ref) + ") is unreadable")
            continue
        base = trim_space(base_out)
        commits, err = run_git(d, "rev-list", base + "..HEAD")
        if err is not None:
            refuse(name, "the history beyond the diff base is unreadable")
            continue
        if not trim_space(commits):
            continue  # not touched by this change
        diff, err = run_git(d, "diff", "--name-status", "-z", "-M", base + "..HEAD")
        if err is not None:
            refuse(name, "the diff " + short(base) + "..HEAD is unreadable")
            continue
        changed = changed_paths_z(diff)
        conf, err = run_git(d, "show", base + ":" + VERIFY_SCOPE_CONF)
        if err is not None:
            refuse(name, "no " + VERIFY_SCOPE_CONF + " is readable at the diff base " + short(base)
                   + ", so the repository declares no micro_path (it is not opted in)")
            continue
        declared, checks = micro_decls(conf)
        if not declared:
            refuse(name, "its " + VERIFY_SCOPE_CONF + " at the diff base declares no micro_path (the repository is not opted in)")
            continue
        out = []
        for p in changed:
            if gotext.path_base(p) in MICRO_HARD_EXCLUDED:
                out.append(p + " (an agent-contract file, never in bounds)")
            elif not any(goglob.micro_glob_match(g, p) for g in declared):
                out.append(p)
        if out:
            refuse(name, "changed path(s) outside its declared micro_path " + gotext.quote_list(declared) + ": " + ", ".join(out))
            continue
        cmds = [{"repo": e["repo"], "command": e["command"]} for e in evidence if e["repo"] == name]
        for c in checks:
            cc = trim_space(c)
            if not any(e["command"] == cc for e in cmds):
                cmds.append({"repo": name, "command": cc})
        if not cmds:
            refuse(name, "no fast evidence command is reported or declared for it, so the delivery has nothing to re-run")
            continue
        repos_out.append({"name": name, "base": base, "changed_paths": changed or None, "declared_paths": declared, "commands": cmds})
    if not problems and not repos_out:
        problems.append("the change touches no task repository")
    if problems:
        verdict = {"in_bounds": False, "reason": MICRO_REASON_HEAD + "; ".join(problems), "repos": []}
        if not_judged:
            verdict["not_judged"] = True
        return verdict
    return {"in_bounds": True, "repos": repos_out}


# ---------------------------------------------------------------------------
# replay


# NOT_RUN_EXITS: 126 (found, not executable) and 127 (not found) — the
# command itself never ran: not judged (exit 2).
NOT_RUN_EXITS = (126, 127)

# The stack-generic rules only: a repository's own toolchain text
# (pi-web's browser preflight) is the repository's to declare, as a
# `not_runnable_rule=` line of its .polyforge/verify-scope.conf — read by
# not_runnable_rules_of from the tree a run is judged on.
#
# NOT_RUNNABLE_RULES: (toolchain, rule, one-line pattern) — a line of a
# replayed run's output by which the run is known not to have reached its
# tests' assertions (a package that did not build or set up, a compile or
# import error, a module or package not found). Such a run is not red: it
# carries no red evidence. A Go assertion's own line (`    x_test.go:12:`)
# is indented and has no column, so the compile-error rule leaves it alone.
# Each pattern is anchored at the start of the line the toolchain itself
# prints (a `go: ` or `<file>.go:L:C: ` report, a Node `Error …:` header),
# never matched anywhere in a line: an assertion message that quotes such
# a line stays red.
NOT_RUNNABLE_RULES: Tuple[Tuple[str, str, str], ...] = (
    ("go", "setup-failed", r"^FAIL\s+\S+ \[setup failed\]"),
    ("go", "build-failed", r"^FAIL\s+\S+ \[build failed\]"),
    ("go", "embed-pattern", r"^(\s+imports \S+: )?\S+\.go:\d+:\d+: pattern \S+: no matching files found$"),
    ("go", "compile-error", r"^(\./)?[^\s:]+\.go:\d+:\d+: "),
    ("go", "missing-package", r"^(go: |\S+\.go:\d+:\d+: |\s+imports \S+: )(.*: )?(cannot find package|no required module provides package)"),
    ("node", "module-not-found", r"^\s*Error \[ERR_MODULE_NOT_FOUND\]: "),
    ("node", "cannot-find", r"^\s*Error: Cannot find (module|package) '"),
    ("python", "import-error", r"^(ModuleNotFoundError|ImportError): "),
)


def not_run(exit_code: int) -> bool:
    """126 (found, not executable) or 127 (not found): it never ran."""
    return exit_code in NOT_RUN_EXITS


def replay_end_line(unit_id: str, rr: Mapping[str, Any]) -> str:
    """The end line of one unit's replay (its `replaying` line opened it):
    the verdict as the run judged it, with the exit code and the duration."""
    if rr.get("not_started"):
        word = "not started"
    elif rr["timed_out"]:
        word = "killed at its time limit"
    elif not_run(rr["exit_code"]):
        word = "could not run"
    elif rr.get("not_runnable") is not None:
        word = "not runnable"
    elif rr["red"]:
        word = "red"
    else:
        word = "green"
    took = duration.format((rr["duration_ms"] * duration.MILLISECOND + duration.SECOND // 2)
                          // duration.SECOND * duration.SECOND)
    return "unit %s: replay %s (exit %d, %s)" % (unit_id, word, rr["exit_code"], took)


def replay_verdict(exit_code: int, timed_out: bool, output: str,
                   rules: Sequence[Tuple[str, str, str]] = ()) -> Tuple[str, Optional[Dict[str, str]]]:
    """A replayed run judged: ("pass", None) for exit 0; ("not_judged",
    None) when its time limit killed it or the command never ran
    (NOT_RUN_EXITS); ("not_runnable", {toolchain, rule, line}) when a line
    of its output matches a NOT_RUNNABLE_RULES pattern or one of rules — the
    repository-declared not_runnable_rule= lines of the tree the run is
    judged on (the first such line) — also when another package's
    assertions failed beside it, as nothing then shows the unit's own test
    ran; else ("red", None)."""
    if timed_out or not_run(exit_code):
        return "not_judged", None
    if exit_code == 0:
        return "pass", None
    compiled = [(t, r, re.compile(p)) for t, r, p in list(NOT_RUNNABLE_RULES) + list(rules)]
    for line in output.split("\n"):
        line = line.rstrip("\r")
        for toolchain, rule, rx in compiled:
            if rx.search(line):
                return "not_runnable", {"toolchain": toolchain, "rule": rule, "line": line}
    return "red", None


def not_runnable_rules_of(tree: str, cwd: str) -> List[Tuple[str, str, str]]:
    """The repository-declared not-runnable rules of the tree at cwd: the
    `not_runnable_rule=<toolchain>|<rule>|<pattern>` lines of the nearest
    `.polyforge/verify-scope.conf` at cwd or above (the root's without a
    nearer one) — [] when it declares none; a malformed line is skipped."""
    d = "" if cwd in ("", ".") else cwd
    rules: List[Tuple[str, str, str]] = []
    while True:
        conf = os.path.join(tree, d, VERIFY_SCOPE_CONF)
        if os.path.isfile(conf):
            try:
                text = read_text(conf)
            except OSError:
                return []
            for raw in text.split("\n"):
                line = raw.lstrip(" \t")
                if line == "" or line.startswith("#") or "=" not in line:
                    continue
                key, _, val = line.partition("=")
                if key != "not_runnable_rule":
                    continue
                toolchain, sep1, rest = val.partition("|")
                rule, sep2, pattern = rest.partition("|")
                if not (sep1 and sep2) or "" in (toolchain, rule, pattern):
                    continue
                try:
                    re.compile(pattern)
                except re.error:
                    continue
                rules.append((toolchain, rule, pattern))
            return rules
        if d == "":
            return []
        d = os.path.dirname(d)


# BASE_SETUP_RULE: the not-runnable rule of a replay whose base_setup= line
# failed (the tree could not be prepared, so the run proves nothing).
BASE_SETUP_RULE = "base-setup"


def base_setup_lines(tree: str) -> List[str]:
    """The base_setup= lines of tree's .polyforge/verify-scope.conf (the
    engine's rules: comments and empty values skipped, a value opening a
    command substitution refused); [] when there is none."""
    try:
        conf = read_text(os.path.join(tree, VERIFY_SCOPE_CONF))
    except OSError:
        return []
    out: List[str] = []
    for line in conf.split("\n"):
        line = line.lstrip(" \t")
        if not line or line.startswith("#"):
            continue
        key, sep, val = line.partition("=")
        if not sep or key != "base_setup":
            continue
        val = val.rstrip("\r")
        if not trim_space(val) or val.startswith("$(") or val.startswith("`"):
            continue
        out.append(val)
    return out


def keep_first_run(log_dir: str, log: str) -> str:
    """The first run's logs moved from log_dir to log_dir/first (the run
    replayed again writes its own there); the moved command log's path, in
    log's form ("" when there was none)."""
    first = os.path.join(log_dir, "first")
    try:
        os.makedirs(first, exist_ok=True)
        for e in os.listdir(log_dir):
            src = os.path.join(log_dir, e)
            if os.path.isfile(src):
                os.replace(src, os.path.join(first, e))
    except OSError:
        return ""
    if not log:
        return ""
    return os.path.join(os.path.dirname(log), "first", os.path.basename(log))


def run_output(capsule_dir: str, log: str) -> str:
    """A command log's output: its text without the runner's `$ <argv>` and
    `# cwd:` header ("" when there is no log)."""
    if not log:
        return ""
    try:
        text = read_text(log if os.path.isabs(log) else os.path.join(capsule_dir, log))
    except OSError:
        return ""
    lines = text.split("\n")
    head = 0
    while head < min(2, len(lines)) and (lines[head].startswith("$ ") or lines[head].startswith("# cwd: ")):
        head += 1
    return "\n".join(lines[head:])


class ReplayError(Exception):
    """An infrastructure failure of one replay: never a verdict."""


_REPLAY_TOKEN = re.compile(r"[^A-Za-z0-9._-]+", re.ASCII)
REPLAY_DIR = "pf-replay"


def replay(capsule_dir: str, unit: Unit, run: Dict[str, Any], commit: str, where: str, deadline_at: float, unit_timeout: float,
           log_dir: str, seq: int, env: Mapping[str, str], co: container.ContainerOptions,
           isolation: str) -> Dict[str, Any]:
    """The unit's run on the tree of one commit — its test commit, or a
    pre_existing_red unit's change base; its ReplayResult as the details
    carry it. ReplayError for an infrastructure failure."""
    if unit.why:
        raise ReplayError("unit %s is unresolved: %s" % (clip_text(unit.id), unit.why))
    if not run["argv"]:
        raise ReplayError("unit %s reports no run (units.json run.argv is empty): nothing to replay" % clip_text(unit.id))
    if run["repo"] != unit.repo:
        raise ReplayError("unit %s: its run names repos/%s, its commits are in repos/%s" % (clip_text(unit.id), clip_text(run["repo"]), unit.repo))
    cwd = gotext.path_clean(trim_space(run["cwd"]))
    if cwd in ("", "."):
        cwd = "."
    elif cwd.startswith("/") or cwd == ".." or cwd.startswith("../"):
        raise ReplayError("unit %s: its run's cwd %s is not a directory inside the repo" % (clip_text(unit.id), quote(clip_text(run["cwd"]))))
    repo_dir = os.path.join(capsule_dir, "repos", unit.repo)
    if not os.path.isdir(os.path.join(repo_dir, ".git")):
        raise ReplayError("repos/%s is not a clone with its own .git directory, so no replay worktree can be added under it" % unit.repo)
    clone_isolation = isolation
    if not clone_isolation:
        clone_isolation = runner.ISOLATION_CONTAINER if container.has_dockerfile_at(repo_dir, "HEAD") else runner.ISOLATION_HOST
    run_git(repo_dir, "worktree", "prune")
    token = "%d-%s-%s" % (seq, _REPLAY_TOKEN.sub("-", unit.id).strip("-"), secrets.token_hex(4))
    wt_rel = ".git/" + REPLAY_DIR + "/" + token
    wt = os.path.join(repo_dir, wt_rel)
    try:
        os.makedirs(os.path.dirname(wt), exist_ok=True)
    except OSError as err:
        raise ReplayError("repos/%s: %s" % (unit.repo, err)) from None
    _, why = run_git(repo_dir, "worktree", "add", "--detach", wt, commit, timeout=WORKTREE_TIMEOUT)
    if why is not None:
        raise ReplayError("repos/%s: the worktree of %s %s could not be added: %s" % (unit.repo, where, short(commit), why))
    try:
        workdir = wt
        if cwd != ".":
            workdir = os.path.join(wt, cwd)
            if not os.path.isdir(workdir):
                raise ReplayError("unit %s: its run's cwd %s is no directory of %s %s" % (clip_text(unit.id), cwd, where, short(commit)))
        line = gotext.shell_join(run["argv"])
        until = deadline_at
        if unit_timeout > 0:
            d = time.time() + unit_timeout
            if d < until:
                until = d
        timeout = unit_timeout if unit_timeout > 0 else until - time.time()
        # whether the unit's own limit (not the whole run's deadline) is
        # the bound that kills a hanging run — the red-state limit rule
        # judges such a kill an evidence problem (polyforge#157)
        limit_kill = unit_timeout > 0 and (time.time() + unit_timeout) <= deadline_at

        def run_in(command: str, wd: str, logs: str, limit: float) -> runner.CommandResult:
            try:
                return runner.run_command(runner.CommandOptions(
                    capsule_dir=capsule_dir, repo=unit.repo, command=command, deadline=until, timeout=limit,
                    log_dir=logs, run=seq, workdir=wd, isolation=clone_isolation, env=env, container=co,
                ))
            except runner.ExecutorError as err:
                raise ReplayError(str(err)) from None

        res = run_in(line, workdir, log_dir, timeout)
        declared = not_runnable_rules_of(wt, cwd)
        verdict, hit = replay_verdict(res.exit, res.timed_out, run_output(capsule_dir, res.log), declared)
        setup: Optional[Dict[str, Any]] = None
        lines = base_setup_lines(wt) if verdict == "not_runnable" else []
        if hit is not None and lines:
            because = hit
            setup = {"because": because, "first_log": keep_first_run(log_dir, res.log), "commands": []}
            failed = ""
            for k, command in enumerate(lines, 1):
                sres = run_in(command, wt, os.path.join(log_dir, "setup", str(k)), until - time.time())
                cmd_out: Dict[str, Any] = {"command": command, "exit_code": sres.exit, "timed_out": sres.timed_out}
                if sres.log:
                    cmd_out["log"] = sres.log
                setup["commands"].append(cmd_out)
                if sres.not_started:
                    res, verdict, hit = sres, "not_judged", None
                    break
                if sres.timed_out:
                    failed = "`%s` was killed at the time limit" % command
                elif sres.exit != 0:
                    failed = "`%s` exited %d" % (command, sres.exit)
                if failed:
                    hit = {"toolchain": because["toolchain"], "rule": BASE_SETUP_RULE, "line": failed}
                    break
            else:
                res = run_in(line, workdir, log_dir, until - time.time())
                verdict, hit = replay_verdict(res.exit, res.timed_out, run_output(capsule_dir, res.log), declared)
    finally:
        run_git(repo_dir, "worktree", "remove", "--force", wt, timeout=WORKTREE_TIMEOUT)
        shutil.rmtree(wt, ignore_errors=True)
        run_git(repo_dir, "worktree", "prune")
    out: Dict[str, Any] = {
        "exit_code": res.exit,
        "red": verdict == "red",
        "timed_out": res.timed_out,
        "commit": commit,
    }
    if verdict == "not_runnable" and hit is not None:
        out["not_runnable"] = hit
    if setup is not None:
        out["setup"] = setup
    if res.not_started:
        out["not_started"] = True
    if res.timed_out and limit_kill:
        out["limit_kill"] = True
    out["duration_ms"] = res.duration_ms
    for key, v in (("log", res.log), ("image", res.image), ("container", res.container)):
        if v:
            out[key] = v
    if res.host:
        out["host"] = True
    out["worktree"] = wt_rel
    out["cwd"] = cwd
    out["line"] = line
    return out


# ---------------------------------------------------------------------------
# the kinds


class Capsule:
    """The capsule a kind reads: its root, its repos/ and the claim's repos
    present there."""

    def __init__(self, capsule_dir: str) -> None:
        d = os.path.abspath(capsule_dir)
        if not os.path.exists(os.path.join(d, CAPSULE_JSON)):
            raise ValueError("%s is not a capsule root (%s: stat %s: no such file or directory)" % (d, CAPSULE_JSON, os.path.join(d, CAPSULE_JSON)))
        self.dir = d
        self.repos_dir = os.path.join(d, "repos")
        self.repos = [n for n in claim_repos(d) if os.path.isdir(os.path.join(self.repos_dir, n))]

    def path(self, given: str, default: str) -> str:
        return given if given else os.path.join(self.dir, default)

    def heads(self) -> Dict[str, str]:
        out = {}
        for name in self.repos:
            sha = repo_head(os.path.join(self.repos_dir, name))
            if sha:
                out[name] = sha
        return out

    def units(self, path: str, required: bool) -> Tuple[Optional[List[Dict[str, Any]]], str]:
        if not os.path.exists(path):
            if not required:
                return None, ""
            raise UnitsError("--units: stat %s: no such file or directory" % path)
        try:
            decls = read_units(path)
        except UnitsError as err:
            raise UnitsError("--units: %s" % err) from None
        return decls, rel_to(self.dir, path)


def _duration(s: str) -> int:
    try:
        return duration.parse(s)
    except ValueError as err:
        raise argparse.ArgumentTypeError(str(err)) from None


def _parser(kind: str) -> Parser:
    p = Parser(COMMAND + " " + kind)
    p.add_argument("--capsule", default=".", help="the capsule root (capsule.json, repos/, artifacts/)")
    p.add_argument("--json", action="store_true", help="print the result as one JSON object on stdout")
    p.add_argument("--out", default="", help="write the result file there (atomically)")
    p.add_argument("rest", nargs=argparse.REMAINDER, help=argparse.SUPPRESS)
    return p


def _parsed(inv: Invocation, p: Parser, args: List[str]) -> Tuple[Optional[argparse.Namespace], int]:
    ns = p.parse_args(args)
    inv.out, inv.json = ns.out, ns.json
    if ns.rest:
        return None, inv.usage("unexpected arguments [%s]" % " ".join(ns.rest))
    return ns, 0


def plan_conformance(inv: Invocation, args: List[str]) -> int:
    p = _parser(PLAN_CONFORMANCE)
    p.add_argument("--plan", default="", help="build's plan (default: the capsule's " + DEFAULT_PLAN + ")")
    p.add_argument("--units", default="", help="build's units.json, whose test files count as declared (default: the capsule's " + DEFAULT_UNITS + "; absent = none)")
    ns, code = _parsed(inv, p, args)
    if ns is None:
        return code
    try:
        c = Capsule(ns.capsule)
    except ValueError as err:
        return inv.usage(str(err))
    inv.heads = c.heads()
    plan_path = c.path(ns.plan, DEFAULT_PLAN)
    try:
        decls, units_file = c.units(c.path(ns.units, DEFAULT_UNITS), False)
    except UnitsError as err:
        return inv.usage(str(err))
    d: Dict[str, Any] = {"plan": rel_to(c.dir, plan_path)}
    if units_file:
        d["units_file"] = units_file
    pc_empty = {"declared_writes": None, "undeclared": None, "unchanged_obligations": None, "unchanged_writes": None, "released": None}
    inv.details = d
    try:
        raw = read_text(plan_path)
    except OSError as err:
        d["unavailable"] = "build's plan is unreadable: %s" % gotext.os_error("open", err)
        d.update(pc_empty)
        inv.summary = "not judged: " + d["unavailable"]
        return 2
    content, wi_state, wi_err = work_item_content(c.dir)
    if wi_err:
        d["unavailable"] = "the work item is unreadable: %s" % wi_err
        d.update(pc_empty)
        inv.summary = "not judged: " + d["unavailable"]
        return 2
    touched = plan_touched_files(raw)
    authored = unit_test_files(units_of(c.repos_dir, c.repos, decls or []))
    changed, reason = changed_files(c.repos_dir)
    trees: Optional[Dict[str, Dict[str, Any]]] = None
    if not reason:
        trees, reason = repo_trees(c.repos_dir, changed)
    pc = fold_plan_conformance(touched, authored, changed, reason, trees)
    if pc["unavailable"]:
        d["unavailable"] = pc["unavailable"]
    for k in ("declared_writes", "undeclared", "unchanged_obligations", "unchanged_writes", "released"):
        d[k] = pc[k] or []
    if pc["unavailable"]:
        inv.summary = "not judged: " + pc["unavailable"]
        return 2
    items = decided_items(content)
    unmapped = fold_decided(items, decided_mapping(raw), decided_targets(decls or [], raw))
    pc["unmapped_decided"] = unmapped
    d["work_item"] = wi_state or WORK_ITEM_DOC
    d["decided"] = items
    d["unmapped_decided"] = unmapped
    if not conformant(pc):
        inv.summary = (
            "the plan and the diff differ: %d path(s) changed but undeclared, %d declared coupled obligation(s) left unchanged (%d declared write(s) left unchanged, %d lapsed)%s"
            % (len(d["undeclared"]), len(d["unchanged_obligations"]), len(d["unchanged_writes"]), len(d["released"]),
               _decided_note(items, unmapped))
        )
        return 1
    inv.summary = "the plan declares every changed path and every declared coupled obligation changed (%d declared write(s), %d left unchanged, %d lapsed%s)" % (
        len(d["declared_writes"]), len(d["unchanged_writes"]), len(d["released"]), _decided_note(items, unmapped))
    return 0


def build(inv: Invocation, args: List[str], environ: Mapping[str, str], runtime: Optional[container.ContainerRuntime]) -> int:
    p = _parser(BUILD)
    p.add_argument("--units", default="", help="build's units.json (default: the capsule's " + DEFAULT_UNITS + ")")
    p.add_argument("--replay", action="store_true", help="replay each unit's run on the tree of its test commit")
    p.add_argument("--cite", default="", help="the findings a build's decisions cite (s<n>#<k>): a test_weakened hunk it names is reported, not judged (polyforge#241)")
    p.add_argument("--isolation", default="", choices=["container", "host"], help="where a replay runs (default: the container when the repo's HEAD carries .polyforge/Dockerfile.verify, else the host)")
    p.add_argument("--unit-timeout", type=_duration, default=DEFAULT_UNIT_TIMEOUT, help="one replay's time limit (under the whole deadline; default 10m) — a unit's self-reported `timeout` in units.json is its own limit instead")
    p.add_argument("--deadline", type=_duration, default=0, help="the whole run's deadline (default: the step's tool window less two minutes)")
    p.add_argument("--log-dir", default="", help="where the replays' logs go (default: logs/ beside --out, else the capsule's runtime-state/facts/<n>)")
    ns, code = _parsed(inv, p, args)
    if ns is None:
        return code
    try:
        c = Capsule(ns.capsule)
    except ValueError as err:
        return inv.usage(str(err))
    inv.heads = c.heads()
    units_path = c.path(ns.units, DEFAULT_UNITS)
    if not os.path.exists(units_path):
        docs, _ = docs_only_change(c)
        if docs:
            inv.details = {"units_file": rel_to(c.dir, units_path), "units": [], "test_weakened": [], "docs_only": True}
            inv.summary = DOCS_ONLY_SUMMARY
            return 0
    try:
        decls_opt, units_file = c.units(units_path, True)
    except UnitsError as err:
        return inv.usage(str(err))
    decls = decls_opt or []
    units: List[Dict[str, Any]] = []
    d: Dict[str, Any] = {"units_file": units_file, "units": units, "test_weakened": []}
    inv.details = d
    resolved = units_of(c.repos_dir, c.repos, decls)
    repos: Dict[str, Repo] = {}
    problems: List[str] = []
    entries: List[Tuple[Unit, Dict[str, Any]]] = []
    bases: Dict[int, str] = {}
    for i, u in enumerate(resolved):
        bu = u.as_dict()
        commits = ""
        if u.why:
            problems.append("unit %s: %s" % (quote(clip_text(u.id)), u.why))
        else:
            if u.repo not in repos:
                repos[u.repo] = Repo(c.repos_dir, u.repo)
            if u.pre_existing_red:
                commits = repos[u.repo].check_pre_existing_commits(u.impl_commit)
            else:
                commits = repos[u.repo].check_unit_commits(u.test_commit, u.impl_commit)
            if commits:
                problems.append("unit %s (repos/%s): %s" % (quote(clip_text(u.id)), u.repo, commits))
            elif ns.replay:
                # the run declaration and a pre_existing_red unit's base
                # are judged without any replay too, so a defect in
                # either fails before one is made (r1#1: a sound unit
                # was replayed first — the #53 waste under another name)
                run = decls[i]["run"]
                if run is None or not run["argv"]:
                    problems.append("unit %s: reports no run (units.json run.argv is empty), so its red run cannot be replayed" % quote(clip_text(u.id)))
                elif run["repo"] != u.repo:
                    problems.append("unit %s: its run names repos/%s, its commits are in repos/%s" % (quote(clip_text(u.id)), clip_text(run["repo"]), u.repo))
                elif u.pre_existing_red:
                    base, why = change_base(os.path.join(c.repos_dir, u.repo))
                    if why:
                        problems.append("unit %s: the change's base is unknown, so where it was already red cannot be replayed: %s" % (quote(clip_text(u.id)), why))
                    else:
                        bases[i] = base
        if commits:
            bu["commits"] = commits
        run = decls[i]["run"]
        if run is not None:
            bu["run"] = run_json(run)
        units.append(bu)
        entries.append((u, bu))
    weakened, _ = weakened_facts(c.repos_dir, resolved, ns.cite)
    d["test_weakened"] = weakened
    if not decls:
        docs, why = docs_only_change(c)
        if docs:
            d["docs_only"] = True
            inv.summary = DOCS_ONLY_SUMMARY
            return 0
        inv.summary = "no unit is reported in %s — a build without a red-then-green unit proves nothing, and %s" % (units_file, why)
        return 1
    if problems:
        # every structural check is complete before any replay: one
        # failure among them stops the run here, nothing is replayed
        # (polyforge#53 paid five replay minutes to learn its
        # test_commit had 2 parents; the structure refusal is instant)
        inv.summary = "%d of %d unit(s) fail the test-first check: %s" % (len(problems), len(units), "; ".join(clip_list(problems, 3)))
        return 1
    if ns.replay:
        logs = ns.log_dir
        if not logs:
            if ns.out:
                logs = os.path.join(os.path.dirname(ns.out), "logs")
            else:
                try:
                    logs = layout.next_run_dir(os.path.join(c.dir, "runtime-state", "facts"))
                except OSError as err:
                    return inv.usage("no log directory: %s" % gotext.os_error("mkdir", err))
        logs = os.path.abspath(logs)
        try:
            layout.ensure_log_dir(logs)
        except OSError as err:
            return inv.usage("the log directory %s: %s" % (logs, gotext.os_error("mkdir", err)))
        window = ns.deadline if ns.deadline > 0 else deadline.default_deadline_for(environ)
        deadline_at = time.time() + window / duration.SECOND
        co = container.ContainerOptions(runtime=runtime, say=inv.say).with_defaults(environ)
        d["replay"] = {"unit_timeout": duration.format(ns.unit_timeout), "deadline": duration.format(window)}
        # the replay's place in the details: after units_file
        inv.details = d = {"units_file": d["units_file"], "replay": d["replay"], "units": units, "test_weakened": d["test_weakened"]}
        env = dict(environ)
        for i, (u, bu) in enumerate(entries):
            run = decls[i]["run"]
            commit, where = u.test_commit, "test commit"
            if u.pre_existing_red:
                commit, where = bases[i], "the change's base"
            # the replay's limit: the unit's self-reported `timeout`, else
            # the run's --unit-timeout (polyforge#157: one limit the
            # on-the-spot check and verify share)
            t = trim_space(decls[i].get("timeout", "") or "")
            limit_ns = unit_limit_ns(t, ns.unit_timeout)[0]
            inv.say("unit %s: replaying `%s` at %s %s (%d/%d)" % (u.id, gotext.shell_join(run["argv"]), where, short(commit), i + 1, len(entries)))
            try:
                rr = replay(c.dir, u, run, commit, where, deadline_at, limit_ns / duration.SECOND,
                            os.path.join(logs, "replay", str(i + 1)), i + 1, env, co, ns.isolation)
            except (KeyboardInterrupt, runner.Interrupted) as err:
                inv.summary = "interrupted while replaying unit %s (%s): nothing is proven" % (u.id, err or "interrupt")
                return 2
            except ReplayError as err:
                bu["replay_error"] = str(err)
                inv.summary = "unit %s could not be replayed (an infrastructure failure, never the unit's verdict): %s" % (u.id, err)
                return 2
            if rr.get("log"):
                log_abs = rr["log"] if os.path.isabs(rr["log"]) else os.path.join(c.dir, rr["log"])
                tail = secretpat.mask(layout.tail_lines(log_abs, OUTPUT_TAIL_LINES))
                if tail:
                    rr["output_tail"] = tail
                inv.logs.append(rr["log"])
            setup = rr.get("setup")
            if setup is not None:
                inv.logs.extend(x for x in [setup["first_log"]] + [c.get("log", "") for c in setup["commands"]] if x)
            bu["replay"] = rr
            inv.say(replay_end_line(u.id, rr))
            if rr.get("not_started"):
                inv.summary = "unit %s was not replayed: the deadline (%s) had passed" % (u.id, duration.format(window))
                return 2
            if rr["timed_out"]:
                if rr.get("limit_kill"):
                    # the red-state limit: a run killed at its own limit
                    # carries no red evidence — an evidence problem (exit 1),
                    # never the old "not judged"
                    problems.append("unit %s: %s, so no red evidence (log %s)"
                                    % (quote(clip_text(u.id)), limit_note(limit_ns), rr.get("log", "")))
                    continue
                inv.summary = ("unit %s's replay was killed with the run's window (%s) still open at its limit (%s):"
                               " the window ran out first — not judged" % (u.id, duration.format(window), duration.format(limit_ns)))
                return 2
            if not_run(rr["exit_code"]):
                inv.summary = "unit %s's run `%s` could not run at %s (exit %d: the command is missing or not executable there): not judged" % (
                    u.id, rr["line"], where, rr["exit_code"])
                return 2
            hit = rr.get("not_runnable")
            if hit is not None:
                problems.append("unit %s: its run `%s` could not run at %s %s (not runnable — %s %s: `%s`): no red evidence"
                                % (quote(clip_text(u.id)), rr["line"], where, short(commit), hit["toolchain"], hit["rule"], clip_text(hit["line"])))
                continue
            if not rr["red"]:
                if u.pre_existing_red:
                    problems.append("unit %s: its run `%s` exited 0 on the tree of the change's base %s — the test was green before the change, so it was not already red (pre_existing_red is wrong) and the unit has no red evidence"
                                    % (quote(clip_text(u.id)), rr["line"], short(commit)))
                else:
                    problems.append("unit %s: its run `%s` exited 0 on the tree of test_commit %s — the test passes before its implementation (never red, or weakened since)"
                                    % (quote(clip_text(u.id)), rr["line"], short(commit)))
    if problems:
        inv.summary = "%d of %d unit(s) fail the test-first check: %s" % (len(problems), len(units), "; ".join(clip_list(problems, 3)))
        return 1
    how = "resolve with test-first commits"
    if ns.replay:
        how = "resolve with test-first commits and replay red at their test commits (a unit declared pre_existing_red at the change's base)"
    inv.summary = "%d unit(s) %s (%d test_weakened hunk(s) to read)" % (len(units), how, len(d["test_weakened"]))
    return 0


def carries(inv: Invocation, args: List[str]) -> int:
    p = _parser(CARRIES)
    p.add_argument("--units", default="", help="build's units.json, whose runs are the bound commands (default: the capsule's " + DEFAULT_UNITS + "; absent = none)")
    ns, code = _parsed(inv, p, args)
    if ns is None:
        return code
    try:
        c = Capsule(ns.capsule)
    except ValueError as err:
        return inv.usage(str(err))
    inv.heads = c.heads()
    try:
        decls_opt, units_file = c.units(c.path(ns.units, DEFAULT_UNITS), False)
    except UnitsError as err:
        return inv.usage(str(err))
    decls = decls_opt or []
    d: Dict[str, Any] = {}
    if units_file:
        d["units_file"] = units_file
    repos_out: List[Dict[str, Any]] = []
    all_problems: List[str] = []
    d["repos"] = repos_out
    d["problems"] = all_problems
    inv.details = d
    unit_repos = {u.repo for u in units_of(c.repos_dir, c.repos, decls) if not u.why}
    bindings = [Binding(decl["run"]["repo"], gotext.shell_join(decl["run"]["argv"]))
                for decl in decls if decl["run"] is not None and decl["run"]["argv"]]
    # a fixed target that cannot name a repo's change base is not judged
    # (exit 2) — never a findings verdict over a stand-in default branch;
    # a capsule without a target keeps its own judgment
    for name in c.repos:
        why = target_base_problem(c.dir, os.path.join(c.repos_dir, name))
        if why:
            inv.summary = "not judged: repos/%s: %s, so the e2e suites this build changed cannot be judged" % (name, why)
            return 2
    for name in c.repos:
        problems = Repo(c.repos_dir, name).check_e2e_carries(name in unit_repos, bindings)
        repos_out.append({"name": name, "unit_repo": name in unit_repos, "problems": problems})
        all_problems += problems
    if all_problems:
        first = all_problems[0].split(" — ", 1)[0]
        inv.summary = "%d carries problem(s): %s" % (len(all_problems), first)
        return 1
    inv.summary = "every e2e suite this build added or changed declares carries: that covers it (%d task repo(s))" % len(c.repos)
    return 0


def _is_dir_of(repo_dir: str) -> Callable[[str], bool]:
    """Whether a cwd is a directory of repo_dir's working tree (the
    shared validator's is_dir plumbing)."""
    def is_dir(c: str) -> bool:
        return os.path.isdir(os.path.join(repo_dir, c))
    return is_dir


def _tracked_at_head(repo_dir: str) -> Callable[[str], bool]:
    """Whether a path is a tracked file of repo_dir at HEAD (the shared
    validator's git plumbing on this script's reads)."""
    def tracked(p: str) -> bool:
        return run_git(repo_dir, "cat-file", "-e", "HEAD:" + p)[1] is None
    return tracked


def _body_at_head(repo_dir: str) -> Callable[[str], str]:
    """A file's body at repo_dir's HEAD ("" when it cannot be read)."""
    def body_of(p: str) -> str:
        out, err = run_git(repo_dir, "show", "HEAD:" + p)
        return out if err is None else ""
    return body_of


def analysis(inv: Invocation, args: List[str], environ: Mapping[str, str],
             runtime: Optional[container.ContainerRuntime]) -> int:
    """The build close's own check of the change analysis: the one shared
    validator (pfstep/analysis.py) — static per taken entry, then the
    entry's run judged by its marker, one execution per distinct run."""
    p = _parser(ANALYSIS)
    p.add_argument("--analysis", default="", help="build's change analysis (default: the capsule's " + DEFAULT_ANALYSIS + ")")
    p.add_argument("--unit-timeout", type=_duration, default=DEFAULT_UNIT_TIMEOUT, help="one listed test's time limit (default 10m)")
    p.add_argument("--deadline", type=_duration, default=0, help="the whole run's deadline (default: the step's tool window less two minutes)")
    p.add_argument("--log-dir", default="", help="where the runs' logs go (default: logs/ beside --out, else the capsule's runtime-state/facts/<n>)")
    ns, code = _parsed(inv, p, args)
    if ns is None:
        return code
    try:
        c = Capsule(ns.capsule)
    except ValueError as err:
        return inv.usage(str(err))
    inv.heads = c.heads()
    path = c.path(ns.analysis, DEFAULT_ANALYSIS)
    rel = rel_to(c.dir, path)
    entries: List[Dict[str, Any]] = []
    d: Dict[str, Any] = {"analysis_file": rel, "entries": entries, "cut": [], "selected": []}
    inv.details = d
    try:
        an = read_analysis(path)
    except ValueError as err:
        inv.summary = "not judged: %s is unusable: %s" % (rel, err)
        return 2
    taken, cut = an.taken()
    d["supplement_limit"] = an.limit
    d["cut"] = [{"id": ad.id, "repo": ad.repo,
                 "note": "listed after the analysis's first %d (its supplement cap): not run" % an.limit}
                for ad in cut]
    problems: List[str] = []
    # the machine selection records the analysis carries: the one shared
    # validator (the same rules verification's --analysis check runs),
    # judged statically — the record's own evidence is its run's
    # (pfstep/analysis.selected_problem). Whether a touched repo carries
    # one at all is no machine question here: the build step's own text
    # demands the record and review judges its absence (the owner's Q1
    # ruling: rule-constrained, never a hard gate) — a full-only repo
    # (its light selection falls back to the full tier) has no record to
    # carry and no red to answer for.
    have = set(c.repos)
    for name in sorted(an.selected):
        sel = an.selected[name]
        srec: Dict[str, Any] = {"repo": name}
        if name not in have:
            srec["status"], srec["problem"] = "fail", unknown_repo_problem(name)
        else:
            srec["head"], srec["selection"] = sel.head, sel.status
            problem = selected_problem(sel, repo_head(os.path.join(c.repos_dir, name)))
            if problem:
                srec["status"], srec["problem"] = "fail", problem
            else:
                srec["status"] = "pass"
        d["selected"].append(srec)
        if srec["status"] == "fail":
            problems.append("%s:selected: %s" % (name, srec["problem"]))
    # the logs, the deadline and the runs — only when an entry will run
    runs = [ad for ad in taken if ad.repo in c.repos]
    logs = ns.log_dir
    if runs and not logs:
        if ns.out:
            logs = os.path.join(os.path.dirname(ns.out), "logs")
        else:
            try:
                logs = layout.next_run_dir(os.path.join(c.dir, "runtime-state", "facts"))
            except OSError as err:
                return inv.usage("no log directory: %s" % gotext.os_error("mkdir", err))
    window = ns.deadline if ns.deadline > 0 else deadline.default_deadline_for(environ)
    deadline_at = time.time() + window / duration.SECOND
    co = container.ContainerOptions(runtime=runtime, say=inv.say).with_defaults(environ)
    env = dict(environ)
    executed: Dict[Tuple[str, str, str], Dict[str, Any]] = {}
    by_run: Dict[Tuple[str, str, str], str] = {}
    seq = 0
    for ad in taken:
        rec: Dict[str, Any] = {"id": ad.id, "repo": ad.repo, "file": ad.file}
        if ad.name:
            rec["name"] = ad.name
        if ad.marker:
            rec["marker"] = ad.marker
        rec["argv"] = list(ad.argv)
        entries.append(rec)
        if ad.repo not in c.repos:
            rec["status"] = "fail"
            rec["problem"] = unknown_repo_problem(ad.repo)
            problems.append("%s: %s" % (quote(clip_text(ad.id)), rec["problem"]))
            continue
        repo_dir = os.path.join(c.repos_dir, ad.repo)
        problem, cwd = static_problem(ad, ad.repo, _is_dir_of(repo_dir),
                                      _tracked_at_head(repo_dir),
                                      _body_at_head(repo_dir))
        if cwd not in ("", "."):
            rec["cwd"] = cwd
        if problem:
            rec["status"] = "fail"
            rec["problem"] = problem
            problems.append("%s: %s" % (quote(clip_text(ad.id)), problem))
            continue
        key = (ad.repo, cwd, gotext.shell_join(ad.argv))
        if key in executed:
            rec["shared_run_with"] = by_run[key]
        else:
            by_run[key] = ad.id
            seq += 1
            inv.say("%s: running `%s` at HEAD (%d/%d)" % (ad.id, argv_line(cwd, ad.argv), seq, len(runs)))
            try:
                res = runner.run_command(runner.CommandOptions(
                    capsule_dir=c.dir, repo=ad.repo, command=key[2], deadline=deadline_at,
                    timeout=ns.unit_timeout / duration.SECOND,
                    log_dir=os.path.join(logs, "analysis", str(seq)), run=seq,
                    workdir=os.path.join(repo_dir, cwd), isolation=runner.ISOLATION_HOST,
                    env=env, container=co,
                ))
            except runner.ExecutorError as err:
                inv.summary = "%s could not run (an infrastructure failure, never a verdict): %s" % (ad.id, err)
                return 2
            except (KeyboardInterrupt, runner.Interrupted) as err:
                inv.summary = "interrupted while running %s (%s): nothing is proven" % (ad.id, err or "interrupt")
                return 2
            executed[key] = {"exit": res.exit, "timed_out": res.timed_out, "not_started": res.not_started,
                            "log": res.log, "line": argv_line(cwd, ad.argv)}
            if res.log:
                inv.logs.append(res.log)
        run = executed[key]
        if run["not_started"]:
            inv.summary = "%s was not run: the deadline (%s) had passed" % (ad.id, duration.format(window))
            return 2
        if run["timed_out"]:
            inv.summary = "%s's run was killed at its time limit (%s): not judged" % (ad.id, duration.format(ns.unit_timeout))
            return 2
        rec["exit_code"] = run["exit"]
        if run["log"]:
            rec["log"] = run["log"]
        if run["exit"] != 0:
            rec["status"] = "fail"
            rec["problem"] = "its run `%s` exited %d" % (run["line"], run["exit"])
            problems.append("%s: %s" % (quote(clip_text(ad.id)), rec["problem"]))
            continue
        if not marker_matches(ad.marker, run_output(c.dir, run["log"]).split("\n")):
            rec["status"] = "fail"
            rec["problem"] = ("exit 0 but no output line matches its marker `%s`: the run did not show"
                              " its test passing" % ad.marker)
            problems.append("%s: %s" % (quote(clip_text(ad.id)), rec["problem"]))
            continue
        rec["status"] = "pass"
    if problems:
        inv.summary = "%d of the analysis's %d listed test(s) and selection record(s) fail the close check: %s" % (
            len(problems), len(taken), "; ".join(clip_list(problems, 3)))
        return 1
    tail = ""
    if cut:
        tail = ", %d cut over its supplement cap (%d) and named" % (len(cut), an.limit)
    inv.summary = "%d listed test(s) pass the close check%s" % (len(taken), tail)
    return 0


PLAN_LINE = gd.Struct({"repo": gd.STR, "line": gd.STR})


def _handoff_child(kind: str, environ: Mapping[str, str]) -> Invocation:
    """One sub-kind's invocation: its progress lines are dropped, no
    result file is written — the summary kind writes the one result."""
    return Invocation(COMMAND, [kind], environ, stdout=io.StringIO(), stderr=io.StringIO())


DOCS_ONLY_SUMMARY = "docs-only ticket, no unit: every criterion is covered `doc` and the change touches only docs/ or *.md files"


def docs_only_change(c: "Capsule") -> Tuple[bool, str]:
    """Whether the change is a docs-only ticket, which owes no unit: every
    criterion of the judged list covered `doc` in the plan's `## Coverage`,
    and every changed path under docs/ or a *.md file; else why not."""
    changed, why = changed_files(c.repos_dir)
    if changed is None:
        return False, "its change cannot be read (%s)" % why
    paths = [p for n in sorted(changed) for p in changed[n]]
    if not paths:
        return False, "it changes no file"
    code = [p for p in paths if not (p.startswith("docs/") or p.endswith(".md"))]
    if code:
        return False, "it is no docs-only ticket: it changes %s outside docs/ and *.md" % list_or_none(code)
    content, _, wi_why = work_item_content(c.dir)
    if wi_why:
        return False, "the work item is unreadable (%s)" % wi_why
    try:
        plan_md = read_text(c.path("", DEFAULT_PLAN))
    except OSError as err:
        return False, "the plan is unreadable (%s)" % gotext.os_error("open", err)
    ids, _ = reconcile.judged_ids(content, plan_md)
    if not ids:
        return False, "it is no docs-only ticket: there is no judged acceptance list"
    kinds = reconcile.coverage_kinds(plan_md)
    other = [a for a in ids if kinds.get(a) != "doc"]
    if other:
        return False, "it is no docs-only ticket: %s not covered `doc` in the plan's ## Coverage" % ", ".join(other)
    return True, ""


def plan_write_paths(md: str) -> Set[str]:
    """The plan's `Touched files:` writes (repo-relative paths): D6's
    declared set — the units' test files are no declaration (owner Q5 A)."""
    out: Set[str] = set()
    for f in plan_touched_files(md):
        if f.get("intent") != "write":
            continue
        p = clean_repo_path(f.get("path"))
        if p:
            out.add(p)
    return out


def existing_test_hits(capsule_dir: str, repos: Sequence[str], plan_md: str,
                       changed: Optional[Dict[str, List[str]]], unavailable: str) -> Tuple[List[Dict[str, Any]], str]:
    """D6 (polyforge#241, AC2): a test file that already exists at the
    change base and is changed by the build, with no `Touched files:`
    `(write)` in the plan naming it. A new test file is no existing test;
    a deleted or renamed-away path is a modification (`--no-renames`).
    Answers (hits, why the item could not be judged — "" when it could)."""
    if unavailable:
        return [], unavailable
    declared = plan_write_paths(plan_md)
    hits: List[Dict[str, Any]] = []
    files = changed or {}
    for name in sorted(files):
        d = os.path.join(capsule_dir, "repos", name)
        if not os.path.isdir(d):
            continue
        base, why = change_base(d)
        if why:
            return [], "repos/%s: %s" % (name, why)
        rules = TestPathRules.at(d)
        for p in files[name]:
            if not rules.is_test(p):
                continue
            if p in declared or (name + "/" + p) in declared:
                continue
            if run_git(d, "cat-file", "-e", base + ":" + p)[1] is not None:
                continue  # absent at the change base: a new test file owes no declaration
            hits.append(_handoff_hit("D6", "existing test modified but the plan's write set does not declare it",
                                     repo=name, path=p))
    return hits, ""


def _handoff_hit(item: str, reason: str, repo: str = "", unit: str = "", path: str = "") -> Dict[str, Any]:
    h: Dict[str, Any] = {"item": item, "reason": reason}
    if repo:
        h["repo"] = repo
    if unit:
        h["unit"] = unit
    if path:
        h["path"] = path
    return h


def _handoff_line(h: Mapping[str, Any]) -> str:
    """One hit as the refusal names it: its item, repo, unit and path,
    then its reason (the whole line clipped)."""
    bits = [str(h.get("item", ""))]
    if h.get("repo"):
        bits.append("repos/" + str(h["repo"]))
    if h.get("unit"):
        bits.append("unit " + str(h["unit"]))
    if h.get("path"):
        bits.append(str(h["path"]))
    return clip_runes(" ".join(bits) + ": " + str(h.get("reason", "")), 400)


def _signature_hits(item: str, rdir: str, name: str, base: str, environ: Mapping[str, str]) -> List[Dict[str, Any]]:
    """The step's commits in base..HEAD without the signature line, one hit
    each (none when the dispatch states no line)."""
    want = signature.wanted(environ)
    if not want:
        return []
    shas, why = signature.unsigned(lambda a: run_git(rdir, *a), [base + "..HEAD"])
    if why:
        return [_handoff_hit(item, "not judged: the commits' messages are unreadable: " + why, repo=name)]
    return [_handoff_hit(item, "commit %s does not end with the signature line; its message needs the line `%s` before it is pushed"
                         % (sha[:12], want), repo=name) for sha in shas]


def handoff(inv: Invocation, args: List[str], environ: Mapping[str, str],
            runtime: Optional[container.ContainerRuntime]) -> int:
    """The mechanical facts a build's done gate reads: the existing
    kinds judged in-process — one implementation, never a second copy —
    plus the close's records and the change's added lines (D7–D17). A
    hit exits 1, and a sub-item that could not be judged is a hit."""
    p = _parser(HANDOFF)
    p.add_argument("--plan", default="", help="build's plan (default: the capsule's " + DEFAULT_PLAN + ")")
    p.add_argument("--units", default="", help="build's units.json (default: the capsule's " + DEFAULT_UNITS + ")")
    p.add_argument("--analysis", default="", help="build's change analysis (default: the capsule's " + DEFAULT_ANALYSIS + ")")
    p.add_argument("--isolation", default="host", choices=["container", "host"], help="where a unit's red-state replay runs (default: the host, as the build close's own replay line)")
    p.add_argument("--cite", default="", help="the build's cited findings (a text carrying s<n>#<k>), exempting the hunks it names from D5")
    p.add_argument("--unit-timeout", type=_duration, default=DEFAULT_UNIT_TIMEOUT, help="one unit replay's time limit (default 10m)")
    p.add_argument("--deadline", type=_duration, default=0, help="the whole run's deadline (default: the step's tool window less two minutes)")
    p.add_argument("--log-dir", default="", help="where the replays' logs go (default: logs/ beside --out, else the capsule's runtime-state/facts/<n>)")
    ns, code = _parsed(inv, p, args)
    if ns is None:
        return code
    try:
        c = Capsule(ns.capsule)
    except ValueError as err:
        return inv.usage(str(err))
    inv.heads = c.heads()
    window = ns.deadline if ns.deadline > 0 else deadline.default_deadline_for(environ)
    deadline_at = time.time() + window / duration.SECOND

    def remaining() -> str:
        return duration.format(max(0, int((deadline_at - time.time()) * duration.SECOND)))

    common = ["--capsule", c.dir]
    # the build replay's logs: the run's own --log-dir, else beside --out
    logs = ns.log_dir
    if not logs and ns.out:
        logs = os.path.join(os.path.dirname(ns.out), "logs")
    build_args = common + (["--units", ns.units] if ns.units else [])
    build_args += ["--replay", "--isolation", ns.isolation,
                   "--unit-timeout", duration.format(ns.unit_timeout), "--deadline", remaining()]
    if logs:
        build_args += ["--log-dir", logs]
    if ns.cite:
        build_args += ["--cite", ns.cite]
    plan_args = common + (["--plan", ns.plan] if ns.plan else []) + (["--units", ns.units] if ns.units else [])
    carries_args = common + (["--units", ns.units] if ns.units else [])
    analysis_args = common + (["--analysis", ns.analysis] if ns.analysis else [])
    analysis_args += ["--unit-timeout", duration.format(ns.unit_timeout), "--deadline", remaining()]
    if logs:
        analysis_args += ["--log-dir", logs]

    checks: Dict[str, int] = {}
    hits: List[Dict[str, Any]] = []

    def build_child() -> Tuple[int, Invocation]:
        child = _handoff_child(BUILD, environ)
        got = build(child, build_args, environ, runtime)
        inv.heads.update(child.heads)
        inv.logs.extend(child.logs)
        return got, child

    def plain_child(kind: str, fn: Callable[[Invocation, List[str]], int], child_args: List[str]) -> Tuple[int, Invocation]:
        child = _handoff_child(kind, environ)
        got = fn(child, list(child_args))
        inv.heads.update(child.heads)
        return got, child

    def analysis_child() -> Tuple[int, Invocation]:
        child = _handoff_child(ANALYSIS, environ)
        got = analysis(child, analysis_args, environ, runtime)
        inv.heads.update(child.heads)
        inv.logs.extend(child.logs)
        return got, child

    # D1: build --replay — the commits' test-first shape and each unit's
    # red-state replay.
    b_code, b_inv = build_child()
    checks[BUILD] = b_code
    bd = b_inv.details if isinstance(b_inv.details, dict) else {}
    if b_code == 2:
        hits.append(_handoff_hit("D1", "not judged (exit 2): " + b_inv.summary))
    else:
        units = bd.get("units") or []
        d1_before = len(hits)
        if b_code == 1 and not units:
            hits.append(_handoff_hit("D1", b_inv.summary))
        for u in units:
            uid, repo = str(u.get("id", "")), str(u.get("repo", ""))
            # the unit dict carries a resolution's reason as `unresolved`
            # (Unit.as_dict); `why`/`commits` are the older spellings
            why = u.get("unresolved") or u.get("why") or u.get("commits")
            if why:
                hits.append(_handoff_hit("D1", str(why), repo=repo, unit=uid))
                continue
            rr = u.get("replay") or {}
            if not rr:
                continue
            if rr.get("not_runnable") is not None:
                hit = rr["not_runnable"]
                hits.append(_handoff_hit("D1", "its run `%s` could not run at the test commit (not runnable — %s %s: `%s`): no red evidence"
                                         % (rr.get("line", ""), hit.get("toolchain", ""), hit.get("rule", ""), hit.get("line", "")), repo=repo, unit=uid))
            elif rr.get("timed_out") and rr.get("limit_kill"):
                hits.append(_handoff_hit("D1", "its red-state run was killed at its own limit: no red evidence", repo=repo, unit=uid))
            elif rr.get("red") is False or rr.get("exit_code") == 0:
                hits.append(_handoff_hit("D1", "its run `%s` exited 0 on the tree of test_commit %s — the test was green before its implementation"
                                         % (rr.get("line", ""), short(str(rr.get("commit", "")))), repo=repo, unit=uid))
        if b_code == 1 and len(hits) == d1_before:
            # build judged something before any replay and no unit dict
            # carries it (an empty argv, a run naming another repo, a
            # pre_existing_red base that cannot be named): its exit 1 is
            # still D1's to refuse, named by build's own summary
            hits.append(_handoff_hit("D1", "the build's test-first check failed: " + b_inv.summary))
    weakened = bd.get("test_weakened") or []

    # D2: plan-conformance.
    p_code, p_inv = plain_child(PLAN_CONFORMANCE, plan_conformance, plan_args)
    checks[PLAN_CONFORMANCE] = p_code
    pd = p_inv.details if isinstance(p_inv.details, dict) else {}
    if p_code == 2:
        hits.append(_handoff_hit("D2", "not judged (exit 2): " + p_inv.summary))
    else:
        for path in pd.get("undeclared") or []:
            hits.append(_handoff_hit("D2", "changed but no unit declares it (plan-conformance undeclared)", path=str(path)))
        for path in pd.get("unchanged_obligations") or []:
            hits.append(_handoff_hit("D2", "a declared coupled obligation is unchanged", path=str(path)))
        for ruling in pd.get("unmapped_decided") or []:
            hits.append(_handoff_hit("D2", "decided ruling %s is unmapped: %s" % (ruling.get("n"), ruling.get("text"))))

    # D3: carries. Its exit 2 is no pass (owner Q3 B): the hand-off refuses.
    c_code, c_inv = plain_child(CARRIES, carries, carries_args)
    checks[CARRIES] = c_code
    cd = c_inv.details if isinstance(c_inv.details, dict) else {}
    if c_code == 2:
        hits.append(_handoff_hit("D3", "not judged (exit 2): " + c_inv.summary))
    else:
        for problem in cd.get("problems") or []:
            hits.append(_handoff_hit("D3", str(problem)))

    # D4: the change analysis's listed tests and selection record.
    a_code, a_inv = analysis_child()
    checks[ANALYSIS] = a_code
    ad = a_inv.details if isinstance(a_inv.details, dict) else {}
    if a_code == 2:
        hits.append(_handoff_hit("D4", "not judged (exit 2): " + a_inv.summary))
    else:
        for ent in ad.get("entries") or []:
            if ent.get("status") == "fail":
                hits.append(_handoff_hit("D4", "%s: %s" % (ent.get("id", ""), ent.get("problem", "")), repo=str(ent.get("repo", ""))))
        for sel in ad.get("selected") or []:
            if sel.get("status") == "fail":
                hits.append(_handoff_hit("D4", "%s:selected: %s" % (sel.get("repo", ""), sel.get("problem", "")), repo=str(sel.get("repo", ""))))

    # D6: the plan's write set against the existing test files the diff changed.
    plan_path = c.path(ns.plan, DEFAULT_PLAN)
    changed, changed_why = changed_files(c.repos_dir)
    try:
        raw_plan = read_text(plan_path)
    except OSError as err:
        raw_plan, changed_why = "", changed_why or ("build's plan is unreadable: %s" % gotext.os_error("open", err))
    d6_hits, d6_why = existing_test_hits(c.dir, c.repos, raw_plan, changed, changed_why)
    hits.extend(d6_hits)
    if d6_why:
        hits.append(_handoff_hit("D6", "not judged: " + d6_why))

    # D5: a cited-less change of an e2e suite's `carries:` header (an added
    # skip is a relaxed gate: D15).
    for hunk in weakened:
        if hunk.get("cite"):
            continue
        reason = str(hunk.get("reason", ""))
        if "changes the `carries:` header" in reason:
            hits.append(_handoff_hit("D5", "changes the `carries:` header", repo=str(hunk.get("repo", "")),
                                     unit=str(hunk.get("unit", "")), path=str(hunk.get("path", ""))))

    content, _wi_state, wi_why = work_item_content(c.dir)
    if wi_why:
        hits.append(_handoff_hit("D7", "not judged: the work item is unreadable: " + wi_why))
    red_units = set()
    for u in bd.get("units") or []:
        rr = u.get("replay") or {}
        if rr.get("red") is True and rr.get("not_runnable") is None:
            red_units.add(str(u.get("id", "")))
    unit_ids = [str(u.get("id", "")) for u in bd.get("units") or [] if u.get("id")]
    recon, recon_why = reconcile.read_json(os.path.join(c.dir, reconcile.RECONCILE))
    if recon_why:
        hits.append(_handoff_hit("D7", "%s %s: the close writes the acceptance and behavior-change tables there"
                                 % (reconcile.RECONCILE, "is absent" if recon_why == "absent" else "is unreadable: " + recon_why)))
    analysis_doc, _ = reconcile.read_json(c.path(ns.analysis, DEFAULT_ANALYSIS))
    ids, source = reconcile.judged_ids(content, raw_plan)

    confs: Dict[str, handoffgate.Conf] = {}
    bases: Dict[str, str] = {}
    for name in sorted(changed or {}):
        rdir = os.path.join(c.repos_dir, name)
        base, why = change_base(rdir)
        if why:
            hits.append(_handoff_hit("D12", "not judged: " + why, repo=name))
            continue
        bases[name] = base
        conf_text, conf_err = run_git(rdir, "show", base + ":" + VERIFY_SCOPE_CONF)
        confs[name] = handoffgate.read_conf("" if conf_err is not None else conf_text)
    if changed is None:
        hits.append(_handoff_hit("D12", "not judged: " + (changed_why or "the change cannot be read")))

    # D7–D9: the close's reconcile file; D10, D11: the plan's own records.
    if recon is not None:
        hits.extend(reconcile.check_acceptance(recon, ids, source))
        if b_code != 2:  # with no replay D8 has nothing to read; D1 already refuses
            hits.extend(reconcile.check_can_fail(recon, red_units))
        goldens = reconcile.golden_changes(changed or {}, {n: cf.golden_paths for n, cf in confs.items()})
        hits.extend(reconcile.check_behavior(recon, goldens))
    hits.extend(reconcile.check_pinned(raw_plan, analysis_doc))
    hits.extend(reconcile.check_quality(raw_plan, unit_ids))

    # D12–D15: the added-line lints and the relaxed gates; D16: the
    # per-unit push; D17: the repository's declared hand-off checks;
    # D18: the environment declarations; D19: the commits' signature line.
    today = datetime.datetime.now(datetime.timezone.utc).date()
    approvals = handoffgate.Approvals(len(decided_items(content)), lambda: handoffgate.run_notes(environ))
    relaxations: List[Dict[str, Any]] = []
    conf_problems: List[str] = []
    env_notices: List[Dict[str, Any]] = []
    suite_cache: Dict[str, Callable[[str], bool]] = {}
    units_by_repo: Dict[str, List[Tuple[str, str]]] = {}
    for u in bd.get("units") or []:
        units_by_repo.setdefault(str(u.get("repo", "")), []).append((str(u.get("id", "")), str(u.get("impl_commit", ""))))
    for name, base in sorted(bases.items()):
        rdir = os.path.join(c.repos_dir, name)
        conf = confs[name]
        conf_problems.extend("repos/%s: %s" % (name, p) for p in conf.problems)
        ch = handoffgate.Change(name, rdir, base, run_git)
        if ch.error:
            hits.append(_handoff_hit("D12", "not judged: " + ch.error, repo=name))
            continue
        rules = TestPathRules.at(rdir)

        def is_suite(path: str, _name: str = name) -> bool:
            return _carries_suite(c.repos_dir, _name, suite_cache, path)

        found = handoffgate.lint(ch, conf, rules.is_test, is_suite)
        h, rel = handoffgate.findings_hits(name, found, today, approvals)
        hits.extend(h)
        relaxations.extend(rel)
        h, notes = handoffgate.check_envs(ch)
        hits.extend(h)
        env_notices.extend(notes)
        hits.extend(handoffgate.check_pushes(c.dir, name, rdir, units_by_repo.get(name, []), run_git,
                                             max(10.0, min(120.0, deadline_at - time.time()))))
        if conf.checks:
            hits.extend(handoffgate.run_checks(rdir, name, base, conf.checks, environ,
                                               max(10.0, min(600.0, deadline_at - time.time()))))
        hits.extend(_signature_hits("D19", rdir, name, base, environ))

    d: Dict[str, Any] = {"checks": checks, "hits": hits, "relaxations": relaxations, "test_weakened": weakened}
    if conf_problems:
        d["conf_problems"] = conf_problems
    if env_notices:
        d["env_notices"] = env_notices
    inv.details = d
    named = len(hits)
    if hits:
        shown = [_handoff_line(h) for h in hits[:8]]
        tail = ""
        if named > len(shown):
            tail = " — and %d more (the whole list in the result file)" % (named - len(shown))
        inv.summary = "%d hand-off gate hit(s): %s%s" % (named, "; ".join(shown), tail)
        return 1
    inv.summary = "every mechanical fact passes (D1–D19; %d relaxation(s) approved, %d test_weakened hunk(s) left for review)" % (
        len(relaxations), len(weakened))
    if env_notices:
        inv.summary += "; %d environment declaration notice(s) in env_notices" % len(env_notices)
    if bd.get("docs_only"):
        d["docs_only"] = True
        inv.summary += "; " + DOCS_ONLY_SUMMARY
    return 0

def brief(inv: Invocation, args: List[str]) -> int:
    """The work item's short brief (pfstep/brief.py) written for the steps."""
    p = _parser(BRIEF)
    p.add_argument("--brief", default="", help="where the brief goes (default: the capsule's " + DEFAULT_BRIEF + ")")
    ns, code = _parsed(inv, p, args)
    if ns is None:
        return code
    try:
        c = Capsule(ns.capsule)
    except ValueError as err:
        return inv.usage(str(err))
    inv.heads = c.heads()
    try:
        with open(os.path.join(c.dir, WORK_ITEM_DOC), "rb") as f:
            doc = json.loads(f.read().decode("utf-8", "replace"))
    except (OSError, ValueError) as err:
        inv.summary = "not judged: %s is unreadable: %s" % (WORK_ITEM_DOC, err)
        return 2
    if not isinstance(doc, dict):
        inv.summary = "not judged: %s is not the JSON object expected" % WORK_ITEM_DOC
        return 2
    content = raw if isinstance(raw := doc.get("content"), str) else ""
    goal = raw if isinstance(raw := doc.get("goal"), str) else ""
    path = c.path(ns.brief, DEFAULT_BRIEF)
    plan = briefdoc.approved_plan(content)
    crit = briefdoc.criteria(content)
    dec = briefdoc.decided(content)
    inv.details = {"brief": rel_to(c.dir, path), "criteria": crit, "decided": dec,
                   "plan": {"source": plan["source"], "unconfirmed": plan["unconfirmed"]}}
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            f.write(briefdoc.render(goal, content))
    except OSError as err:
        inv.summary = "the brief could not be written: %s" % gotext.os_error("open", err)
        return 2
    inv.summary = "brief written to %s: %d criterion(s), %d decided ruling(s), approved plan %s" % (
        rel_to(c.dir, path), len(crit), len(dec), "+".join(plan["source"]) or ("none (the analysis is unconfirmed)" if plan["unconfirmed"] else "none"))
    return 0


def _read_json_file(path: str) -> Tuple[Any, str]:
    try:
        return loads(read_text(path)), ""
    except OSError as err:
        return None, gotext.os_error("open", err)
    except ValueError as err:
        return None, "not valid JSON: %s" % err


def fixup(inv: Invocation, args: List[str], environ: Mapping[str, str],
          runtime: Optional[container.ContainerRuntime]) -> int:
    """The targeted fix's mechanical facts (the fixup step's done gate):
    coverage of the review's blocking findings, each fix unit's test-first
    red replay, the change analysis's entries at HEAD and the fix's scope."""
    p = _parser(FIXUP)
    p.add_argument("--review", default="", help="the review record (default: the capsule's " + DEFAULT_REVIEW + ")")
    p.add_argument("--record", default="", help="the review record's proof, whose heads the review judged (default: the capsule's " + DEFAULT_RECORD + ")")
    p.add_argument("--units", default="", help="the fix units (default: the capsule's " + DEFAULT_FIXUP_UNITS + ")")
    p.add_argument("--analysis", default="", help="the change analysis (default: the capsule's " + DEFAULT_ANALYSIS + ")")
    p.add_argument("--unit-timeout", type=_duration, default=DEFAULT_UNIT_TIMEOUT, help="one run's time limit (default 10m)")
    p.add_argument("--deadline", type=_duration, default=0, help="the whole run's deadline (default: the step's tool window less two minutes)")
    p.add_argument("--log-dir", default="", help="where the runs' logs go (default: logs/ beside --out, else the capsule's runtime-state/facts/<n>)")
    ns, code = _parsed(inv, p, args)
    if ns is None:
        return code
    try:
        c = Capsule(ns.capsule)
    except ValueError as err:
        return inv.usage(str(err))
    inv.heads = c.heads()
    review, why = _read_json_file(c.path(ns.review, DEFAULT_REVIEW))
    if why or not isinstance(review, dict):
        inv.summary = "not judged: the review record is unreadable: %s" % (why or "not a JSON object")
        return 2
    if review.get("verdict") != "fixup":
        inv.summary = "not judged: the review's verdict is %s, not fixup: there is nothing to fix" % quote(str(review.get("verdict", "")))
        return 2
    record, why = _read_json_file(c.path(ns.record, DEFAULT_RECORD))
    judged = record.get("heads") if isinstance(record, dict) else None
    if why or not isinstance(judged, dict):
        inv.summary = "not judged: the review record's proof carries no judged heads: %s" % (why or "no heads")
        return 2
    findings = [f for f in review.get("findings") or [] if isinstance(f, dict) and f.get("severity") == "blocking"]
    units_path = c.path(ns.units, DEFAULT_FIXUP_UNITS)
    try:
        decls = read_units(units_path)
    except UnitsError as err:
        inv.summary = "not judged: the fix units are unusable: %s" % err
        return 2
    window = ns.deadline if ns.deadline > 0 else deadline.default_deadline_for(environ)
    deadline_at = time.time() + window / duration.SECOND

    def remaining() -> str:
        return duration.format(max(0, int((deadline_at - time.time()) * duration.SECOND)))

    logs = ns.log_dir
    if not logs and ns.out:
        logs = os.path.join(os.path.dirname(ns.out), "logs")
    hits: List[Dict[str, Any]] = []
    not_judged: List[Dict[str, Any]] = []
    checks: Dict[str, int] = {}

    # X1: every blocking finding has its fix unit.
    unit_ids = {trim_space(str(d.get("id", ""))) for d in decls}
    want: List[str] = []
    for f in findings:
        fid = "F%s" % f.get("id")
        want.append(fid)
        if fid not in unit_ids:
            hits.append(_handoff_hit("X1", "blocking finding %s has no fix unit (an entry of %s with id %s)" % (fid, rel_to(c.dir, units_path), fid), unit=fid))

    # X2: each fix unit's commits are test first and its run replays red.
    child = _handoff_child(BUILD, environ)
    b_args = ["--capsule", c.dir, "--units", units_path, "--replay", "--isolation", "host",
              "--unit-timeout", duration.format(ns.unit_timeout), "--deadline", remaining()]
    if logs:
        b_args += ["--log-dir", os.path.join(logs, "units")]
    checks[BUILD] = build(child, b_args, environ, runtime)
    inv.logs.extend(child.logs)
    bd = child.details if isinstance(child.details, dict) else {}
    if checks[BUILD] == 2:
        not_judged.append({"item": "X2", "reason": child.summary})
    elif checks[BUILD] == 1:
        hits.append(_handoff_hit("X2", "the fix units' test-first check failed: " + child.summary))
    test_files: Set[str] = set()
    for u in bd.get("units") or []:
        for tf in u.get("test_files") or []:
            test_files.add("%s:%s" % (u.get("repo", ""), tf))

    # X3: every fix unit's test is listed in the change analysis, and every entry runs green at HEAD.
    try:
        listed = {"%s:%s" % (e.repo, e.file) for e in read_analysis(c.path(ns.analysis, DEFAULT_ANALYSIS)).decls}
    except (ValueError, OSError) as err:
        listed = set()
        hits.append(_handoff_hit("X3", "the change analysis is unusable: %s" % err))
    for tf in sorted(test_files):
        if tf not in listed:
            repo, _, path = tf.partition(":")
            hits.append(_handoff_hit("X3", "a fix unit's test file is not an entry of the change analysis: the verification after the fix would not run it", repo=repo, path=path))
    achild = _handoff_child(ANALYSIS, environ)
    a_args = ["--capsule", c.dir, "--unit-timeout", duration.format(ns.unit_timeout), "--deadline", remaining()]
    if ns.analysis:
        a_args += ["--analysis", ns.analysis]
    if logs:
        a_args += ["--log-dir", os.path.join(logs, "analysis")]
    checks[ANALYSIS] = analysis(achild, a_args, environ, runtime)
    inv.logs.extend(achild.logs)
    ad = achild.details if isinstance(achild.details, dict) else {}
    if checks[ANALYSIS] == 2:
        not_judged.append({"item": "X3", "reason": achild.summary})
    else:
        for ent in ad.get("entries") or []:
            if ent.get("status") == "fail":
                hits.append(_handoff_hit("X3", "%s: %s" % (ent.get("id", ""), ent.get("problem", "")), repo=str(ent.get("repo", ""))))

    # X5: every commit of the fix carries the signature line.
    for name in c.repos:
        if judged.get(name, ""):
            hits.extend(_signature_hits("X5", os.path.join(c.repos_dir, name), name, judged[name], environ))

    # X4: the fix stays inside the declared scope.
    scope: Set[str] = set()
    for f in findings:
        for path in f.get("fix_scope") or []:
            if isinstance(path, str) and path.strip():
                scope.add(clean_repo_path(path))
    for name in c.repos:
        base = judged.get(name, "")
        if not base:
            continue
        out, gerr = run_git(os.path.join(c.repos_dir, name), "diff", "--name-only", "--no-renames", "%s..HEAD" % base)
        if gerr is not None:
            not_judged.append({"item": "X4", "reason": "repos/%s: the fix's changed files are unreadable: %s" % (name, gerr)})
            continue
        for path in (x.strip() for x in out.split("\n")):
            if not path:
                continue
            if path in scope or ("%s:%s" % (name, path)) in scope or ("%s:%s" % (name, path)) in test_files:
                continue
            hits.append(_handoff_hit("X4", "changed by the fix but in no finding's fix scope (and no fix unit's test file)", repo=name, path=path))

    inv.details = {"checks": checks, "hits": hits, "not_judged": not_judged, "findings": want,
                   "judged_heads": {k: judged[k] for k in sorted(judged) if isinstance(judged[k], str)}}
    if hits:
        shown = [_handoff_line(h) for h in hits[:8]]
        tail = "" if len(hits) <= len(shown) else " — and %d more (the whole list in the result file)" % (len(hits) - len(shown))
        inv.summary = "%d fixup hit(s): %s%s" % (len(hits), "; ".join(shown), tail)
        return 1
    if not_judged:
        inv.summary = "not judged: %s" % "; ".join("%s: %s" % (n["item"], clip_runes(str(n["reason"]), 200)) for n in not_judged)
        return 2
    inv.summary = "the fix covers its %d finding(s): test-first and red before the fix, listed and green at HEAD, inside the declared scope" % len(want)
    return 0


def micro_bounds(inv: Invocation, args: List[str]) -> int:
    p = _parser(MICRO_BOUNDS)
    p.add_argument("--plan", default="", help="the fix step's evidence plan, a JSON array [{repo, line}] (required)")
    ns, code = _parsed(inv, p, args)
    if ns is None:
        return code
    if not ns.plan:
        return inv.usage("--plan <file> is required: the evidence plan, a JSON array [{repo, line}]")
    try:
        c = Capsule(ns.capsule)
    except ValueError as err:
        return inv.usage(str(err))
    inv.heads = c.heads()
    try:
        raw = read_text(ns.plan)
    except OSError as err:
        return inv.usage("--plan: %s" % gotext.os_error("open", err))
    try:
        plan, derr = gd.decode(loads(raw), gd.List(PLAN_LINE))
    except ValueError as err:
        plan, derr = None, str(err)
    if derr is not None:
        return inv.usage("--plan %s is not a JSON array of {repo, line}: %s" % (ns.plan, derr))
    evidence = []
    for pl in plan or []:
        repo, line = trim_space(pl["repo"]), trim_space(pl["line"])
        if repo and line:
            evidence.append({"repo": repo, "command": line})
    mb = micro_bounds_of(c.repos_dir, evidence)
    d: Dict[str, Any] = {"plan": rel_to(c.dir, ns.plan)}
    d.update(mb)
    inv.details = d
    if not mb["in_bounds"]:
        inv.summary = mb["reason"]
        # a fixed target that could not name the base is not judged, never
        # a bounds verdict
        return 2 if mb.get("not_judged") else 1
    inv.summary = "in bounds: " + ", ".join(
        "repos/%s (%d path(s), %d command(s))" % (r["name"], len(r["changed_paths"] or []), len(r["commands"])) for r in mb["repos"])
    return 0


def main(argv: Optional[List[str]] = None, environ: Optional[Mapping[str, str]] = None,
         runtime: Optional[container.ContainerRuntime] = None) -> int:
    """The script: argv without the program name; environ and runtime are a
    test's (default: the process's, the docker client)."""
    args = list(sys.argv[1:] if argv is None else argv)
    env = os.environ if environ is None else environ
    if args and args[0] in ("-h", "--help"):
        print(__doc__)
        return 0
    inv = Invocation(COMMAND, args, env)
    if not args or args[0].startswith("-"):
        inv.usage("a kind is required as the first argument: " + " | ".join(KINDS))
        return 2
    kind, rest = args[0], args[1:]
    if kind not in KINDS:
        inv.usage("%s is no kind of fact (the kinds: %s)" % (quote(kind), " | ".join(KINDS)))
        return 2
    try:
        if kind == PLAN_CONFORMANCE:
            code = plan_conformance(inv, rest)
        elif kind == BUILD:
            code = build(inv, rest, env, runtime)
        elif kind == ANALYSIS:
            code = analysis(inv, rest, env, runtime)
        elif kind == CARRIES:
            code = carries(inv, rest)
        elif kind == MICRO_BOUNDS:
            code = micro_bounds(inv, rest)
        elif kind == BRIEF:
            code = brief(inv, rest)
        elif kind == FIXUP:
            code = fixup(inv, rest, env, runtime)
        else:
            code = handoff(inv, rest, env, runtime)
    except SystemExit as e:
        # argparse: --help (0) or a usage error (2) — no result file
        return int(e.code or 0) if not isinstance(e.code, str) else 2
    except (KeyboardInterrupt, runner.Interrupted) as err:
        inv.summary = "interrupted (%s): nothing is proven" % (err or "interrupt")
        code = 2
    return inv.finish(code)


if __name__ == "__main__":
    runner.raise_on_termination()
    sys.exit(main())
