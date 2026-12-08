"""rehearsal.py — the rehearse lane's run: a repository's declared release
rehearsal on the target branch's newest commit, its red handed over like an
integration batch's, and the record of what it judged. Each subcommand
writes a result file (schema pf-step-result/1, command ``rehearsal.py``).

Usage (from the capsule root, or with --capsule):

  rehearsal.py run [--pool FILE] [--capsule DIR] [--json] [--out PATH]
  rehearsal.py handoff --run FILE [--lane LANE] --ops-out FILE --decision-out FILE
      [--capsule DIR] [--json] [--out PATH]
  rehearsal.py close --run FILE --decision FILE [--handoff FILE] [--calls FILE]
      --record-out FILE [--json] [--out PATH]

A repository declares its rehearsal in ``.polyforge/rehearsal.json`` on its
default branch (the rehearsal contract: docs/reference/workflow-contract.md,
"Release rehearsal"). Only ``run``, ``rerun`` and ``release_paths`` are read
here:

  run.command          argv, run from the repository's clone with
                       PF_REHEARSAL_COMMIT (the commit to rehearse) and
                       PF_REHEARSAL_OUT (where it writes its result);
                       exit 0 green, 1 red, anything else an error
  run.timeout_minutes  the bound (default 170, at most 180: one tool window)
  rerun.command        argv; the comma-joined check names are appended as
                       its last argument; the same environment and exits
  release_paths        globs from the repository root (``**`` any whole
                       segments, any other segment a path.Match pattern):
                       they bound the commits a rehearsal covers

The result a command writes: {"schema": "pf-rehearsal-result/1", "commit",
"assembled_commit"?, "version"?, "status": "green|red|error", "checks":
[{"name", "status": "pass|fail|not-run", "log"?}], "reason"?}. A status
that contradicts the exit code, or a file of another shape, is an error.

run fetches each repository's default branch, pins its head and runs the
declared rehearsal there (a repository without the file is skipped; none
at all is ``none``). It reads, through the step's hub, the lane's previous
rehearsals (the newest green one is each repository's range start) and the
branch's active known reds of source l3, and takes the landings from the
range start to the head. The work item's attrs ``rehearsal_start`` (what
the rehearsal trigger filed it with: {trigger, env_fingerprint, repo,
head}) give the trigger and the environment fingerprint the trigger
computed on this host, recorded as they are (a rehearsal filed by hand has
none: trigger manual, no fingerprint). Each repository's ``covers`` lists
the commits the rehearsal vouches for: the head and the first-parent
commits before it, newest first, back to and including the newest one that
changed a release path (at most 500): between a listed commit and the head
nothing on a release path changed, so a release of that commit runs the
release machinery the rehearsal ran. Exit 0: judged (green, red, error or
none are facts of the details); 2: the hub, a fetch or the capsule
unreadable. Details: {wi, branch, trigger, repos: {repo: {head, from,
covers, result, assembled_commit, version, checks, reason, log,
env_fingerprint}}, landings, items, known_reds, flaky_seen, previous,
none?, taken_at}.

handoff settles the run like an integration batch's red: a failing check
that is an active known red is left out; a new one is re-run once alone at
the head (the long-check flaky standard: one passing isolated re-run, no
parallel control, a check judged flaky before is never flaky again) and
then blamed on a landing by bisecting the range with re-runs; one urgent
fix ticket per culprit landing (attrs known_red, source l3, claim_for the
culprit's reporter), one for a red no landing is blamed for (pre_existing:
the start already failed or there is no start) and one for an error
(env_or_flaky); the active known reds a judged run settles (fixed,
not_fixed with a new fix ticket to the same person). Exit 0: --ops-out
holds the hub writes ([] when none), --decision-out {round, result}; 3:
the re-runs left do not fit the step's tool window — every answer so far
is kept (artifacts/rehearse/reruns.json) and the same line goes on; 2: an
input unreadable.

close assembles the wrap attr ``rehearsal``: {result, branch, trigger,
repos: {repo: {commit, assembled_commit, version, from, covers, result,
reason, env_fingerprint, checks: [{name, status}]}}, flaky, culprits, fix_tickets,
known_red: {fixed, not_fixed, failing}, closed_at}; the trigger is run's.

Nothing here writes to aihub: the skills register the files (`pf step hub
batch`, `pf step hub wrap-attrs rehearsal`).
"""

import os
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import hashlib  # noqa: E402
import json  # noqa: E402
import time  # noqa: E402
from typing import Any, Callable, Dict, List, Mapping, Optional, Sequence, Tuple  # noqa: E402

import integrate  # noqa: E402
from integrate import Hub, InputError, attrs_of, capsule_identity, file_hub, loads, now_stamp, read_json, read_text  # noqa: E402
from pfstep import atomic, git, goglob, jsonout, knownred, landings, layout, proc, stepenv  # noqa: E402
from pfstep.gotext import short  # noqa: E402
from pfstep.hub import HubError  # noqa: E402
from pfstep.hub import Runner as HubRunner  # noqa: E402
from pfstep.hub import runner as hub_runner  # noqa: E402
from pfstep.invoke import Invocation, Parser  # noqa: E402

