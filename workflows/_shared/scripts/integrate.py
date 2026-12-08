"""integrate.py — the integration lane's batch: what it covers, how its red
is handed off and what it records, written to a result file (schema
pf-step-result/1, command ``integrate.py``); and the trigger's count.

Usage (from the capsule root, or with --capsule):

  integrate.py collect [--pool FILE] [--capsule DIR] [--json] [--out PATH]
  integrate.py handoff --batch FILE --land FILE --gate FILE [--triage FILE]
      [--lane LANE] --ops-out FILE --decision-out FILE [--capsule DIR] [--json] [--out PATH]
  integrate.py close --batch FILE --decision FILE [--land FILE] [--gate FILE]
      [--triage FILE] [--handoff FILE] [--calls FILE] --record-out FILE
      [--capsule DIR] [--json] [--out PATH]
  integrate.py count --branch B --project P --repo NAME=DIR... [--from FILE]
      [--landings N] [--frozen] [--json] [--out PATH]

The hub is read through the step's own hub reads (`pf --json step hub
list` / `get`, scoped to the step's project and its hub whitelist), or
— collect's --pool, a test's or an operator's hand run — from a file of
work items; the project and the lane are the capsule's (capsule.json). Nothing here
writes to aihub: the writes are files the skills register (`pf step hub
batch`, `pf step hub wrap-attrs integration_batch`).

A batch covers one target branch: the batch's attrs ``integrate.branch``
(none: each repo's default branch). Its range runs, per repo, from the
end of the newest finished batch on that branch (that batch's
``integration_batch.main``; none yet: the newest green tag in the branch,
else no start) to the branch's head now. Every first-parent commit in the
range is a landing (pfstep.landings): a lane's merge, a session's, a
person's — the batch gates the repos with at least one.

collect pins each repo's branch head and takes the range. Another
unfinished batch on the same branch refuses the batch (`refused`: nothing
is pinned). It also reads the branch's active known reds (the fix tickets'
attrs ``known_red``, source l2) and every test an earlier batch on the
branch judged flaky. Exit 0: the batch is taken (refused and empty are
facts of the details); 2: the hub unreadable, a fetch failed, no repos/.
Details (batch.json): {batch, branch, heads, from, repos: {repo: {branch,
head, from, start, skip}}, gated, landings: [{repo, sha, subject, how,
tickets | unticketed and author, key, at}], landing_count, items:
{slug: {id, reporter}}, known_reds: [{wi, name, record}], flaky_seen:
[{repo, command, unit}], previous, refused, empty, taken_at}

handoff settles the gate's outcome: the result (green: the gate passed,
or every failure was flaky and the regate passed — its e2e on a shared
environment too, when one ran; red: a repo failed, or the e2e did —
`new_red` false when every failure left is an active known red; empty:
nothing gated), one fix ticket per culprit landing (urgent, on --lane, relation
fixes to the culprit's work item, claim_for its reporter, attrs
known_red), one for the reds no landing is blamed for (category
env_or_flaky, or pre_existing) — and the known reds this run settles
(fixed: every test passed; not_fixed: its fix landed in the batch and a
test is still red — a new fix ticket carries it to the same person).
Exit 0: --ops-out holds the hub writes ([] when none) and --decision-out
the result {round, result}; 2: an input unreadable.
Details: {result, new_red, tickets: [{key, goal, category, culprit, tests,
claim_for, relations}],
settled: {fixed, not_fixed, failing}, flaky: [test], culprits: [...]}

close assembles the batch's record (--record-out, the wrap attr
integration_batch): {result, new_red (red only), branch, from, main, tags,
landings: [{repo, sha, ticket, tickets, how, at}], landing_count, items,
fixes, fix_tickets, culprits, known_red: {failing, fixed, not_fixed},
flaky, refused, empty, closed_at, e2e: {env, kind, repo, commit, result,
step, exit, detail} (when the gate ran one), gates: {repo: {commit, passed, run,
incomplete, commands: [{name, phase, exit, timed_out, unmet, not_run,
log}]}}}. ``main`` is the batch's end per repo (land's pins), the next
batch's start. ``gates`` is the deciding gate run (``run``: gate, or the
triage's regate); a ``log`` is ``<machine>:<path in the capsule>`` — the
gate's machine label (else the closing step's ``PF_DAEMON_ID``, else
none) — and a log outside the capsule is left out. The decision
must agree with the gate files: exit 2 when it does not.

count is the trigger's: the landings on --branch after --from (a JSON
object repo -> commit; none: the newest green tag in the branch, else
fire once to set a start) in each --repo's clone (refs/remotes/origin/B,
else refs/heads/B). Exit 0: at least --landings landings (1 with
--frozen; default 3) — fire; 1: fewer; 2: unreadable.
Details: {branch, heads, from, landings, landing_count, threshold, fire}.
"""

import os
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import argparse  # noqa: E402
import datetime  # noqa: E402
import hashlib  # noqa: E402
import json  # noqa: E402
from typing import Any, Callable, Dict, List, Mapping, Optional, Sequence, Tuple  # noqa: E402

from pfstep import atomic, git, gotext, jsonout, knownred, landings, layout, result, stepenv  # noqa: E402
from pfstep import integration as rules  # noqa: E402
from pfstep.hub import HubError  # noqa: E402
from pfstep.hub import Runner as HubRunner  # noqa: E402
from pfstep.hub import runner as hub_runner  # noqa: E402
from pfstep.gotext import or_text, quote, short, trim_space  # noqa: E402
from pfstep.invoke import Invocation, Parser  # noqa: E402

COMMAND = "integrate.py"
GATE = "gate.py"
# the triage unit of a red e2e on a shared environment (gate.py's)
E2E_COMMAND = "e2e"
LAND = "land.py"
CAPSULE_JSON = "capsule.json"

# GIT_TIMEOUT bounds one git command of the lane (a fetch included; seconds).
GIT_TIMEOUT = 600.0

# The list bounds: a project's landed records, its batches on the lane and
# a branch's known reds (newest first).
ITEMS_LIMIT = 1000
BATCHES_LIMIT = 200
KNOWN_LIMIT = 500

