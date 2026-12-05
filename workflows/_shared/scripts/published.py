"""published.py — the published record of a work item whose lane does not
merge its PRs (a project that skips the develop lane's merge step: the PRs
await a human review). The publish step, then the lane's last step, runs it
and registers the record with ``pf step hub wrap-attrs integration``.

Usage (from the capsule root, or with --capsule)::

    "$PF_PYTHON" "$PF_SHARED_DIR/scripts/published.py" --publish <publish.json> --verified <result.json> \\
        [--record-out PATH] [--capsule DIR] [--deadline D] [--json] [--out PATH]

``--publish`` and ``--verified`` are read as merge.py reads them (its
parsing, reused): the publish step's artifact ``{"repos": [{name, branch,
pr_url, head, skipped_reason}]}`` (a repo with a skipped_reason published
nothing) and the verifying gate's result file (schema pf-step-result/1),
whose ``heads`` name one verified head per published repo — a published
repo it names no head for is exit 2. Each published repo's head (the head
publish pushed) must be its verified head; the forge is never asked
anything and nothing is merged.

The result's details::

    { "publish": "<file>", "verified": "<file>",
      "repos": [{name, pr_url, branch, head, published, why}] }

``heads`` are each repo's HEAD in the capsule.

``--record-out`` is written atomically on exit 0 — the published record,
the landing record's shape (merge.py) without a merge: ``{state:
published, repos: [{repo, pr, head, light_verified_head}]}``, per published
repo (name order) its name, PR and the verified head as both its head and
its light-verified head. On any other exit a stale record is removed. The
integrate lane's collect takes landed records only: a published work item
never enters its pool.

Exit 0: every published head is the verified one. Exit 1: a published head
is not the verified one (the PR moved after the verification). Exit 2: not
judged — an unreadable publish or verified file, a missing verified head, a
task repo missing — or the invocation unusable.
"""

import os
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import argparse  # noqa: E402
import traceback  # noqa: E402
from typing import Any, Dict, List, Mapping, Optional  # noqa: E402

from merge import MergeRepo, parser_of, published_repos, read_inputs, remove_stale  # noqa: E402
from pfstep import atomic, jsonout, runner  # noqa: E402
from pfstep import gotext  # noqa: E402
from pfstep.gitmerge.ctx import Ctx, GoError  # noqa: E402
from pfstep.gitmerge.git import Git  # noqa: E402
from pfstep.integration import PUBLISHED  # noqa: E402
from pfstep.invoke import Invocation  # noqa: E402

NAME = "published.py"


class Details:
    def __init__(self, publish: str, verified: str) -> None:
        self.publish = publish
        self.verified = verified
        self.repos: List[MergeRepo] = []

    def to_dict(self) -> Dict[str, Any]:
        return {"publish": self.publish, "verified": self.verified, "repos": [r.to_dict() for r in self.repos]}


def record_of(d: Details) -> Dict[str, Any]:
    """The published record of a run whose published heads are all the
    verified ones."""
    repos = [{"repo": r.name, "pr": r.pr_url, "head": r.head, "light_verified_head": r.head} for r in d.repos]
    return {"state": PUBLISHED, "repos": repos}


def parser() -> argparse.ArgumentParser:
    return parser_of(NAME, "Record the work item's published PRs at the verified heads (no merge).",
                     "the verifying gate's result file (pf-step-result/1): its heads are the heads published must be",
                     "--record-out", "on exit 0 write the published record there (pf step hub wrap-attrs integration)")


def run(inv: Invocation, a: argparse.Namespace, held: List[Details]) -> int:
    """The check; held receives its details once the invocation is usable."""
    got = read_inputs(inv, a)
    if isinstance(got, int):
        return got
    entries, _, vheads = got
    repos = published_repos(inv, a, entries, vheads, {}, "there is no verified head to record", "no published repo")
    if isinstance(repos, int):
        return repos
    details = Details(a.publish, a.verified)
    details.repos = repos
    inv.details = details.to_dict
    held.append(details)
    g = Git(Ctx(inv.deadline(a.deadline) / 1e9), inv.env)
    for r in details.repos:
        try:
            inv.heads[r.name] = g.rev(r.dir, "HEAD")
        except GoError:
            pass
    moved = []
    for r in details.repos:
        if r.published != r.head:
            r.why = ("publish pushed %s, not the verified head %s — the PR moved since verification (sync, verify and"
                     " publish again)" % (gotext.short(r.published), gotext.short(r.head)))
            moved.append("repos/%s: %s" % (r.name, r.why))
    if moved:
        inv.summary = "nothing recorded — %d PR(s) not at the verified head: %s" % (len(moved), "; ".join(moved))
        return 1
    inv.summary = "%d PR(s) published at the verified heads, awaiting a human review: %s" % (
        len(details.repos), ", ".join("repos/%s %s" % (r.name, gotext.short(r.head)) for r in details.repos))
    return 0


def main(argv: Optional[List[str]] = None, environ: Optional[Mapping[str, str]] = None) -> int:
    inv = Invocation(NAME, sys.argv[1:] if argv is None else argv, environ)
    runner.raise_on_termination()
    a = parser().parse_args(inv.argv)
    record_out = a.record_out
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
    if code != 0:
        remove_stale(record_out)
    elif record_out and held:
        try:
            atomic.write(record_out, jsonout.dumps(record_of(held[0])).encode("utf-8"), 0o644)
        except OSError as err:
            inv.summary = "every PR is at the verified head, but the published record %s could not be written: %s" % (record_out, err)
            remove_stale(record_out)
            code = 2
    return inv.finish(code)


if __name__ == "__main__":
    sys.exit(main())