import argparse  # noqa: E402

COMMAND = "rehearsal.py"
CONTRACT_REL = ".polyforge/rehearsal.json"
RESULT_SCHEMA = "pf-rehearsal-result/1"
KEY = "rehearsal"
L3_COMMAND = "l3"

GREEN = "green"
RED = "red"
ERROR = "error"
NONE = "none"
PASS = "pass"
FAIL = "fail"
NOT_RUN = "not-run"

DEFAULT_TIMEOUT_MINUTES = 170
# a run must fit one step tool window (the workflow contract bounds tool_minutes at 180)
MAX_TIMEOUT_MINUTES = 180
REHEARSALS_LIMIT = 200
# bounds the record's covers list (the release gate reads it from the work item's attrs)
COVERS_LIMIT = 500
TRIGGERS = ("daily", "release_paths", "environment", "fix_landed")
# the attrs the rehearsal trigger files a rehearsal with: equal to its schedule's attr param
START_KEY = "rehearsal_start"


# ---------------------------------------------------------------------------
# the contract and the result a rehearsal writes


class ContractError(ValueError):
    pass


def obj(v: Any) -> Dict[str, Any]:
    """v when it is a JSON object, else an empty one."""
    return v if isinstance(v, dict) else {}


def _argv(v: Any, where: str) -> List[str]:
    if not isinstance(v, list) or not v or not all(isinstance(a, str) and a for a in v):
        raise ContractError("%s is not a non-empty list of strings" % where)
    return list(v)


def contract_of(text: str) -> Dict[str, Any]:
    """The parts of a rehearsal.json this script runs: {run, timeout_minutes,
    rerun}; ContractError naming what is wrong (never guessed at)."""
    try:
        doc = loads(text)
    except ValueError as err:
        raise ContractError("%s is not JSON: %s" % (CONTRACT_REL, err)) from None
    if not isinstance(doc, dict):
        raise ContractError("%s is not an object" % CONTRACT_REL)
    if doc.get("contract") != 1:
        raise ContractError("%s: contract is not 1" % CONTRACT_REL)
    run = doc.get("run")
    rerun = doc.get("rerun")
    if not isinstance(run, dict) or not isinstance(rerun, dict):
        raise ContractError("%s: run and rerun must be objects" % CONTRACT_REL)
    t = run.get("timeout_minutes", DEFAULT_TIMEOUT_MINUTES)
    if not isinstance(t, int) or isinstance(t, bool) or not 1 <= t <= MAX_TIMEOUT_MINUTES:
        raise ContractError("%s: run.timeout_minutes is not 1..%d" % (CONTRACT_REL, MAX_TIMEOUT_MINUTES))
    paths = doc.get("release_paths", [])
    if not isinstance(paths, list) or not all(isinstance(g, str) and g for g in paths):
        raise ContractError("%s: release_paths is not a list of globs" % CONTRACT_REL)
    return {"run": _argv(run.get("command"), "run.command"), "timeout_minutes": t,
            "rerun": _argv(rerun.get("command"), "rerun.command"), "release_paths": list(paths)}


def result_of(text: str, code: int) -> Dict[str, Any]:
    """A rehearsal's result file read against its exit code: {status,
    checks, assembled_commit, version, reason}; a missing or malformed file,
    or one its exit code contradicts, is an error with the reason."""
    want = {0: GREEN, 1: RED}.get(code, ERROR)
    try:
        doc = loads(text) if text else None
    except ValueError:
        doc = None
    ok = (isinstance(doc, dict) and doc.get("schema") == RESULT_SCHEMA and doc.get("status") in (GREEN, RED, ERROR)
          and isinstance(doc.get("checks"), list)
          and all(isinstance(c, dict) and isinstance(c.get("name"), str) and c["name"] and c.get("status") in (PASS, FAIL, NOT_RUN)
                  for c in doc["checks"]))
    if not ok:
        return {"status": ERROR, "checks": [], "assembled_commit": "", "version": "",
                "reason": "exit %d and no %s result" % (code, RESULT_SCHEMA)}
    assert isinstance(doc, dict)
    checks = [{"name": c["name"], "status": c["status"], "log": str(c.get("log") or "")} for c in doc["checks"]]
    out = {"status": doc["status"], "checks": checks, "assembled_commit": str(doc.get("assembled_commit") or ""),
           "version": str(doc.get("version") or ""), "reason": str(doc.get("reason") or "")}
    if doc["status"] != want:
        out["status"] = ERROR
        out["reason"] = "exit %d contradicts the result's status %s" % (code, doc["status"])
    elif want == RED and not any(c["status"] == FAIL for c in checks):
        out["status"] = ERROR
        out["reason"] = "red with no failing check"
    return out