DEFAULT_LANDINGS = 3

# NO_START_LIMIT caps the history a branch no batch covered yet is read for.
NO_START_LIMIT = 200

ERR_CORE_NOT_FOUND = "CORE-404"
ERR_DAEMON_NOT_FOUND = "DAEMON-404"


def now_stamp() -> str:
    return result.stamp(datetime.datetime.now(datetime.timezone.utc))


def sorted_dict(m: Mapping[str, Any]) -> Dict[str, Any]:
    return {k: m[k] for k in sorted(m)}


def loads(text: str) -> Any:
    def refuse(name: str) -> Any:
        raise ValueError("invalid character in literal %s" % name)

    return json.loads(text, parse_constant=refuse)


def read_text(path: str) -> str:
    with open(path, "rb") as f:
        return f.read().decode("utf-8", "replace")


class InputError(Exception):
    pass


# ---------------------------------------------------------------------------
# git


class GitError(Exception):
    pass


def git_run(directory: str, *args: str) -> str:
    try:
        return git.git(directory, *args, timeout=GIT_TIMEOUT)
    except git.GitError as err:
        raise GitError(str(err)) from None


def default_branch(directory: str) -> str:
    """origin's default branch (origin/HEAD, else main)."""
    c = git.run(directory, "symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD", timeout=GIT_TIMEOUT)
    if c.exit_code == 0:
        b = trim_space(c.stdout.decode("utf-8", "replace"))
        if b.startswith("origin/"):
            b = b[len("origin/"):]
        if b:
            return b
    return "main"


def fetch(directory: str, *branches: str) -> None:
    """origin's named branches into refs/remotes/origin/*, and the green tags."""
    args = ["fetch", "-q", "origin", "+refs/tags/green/*:refs/tags/green/*"]
    for b in branches:
        args.append("+refs/heads/" + b + ":refs/remotes/origin/" + b)
    git_run(directory, *args)


def rev_or_empty(directory: str, r: str) -> str:
    c = git.run(directory, "rev-parse", "--verify", "--quiet", r + "^{commit}", timeout=GIT_TIMEOUT)
    return trim_space(c.stdout.decode("utf-8", "replace")) if c.exit_code == 0 else ""


def is_ancestor(directory: str, a: str, b: str) -> bool:
    return git.run(directory, "merge-base", "--is-ancestor", a, b, timeout=GIT_TIMEOUT).exit_code == 0


def newest_green(directory: str, ref: str) -> str:
    """The newest green tag merged into ref ("" = none)."""
    try:
        out = git_run(directory, "tag", "--list", "green/*", "--merged", ref)
    except GitError:
        return ""
    return rules.newest_green_of(gotext.fields(out))


def start_of(directory: str, head: str, previous: str) -> Tuple[str, str]:
    """A repo's range start (commit, where it came from): the previous
    batch's end when it is in head, else the newest green tag in head,
    else none."""
    if previous and is_ancestor(directory, previous, head):
        return previous, "previous batch"
    t = newest_green(directory, head)
    if t:
        c = rev_or_empty(directory, "refs/tags/" + t)
        if c:
            return c, t
    return "", ""


# ---------------------------------------------------------------------------
# the hub


class Hub:
    """The lane's reads over the step's hub."""

    def __init__(self, run: HubRunner) -> None:
        self.run = run

    def list(self, status: str = "", bundle: str = "", attrs: Sequence[str] = (), limit: int = 0) -> List[Dict[str, Any]]:
        args = ["list"]
        for flag, v in (("--status", status), ("--bundle", bundle)):
            if v:
                args += [flag, v]
        for a in attrs:
            args += ["--attr", a]
        if limit > 0:
            args += ["--limit", str(limit)]
        raw = self.run(args)
        try:
            page = loads(raw.decode("utf-8", "replace"))
        except ValueError as e:
            raise RuntimeError("pf step hub list: the answer is not a work item list: %s" % e) from None
        items = page.get("items") if isinstance(page, dict) else None
        if items is None:
            items = []
        if not isinstance(items, list) or not all(isinstance(i, dict) for i in items):
            raise RuntimeError("pf step hub list: the answer is not a work item list")
        return [dict(i) for i in items]

    def get(self, ref: str) -> Optional[Dict[str, Any]]:
        try:
            raw = self.run(["get", ref])
        except HubError as e:
            if e.code in (ERR_CORE_NOT_FOUND, ERR_DAEMON_NOT_FOUND):
                return None
            raise
        try:
            wi = loads(raw.decode("utf-8", "replace"))
        except ValueError as e:
            raise RuntimeError("pf step hub get %s: the answer is not a work item: %s" % (ref, e)) from None
        if not isinstance(wi, dict):
            raise RuntimeError("pf step hub get %s: the answer is not a work item" % ref)
        return wi


def _attr_at(attrs: Any, path: str) -> Any:
    v = attrs
    for p in path.split("."):
        if not isinstance(v, dict):
            return None
        v = v.get(p)
    return v


def file_hub(path: str) -> HubRunner:
    """The step's hub reads answered from a file of work items (a JSON
    array, or {"items": [...]}): a test's, an operator's hand run. A list
    narrows by --bundle, --status and --attr <path>=<value>; a get finds an
    id or a slug."""
    try:
        doc = loads(read_text(path))
    except (OSError, ValueError) as err:
        raise RuntimeError("the pool file %s: %s" % (path, err)) from None
    if isinstance(doc, dict):
        doc = doc.get("items")
    if not isinstance(doc, list) or not all(isinstance(i, dict) for i in doc):
        raise RuntimeError("the pool file %s is no list of work items" % path)
    items: List[Dict[str, Any]] = list(doc)

    def run(args: List[str]) -> bytes:
        if args and args[0] == "list":
            out = list(items)
            rest = args[1:]
            while len(rest) >= 2:
                flag, v = rest[0], rest[1]
                rest = rest[2:]
                if flag == "--bundle":
                    out = [i for i in out if i.get("bundle_name") == v]
                elif flag == "--status":
                    out = [i for i in out if i.get("status") == v]
                elif flag == "--attr":
                    ap, _, want = v.partition("=")
                    out = [i for i in out if _attr_at(i.get("attrs"), ap) == want]
            return json.dumps({"items": out}).encode("utf-8")
        if len(args) == 2 and args[0] == "get":
            for i in items:
                if args[1] in (i.get("id"), i.get("slug")):
                    return json.dumps(i).encode("utf-8")
            raise HubError(ERR_DAEMON_NOT_FOUND, "get: work item %s not found in the pool file" % args[1])
        raise RuntimeError("the pool file answers list and get, not %s" % " ".join(args))

    return run


