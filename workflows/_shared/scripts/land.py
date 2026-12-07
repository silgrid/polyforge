"""land.py — the integration lane's landing of its repair branches, and the
pins the gate judges.

Usage (from the capsule root, or with --capsule)::

    "$PF_PYTHON" "$PF_SHARED_DIR/scripts/land.py" --batch <batch.json> [--repair PATH] \\
        [--capsule DIR] [--plan PATH] [--deadline D] [--json] [--out PATH]

``--batch`` is the collect step's result file (schema pf-step-result/1):
its ``heads`` are the batch's pins — repo → the target branch's head the
gate judges — its ``details.gated`` the repos the gate judges, and its
``details.repos.<repo>.branch`` each repo's target branch.

``--repair`` names the repair step's plan file (default: none): the plan
the repair wrote for the gate red it answers — ``{"brief_round": <the
brief's round>, "repos": [{"name", "branch", "base", "head", "units",
"items"}]}`` — the branch of each repo it fixed standing in the capsule's
clone, never pushed by the repair (a missing file is a repair that never
wrote one: nothing is landed; a malformed one is exit 2). Each entry's
branch is pushed, one PR opened and merged onto the repo's target branch
matching the pushed head — under the merge lock the step holds, each
merge preceded by ``pf step lock-check`` — and the pins follow the fix's
merge, so the gate re-runs on the target branch. A merged PR counts as
this round's landing only when the branch head it names is already in
its merge: an older round's merged PR does not hide the new round's.

The plan record (``--plan``; default ``land-plan.json`` beside --out, else
the capsule's artifacts/integrate/) makes it resumable: each landing is
recorded as it stands, a merged PR of this very head is read back, a
refused merge keeps its PR (exit 1, the ``why`` naming the repo).

The result's details::

    { "batch": "<file>", "plan": "<file>",
      "fixes": [{name, branch, units[], items[], head, pr, merge, why}],
      "branches": {"<repo>": "<branch>"},
      "heads": {"<repo>": "<sha>"}, "gated": ["<repo>", …] }

``heads`` (the result's and the details') are the pins after the landings
— each landed repo's pin is its fix's merge — and ``gated`` the batch's
gated repos and every repo a fix landed in. Exit 0: every planned fix
landed (or there was none). Exit 1: a fix did not land — the forge refused
its PR — named under ``why``; the plan keeps it for the next run. Exit 2:
not judged — an unreadable batch, plan or repair plan, a task repo
missing, git or gh unreachable, the deadline — or the invocation unusable.
"""

import os
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import argparse  # noqa: E402
import json  # noqa: E402
import traceback  # noqa: E402
from dataclasses import dataclass, field  # noqa: E402
from typing import Any, Dict, List, Mapping, Optional, Set  # noqa: E402

from pfstep import atomic, jsonout, runner  # noqa: E402
from pfstep.invoke import Invocation, duration_flag, go_list  # noqa: E402
from pfstep import gotext  # noqa: E402
from pfstep.gitmerge.ctx import Ctx, GoError, background  # noqa: E402
from pfstep.gitmerge.git import Git  # noqa: E402

NAME = "land.py"
PLAN_NAME = "land-plan.json"


@dataclass
class Batch:
    heads: Dict[str, str] = field(default_factory=dict)
    gated: List[str] = field(default_factory=list)
    branches: Dict[str, str] = field(default_factory=dict)


@dataclass
class FixRepo:
    """One repo's repair branch to land, and its landing as it stands."""

    name: str = ""
    branch: str = ""
    base: str = ""
    head: str = ""
    units: List[str] = field(default_factory=list)
    items: List[str] = field(default_factory=list)
    pr: str = ""
    merge: str = ""
    why: str = ""

    def to_dict(self) -> Dict[str, Any]:
        d: Dict[str, Any] = {"name": self.name, "branch": self.branch, "units": list(self.units), "items": list(self.items)}
        if self.head:
            d["head"] = self.head
        if self.pr:
            d["pr"] = self.pr
        if self.merge:
            d["merge"] = self.merge
        if self.why:
            d["why"] = self.why
        return d


class _Bad(ValueError):
    pass


def _get(v: Any, key: str, want: type) -> Any:
    x = v.get(key) if isinstance(v, dict) else None
    if x is not None and not isinstance(x, want):
        raise _Bad("json: cannot unmarshal %s into the field %s" % (type(x).__name__, key))
    return x