def covered_commits(dr: str, head: str, globs: Sequence[str]) -> List[str]:
    """The commits a rehearsal at head covers (the module doc: run)."""
    text = git.git(dr, "-c", "core.quotePath=false", "log", "--first-parent", "--diff-merges=first-parent", "--name-only",
                   "--format=@@%H", "-n", str(COVERS_LIMIT), head, timeout=integrate.GIT_TIMEOUT)
    out: List[str] = []
    for block in text.split("@@"):
        lines = [ln.strip() for ln in block.split("\n") if ln.strip()]
        if not lines:
            continue
        out.append(lines[0])
        if any(goglob.micro_glob_match(g, f) for f in lines[1:] for g in globs):
            break
    return out


def failing_checks(rr: Mapping[str, Any]) -> List[str]:
    return [str(c["name"]) for c in rr.get("checks") or [] if isinstance(c, dict) and c.get("status") == FAIL]


# ---------------------------------------------------------------------------
# running a rehearsal


Runner = Callable[[List[str], str, Dict[str, str], float, str], Tuple[int, str]]


def run_command(argv: List[str], cwd: str, env: Dict[str, str], timeout_s: float, log_path: str) -> Tuple[int, str]:
    """argv in cwd (its output into log_path): (exit code, the result file's text)."""
    out_path = env["PF_REHEARSAL_OUT"]
    try:
        os.remove(out_path)
    except OSError:
        pass
    with open(log_path, "wb") as log:
        c = proc.run(argv, cwd=cwd, env=env, timeout=timeout_s, stdout=log, merge_stderr=True)
    try:
        text = read_text(out_path)
    except OSError:
        text = ""
    return c.exit_code, text


def rehearsal_env(environ: Mapping[str, str], commit: str, out_path: str) -> Dict[str, str]:
    env = dict(environ)
    env["PF_REHEARSAL_COMMIT"] = commit
    env["PF_REHEARSAL_OUT"] = out_path
    return env


def previous_rehearsals(hub: Hub, lane: str, me: str) -> Tuple[str, Dict[str, str], List[Dict[str, str]]]:
    """(the newest finished rehearsal, each repository's newest green commit,
    the checks judged flaky before)."""
    items = hub.list(bundle=lane, status="done", limit=REHEARSALS_LIMIT)
    items.sort(key=lambda b: int(b.get("seq") or 0), reverse=True)
    previous = ""
    green: Dict[str, str] = {}
    flaky: Dict[str, Dict[str, str]] = {}
    for it in items:
        if it.get("id") == me:
            continue
        rec = attrs_of(it).get(KEY)
        if not isinstance(rec, dict):
            continue
        previous = previous or str(it.get("slug") or it.get("id") or "")
        for repo, r in obj(rec.get("repos")).items():
            if isinstance(r, dict) and r.get("result") == GREEN and isinstance(r.get("commit"), str) and repo not in green:
                green[repo] = r["commit"]
        for t in rec.get("flaky") or []:
            if isinstance(t, dict):
                flaky[knownred.id_of(t)] = {k: str(t.get(k) or "") for k in ("repo", "command", "unit")}
    return previous, green, [flaky[k] for k in sorted(flaky)]


def l3_known_reds(hub: Hub, branch: str) -> List[knownred.Known]:
    out: List[knownred.Known] = []
    for it in hub.list(attrs=[knownred.KEY + ".branch=" + branch], limit=integrate.KNOWN_LIMIT):
        rec = attrs_of(it).get(knownred.KEY)
        name = str(it.get("slug") or it.get("id") or "")
        try:
            checked = knownred.check(rec)
        except knownred.ShapeError as err:
            raise RuntimeError("%s: %s" % (name, err)) from None
        out.append(knownred.Known(wi=str(it.get("id") or ""), name=name, record=dict(checked)))
    return knownred.active(out, knownred.SOURCE_L3, branch)


def _parser(sub: str) -> Parser:
    p = Parser(COMMAND + " " + sub)
    p.add_argument("--capsule", default=".", help="the rehearsal capsule root (repos/<name> clones)")
    p.add_argument("--json", action="store_true", help="print the result as one JSON object on stdout")
    p.add_argument("--out", default="", help="write the result file there (atomically)")
    p.add_argument("rest", nargs=argparse.REMAINDER, help=argparse.SUPPRESS)
    return p