def attrs_of(wi: Mapping[str, Any]) -> Dict[str, Any]:
    a = wi.get("attrs")
    return dict(a) if isinstance(a, dict) else {}


def capsule_identity(root: str) -> Dict[str, str]:
    try:
        doc = loads(read_text(os.path.join(root, CAPSULE_JSON)))
    except (OSError, ValueError) as err:
        raise RuntimeError("the capsule's %s: %s" % (CAPSULE_JSON, err)) from None
    if not isinstance(doc, dict) or not doc.get("project") or not doc.get("bundle_name"):
        raise RuntimeError("the capsule's %s names no project and lane (bundle_name)" % CAPSULE_JSON)
    return {"project": str(doc["project"]), "lane": str(doc["bundle_name"])}


def batch_branch(wi: Mapping[str, Any]) -> str:
    """The branch a batch work item names ("" = the default branch)."""
    start = attrs_of(wi).get(rules.START_KEY)
    b = start.get("branch") if isinstance(start, dict) else None
    if isinstance(b, str) and b:
        return b
    rec = attrs_of(wi).get(rules.BATCH_KEY)
    b = rec.get("branch") if isinstance(rec, dict) else None
    return b if isinstance(b, str) else ""


def landing_key(ln: Mapping[str, Any]) -> str:
    """A landing's identity across repositories: its set of work items, or
    the commit itself when it names none."""
    tickets = sorted(t for t in ln.get("tickets") or [] if isinstance(t, str))
    if tickets:
        return "items:" + ",".join(tickets)
    return "commit:%s:%s" % (ln.get("repo") or "", ln.get("sha") or "")


def landings_since(directory: str, repo: str, start: str, head: str, project: str,
                   records: Mapping[str, Sequence[str]]) -> List[landings.Landing]:
    """The landings of one repository's branch after start up to head; with
    no start, at most NO_START_LIMIT of the newest."""
    since = start
    if not since:
        c = git.run(directory, "rev-list", "--first-parent", "--max-count=1", "--skip=%d" % NO_START_LIMIT, head, timeout=GIT_TIMEOUT)
        since = trim_space(c.stdout.decode("utf-8", "replace")) if c.exit_code == 0 else ""
    return landings.landings(directory, head, project, since or None, repo, records)


def landing_doc(ln: landings.Landing) -> Dict[str, Any]:
    d: Dict[str, Any] = dict(ln.as_record())
    d["key"] = landing_key(d)
    return d


def landing_entry(ln: Mapping[str, Any]) -> Dict[str, Any]:
    """A landing as the batch record keeps it: {repo, sha, ticket (the first
    work item, "" when unticketed), tickets, how, at (its commit time, UTC)}."""
    tickets = [t for t in ln.get("tickets") or [] if isinstance(t, str)]
    out: Dict[str, Any] = {"repo": ln.get("repo"), "sha": ln.get("sha"), "ticket": tickets[0] if tickets else "",
                           "tickets": tickets, "how": ln.get("how"), "at": ln.get("at", "")}
    if not tickets and isinstance(ln.get("author"), dict):
        out["author"] = ln["author"]
    return out


def commit_times(directory: str, shas: Sequence[str]) -> Dict[str, str]:
    """Each commit's committer time, RFC 3339 in UTC."""
    if not shas:
        return {}
    out = git_run(directory, "log", "--no-walk=unsorted", "--format=%H %ct", *shas)
    times: Dict[str, str] = {}
    for line in out.splitlines():
        sha, _, ct = line.partition(" ")
        if sha and ct.strip().isdigit():
            times[sha] = result.stamp(datetime.datetime.fromtimestamp(int(ct), datetime.timezone.utc))
    return times


def landed_records(hub: Hub) -> Dict[str, Dict[str, List[str]]]:
    """repo -> commit -> the slugs whose landing record names the commit."""
    out: Dict[str, Dict[str, List[str]]] = {}
    items = hub.list(status=rules.STATUS_DONE, attrs=[rules.KEY + ".state=" + rules.LANDED], limit=ITEMS_LIMIT)
    for it in items:
        slug = str(it.get("slug") or it.get("id") or "")
        for repo, cs in rules.merge_commits_of(attrs_of(it).get(rules.KEY)).items():
            for c in cs:
                out.setdefault(repo, {}).setdefault(c, []).append(slug)
    return out


def known_reds(hub: Hub, branch: str) -> List[knownred.Known]:
    """The branch's active l2 known reds; a malformed record is an error."""
    out: List[knownred.Known] = []
    for it in hub.list(attrs=[knownred.KEY + ".branch=" + branch], limit=KNOWN_LIMIT):
        rec = attrs_of(it).get(knownred.KEY)
        name = str(it.get("slug") or it.get("id") or "")
        try:
            checked = knownred.check(rec)
        except knownred.ShapeError as err:
            raise RuntimeError("%s: %s" % (name, err)) from None
        out.append(knownred.Known(wi=str(it.get("id") or ""), name=name, record=dict(checked)))
    return knownred.active(out, knownred.SOURCE_L2, branch)


# ---------------------------------------------------------------------------
# collect


def _parser(sub: str) -> Parser:
    p = Parser(COMMAND + " " + sub)
    p.add_argument("--capsule", default=".", help="the batch capsule root (repos/<name> clones)")
    p.add_argument("--json", action="store_true", help="print the result as one JSON object on stdout")
    p.add_argument("--out", default="", help="write the result file there (atomically)")
    p.add_argument("rest", nargs=argparse.REMAINDER, help=argparse.SUPPRESS)
    return p


