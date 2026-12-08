"""branch_push.py — push the work item's feature branch at HEAD, so the
work a build verified survives the host: run right after each unit passes
its check, and once more at the close.

Usage (from the capsule root, or with --capsule)::

    "$PF_PYTHON" "$PF_SHARED_DIR/scripts/branch_push.py" [--unit <id>] [--capsule DIR]
        [--json] [--out PATH]

Per task repo carrying a commit no origin ref holds: the branch is
``polyforge/<capsule directory name>`` (the one publish opens its PR
from). Origin lacking it, or holding an ancestor of HEAD:
``git push origin HEAD:refs/heads/<branch>``; origin already at HEAD: no
push. Anything else moved the branch outside this work item: nothing is
pushed, never forced. Each repo pushed or already at HEAD appends one line
``{repo, branch, sha, unit, at}`` to ``artifacts/build/pushes.jsonl`` —
the record the hand-off gate reads (facts.py handoff, D16).

A commit to push whose message lacks the dispatch's signature line
(``PF_COMMIT_TRAILER``, pfstep/signature.py) stops that repo's push: it
is not on origin yet, so its message can still take the line.

Exit 0: every repo with a commit of its own is on origin at HEAD. Exit 1:
an origin branch diverged (both shas named), or a commit to push is
unsigned (each sha and the line named). Exit 2: not judged — origin
cannot be read or the push failed, or the invocation is unusable.
"""

import os
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import argparse  # noqa: E402
import datetime  # noqa: E402
import json  # noqa: E402
import traceback  # noqa: E402
from typing import Any, Dict, List, Mapping, Optional, Sequence, Tuple  # noqa: E402

from facts import claim_repos  # noqa: E402
from pfstep import git, runner, signature  # noqa: E402
from pfstep.handoffgate import PUSHES, branch_of  # noqa: E402
from pfstep.invoke import Invocation, Parser  # noqa: E402

NAME = "branch_push.py"
PUSH_TIMEOUT = 300.0


def _git(d: str, *args: str, timeout: float = git.READ_TIMEOUT) -> Tuple[str, str]:
    c = git.run(d, *args, timeout=timeout)
    if c.exit_code != 0 or c.error or c.timed_out:
        why = c.error or ("timed out" if c.timed_out else c.stderr.decode("utf-8", "replace").strip())
        return "", why or "exit %d" % c.exit_code
    return c.stdout.decode("utf-8", "replace").strip(), ""


def _read(d: str, args: Sequence[str]) -> Tuple[str, Optional[str]]:
    c = git.run(d, *args, timeout=git.READ_TIMEOUT)
    if c.exit_code != 0 or c.error or c.timed_out:
        return "", c.error or ("timed out" if c.timed_out else c.stderr.decode("utf-8", "replace").strip() or "exit %d" % c.exit_code)
    return c.stdout.decode("utf-8", "replace"), None