def run(inv: Invocation, args: List[str], environ: Mapping[str, str], hubrun: HubRunner,
        runner: Runner = run_command) -> int:
    p = _parser("run")
    p.add_argument("--pool", default="", help="a file of work items answering the hub reads (default: the step's hub)")
    ns = p.parse_args(args)
    inv.out, inv.json = ns.out, ns.json
    if ns.rest:
        return inv.usage("unexpected arguments [%s]" % " ".join(ns.rest))
    try:
        root, repos = layout.task_repos(ns.capsule)
    except ValueError as err:
        return inv.usage(str(err))
    if ns.pool:
        try:
            hubrun = file_hub(ns.pool)
        except RuntimeError as err:
            inv.summary = str(err)
            return 2
    me = environ.get(stepenv.ENV_WI_ID, "")
    if not me:
        return inv.usage("run needs PF_WI_ID (the rehearsal): it runs inside the rehearsal's step")
    hub = Hub(hubrun)
    heads: Dict[str, str] = {}
    d: Dict[str, Any] = {"wi": me, "branch": "", "trigger": "manual", "repos": {}, "landings": [], "items": {},
                         "known_reds": [], "flaky_seen": [], "previous": ""}
    inv.details = d
    inv.heads = heads
    taken_at = now_stamp()
    try:
        idn = capsule_identity(root)
        start = obj(attrs_of(hub.get(me) or {}).get(START_KEY))
        d["previous"], green, d["flaky_seen"] = previous_rehearsals(hub, idn["lane"], me)
        records = integrate.landed_records(hub)
    except (HubError, RuntimeError) as err:
        inv.summary = "reading the previous rehearsals through the step's hub: %s" % err
        return 2
    if start.get("trigger") in TRIGGERS:
        d["trigger"] = start["trigger"]
    art = os.path.join(root, "artifacts", "rehearse")
    os.makedirs(art, exist_ok=True)
    all_lns: List[Dict[str, Any]] = []
    for repo in repos:
        dr = os.path.join(root, "repos", repo)
        branch = integrate.default_branch(dr)
        try:
            integrate.fetch(dr, branch)
        except integrate.GitError as err:
            inv.summary = "%s: fetching %s: %s" % (repo, branch, err)
            return 2
        head = integrate.rev_or_empty(dr, "refs/remotes/origin/" + branch)
        if not head:
            inv.summary = "%s: origin has no %s" % (repo, branch)
            return 2
        c = git.run(dr, "show", head + ":" + CONTRACT_REL, timeout=integrate.GIT_TIMEOUT)
        if c.exit_code != 0:
            continue
        d["branch"] = d["branch"] or branch
        heads[repo] = head
        entry: Dict[str, Any] = {"head": head, "from": "", "checks": []}
        d["repos"][repo] = entry
        base = green.get(repo, "")
        if base and integrate.is_ancestor(dr, base, head):
            entry["from"] = base
        try:
            lns = [integrate.landing_doc(ln) for ln in
                   integrate.landings_since(dr, repo, entry["from"], head, idn["project"], records.get(repo, {}))]
            times = integrate.commit_times(dr, [str(ln["sha"]) for ln in lns])
        except (git.GitError, integrate.GitError, landings.ConfError) as err:
            inv.summary = "%s: reading the landings: %s" % (repo, err)
            return 2
        for ln in lns:
            ln["at"] = times.get(str(ln["sha"]), "")
        all_lns.extend(lns)
        try:
            contract = contract_of(c.stdout.decode("utf-8", "replace"))
        except ContractError as err:
            entry.update({"result": ERROR, "reason": str(err)})
            continue
        if git.run(dr, "checkout", "--quiet", "--detach", head, timeout=integrate.GIT_TIMEOUT).exit_code != 0:
            entry.update({"result": ERROR, "reason": "the clone cannot check out %s" % head})
            continue
        try:
            entry["covers"] = covered_commits(dr, head, contract["release_paths"])
        except git.GitError as err:
            inv.summary = "%s: reading the commits the rehearsal covers: %s" % (repo, err)
            return 2
        fp = start.get("env_fingerprint") if start.get("repo") == repo else ""
        entry["env_fingerprint"] = fp if isinstance(fp, str) else ""
        out_path = os.path.join(art, repo + "-result.json")
        log = os.path.join(art, repo + "-run.log")
        inv.say("%s: rehearsing %s at %s (up to %d min)" % (repo, branch, short(head), contract["timeout_minutes"]))
        bound = min(contract["timeout_minutes"] * 60.0, inv.deadline(0) / 1e9)
        code, text = runner(contract["run"], dr, rehearsal_env(environ, head, out_path), bound, log)
        rr = result_of(text, code)
        entry.update({"result": rr["status"], "assembled_commit": rr["assembled_commit"], "version": rr["version"],
                      "reason": rr["reason"], "checks": rr["checks"], "log": os.path.relpath(log, root)})
    if not d["repos"]:
        d["none"] = "no repository declares %s on its default branch" % CONTRACT_REL
        d["taken_at"] = taken_at
        inv.summary = d["none"]
        return 0
    d["landings"] = all_lns
    try:
        d["known_reds"] = [{"wi": k.wi, "name": k.name, "record": k.record} for k in l3_known_reds(hub, d["branch"])]
        for s in sorted({s for ln in all_lns for s in ln.get("tickets") or []}):
            wi = hub.get(s)
            if wi is not None:
                d["items"][s] = {"id": str(wi.get("id") or ""), "reporter": str(wi.get("reporter") or "")}
    except (HubError, RuntimeError) as err:
        inv.summary = "reading the known reds and landed work items through the step's hub: %s" % err
        return 2
    d["taken_at"] = taken_at
    inv.summary = "; ".join("%s %s at %s" % (repo, e.get("result"), short(e["head"])) for repo, e in sorted(d["repos"].items()))
    return 0