def collect(inv: Invocation, args: List[str], environ: Mapping[str, str], run: HubRunner) -> int:
    p = _parser("collect")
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
            run = file_hub(ns.pool)
        except RuntimeError as err:
            inv.summary = str(err)
            return 2
    batch = environ.get(stepenv.ENV_WI_ID, "")
    if not batch:
        return inv.usage("collect needs PF_WI_ID (the batch): it runs inside the batch's step")
    hub = Hub(run)
    heads_out: Dict[str, str] = {}
    d: Dict[str, Any] = {"batch": batch, "branch": "", "heads": heads_out, "from": {}, "repos": {}, "gated": None,
                         "landings": [], "landing_count": 0, "items": {}, "known_reds": [], "flaky_seen": [], "previous": ""}
    inv.details = d
    inv.heads = heads_out
    taken_at = now_stamp()
    try:
        idn = capsule_identity(root)
        me = hub.get(batch)
        if me is None:
            raise RuntimeError("the batch %s is not found through the step's hub" % batch)
        branch = batch_branch(me)
        batches = hub.list(bundle=idn["lane"], limit=BATCHES_LIMIT)
    except (HubError, RuntimeError) as err:
        inv.summary = "reading the batch through the step's hub: %s" % err
        return 2

    def repo_dir(repo: str) -> str:
        return os.path.join(root, "repos", repo)

    defaults = {repo: default_branch(repo_dir(repo)) for repo in repos}
    first_default = defaults[repos[0]] if repos else "main"
    if branch == first_default:
        branch = ""
    d["branch"] = branch or first_default

    def same_line(b: str) -> bool:
        return (b if b != first_default else "") == branch

    batches.sort(key=lambda b: int(b.get("seq") or 0), reverse=True)
    for b in batches:
        if b.get("id") == batch or b.get("status") in rules.FINISHED:
            continue
        if same_line(batch_branch(b)):
            d["refused"] = "another batch on %s (%s, %s) is not finished: one batch at a time per branch" % (
                d["branch"], b.get("slug") or b.get("id"), b.get("status"))
            d["taken_at"] = taken_at
            inv.summary = "refused: " + d["refused"]
            return 0
    previous: Dict[str, str] = {}
    flaky: Dict[str, Dict[str, str]] = {}
    for b in batches:
        if b.get("status") != rules.STATUS_DONE or not same_line(batch_branch(b)):
            continue
        rec = attrs_of(b).get(rules.BATCH_KEY)
        if not isinstance(rec, dict):
            continue
        if not d["previous"]:
            d["previous"] = str(b.get("slug") or b.get("id") or "")
            main = rec.get("main")
            previous = {k: v for k, v in (main if isinstance(main, dict) else {}).items() if isinstance(v, str)}
        for t in rec.get("flaky") or []:
            if isinstance(t, dict):
                flaky[knownred.id_of(t)] = {k: str(t.get(k) or "") for k in ("repo", "command", "unit")}
    d["flaky_seen"] = [flaky[k] for k in sorted(flaky)]
    try:
        records = landed_records(hub)
        d["known_reds"] = [{"wi": k.wi, "name": k.name, "record": k.record} for k in known_reds(hub, d["branch"])]
    except (HubError, RuntimeError) as err:
        inv.summary = "reading the landed records and known reds through the step's hub: %s" % err
        return 2
    gated: List[str] = []
    all_landings: List[Dict[str, Any]] = []
    for repo in repos:
        dr = repo_dir(repo)
        rb = branch or defaults[repo]
        try:
            fetch(dr, rb)
        except GitError as err:
            if branch:
                d["repos"][repo] = {"branch": rb, "head": "", "skip": "origin has no %s" % rb}
                continue
            inv.summary = "%s: fetching %s: %s" % (repo, rb, err)
            d["taken_at"] = taken_at
            return 2
        head = rev_or_empty(dr, "refs/remotes/origin/" + rb)
        if not head:
            inv.summary = "%s: origin has no %s" % (repo, rb)
            return 2
        start, why = start_of(dr, head, previous.get(repo, ""))
        try:
            lns = [landing_doc(ln) for ln in landings_since(dr, repo, start, head, idn["project"], records.get(repo, {}))]
            times = commit_times(dr, [str(ln["sha"]) for ln in lns])
            for ln in lns:
                ln["at"] = times.get(str(ln["sha"]), "")
        except (git.GitError, GitError, landings.ConfError) as err:
            inv.summary = "%s: reading the landings: %s" % (repo, err)
            return 2
        heads_out[repo] = head
        entry: Dict[str, Any] = {"branch": rb, "head": head}
        if start:
            entry["from"], entry["start"] = start, why
            d["from"][repo] = start
        if not lns:
            entry["skip"] = "no landing since %s" % (short(start) if start else "the start")
        else:
            gated.append(repo)
        d["repos"][repo] = entry
        all_landings.extend(lns)
    d["gated"] = gated or None
    d["landings"] = all_landings
    d["landing_count"] = len({ln["key"] for ln in all_landings})
    slugs = sorted({s for ln in all_landings for s in ln.get("tickets") or []})
    try:
        for s in slugs:
            wi = hub.get(s)
            if wi is not None:
                d["items"][s] = {"id": str(wi.get("id") or ""), "reporter": str(wi.get("reporter") or "")}
    except (HubError, RuntimeError) as err:
        inv.summary = "reading the landed work items through the step's hub: %s" % err
        return 2
    if not gated:
        d["empty"] = "nothing new to gate on %s: no landing since the last batch" % d["branch"]
    d["taken_at"] = taken_at
    if not gated:
        inv.summary = d["empty"]
    else:
        inv.summary = "%d landing(s) on %s, %d repo(s) to gate (%s); %d active known red(s)" % (
            d["landing_count"], d["branch"], len(gated), ", ".join(gated), len(d["known_reds"]))
    return 0


# ---------------------------------------------------------------------------
# reading the files