def _strs(v: Any, key: str) -> List[str]:
    xs = _get(v, key, list) or []
    for x in xs:
        if not isinstance(x, str):
            raise _Bad("json: cannot unmarshal %s into the field %s" % (type(x).__name__, key))
    return list(xs)


def _obj(v: Any) -> Any:
    if not isinstance(v, dict):
        raise _Bad("json: cannot unmarshal %s into an object" % type(v).__name__)
    return v


def parse_batch(doc: Any) -> Batch:
    if not isinstance(doc, dict):
        raise _Bad("json: cannot unmarshal %s into a result" % type(doc).__name__)
    b = Batch()
    for k, v in (_get(doc, "heads", dict) or {}).items():
        if not isinstance(v, str):
            raise _Bad("json: cannot unmarshal %s into the field heads" % type(v).__name__)
        b.heads[k] = v
    det = _get(doc, "details", dict) or {}
    b.gated = _strs(det, "gated")
    for repo, e in (_get(det, "repos", dict) or {}).items():
        br = _get(_obj(e), "branch", str) or ""
        if br:
            b.branches[repo] = br
    return b


class Plan:
    """The plan record: the fix landings by repo name."""

    def __init__(self, path: str) -> None:
        self.path = path
        self.fixes: Dict[str, FixRepo] = {}

    def save(self) -> None:
        doc = {"fixes": {k: self.fixes[k].to_dict() for k in sorted(self.fixes)}}
        atomic.write(self.path, jsonout.dumps(doc).encode("utf-8"), 0o644)

    def read(self) -> None:
        try:
            with open(self.path, "rb") as f:
                raw = f.read()
        except FileNotFoundError:
            return
        except OSError as err:
            raise GoError("the plan record %s: %s" % (self.path, gotext.os_error("open", err, self.path))) from None
        try:
            doc = json.loads(raw.decode("utf-8", "replace"))
            if not isinstance(doc, dict):
                raise _Bad("json: cannot unmarshal %s into a plan" % type(doc).__name__)
            for k, e in (_get(doc, "fixes", dict) or {}).items():
                _obj(e)
                self.fixes[k] = FixRepo(name=_get(e, "name", str) or k, branch=_get(e, "branch", str) or "",
                                        head=_get(e, "head", str) or "", units=_strs(e, "units"), items=_strs(e, "items"),
                                        pr=_get(e, "pr", str) or "", merge=_get(e, "merge", str) or "",
                                        why=_get(e, "why", str) or "")
        except ValueError as err:
            raise GoError("the plan record %s is not JSON: %s" % (self.path, err)) from None

    def listed(self) -> List[FixRepo]:
        return [self.fixes[k] for k in sorted(self.fixes)]


def read_repair(path: str) -> List[FixRepo]:
    """The repair step's plan file: one FixRepo per repo it fixed. A
    missing file is a step that never ran (no fix); a malformed entry is
    _Bad naming it."""
    try:
        with open(path, "rb") as f:
            raw = f.read()
    except FileNotFoundError:
        return []
    except OSError as err:
        raise _Bad("the repair plan %s: %s" % (path, gotext.os_error("open", err, path))) from None
    try:
        doc = json.loads(raw.decode("utf-8", "replace"))
    except ValueError as err:
        raise _Bad("the repair plan %s is not JSON: %s" % (path, err)) from None
    if not isinstance(doc, dict):
        raise _Bad("json: cannot unmarshal %s into the repair plan" % type(doc).__name__)
    if "repos" not in doc:
        raise _Bad("json: the repair plan carries no repos")
    out: List[FixRepo] = []
    seen: Set[str] = set()
    for i, e in enumerate(_get(doc, "repos", list) or []):
        at = "the repair plan's repo %d" % (i + 1)
        _obj(e)
        name = _get(e, "name", str) or ""
        if name == "" or name in seen:
            raise _Bad("%s names no repo or names one twice" % at)
        seen.add(name)
        branch = _get(e, "branch", str) or ""
        if branch == "":
            raise _Bad("%s names no branch" % at)
        units, items = _strs(e, "units"), _strs(e, "items")
        if not units or not items:
            raise _Bad("%s: units and items are non-empty lists" % at)
        out.append(FixRepo(name=name, branch=branch, base=_get(e, "base", str) or "", head=_get(e, "head", str) or "",
                           units=units, items=items))
    return out


def parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(prog=NAME, description="Land the integration batch's repair branches and write the gate's pins.")
    ap.add_argument("--batch", default="", help="the collect step's result file (pf-step-result/1): heads = the pins")
    ap.add_argument("--repair", default="",
                    help="the repair step's plan file (repair-plan.json): the branch each repo's fix stands on; a missing file is a step that never ran")
    ap.add_argument("--capsule", default=".", help="the capsule root (its repos/<name> are the clones)")
    ap.add_argument("--plan", default="", help="the plan record (default: land-plan.json beside --out, else the capsule's artifacts/integrate/)")
    ap.add_argument("--deadline", type=duration_flag, default=0,
                    help="the whole run's deadline, a Go duration (default: derived from the step's tool window, two minutes under it)")
    ap.add_argument("--json", action="store_true", help="print the result as one JSON object on stdout")
    ap.add_argument("--out", default="", help="write the result file there (atomically)")
    ap.add_argument("rest", nargs="*", help=argparse.SUPPRESS)
    return ap


class Details:
    def __init__(self, batch: str, plan: str, fixes: List[FixRepo], branches: Dict[str, str]) -> None:
        self.batch = batch
        self.plan = plan
        self.fixes = fixes
        self.branches = branches
        self.heads: Dict[str, str] = {}
        self.gated: List[str] = []

    def to_dict(self) -> Dict[str, Any]:
        return {"batch": self.batch, "plan": self.plan, "fixes": [f.to_dict() for f in self.fixes],
                "branches": {k: self.branches[k] for k in sorted(self.branches)},
                "heads": {k: self.heads[k] for k in sorted(self.heads)}, "gated": list(self.gated)}

    def pins(self, g: Git, capsule: str, batch: Batch) -> Dict[str, str]:
        heads = dict(batch.heads)
        gated = list(batch.gated)
        for f in self.fixes:
            if f.merge == "":
                continue
            cur = heads.get(f.name, "")
            # the fix grew on the pinned head, so its merge is the newer one;
            # the ancestor check keeps a newer head
            if cur == "" or cur == f.merge or not g.is_ancestor(os.path.join(capsule, "repos", f.name), f.merge, cur):
                heads[f.name] = f.merge
            if f.name not in gated:
                gated.append(f.name)
        self.heads = heads
        self.gated = sorted(gated)
        return heads


class Lander:
    def __init__(self, inv: Invocation, g: Git, ctx: Ctx) -> None:
        self.inv = inv
        self.g = g
        # every gh pr merge of the lane is preceded by its lock check
        self.g.landing_gate = True
        self.ctx = ctx

    def land(self, capsule: str, plan: Plan, f: FixRepo, branch: str, batch_id: str) -> int:
        """One repair branch landed onto branch: pushed, its PR opened (an
        earlier attempt picked up) and merged matching the pushed head, the
        landing recorded in the plan as it stands. 0 landed, 1 refused, 2
        not judged."""
        g, inv = self.g, self.inv
        d = os.path.join(capsule, "repos", f.name)
        if not os.path.isdir(d):
            inv.summary = "not judged: landing the repair of repos/%s: it is not a task repo of the capsule %s" % (f.name, capsule)
            return 2
        base = branch or g.default_branch(d)
        try:
            g.fetch(d, base)
        except GoError as err:
            inv.summary = "not judged: landing the repair of repos/%s: fetching %s: %s" % (f.name, base, err)
            return 2
        try:
            g.fetch(d, f.branch)
        except GoError:
            pass
        try:
            g.checkout(d, f.branch)
        except GoError:
            try:
                g.checkout(d, "refs/remotes/origin/" + f.branch)
            except GoError:
                inv.summary = "not judged: landing the repair of repos/%s: the branch %s is in neither the clone nor origin" % (f.name, f.branch)
                return 2
        head = g.rev(d, "HEAD")
        try:
            pr = g.find_pr(d, f.branch)
        except GoError as err:
            inv.summary = "not judged: landing the repair of repos/%s: %s" % (f.name, err)
            return 2
        if pr is not None and pr.state == "MERGED" and pr.merge_commit and g.is_ancestor(d, head, pr.merge_commit):
            f.pr, f.merge, f.why = pr.url, pr.merge_commit, ""
            return self._saved(plan)
        url, merge, fail = "", "", None
        try:
            g.push(d, f.branch)
            if pr is not None and pr.state == "OPEN":
                url = pr.url
            else:
                url = g.create_pr(d, base, f.branch, "Fix the batch's red units (integration batch %s)" % batch_id,
                                  "The integration batch %s fixes its red units on %s (units: %s; items: %s).\n"
                                  % (batch_id, f.branch, ", ".join(f.units), ", ".join(f.items)))
            g.merge_pr(d, url, head)
            merge = g.view_pr(d, url).merge_commit or ""
        except GoError as err:
            fail = err
        if url:
            f.pr = url
        if fail is not None:
            f.why = "repos/%s: %s" % (f.name, fail)
            if self._saved(plan) != 0:
                return 2
            inv.summary = "the repair of repos/%s did not land: %s (the plan keeps it)" % (f.name, fail)
            return 1
        f.merge, f.why = merge, ""
        if self._saved(plan) != 0:
            return 2
        try:
            g.fetch(d, base)
            g.checkout(d, merge)
        except GoError:
            pass
        inv.say("landed the repair of repos/%s: %s merged as %s" % (f.name, url, gotext.short(merge)))
        return 0

    def _saved(self, plan: Plan) -> int:
        try:
            plan.save()
        except OSError as err:
            self.inv.summary = "not judged: the plan record %s could not be written: %s" % (plan.path, err)
            return 2
        return 0