# ---------------------------------------------------------------------------
# handoff


def l3_test(repo: str, check: str, rerun: Sequence[str]) -> Dict[str, str]:
    return {"repo": repo, "command": L3_COMMAND, "unit": check, "rerun": " ".join(list(rerun) + [check])}


Fails = Callable[[str, str, Sequence[str]], Dict[str, bool]]


def settle_run(rd: Mapping[str, Any], fails: Fails, rerun_argv: Mapping[str, Sequence[str]], me: str, lane: str,
               at: str) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
    """The hub writes and the details of handoff. fails(repo, commit, checks)
    re-runs checks of repo at commit: check -> failed. Pure over its inputs
    otherwise."""
    branch = str(rd.get("branch") or "")
    repos = obj(rd.get("repos"))
    knowns = [knownred.Known(wi=str(k.get("wi") or ""), name=str(k.get("name") or ""), record=dict(k.get("record") or {}))
              for k in rd.get("known_reds") or [] if isinstance(k, dict)]
    known_ids = {i for k in knowns for i in k.ids()}
    seen_flaky = {knownred.id_of(t) for t in rd.get("flaky_seen") or [] if isinstance(t, dict)}
    items = obj(rd.get("items"))
    lands = [ln for ln in rd.get("landings") or [] if isinstance(ln, dict)]
    landed_slugs = {s for ln in lands for s in (ln.get("tickets") or [])}
    details: Dict[str, Any] = {"result": NONE if rd.get("none") else GREEN, "new_red": False, "tickets": [],
                               "settled": {"fixed": [], "not_fixed": [], "failing": []}, "flaky": [], "culprits": []}
    ops: List[Dict[str, Any]] = []
    groups: Dict[str, List[Dict[str, Any]]] = {}

    def reporter_of(slug: str) -> str:
        it = items.get(slug)
        return str(it.get("reporter") or "") if isinstance(it, dict) else ""

    def wi_of(slug: str) -> str:
        it = items.get(slug)
        return str(it.get("id") or "") if isinstance(it, dict) else ""

    for repo in sorted(repos):
        e = repos[repo]
        if not isinstance(e, dict):
            continue
        rerun = list(rerun_argv.get(repo) or [])
        if e.get("result") == ERROR:
            details["result"] = ERROR
            unit = next((str(c["name"]) for c in e.get("checks") or [] if c.get("status") == FAIL), "rehearsal")
            groups.setdefault("env_or_flaky", []).append(
                {"test": l3_test(repo, unit, rerun), "why": str(e.get("reason") or "the rehearsal could not judge the commit")})
            continue
        if e.get("result") != RED:
            continue
        head = str(e.get("head") or "")
        start = str(e.get("from") or "")
        new = [c for c in failing_checks(e) if knownred.id_of(l3_test(repo, c, rerun)) not in known_ids]
        if not new:
            details["result"] = RED if details["result"] == GREEN else details["result"]
            continue
        again = fails(repo, head, new)
        real: List[str] = []
        for c in new:
            t = l3_test(repo, c, rerun)
            flaky, why = knownred.flaky_verdict([not again.get(c, True)], None, knownred.id_of(t) in seen_flaky, runs=1)
            if flaky:
                details["flaky"].append({k: t[k] for k in ("repo", "command", "unit")})
            else:
                real.append(c)
        if not real:
            continue
        details["result"] = RED if details["result"] != ERROR else ERROR
        details["new_red"] = True
        commits = [str(ln.get("sha")) for ln in lands if ln.get("repo") == repo]
        by_landing: Dict[str, List[str]] = {}
        if not start or not commits:
            by_landing["pre_existing"] = list(real)
        else:
            cache: Dict[str, Dict[str, bool]] = {head: {c: True for c in real}}

            def at_commit(commit: str, check: str) -> bool:
                if commit not in cache:
                    cache[commit] = fails(repo, commit, real)
                return cache[commit].get(check, True)

            for c in real:
                def fails_at(x: str, check: str = c) -> bool:
                    return at_commit(x, check)
                try:
                    i = bisect(start, commits, fails_at)
                except ValueError:
                    i = -2
                key = "pre_existing" if i == -1 else ("env_or_flaky" if i == -2 else integrate.landing_key(
                    next(ln for ln in lands if ln.get("repo") == repo and ln.get("sha") == commits[i])))
                by_landing.setdefault(key, []).append(c)
        for key, cs in by_landing.items():
            for c in cs:
                why = {"pre_existing": "it fails at the range start too, or the range has no start",
                       "env_or_flaky": "it does not fail again on its own at the head"}.get(key, "bisected to this landing")
                groups.setdefault(key, []).append({"test": l3_test(repo, c, rerun), "why": why})

    for key in sorted(groups):
        entries = groups[key]
        tests = [g["test"] for g in entries]
        culprit: Optional[Dict[str, Any]] = None
        fixes = claim = ""
        if key in ("pre_existing", "env_or_flaky"):
            category = knownred.PRE_EXISTING if key == "pre_existing" else knownred.ENV_OR_FLAKY
            tkey = "%s/fix/%s" % (me, key)
        else:
            category = knownred.ATTRIBUTED
            ln = next(x for x in lands if integrate.landing_key(x) == key)
            slugs = [s for s in ln.get("tickets") or [] if isinstance(s, str)]
            author = obj(ln.get("author"))
            culprit = {"wi": wi_of(slugs[0]) if slugs else "", "name": slugs[0] if slugs else "",
                       "repo": str(ln.get("repo") or ""), "commit": str(ln.get("sha") or ""),
                       "committer": str(author.get("email") or author.get("name") or "")}
            fixes = culprit["wi"]
            claim = reporter_of(slugs[0]) if slugs else ""
            tkey = "%s/fix/%s" % (me, hashlib.sha256(key.encode("utf-8")).hexdigest()[:16])
            details["culprits"].append({"key": key, "name": culprit["name"] or short(culprit["commit"]),
                                        "wi": culprit["wi"], "repo": culprit["repo"], "commit": culprit["commit"]})
        rec = knownred.new_record(knownred.SOURCE_L3, branch, tests, culprit, category, me, at)
        why = "\n".join("- `%s`: %s" % (g["test"]["unit"], g["why"]) for g in entries)
        goal, content = knownred.ticket_text(rec, why)
        ft = knownred.FixTicket(key=tkey, goal=goal, content=content, record=rec, lane=lane, claim_for=claim, fixes=fixes)
        ops += ft.ops()
        details["tickets"].append({"key": tkey, "goal": goal, "category": category, "culprit": culprit, "tests": tests,
                                   "claim_for": claim, "relations": ft.relations()})

    def judged(t: Mapping[str, Any]) -> bool:
        e = repos.get(str(t.get("repo")))
        if not isinstance(e, dict) or e.get("result") not in (GREEN, RED):
            return False
        return any(c.get("name") == t.get("unit") and c.get("status") in (PASS, FAIL) for c in e.get("checks") or [])

    def failing(t: Mapping[str, Any]) -> bool:
        e = repos.get(str(t.get("repo")))
        return isinstance(e, dict) and str(t.get("unit")) in failing_checks(e)

    def landed(k: knownred.Known) -> bool:
        return k.name in landed_slugs or k.wi in landed_slugs

    def claim_for(k: knownred.Known) -> str:
        c = k.record.get("culprit") or {}
        return reporter_of(str(c.get("name") or "")) if isinstance(c, dict) else ""

    st = knownred.settle(knowns, judged, failing, landed, me, at, claim_for)
    ops += st.writes
    for ft in st.tickets:
        ft.lane = lane
        ops += ft.ops()
        details["tickets"].append({"key": ft.key, "goal": ft.goal, "category": ft.record["category"],
                                   "culprit": ft.record.get("culprit"), "tests": ft.record["tests"],
                                   "claim_for": ft.claim_for, "relations": ft.relations()})
    details["settled"] = {"fixed": st.fixed, "not_fixed": st.not_fixed, "failing": st.failing}
    return ops, details