def read_step_result(path: str, name: str) -> Tuple[Dict[str, Any], Dict[str, Any]]:
    """A step result file of command name: (the envelope, its details)."""
    try:
        doc = loads(read_text(path))
    except OSError as err:
        raise InputError(gotext.os_error("open", err)) from None
    except ValueError as err:
        raise InputError("not JSON: %s" % err) from None
    if not isinstance(doc, dict) or doc.get("schema") != result.SCHEMA or doc.get("command") != name:
        raise InputError("not a %s result file" % name)
    det = doc.get("details")
    if not isinstance(det, dict):
        raise InputError("its details are no object")
    return doc, det


def read_json(path: str) -> Any:
    try:
        return loads(read_text(path))
    except OSError as err:
        raise InputError(gotext.os_error("open", err)) from None
    except ValueError as err:
        raise InputError("not JSON: %s" % err) from None


def filed_tickets(path: str) -> List[str]:
    """The references the step call ledger records filed: every executed
    `file` write, in ledger order, each once. A missing ledger filed none;
    a torn line is skipped."""
    try:
        raw = read_text(path)
    except FileNotFoundError:
        return []
    except OSError as err:
        raise InputError(gotext.os_error("open", err)) from None
    out: List[str] = []
    for text in raw.split("\n"):
        if not trim_space(text):
            continue
        try:
            line = loads(text)
        except ValueError:
            continue
        if not isinstance(line, dict):
            continue
        if line.get("kind") == "exec" and line.get("verb") == "hub.file" and line.get("outcome") == "done":
            ref = line.get("ref")
            if isinstance(ref, str) and ref and ref not in out:
                out.append(ref)
    return out


class Outcome:
    """What the gate files say: per gated repo passed or not, the tags, the
    failing units (from the triage)."""

    def __init__(self) -> None:
        self.judged: Dict[str, bool] = {}
        self.tags: Dict[str, str] = {}
        self.untagged = ""
        self.not_judged: List[str] = []
        self.units: List[Dict[str, Any]] = []
        self.triaged = False
        # the gate run that decided: its repos' details, which run it was
        # (gate or regate) and the machine it ran on ("" = not recorded)
        self.repos: Dict[str, Any] = {}
        self.run = "gate"
        self.machine = ""
        # the deciding run's e2e on a shared environment (None = none ran)
        self.e2e: Optional[Dict[str, Any]] = None

    def green(self) -> bool:
        """Every judged repo passed, and the e2e too when one ran."""
        return all(self.judged.values()) and (self.e2e is None or self.e2e.get("result") == "ok")


def gate_outcome(gate_path: str, triage_path: str) -> Optional[Outcome]:
    """The gate's outcome (None: no gate ran). A triage counts only when it
    is this gate run's; its regate, when it ran, is the gate's result."""
    if not gate_path or not os.path.exists(gate_path):
        return None
    genv, gdet = read_step_result(gate_path, GATE)
    with open(gate_path, "rb") as fh:
        gate_run = hashlib.sha256(fh.read()).hexdigest()
    repos = raw if isinstance(raw := gdet.get("repos"), dict) else {}
    out = Outcome()
    out.machine = str(gdet.get("machine") or "")
    det = gdet
    if triage_path and os.path.exists(triage_path):
        tenv, tdet = read_step_result(triage_path, GATE)
        if tdet.get("gate_run") == gate_run and tenv.get("round") == genv.get("round"):
            out.triaged = True
            out.units = [u for u in tdet.get("units") or [] if isinstance(u, dict)]
            regate = tdet.get("regate")
            if isinstance(regate, dict) and isinstance(regate.get("repos"), dict) and regate["repos"]:
                repos = regate["repos"]
                out.run = "regate"
                out.machine = str(regate.get("machine") or out.machine)
                det = regate
    out.repos = repos
    if isinstance(det.get("e2e"), dict):
        out.e2e = dict(det["e2e"])
    for repo in sorted(repos):
        rd = repos[repo] if isinstance(repos[repo], dict) else {}
        res = rd.get("result") if isinstance(rd.get("result"), dict) else None
        if res is None or res.get("incomplete"):
            out.not_judged.append(repo)
            continue
        passed = bool(res.get("passed"))
        out.judged[repo] = passed
        if passed:
            if rd.get("tag"):
                out.tags[repo] = str(rd["tag"])
            elif not out.untagged:
                out.untagged = "%s passed the gate at %s but carries no green tag" % (repo, short(str(res.get("commit") or "")))
    return out


def log_location(log: str, capsule: str, machine: str) -> str:
    """A gate log as the record keeps it: the machine label and the path
    inside the capsule ("" for a log outside it). The record lives on the
    hub, where a host path means nothing and should not leak."""
    if not log:
        return ""
    root = os.path.realpath(capsule)
    rel = os.path.relpath(os.path.realpath(log), root)
    if rel == os.curdir or rel == os.pardir or rel.startswith(os.pardir + os.sep) or os.path.isabs(rel):
        return ""
    rel = rel.replace(os.sep, "/")
    return "%s:%s" % (machine, rel) if machine else rel


def gate_record(out: Outcome, capsule: str, machine: str) -> Dict[str, Any]:
    """Per gated repo the deciding gate run's commands: the exit code, the
    marks a non-zero exit alone does not tell, and where the log is."""
    rec: Dict[str, Any] = {}
    for repo in sorted(out.repos):
        rd = out.repos[repo] if isinstance(out.repos[repo], dict) else {}
        res = rd.get("result") if isinstance(rd.get("result"), dict) else None
        if res is None:
            continue
        cmds: List[Dict[str, Any]] = []
        for c in res.get("commands") or []:
            if not isinstance(c, dict):
                continue
            e: Dict[str, Any] = {"name": str(c.get("name") or ""), "phase": str(c.get("phase") or ""), "exit": int(c.get("exit") or 0)}
            for k in ("timed_out", "not_run"):
                if c.get(k):
                    e[k] = True
            if c.get("unmet"):
                e["unmet"] = str(c["unmet"])
            at = log_location(str(c.get("log") or ""), capsule, machine)
            if at:
                e["log"] = at
            cmds.append(e)
        entry: Dict[str, Any] = {"commit": str(res.get("commit") or ""), "passed": bool(res.get("passed")), "run": out.run}
        if res.get("incomplete"):
            entry["incomplete"] = str(res["incomplete"])
        entry["commands"] = cmds
        rec[repo] = entry
    return rec