def run(inv: Invocation, a: argparse.Namespace, held: List[Details]) -> int:
    inv.out, inv.json = a.out, a.json
    if a.rest:
        return inv.usage("unexpected arguments %s" % go_list(a.rest))
    if a.batch == "":
        return inv.usage("--batch <batch.json> is required")
    capsule = os.path.abspath(a.capsule)
    try:
        with open(a.batch, "rb") as f:
            batch = parse_batch(json.loads(f.read().decode("utf-8", "replace")))
    except OSError as err:
        return inv.usage("--batch: %s" % gotext.os_error("open", err, a.batch))
    except ValueError as err:
        return inv.usage("--batch: %s is not the JSON expected: %s" % (a.batch, err))
    path = a.plan or (os.path.join(os.path.dirname(a.out), PLAN_NAME) if a.out else os.path.join(capsule, "artifacts", "integrate", PLAN_NAME))
    plan = Plan(os.path.abspath(path))
    try:
        plan.read()
    except GoError as err:
        return inv.usage(str(err))
    if a.repair:
        try:
            incoming = read_repair(a.repair)
        except _Bad as err:
            return inv.usage("the repair plan: %s" % err)
        for fx in incoming:
            kept = plan.fixes.get(fx.name)
            if kept is None:
                plan.fixes[fx.name] = fx
                continue
            if kept.head != fx.head:
                # a new round's branch: an older round's landing is not its own
                kept.pr, kept.merge, kept.why = "", "", ""
            kept.branch, kept.base, kept.head = fx.branch, fx.base, fx.head
            kept.units, kept.items = list(fx.units), list(fx.items)
    try:
        plan.save()
    except OSError as err:
        return inv.usage("the plan record %s could not be written: %s" % (plan.path, err))
    details = Details(a.batch, plan.path, plan.listed(), batch.branches)
    inv.details = details.to_dict
    held.append(details)
    ctx = Ctx(inv.deadline(a.deadline) / 1e9)
    lander = Lander(inv, Git(ctx, inv.env), ctx)
    batch_id = gotext.or_text(inv.getenv("PF_WI_ID"), NAME)
    try:
        for fix in details.fixes:
            code = lander.land(capsule, plan, fix, batch.branches.get(fix.name, ""), batch_id)
            if code != 0:
                return code
        landed = [f.name for f in details.fixes if f.merge]
        inv.summary = ("%d repair branch(es) landed (%s); the pins written" % (len(landed), ", ".join(landed))
                       if landed else "nothing to land; the pins written")
        return 0
    finally:
        inv.heads = details.pins(lander.g.with_ctx(background()), capsule, batch)


def main(argv: Optional[List[str]] = None, environ: Optional[Mapping[str, str]] = None) -> int:
    """The script: argv without the program name; environ is a test's."""
    inv = Invocation(NAME, sys.argv[1:] if argv is None else argv, environ)
    runner.raise_on_termination()
    a = parser().parse_args(inv.argv)
    held: List[Details] = []
    try:
        code = run(inv, a, held)
    except (KeyboardInterrupt, runner.Interrupted):
        inv.summary = "not judged: interrupted (context canceled)"
        code = 2
    except Exception as err:  # a bug, never a verdict: said, and not judged
        traceback.print_exc()
        inv.summary = "not judged: %s" % err
        code = 2
    return inv.finish(code)


if __name__ == "__main__":
    sys.exit(main())