def bisect(base: str, commits: Sequence[str], fails: Callable[[str], bool]) -> int:
    """The first of commits (the first-parent landings after base, oldest
    first, the last the red head) at which fails says the check fails, by
    binary search; -1 when base fails too; ValueError when the head does not
    fail (the red does not reproduce)."""
    if not commits:
        raise ValueError("no commits to bisect")
    if fails(base):
        return -1
    last = len(commits) - 1
    if not fails(commits[last]):
        raise ValueError("the check does not fail at the head %s" % commits[last])
    lo, hi = -1, last
    while hi - lo > 1:
        mid = (lo + hi) // 2
        if fails(commits[mid]):
            hi = mid
        else:
            lo = mid
    return hi


class NeedMore(Exception):
    """The re-runs left do not fit this invocation's deadline: the answers so
    far are kept, and the same command line goes on from them."""


RERUNS = "reruns.json"


def rerun_fails(root: str, environ: Mapping[str, str], contracts: Mapping[str, Mapping[str, Any]],
                runner: Runner, deadline_s: float, clock: Callable[[], float]) -> Fails:
    """fails(repo, commit, checks): the contract's rerun of checks at commit.
    Every answer is kept in artifacts/rehearse/reruns.json, so a killed or
    deadline-bound handoff never re-runs what it already knows; a re-run
    that would not fit before the deadline after another one in this
    invocation raises NeedMore."""
    art = os.path.join(root, "artifacts", "rehearse")
    cache_path = os.path.join(art, RERUNS)
    try:
        cache: Dict[str, Dict[str, bool]] = obj(loads(read_text(cache_path)))
    except (OSError, ValueError):
        cache = {}
    end = clock() + deadline_s
    ran = [0]

    def fails(repo: str, commit: str, checks: Sequence[str]) -> Dict[str, bool]:
        key = "%s %s %s" % (repo, commit, ",".join(checks))
        if isinstance(cache.get(key), dict):
            return dict(cache[key])
        con = contracts[repo]
        budget = con["timeout_minutes"] * 60.0
        left = end - clock()
        if ran[0] > 0 and left < budget:
            raise NeedMore("%d re-run(s) done in this invocation" % ran[0])
        ran[0] += 1
        n = len(cache) + 1
        out_path = os.path.join(art, "%s-rerun-%d.json" % (repo, n))
        log = os.path.join(art, "%s-rerun-%d.log" % (repo, n))
        code, text = runner(list(con["rerun"]) + [",".join(checks)], os.path.join(root, "repos", repo),
                            rehearsal_env(environ, commit, out_path), max(60.0, min(budget, left)), log)
        rr = result_of(text, code)
        if rr["status"] == ERROR:
            got = {c: True for c in checks}
        else:
            status = {str(c["name"]): c["status"] for c in rr["checks"]}
            got = {c: status.get(c) != PASS for c in checks}
        cache[key] = got
        atomic.write(cache_path, jsonout.dumps(cache).encode("utf-8"), 0o644)
        return got

    return fails