# ---------------------------------------------------------------------------
# handoff


def unit_test(u: Mapping[str, Any]) -> Dict[str, str]:
    return {"repo": str(u.get("repo") or ""), "command": str(u.get("command") or ""), "unit": str(u.get("unit") or ""),
            "rerun": str(u.get("rerun") or "")}


def handoff(inv: Invocation, args: List[str], environ: Mapping[str, str], run: HubRunner) -> int:
    p = _parser("handoff")
    p.add_argument("--batch", default="", help="collect's result file")
    p.add_argument("--land", default="", help="land.py's result file (the pins the gate judged)")
    p.add_argument("--gate", default="", help="gate.py's result file (missing = no gate ran)")
    p.add_argument("--triage", default="", help="gate.py --triage's result file (missing = none)")
    p.add_argument("--lane", default="develop", help="the lane fix tickets are filed on")
    p.add_argument("--ops-out", default="", help="on exit 0 write the hub writes there (pf step hub batch)")
    p.add_argument("--decision-out", default="", help="on exit 0 write the gate decision there ({round, result})")
    ns = p.parse_args(args)
    inv.out, inv.json = ns.out, ns.json
    if ns.rest:
        return inv.usage("unexpected arguments [%s]" % " ".join(ns.rest))
    if not ns.batch or not ns.ops_out or not ns.decision_out:
        return inv.usage("--batch, --ops-out and --decision-out are required")
    batch = environ.get(stepenv.ENV_WI_ID, "")
    if not batch:
        return inv.usage("handoff needs PF_WI_ID (the batch): it runs inside the batch's step")
    for path in (ns.ops_out, ns.decision_out):
        try:
            os.remove(path)
        except OSError:
            pass
    try:
        _, bd = read_step_result(ns.batch, COMMAND)
        out = gate_outcome(ns.gate, ns.triage)
    except InputError as err:
        inv.summary = "an input is unreadable: %s" % err
        return 2
    if out is not None and out.judged and not out.green() and not out.triaged:
        inv.summary = "the gate failed but no triage of this gate run is named (--triage): the reds cannot be judged"
        return 2
    ops, details = settle_outcome(bd, out, batch, ns.lane, now_stamp())
    inv.details = details
    inv.heads = dict(bd.get("heads") or {})
    rnd = environ.get(stepenv.ENV_ROUND, "")
    decision = {"round": int(rnd) if rnd.isdigit() else rnd, "result": details["result"]}
    try:
        atomic.write(ns.ops_out, jsonout.dumps(ops).encode("utf-8"), 0o644)
        atomic.write(ns.decision_out, jsonout.dumps(decision).encode("utf-8"), 0o644)
    except OSError as err:
        inv.summary = "the hand-off files could not be written: %s" % err
        return 2
    s = details["settled"]
    inv.summary = "the batch is %s: %d fix ticket(s); known reds fixed %d, not fixed %d, still failing %d" % (
        details["result"], len(details["tickets"]), len(s["fixed"]), len(s["not_fixed"]), len(s["failing"]))
    return 0


def settle_outcome(bd: Mapping[str, Any], out: Optional[Outcome], batch: str, lane: str,
                   at: str) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
    """The hub writes and the details of handoff (pure over its inputs)."""
    branch = str(bd.get("branch") or "")
    knowns = [knownred.Known(wi=str(k.get("wi") or ""), name=str(k.get("name") or ""), record=dict(k.get("record") or {}))
              for k in bd.get("known_reds") or [] if isinstance(k, dict)]
    items = raw if isinstance(raw := bd.get("items"), dict) else {}
    lands = {str(ln.get("key")): ln for ln in bd.get("landings") or [] if isinstance(ln, dict)}
    landed_slugs = {s for ln in lands.values() for s in (ln.get("tickets") or [])}
    details: Dict[str, Any] = {"result": rules.EMPTY, "new_red": False, "tickets": [],
                               "settled": {"fixed": [], "not_fixed": [], "failing": []}, "flaky": [], "culprits": []}
    ops: List[Dict[str, Any]] = []
    if out is None or not out.judged or bd.get("refused"):
        return ops, details
    units = out.units
    failing_ids = {knownred.id_of(unit_test(u)) for u in units}
    new_reds = [u for u in units if u.get("class") not in ("known_red", "flaky")]
    details["flaky"] = [{k: unit_test(u)[k] for k in ("repo", "command", "unit")} for u in units if u.get("class") == "flaky"]
    details["result"] = rules.GREEN if out.green() else rules.RED
    details["new_red"] = bool(new_reds)

    def reporter_of(slug: str) -> str:
        it = items.get(slug)
        return str(it.get("reporter") or "") if isinstance(it, dict) else ""

    def wi_of(slug: str) -> str:
        it = items.get(slug)
        return str(it.get("id") or "") if isinstance(it, dict) else ""

    groups: Dict[str, List[Mapping[str, Any]]] = {}
    for u in new_reds:
        cls = u.get("class")
        key = str(u.get("item") or "") if cls == "attributed" else ("pre_existing" if cls == "pre_existing" else "env_or_flaky")
        groups.setdefault(key, []).append(u)
    for key in sorted(groups):
        us = groups[key]
        tests = [unit_test(u) for u in us]
        culprit: Optional[Dict[str, Any]] = None
        fixes = claim = ""
        if key in ("pre_existing", "env_or_flaky"):
            category = knownred.PRE_EXISTING if key == "pre_existing" else knownred.ENV_OR_FLAKY
            tkey = "%s/fix/%s" % (batch, key)
        else:
            category = knownred.ATTRIBUTED
            ln = lands.get(key, {})
            slugs = [s for s in ln.get("tickets") or [] if isinstance(s, str)]
            author = raw if isinstance(raw := ln.get("author"), dict) else {}
            culprit = {"wi": wi_of(slugs[0]) if slugs else "", "name": slugs[0] if slugs else "",
                       "repo": str(ln.get("repo") or ""), "commit": str(ln.get("sha") or ""),
                       "committer": str(author.get("email") or author.get("name") or "")}
            fixes = culprit["wi"]
            claim = reporter_of(slugs[0]) if slugs else ""
            tkey = "%s/fix/%s" % (batch, hashlib.sha256(key.encode("utf-8")).hexdigest()[:16])
            details["culprits"].append({"key": key, "name": culprit["name"] or short(culprit["commit"]),
                                        "wi": culprit["wi"], "repo": culprit["repo"], "commit": culprit["commit"]})
        rec = knownred.new_record(knownred.SOURCE_L2, branch, tests, culprit, category, batch, at)
        why = "\n".join("- `%s`: %s" % (u.get("unit"), u.get("why") or u.get("class")) for u in us)
        goal, content = knownred.ticket_text(rec, why)
        ft = knownred.FixTicket(key=tkey, goal=goal, content=content, record=rec, lane=lane, claim_for=claim, fixes=fixes)
        ops += ft.ops()
        details["tickets"].append({"key": tkey, "goal": goal, "category": category, "culprit": culprit, "tests": tests,
                                   "claim_for": claim, "relations": ft.relations()})

    def judged(t: Mapping[str, Any]) -> bool:
        if t.get("command") == E2E_COMMAND:
            return out.e2e is not None
        return str(t.get("repo")) in out.judged

    def failing(t: Mapping[str, Any]) -> bool:
        if t.get("command") == E2E_COMMAND:
            return knownred.id_of(t) in failing_ids
        return not out.judged.get(str(t.get("repo")), True) and knownred.id_of(t) in failing_ids

    def landed(k: knownred.Known) -> bool:
        return k.name in landed_slugs or k.wi in landed_slugs

    def claim_for(k: knownred.Known) -> str:
        c = k.record.get("culprit") or {}
        return reporter_of(str(c.get("name") or "")) if isinstance(c, dict) else ""

    st = knownred.settle(knowns, judged, failing, landed, batch, at, claim_for)
    ops += st.writes
    for ft in st.tickets:
        ft.lane = lane
        ops += ft.ops()
        details["tickets"].append({"key": ft.key, "goal": ft.goal, "category": ft.record["category"],
                                   "culprit": ft.record.get("culprit"), "tests": ft.record["tests"],
                                   "claim_for": ft.claim_for, "relations": ft.relations()})
    details["settled"] = {"fixed": st.fixed, "not_fixed": st.not_fixed, "failing": st.failing}
    return ops, details