def run(inv: Invocation, a: argparse.Namespace) -> int:
    cap = os.path.abspath(a.capsule)
    if not os.path.exists(os.path.join(cap, "capsule.json")):
        return inv.usage("%s is not a capsule root (no capsule.json)" % cap)
    branch = branch_of(cap)
    repos: List[Dict[str, Any]] = []
    inv.details = {"branch": branch, "unit": a.unit, "repos": repos}
    pushed: List[Dict[str, Any]] = []
    diverged: List[str] = []
    errors: List[str] = []
    sign = signature.wanted(inv.env)
    for name in claim_repos(cap):
        d = os.path.join(cap, "repos", name)
        if not os.path.isdir(d):
            continue
        head, why = _git(d, "rev-parse", "HEAD")
        if why:
            errors.append("repos/%s: no HEAD: %s" % (name, why))
            continue
        inv.heads[name] = head
        own, why = _git(d, "rev-list", "--count", "HEAD", "--not", "--remotes=origin")
        entry: Dict[str, Any] = {"name": name, "head": head}
        repos.append(entry)
        remote_out, why2 = _git(d, "ls-remote", "origin", "refs/heads/" + branch, timeout=PUSH_TIMEOUT)
        if why2:
            entry["why"] = "origin cannot be read: " + why2
            errors.append("repos/%s: %s" % (name, entry["why"]))
            continue
        remote = remote_out.split()[0] if remote_out.split() else ""
        if remote == head:
            entry["state"] = "at_head"
        elif not why and own == "0" and not remote:
            entry["state"] = "nothing_to_push"
            continue
        else:
            if remote:
                if _git(d, "cat-file", "-e", remote + "^{commit}")[1]:
                    _git(d, "fetch", "-q", "origin", "refs/heads/" + branch, timeout=PUSH_TIMEOUT)
                if _git(d, "merge-base", "--is-ancestor", remote, head)[1]:
                    entry["state"] = "diverged"
                    entry["remote"] = remote
                    diverged.append("repos/%s: origin's %s is %s, no ancestor of HEAD %s — moved outside this work"
                                    " item; nothing pushed" % (name, branch, remote[:12], head[:12]))
                    continue
            if sign:
                bare, why4 = signature.unsigned(lambda args: _read(d, args), ["HEAD", "--not", "--remotes=origin"])
                if why4:
                    entry["why"] = "the commits to push are unreadable: " + why4
                    errors.append("repos/%s: %s" % (name, entry["why"]))
                    continue
                if bare:
                    entry["state"] = "unsigned"
                    entry["unsigned"] = bare
                    diverged.append("repos/%s: commit(s) %s do not end with the signature line `%s`; give each message"
                                    " that line (not yet pushed), take the new ids, push again" % (name, ", ".join(x[:12] for x in bare), sign))
                    continue
            _, why3 = _git(d, "push", "--quiet", "origin", "HEAD:refs/heads/" + branch, timeout=PUSH_TIMEOUT)
            if why3:
                entry["why"] = "git push failed: " + why3
                errors.append("repos/%s: %s" % (name, entry["why"]))
                continue
            entry["state"] = "pushed"
        pushed.append({"repo": name, "branch": branch, "sha": head, "unit": a.unit,
                       "at": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")})
    if pushed:
        rec = os.path.join(cap, PUSHES)
        os.makedirs(os.path.dirname(rec), exist_ok=True)
        with open(rec, "a", encoding="utf-8") as f:
            for p in pushed:
                f.write(json.dumps(p, sort_keys=True) + "\n")
    if errors:
        inv.summary = "not judged: " + "; ".join(errors)
        return 2
    if diverged:
        inv.summary = "; ".join(diverged)
        return 1
    if not pushed:
        inv.summary = "no task repo carries a commit of its own: nothing to push"
        return 0
    inv.summary = "%s on origin at HEAD: %s" % (branch, ", ".join("repos/%s %s" % (p["repo"], p["sha"][:12]) for p in pushed))
    return 0


def main(argv: Optional[List[str]] = None, environ: Optional[Mapping[str, str]] = None) -> int:
    inv = Invocation(NAME, sys.argv[1:] if argv is None else argv, environ)
    runner.raise_on_termination()
    p = Parser(NAME, "Push the work item's feature branch at HEAD (fast-forward only) and record the push.")
    p.add_argument("--capsule", default=".", help="the capsule root")
    p.add_argument("--unit", default="", help="the unit whose verified commits this push carries")
    p.add_argument("--json", action="store_true", help="print the result as one JSON object on stdout")
    p.add_argument("--out", default="", help="write the result file there (atomically)")
    a = p.parse_args(inv.argv)
    inv.out, inv.json = a.out, a.json
    try:
        code = run(inv, a)
    except (KeyboardInterrupt, runner.Interrupted):
        inv.summary = "not judged: interrupted"
        code = 2
    except Exception as err:  # a bug, never a verdict
        traceback.print_exc()
        inv.summary = "not judged: %s" % err
        code = 2
    return inv.finish(code)


if __name__ == "__main__":
    sys.exit(main())