def handoff(inv: Invocation, args: List[str], environ: Mapping[str, str], hubrun: HubRunner,
            runner: Runner = run_command) -> int:
    p = _parser("handoff")
    p.add_argument("--run", default="", help="run's result file")
    p.add_argument("--lane", default="develop", help="the lane fix tickets are filed on")
    p.add_argument("--ops-out", default="", help="on exit 0 write the hub writes there (pf step hub batch)")
    p.add_argument("--decision-out", default="", help="on exit 0 write the decision there ({round, result})")
    ns = p.parse_args(args)
    inv.out, inv.json = ns.out, ns.json
    if ns.rest:
        return inv.usage("unexpected arguments [%s]" % " ".join(ns.rest))
    if not ns.run or not ns.ops_out or not ns.decision_out:
        return inv.usage("--run, --ops-out and --decision-out are required")
    me = environ.get(stepenv.ENV_WI_ID, "")
    if not me:
        return inv.usage("handoff needs PF_WI_ID (the rehearsal): it runs inside the rehearsal's step")
    for path in (ns.ops_out, ns.decision_out):
        try:
            os.remove(path)
        except OSError:
            pass
    root = os.path.abspath(ns.capsule)
    try:
        _, rd = integrate.read_step_result(ns.run, COMMAND)
    except InputError as err:
        inv.summary = "an input is unreadable: %s" % err
        return 2
    contracts: Dict[str, Dict[str, Any]] = {}
    for repo, e in (rd.get("repos") or {}).items():
        dr = os.path.join(root, "repos", repo)
        c = git.run(dr, "show", str((e or {}).get("head") or "HEAD") + ":" + CONTRACT_REL, timeout=integrate.GIT_TIMEOUT)
        try:
            contracts[repo] = contract_of(c.stdout.decode("utf-8", "replace")) if c.exit_code == 0 else {}
        except ContractError:
            contracts[repo] = {}
    rerun_argv = {repo: list(c.get("rerun") or []) for repo, c in contracts.items()}
    fails = rerun_fails(root, environ, contracts, runner, inv.deadline(0) / 1e9, time.monotonic)
    try:
        ops, details = settle_run(rd, fails, rerun_argv, me, ns.lane, now_stamp())
    except NeedMore as more:
        inv.summary = "more re-runs to do (%s): run the same line again" % more
        return 3
    inv.details = details
    inv.heads = {repo: str(e.get("head") or "") for repo, e in (rd.get("repos") or {}).items() if isinstance(e, dict)}
    rnd = environ.get(stepenv.ENV_ROUND, "")
    decision = {"round": int(rnd) if rnd.isdigit() else rnd, "result": details["result"]}
    try:
        atomic.write(ns.ops_out, jsonout.dumps(ops).encode("utf-8"), 0o644)
        atomic.write(ns.decision_out, jsonout.dumps(decision).encode("utf-8"), 0o644)
    except OSError as err:
        inv.summary = "the hand-off files could not be written: %s" % err
        return 2
    s = details["settled"]
    inv.summary = "the rehearsal is %s: %d fix ticket(s), %d flaky; known reds fixed %d, not fixed %d, still failing %d" % (
        details["result"], len(details["tickets"]), len(details["flaky"]), len(s["fixed"]), len(s["not_fixed"]), len(s["failing"]))
    return 0