# ---------------------------------------------------------------------------
# close


def close(inv: Invocation, args: List[str], environ: Mapping[str, str], run: HubRunner) -> int:
    p = _parser("close")
    p.add_argument("--batch", default="", help="collect's result file")
    p.add_argument("--land", default="", help="land.py's result file (missing = nothing landed, the batch's pins)")
    p.add_argument("--gate", default="", help="gate.py's result file (missing = no gate ran)")
    p.add_argument("--triage", default="", help="gate.py --triage's result file (missing = none)")
    p.add_argument("--handoff", default="", help="integrate.py handoff's result file (missing = none)")
    p.add_argument("--decision", default="", help="full-gate's decision file (gate-decision.json)")
    p.add_argument("--calls", default="", help="the step call ledger (runtime-state/step-calls.jsonl; missing = none)")
    p.add_argument("--record-out", default="", help="on exit 0 write the batch's record there (pf step hub wrap-attrs integration_batch)")
    ns = p.parse_args(args)
    inv.out, inv.json = ns.out, ns.json
    if ns.rest:
        return inv.usage("unexpected arguments [%s]" % " ".join(ns.rest))
    if not ns.batch or not ns.decision or not ns.record_out:
        return inv.usage("--batch, --decision and --record-out are required")
    try:
        os.remove(ns.record_out)
    except OSError:
        pass
    try:
        _, bd = read_step_result(ns.batch, COMMAND)
        dec = read_json(ns.decision)
        out = gate_outcome(ns.gate, ns.triage)
        ld: Dict[str, Any] = {}
        land_heads: Dict[str, str] = {}
        if ns.land and os.path.exists(ns.land):
            lenv, ld = read_step_result(ns.land, LAND)
            land_heads = dict(lenv.get("heads") or {})
        hd: Dict[str, Any] = {}
        if ns.handoff and os.path.exists(ns.handoff):
            _, hd = read_step_result(ns.handoff, COMMAND)
        tickets = filed_tickets(ns.calls) if ns.calls else []
    except InputError as err:
        inv.summary = "an input is unreadable: %s" % err
        return 2
    recorded = dec.get("result") if isinstance(dec, dict) else None
    if recorded not in rules.RESULTS:
        inv.summary = "the gate decision %s names no result of %s" % (ns.decision, ", ".join(rules.RESULTS))
        return 2
    if bd.get("refused") or out is None or not out.judged:
        files_say = rules.EMPTY
    elif out.green():
        files_say = rules.GREEN
    else:
        files_say = rules.RED
    if recorded != files_say:
        inv.summary = "the gate step's result is %s, but the gate files give %s: run the gate step again" % (recorded, files_say)
        return 2
    if files_say == rules.GREEN and out is not None and out.untagged:
        inv.summary = out.untagged + ": the batch cannot close green"
        return 2
    main = dict(bd.get("heads") or {})
    main.update(land_heads)
    record: Dict[str, Any] = {"result": recorded, "branch": str(bd.get("branch") or ""), "from": sorted_dict(bd.get("from") or {}),
                              "main": sorted_dict(main)}
    if recorded == rules.GREEN and out is not None:
        record["tags"] = sorted_dict(out.tags)
    if out is not None:
        gates = gate_record(out, ns.capsule, out.machine or environ.get(stepenv.ENV_DAEMON_ID, ""))
        if gates:
            record["gates"] = gates
        if out.e2e is not None:
            record["e2e"] = out.e2e
    if recorded == rules.RED:
        record["new_red"] = bool(hd.get("new_red", True))
    lns = [ln for ln in bd.get("landings") or [] if isinstance(ln, dict)]
    record["landings"] = [landing_entry(ln) for ln in lns]
    record["landing_count"] = int(bd.get("landing_count") or 0)
    record["items"] = sorted({s for ln in lns for s in ln.get("tickets") or []})
    fixes = [{"repo": f.get("name"), "branch": f.get("branch"), "pr": f.get("pr", ""), "merge": f.get("merge"),
              "units": list(f.get("units") or []), "items": list(f.get("items") or [])}
             for f in ld.get("fixes") or [] if isinstance(f, dict) and f.get("merge")]
    if fixes:
        record["fixes"] = fixes
    if tickets:
        record["fix_tickets"] = sorted(tickets)
    if hd.get("culprits"):
        record["culprits"] = hd["culprits"]
    settled = raw if isinstance(raw := hd.get("settled"), dict) else {}
    kr = {k: list(settled.get(k) or []) for k in ("failing", "fixed", "not_fixed") if settled.get(k)}
    if kr:
        record["known_red"] = kr
    if hd.get("flaky"):
        record["flaky"] = hd["flaky"]
    if bd.get("refused"):
        record["refused"] = bd["refused"]
    if bd.get("empty"):
        record["empty"] = bd["empty"]
    elif recorded == rules.EMPTY and not bd.get("refused"):
        record["empty"] = "no gate ran"
    record["closed_at"] = now_stamp()
    inv.heads = dict(main)
    inv.details = {"integration_batch": record}
    try:
        atomic.write(ns.record_out, jsonout.dumps(record).encode("utf-8"), 0o644)
    except OSError as err:
        inv.summary = "%s could not be written: %s" % (ns.record_out, err)
        return 2
    inv.summary = "the batch on %s is %s: %d landing(s)%s" % (
        record["branch"], recorded, record["landing_count"],
        ("; " + or_text(str(bd.get("refused") or ""), str(record.get("empty") or ""))) if recorded == rules.EMPTY else "")
    return 0