# ---------------------------------------------------------------------------
# close


def close(inv: Invocation, args: List[str], environ: Mapping[str, str], _hub: HubRunner) -> int:
    p = _parser("close")
    p.add_argument("--run", default="", help="run's result file")
    p.add_argument("--decision", default="", help="handoff's decision file")
    p.add_argument("--handoff", default="", help="handoff's result file (missing = none)")
    p.add_argument("--calls", default="", help="the step call ledger (the fix tickets filed)")
    p.add_argument("--record-out", default="", help="on exit 0 write the wrap attr rehearsal there")
    ns = p.parse_args(args)
    inv.out, inv.json = ns.out, ns.json
    if ns.rest:
        return inv.usage("unexpected arguments [%s]" % " ".join(ns.rest))
    if not ns.run or not ns.decision or not ns.record_out:
        return inv.usage("--run, --decision and --record-out are required")
    try:
        _, rd = integrate.read_step_result(ns.run, COMMAND)
        decision = read_json(ns.decision)
        hd: Dict[str, Any] = {}
        if ns.handoff and os.path.exists(ns.handoff):
            _, hd = integrate.read_step_result(ns.handoff, COMMAND)
        filed = integrate.filed_tickets(ns.calls) if ns.calls else []
    except InputError as err:
        inv.summary = "an input is unreadable: %s" % err
        return 2
    if not isinstance(decision, dict) or decision.get("result") not in (GREEN, RED, ERROR, NONE):
        inv.summary = "the decision names no result of green, red, error or none"
        return 2
    if hd and hd.get("result") != decision["result"]:
        inv.summary = "the decision (%s) contradicts handoff's result (%s)" % (decision["result"], hd.get("result"))
        return 2
    repos: Dict[str, Any] = {}
    for repo, e in sorted((rd.get("repos") or {}).items()):
        if not isinstance(e, dict):
            continue
        repos[repo] = {"commit": e.get("head", ""), "assembled_commit": e.get("assembled_commit", ""),
                       "version": e.get("version", ""), "from": e.get("from", ""),
                       "covers": [c for c in e.get("covers") or [] if isinstance(c, str)], "result": e.get("result", ERROR),
                       "reason": e.get("reason", ""), "env_fingerprint": e.get("env_fingerprint", ""),
                       "checks": [{"name": c.get("name"), "status": c.get("status")} for c in e.get("checks") or []
                                  if isinstance(c, dict)]}
    settled = obj(hd.get("settled")) or {"fixed": [], "not_fixed": [], "failing": []}
    rec = {"result": decision["result"], "branch": rd.get("branch", ""), "trigger": rd.get("trigger") or "manual", "repos": repos,
           "flaky": hd.get("flaky") or [], "culprits": hd.get("culprits") or [], "fix_tickets": filed,
           "known_red": settled, "closed_at": now_stamp()}
    try:
        atomic.write(ns.record_out, jsonout.dumps(rec).encode("utf-8"), 0o644)
    except OSError as err:
        inv.summary = "the record could not be written: %s" % err
        return 2
    inv.details = rec
    inv.heads = {repo: str(r["commit"]) for repo, r in repos.items()}
    inv.summary = "rehearsal %s on %s (%s): %s" % (rec["result"], rec["branch"] or "-", rec["trigger"],
                                                   ", ".join("%s at %s" % (r, short(str(v["commit"]))) for r, v in repos.items()) or "no repository")
    return 0


SUBCOMMANDS: Dict[str, Callable[..., int]] = {"run": run, "handoff": handoff, "close": close}


def main(argv: Optional[List[str]] = None, environ: Optional[Mapping[str, str]] = None,
         hub: Optional[HubRunner] = None, runner: Optional[Runner] = None) -> int:
    """The script: argv without the program name; environ, hub and runner
    are a test's (default: the process's, `pf --json step hub`, the real
    command)."""
    args = list(sys.argv[1:] if argv is None else argv)
    env = os.environ if environ is None else environ
    if args and args[0] in ("-h", "--help", "help"):
        print(__doc__)
        return 0
    inv = Invocation(COMMAND, args, env)
    names = " | ".join(SUBCOMMANDS)
    if not args:
        return inv.usage("a subcommand is required: " + names)
    fn = SUBCOMMANDS.get(args[0])
    if fn is None:
        return inv.usage("%s is no subcommand: %s" % (json.dumps(args[0]), names))
    runner_hub = hub if hub is not None else hub_runner(env)
    try:
        if fn is close:
            code = fn(inv, args[1:], env, runner_hub)
        else:
            code = fn(inv, args[1:], env, runner_hub, runner or run_command)
    except SystemExit as e:
        return int(e.code or 0) if not isinstance(e.code, str) else 2
    return inv.finish(code)


if __name__ == "__main__":
    sys.exit(main())