# ---------------------------------------------------------------------------
# count


def count(inv: Invocation, args: List[str], environ: Mapping[str, str], run: HubRunner) -> int:
    p = Parser(COMMAND + " count")
    p.add_argument("--branch", default="", help="the target branch")
    p.add_argument("--project", default="", help="the project (its work items' slugs are <project>#<n>)")
    p.add_argument("--repo", action="append", default=[], help="NAME=DIR: a repo's fetched clone (repeatable)")
    p.add_argument("--from", dest="from_", default="", help="a JSON file: repo -> the previous batch's end")
    p.add_argument("--landings", type=int, default=DEFAULT_LANDINGS, help="the landings that start a batch (default 3)")
    p.add_argument("--frozen", action="store_true", help="the branch is frozen: every landing starts a batch")
    p.add_argument("--json", action="store_true", help="print the result as one JSON object on stdout")
    p.add_argument("--out", default="", help="write the result file there (atomically)")
    ns = p.parse_args(args)
    inv.out, inv.json = ns.out, ns.json
    if not ns.branch or not ns.project or not ns.repo or ns.landings < 1:
        return inv.usage("--branch, --project, at least one --repo NAME=DIR and --landings >= 1 are required")
    prev: Dict[str, str] = {}
    if ns.from_:
        try:
            doc = read_json(ns.from_)
        except InputError as err:
            inv.summary = "--from %s: %s" % (ns.from_, err)
            return 2
        if not isinstance(doc, dict):
            inv.summary = "--from %s: not a JSON object repo -> commit" % ns.from_
            return 2
        prev = {k: v for k, v in doc.items() if isinstance(v, str)}
    threshold = 1 if ns.frozen else ns.landings
    d: Dict[str, Any] = {"branch": ns.branch, "heads": {}, "from": {}, "landings": [], "landing_count": 0,
                         "threshold": threshold, "fire": False}
    inv.details = d
    all_lns: List[Dict[str, Any]] = []
    no_start = True
    for spec in ns.repo:
        name, sep, dr = spec.partition("=")
        if not sep or not name or not dr:
            return inv.usage("--repo %s: want NAME=DIR" % quote(spec))
        head = rev_or_empty(dr, "refs/remotes/origin/" + ns.branch) or rev_or_empty(dr, "refs/heads/" + ns.branch)
        if not head:
            continue
        start, _ = start_of(dr, head, prev.get(name, ""))
        if start:
            no_start = False
            d["from"][name] = start
        d["heads"][name] = head
        try:
            all_lns.extend(landing_doc(ln) for ln in landings_since(dr, name, start, head, ns.project, {}))
        except (git.GitError, landings.ConfError) as err:
            inv.summary = "%s: reading the landings: %s" % (name, err)
            return 2
    d["landings"] = all_lns
    d["landing_count"] = len({ln["key"] for ln in all_lns})
    if no_start and all_lns:
        # nothing ever covered the branch: one batch sets its start
        threshold = d["threshold"] = 1
    d["fire"] = d["landing_count"] >= threshold
    inv.heads = dict(d["heads"])
    inv.summary = "%d landing(s) on %s, %d start a batch: %s" % (
        d["landing_count"], ns.branch, threshold, "fire" if d["fire"] else "not yet")
    return 0 if d["fire"] else 1


SUBCOMMANDS: Dict[str, Callable[[Invocation, List[str], Mapping[str, str], HubRunner], int]] = {
    "collect": collect, "handoff": handoff, "close": close, "count": count}


def main(argv: Optional[List[str]] = None, environ: Optional[Mapping[str, str]] = None,
         hub: Optional[HubRunner] = None) -> int:
    """The script: argv without the program name; environ and hub are a
    test's (default: the process's, `pf --json step hub`)."""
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
        return inv.usage("%s is no subcommand: %s" % (quote(args[0]), names))
    runner_hub = hub if hub is not None else hub_runner(env)
    try:
        code = fn(inv, args[1:], env, runner_hub)
    except SystemExit as e:
        return int(e.code or 0) if not isinstance(e.code, str) else 2
    return inv.finish(code)


if __name__ == "__main__":
    sys.exit(main())
