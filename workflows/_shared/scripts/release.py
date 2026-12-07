"""release.py — the release lane's release-object resolver.

The release step's one pre-written command: it decides what the lane
releases — the pinned commits of the latest finished integrate batch on
the owner repo's default branch, never a branch head — and refuses while
that batch is not releasable. It reads the project's integrate batches and
the branch's known reds through the step's hub (``pf --json step hub
list``, held to the step's ``hub`` verbs), validates the batch's pins
against the capsule's clones and the owner pin's release tags, and answers
one of:

- exit 0, verdict pass, decision ``fresh``: the owner pin carries no
  release tag; the step records the pre-release list and runs the
  procedure with the written pins file;
- exit 0, verdict pass, decision ``resume``: the owner pin carries
  exactly one release tag ``V`` — the same release resumed, whoever
  claimed it (a version is claimed once and never burned; never a second
  version of one commit);
- exit 1, verdict fail: a named refusal — ``PF-RELEASE-NO_GREEN_BATCH``
  (no batch of the branch ever finished), ``PF-RELEASE-BATCH_RUNNING`` (a
  batch of the branch is not finished), ``PF-RELEASE-LATEST_NOT_GREEN``
  (the latest finished batch is red), ``PF-RELEASE-KNOWN_RED`` (a known
  red of the branch is neither fixed nor under a waiver with a reason, a
  signer and an end not yet reached), ``PF-RELEASE-ALREADY_RELEASED``,
  ``PF-RELEASE-PIN_OFF_DEFAULT``, ``PF-RELEASE-UNPINNED_OWNER``,
  ``PF-RELEASE-AMBIGUOUS_OWNER`` — the summary begins with the code;
- exit 2, not judged: an unreadable input (the hub, a batch record, a
  clone), never a refusal.

The batch and known-red rules are the release gate's too: both replay
conformance/tables/release-gate.json. A red batch whose record says
``new_red: false`` (only reds already known failed) is releasable exactly
when every known red of the branch is fixed or validly waived.

On a pass it writes the pins file (``--pins-out``), the procedure's whole
input: ``{"batch": "<batch id>", "repos": {"<repo>": "<sha>", ...}}``. A
repo of the capsule the batch does not cover is not part of the release
(named in the details); the owner repo must be covered.

Usage (from the capsule root)::

    "$PF_PYTHON" "$PF_SHARED_DIR/scripts/release.py" --capsule <dir> \\
        [--batches <file>] [--known-red <file>] [--now <RFC 3339>] \\
        [--pre-release <file>] [--pins-out <file>] [--json] [--out <file>]

``--batches`` and ``--known-red`` name snapshot files (a hub list's
answer: a JSON object ``{"items": [...]}`` or a bare array) instead of the
hub — the tests' and a re-run's input; ``--now`` replaces the clock a
waiver's end is compared with. ``--pre-release`` defaults to
``<capsule>/artifacts/pre-release-tags.txt`` and is only read: a release
tag that file lacks, on a commit that is not the owner pin, is someone
else's new claim — the guard that refuses it lives here.
"""

import os
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import argparse  # noqa: E402
import datetime  # noqa: E402
import json  # noqa: E402
import re  # noqa: E402
from typing import Any, Callable, Dict, List, Mapping, Optional, Sequence, Tuple  # noqa: E402

from pfstep import atomic, hub, invoke, layout  # noqa: E402
from pfstep.git import GitError, git as ggit, run as grun  # noqa: E402

COMMAND = "release.py"

# The hub reads: every integrate batch of the project (any status: an
# unfinished one refuses), and the work items carrying a known red of a branch.
LIST_ARGS = ["list", "--bundle", "integrate", "--limit", "1000"]


def known_red_args(branch: str) -> List[str]:
    return ["list", "--attr", "known_red.branch=" + branch, "--limit", "1000"]


# Statuses a work item never leaves; a batch is finished only when done.
TERMINAL = ("done", "canceled", "failed")
DONE = "done"

RFC3339_RE = re.compile(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2})$")

# A pin is one full commit id: 40 lowercase hex digits.
SHA_RE = re.compile(r"^[0-9a-f]{40}$")

# A release tag: `v` then a digit (v1.2.3, v0.2.0-internal.4 alike).
RELEASE_TAG_RE = re.compile(r"^v[0-9]")

# The hub's runner: one `pf --json step hub <args>` call answered as stdout.
HubRunner = Callable[[List[str]], bytes]

GREEN, RED, EMPTY = "green", "red", "empty"


class Refusal(Exception):
    """A computed refusal: its message is the result's summary (exit 1)."""

    def __init__(self, message: str) -> None:
        super().__init__(message)
        self.message = message


class NotJudged(Exception):
    """An input that cannot be read: its message is the summary (exit 2)."""

    def __init__(self, message: str) -> None:
        super().__init__(message)
        self.message = message


def stamp_of(text: Any) -> Optional[datetime.datetime]:
    """An RFC 3339 stamp with a zone as a UTC time; None for anything else
    (a stamp without a zone is no instant)."""
    if not isinstance(text, str) or not RFC3339_RE.match(text):
        return None
    try:
        t = datetime.datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return None
    return t.astimezone(datetime.timezone.utc)


def owner_among(root: str, repos: Sequence[str]) -> List[str]:
    """The repos carrying .polyforge/release.sh, name order."""
    return [r for r in repos if os.path.isfile(os.path.join(root, "repos", r, ".polyforge", "release.sh"))]


def items_of(doc: Any, what: str) -> List[Mapping[str, Any]]:
    """A hub list's answer (``{"items": [...]}`` or a bare array) as its items."""
    if isinstance(doc, dict):
        doc = doc.get("items")
    if not isinstance(doc, list):
        raise NotJudged("%s is no work item list" % what)
    return [it for it in doc if isinstance(it, dict)]


def read_list(reader: HubRunner, args: List[str]) -> List[Mapping[str, Any]]:
    """One list through the step's hub."""
    raw = reader(list(args))
    try:
        doc = json.loads(raw.decode("utf-8", "replace"))
    except ValueError as err:
        raise NotJudged("the hub list's answer is not JSON: %s" % err) from None
    return items_of(doc, "the hub list's answer")


def read_list_file(path: str) -> List[Mapping[str, Any]]:
    """A list snapshot file (--batches, --known-red)."""
    try:
        with open(path, encoding="utf-8") as f:
            doc = json.load(f)
    except (OSError, ValueError) as err:
        raise NotJudged("the snapshot file %s: %s" % (path, err)) from None
    return items_of(doc, "the snapshot file %s" % path)


def label(item: Mapping[str, Any]) -> str:
    slug = item.get("slug")
    return slug if isinstance(slug, str) and slug else str(item.get("id", ""))


def _obj(m: Any, key: str) -> Optional[Mapping[str, Any]]:
    v = m.get(key) if isinstance(m, dict) else None
    return v if isinstance(v, dict) else None


def _nonempty(v: Any) -> bool:
    return isinstance(v, str) and v.strip() != ""


def latest_batch(items: Sequence[Mapping[str, Any]], branch: str) -> Dict[str, Any]:
    """The branch's latest finished integrate batch, judged: refused while
    a batch of the branch is unfinished, when none ever finished, or when
    the latest is red with a new red; a red batch with ``new_red: false``
    passes here and leaves the verdict to the known reds. Batches without a branch predate branch lines and count
    for none. NotJudged when a finished batch's closed_at is unreadable (a
    record that cannot be ordered cannot pick the latest)."""
    none: Dict[str, Any] = {"batch": "", "result": "", "main": {}, "closed_at": ""}
    running: List[str] = []
    best: Optional[Tuple[datetime.datetime, int, Mapping[str, Any], Mapping[str, Any]]] = None
    for it in items:
        rec = _obj(it.get("attrs"), "integration_batch")
        if rec is None or rec.get("branch") != branch:
            continue
        status = it.get("status")
        if status not in TERMINAL:
            running.append(label(it))
            continue
        if status != DONE or rec.get("result") == EMPTY:
            continue
        at = stamp_of(rec.get("closed_at"))
        if at is None:
            raise NotJudged("batch %s's record: closed_at %r is not an RFC 3339 time with a zone" % (label(it), rec.get("closed_at")))
        raw_seq = it.get("seq")
        seq = raw_seq if isinstance(raw_seq, int) else 0
        if best is None or (at, seq) > (best[0], best[1]):
            best = (at, seq, it, rec)
    if running:
        return dict(none, ok=False, code="PF-RELEASE-BATCH_RUNNING",
                    reason="integrate batch %s on %s is not finished" % (", ".join(sorted(running)), branch))
    if best is None:
        return dict(none, ok=False, code="PF-RELEASE-NO_GREEN_BATCH",
                    reason="no integrate batch on %s has finished" % branch)
    _, _, it, rec = best
    result = rec.get("result") if isinstance(rec.get("result"), str) else ""
    raw_main = _obj(rec, "main") or {}
    main = {str(k): v for k, v in raw_main.items() if isinstance(v, str)}
    closed = rec.get("closed_at")
    got: Dict[str, Any] = {"batch": it.get("id"), "result": result, "main": main, "closed_at": closed}
    if not (result == GREEN or (result == RED and rec.get("new_red") is False)):
        return dict(got, ok=False, code="PF-RELEASE-LATEST_NOT_GREEN",
                    reason="the latest batch on %s, %s (closed %s), is %s" % (branch, label(it), closed, result or "unjudged"))
    if not main:
        return dict(got, ok=False, code="PF-RELEASE-LATEST_NOT_GREEN",
                    reason="the latest batch on %s, %s, pins no commit" % (branch, label(it)))
    return dict(got, ok=True, code="", reason="")


def known_red_verdict(items: Sequence[Mapping[str, Any]], branch: str, now: datetime.datetime) -> Dict[str, Any]:
    """The branch's known reds against a release at now: a settled one
    (fixed, or not fixed with a new fix ticket carrying the test on) is
    gone; an open one blocks; a waived one passes only under a waiver with
    a reason, a signer and an end not yet reached; any other shape blocks."""
    blocking: List[Dict[str, str]] = []
    waived: List[Dict[str, str]] = []
    for it in items:
        kr = _obj(it.get("attrs"), "known_red")
        if kr is None or kr.get("branch") != branch:
            continue
        raw_state = kr.get("state")
        state = raw_state if isinstance(raw_state, str) else ""
        if state in ("fixed", "not_fixed"):
            continue
        wid = label(it)
        if state == "open":
            blocking.append({"wi": wid, "state": state, "why": "not fixed and not waived"})
            continue
        if state != "waived":
            blocking.append({"wi": wid, "state": state, "why": "state %s is none of open, waived, fixed, not_fixed" % (state or "(none)")})
            continue
        w = _obj(kr, "waived")
        if w is None:
            blocking.append({"wi": wid, "state": state, "why": "waived without a waiver"})
            continue
        until = stamp_of(w.get("until"))
        if not _nonempty(w.get("reason")) or not _nonempty(w.get("by")) or until is None:
            blocking.append({"wi": wid, "state": state, "why": "the waiver lacks a reason, a signer or a readable end"})
            continue
        if until <= now:
            blocking.append({"wi": wid, "state": state, "why": "the waiver ended at %s" % w.get("until")})
            continue
        waived.append({"wi": wid, "state": state, "why": "waived until %s: %s" % (w.get("until"), str(w.get("reason")).strip())})
    blocking.sort(key=lambda e: e["wi"])
    waived.sort(key=lambda e: e["wi"])
    return {"ok": not blocking, "blocking": blocking, "waived": waived}


def check_main(wid: str, main: Mapping[str, str]) -> None:
    """NotJudged unless every pin is a full commit id."""
    for repo, sha in main.items():
        if not SHA_RE.match(sha):
            raise NotJudged("batch %s's record: %s is not a full commit id (40 lowercase hex): %r" % (wid, repo, sha))


def default_branch(clone: str, repo: str, env: Mapping[str, str]) -> str:
    """The clone's origin default branch (origin/HEAD), `main`-shaped;
    NotJudged when it cannot be resolved — a branch is never guessed."""
    try:
        ref = ggit(clone, "symbolic-ref", "--short", "refs/remotes/origin/HEAD", environ=env).strip()
    except GitError as err:
        raise NotJudged("%s: the default branch cannot be resolved from refs/remotes/origin/HEAD (%s) — refusing to guess one" % (repo, err)) from None
    if not ref.startswith("origin/") or len(ref) <= len("origin/"):
        raise NotJudged("%s: refs/remotes/origin/HEAD names %r, not a branch of origin" % (repo, ref or "(nothing)"))
    return ref[len("origin/"):]


def pin_is_on_default(clone: str, repo: str, sha: str, env: Mapping[str, str]) -> str:
    """The default branch the pin sits on (fetched first); Refusal when the
    pin is no longer on the origin default branch's history — a commit the
    clone cannot resolve after its fetch is as off-branch as a side
    commit: the batch's pin is gone either way."""
    try:
        ggit(clone, "fetch", "origin", environ=env)
    except GitError as err:
        raise NotJudged("%s: fetching origin: %s" % (repo, err)) from None
    branch = default_branch(clone, repo, env)
    c = grun(clone, "merge-base", "--is-ancestor", sha, "refs/remotes/origin/" + branch, environ=env)
    if c.exit_code != 0:
        raise Refusal("PF-RELEASE-PIN_OFF_DEFAULT: batch pins %s at %s, which is not on the history of origin/%s (branch %s) — the green batch's commit is gone from the default branch; a new green batch is needed" % (repo, short(sha), branch, branch))
    return branch


def release_tags(clone: str, env: Mapping[str, str]) -> Tuple[Dict[str, str], List[str]]:
    """The owner repo's remote release tags: (name -> commit, peeled first)
    and the raw ls-remote lines (the pre-release list's comparison)."""
    try:
        raw = ggit(clone, "ls-remote", "--tags", "origin", environ=env)
    except GitError as err:
        raise NotJudged("reading the owner repo's remote tags (git ls-remote --tags origin): %s" % err) from None
    at: Dict[str, str] = {}
    lines: List[str] = []
    for line in raw.splitlines():
        fields = line.split()
        if len(fields) != 2:
            continue
        sha, ref = fields
        lines.append(line)
        name = ref[len("refs/tags/"):] if ref.startswith("refs/tags/") else ""
        if not RELEASE_TAG_RE.match(name):
            continue
        plain = name
        peeled = name.endswith("^{}")
        if peeled:
            plain = name[:-3]
        # a peeled line is the commit; a direct line of a lightweight tag is
        if peeled or plain not in at:
            at[plain] = sha
    return at, lines


def short(text: str) -> str:
    """A commit id as a summary names it: its first 8 digits."""
    return text[:8]


def _parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog=COMMAND, add_help=False)
    p.add_argument("--capsule", default="")
    p.add_argument("--batches", default="")
    p.add_argument("--known-red", default="")
    p.add_argument("--now", default="")
    p.add_argument("--pre-release", default="")
    p.add_argument("--pins-out", default="")
    p.add_argument("--json", action="store_true")
    p.add_argument("--out", default="")
    return p


# A list read: the hub's (args) or a snapshot's.
Lister = Callable[[List[str], str], List[Mapping[str, Any]]]


def _run(inv: invoke.Invocation, ns: argparse.Namespace, lister: Lister, now: datetime.datetime,
         env: Mapping[str, str]) -> int:
    root = ns.capsule
    try:
        repos = layout.task_repos(root)[1]
    except ValueError:
        repos = []  # no repos/: no owner
    owners = owner_among(root, repos)
    if not owners:
        inv.summary = "no repo in the capsule carries .polyforge/release.sh — a release work item without a procedure is an error"
        return 1
    if len(owners) > 1:
        named = ", ".join("repos/%s" % o for o in owners)
        inv.summary = "PF-RELEASE-AMBIGUOUS_OWNER: %s all carry .polyforge/release.sh — the release owner is not unique, a human decides" % named
        return 1
    owner = owners[0]
    clone = os.path.join(root, "repos", owner)
    branch = default_branch(clone, owner, env)

    chosen = latest_batch(lister(LIST_ARGS, ns.batches), branch)
    if not chosen["ok"]:
        inv.summary = "%s: %s — a release takes the latest finished batch of %s only when it is green" % (chosen["code"], chosen["reason"], branch)
        return 1
    reds = known_red_verdict(lister(known_red_args(branch), ns.known_red), branch, now)
    if not reds["ok"]:
        inv.summary = "PF-RELEASE-KNOWN_RED: %s — a known red blocks a release until it is fixed or waived with a reason and an end" % "; ".join(
            "%s (%s)" % (e["wi"], e["why"]) for e in reds["blocking"])
        inv.details = {"branch": branch, "batch": chosen["batch"], "known_red_blocking": reds["blocking"], "known_red_waived": reds["waived"]}
        return 1
    wid, main, closed_at, result = chosen["batch"], chosen["main"], chosen["closed_at"], chosen["result"]
    check_main(wid, main)

    for repo in main:
        if repo not in repos:
            inv.summary = "batch %s's record: main names repo '%s', no clone of it is in the capsule — the batch and the capsule do not agree" % (wid, repo)
            return 2
    if owner not in main:
        inv.summary = "PF-RELEASE-UNPINNED_OWNER: batch %s's main names no commit for the owner repo %s — the batch did not judge the repo whose procedure releases" % (wid, owner)
        return 1
    excluded = [r for r in repos if r not in main]

    branches: Dict[str, str] = {}
    for repo in sorted(main):
        branches[repo] = pin_is_on_default(os.path.join(root, "repos", repo), repo, main[repo], env)

    owner_pin = main[owner]
    tags, lines = release_tags(clone, env)
    on_pin = sorted(t for t, sha in tags.items() if sha == owner_pin)
    pre_path = ns.pre_release or os.path.join(root, "artifacts", "pre-release-tags.txt")
    if os.path.isfile(pre_path):
        try:
            with open(pre_path, encoding="utf-8") as f:
                kept = f.read().splitlines()
        except OSError as err:
            raise NotJudged("the pre-release list %s: %s" % (pre_path, err)) from None
        kept_set = set(kept)
        for name, sha in sorted(tags.items()):
            if sha == owner_pin:
                continue
            for line in lines:
                fields = line.split()
                if len(fields) == 2 and fields[0] == sha and ("refs/tags/" + name) in fields[1]:
                    if line not in kept_set:
                        raise Refusal("PF-RELEASE-ALREADY_RELEASED: release tag %s (at %s) is not on the owner pin and was not in the recorded pre-release list — a release was claimed elsewhere since this work item recorded its list; a human decides" % (name, short(sha)))
    if len(on_pin) > 1:
        inv.summary = "PF-RELEASE-ALREADY_RELEASED: the owner pin %s carries more than one release tag: %s — no single version to resume, a human decides" % (short(owner_pin), ", ".join(on_pin))
        return 1
    decision, version = ("fresh", "")
    if on_pin:
        decision, version = "resume", on_pin[0]

    if ns.pins_out:
        doc: Dict[str, Any] = {"batch": wid, "repos": {r: main[r] for r in sorted(main)}}
        try:
            atomic.write(ns.pins_out, (json.dumps(doc, indent=2, sort_keys=True) + "\n").encode("utf-8"), 0o644)
        except OSError as err:
            inv.summary = "the pins file %s: %s" % (ns.pins_out, err)
            return 2

    inv.heads = {r: main[r] for r in sorted(main)}
    n = len(main)
    head = "%s batch %s on %s (closed %s): owner %s at %s, %d repo%s pinned" % (
        result, wid, branch, closed_at, owner, short(owner_pin), n, "" if n == 1 else "s")
    if reds["waived"]:
        head += ", %d known red%s waived" % (len(reds["waived"]), "" if len(reds["waived"]) == 1 else "s")
    if decision == "resume":
        inv.summary = "%s; the owner pin carries %s — resume %s, the same release (never a second version of one commit)" % (head, version, version)
    else:
        inv.summary = "%s; the owner pin carries no release tag — a fresh release" % head
    details: Dict[str, Any] = {"owner": owner, "owner_pin": owner_pin, "branch": branch, "batch": wid,
                               "batch_result": result, "batch_closed_at": closed_at,
                               "pins": dict(inv.heads), "decision": decision,
                               "known_red_waived": reds["waived"], "default_branches": branches}
    if excluded:
        details["excluded_repos"] = excluded
    if version:
        details["version"] = version
    inv.details = details
    return 0


def main(argv: Optional[List[str]] = None, environ: Optional[Mapping[str, str]] = None,
         hub_read: Optional[HubRunner] = None) -> int:
    """The script: argv without the program name; environ and hub_read are
    a test's (default: the process's, `pf --json step hub list`)."""
    args = list(sys.argv[1:] if argv is None else argv)
    if args and args[0] in ("-h", "--help", "help"):
        print(__doc__)
        return 0
    env = dict(os.environ if environ is None else environ)
    inv = invoke.Invocation(COMMAND, args, env)
    ns = _parser().parse_args(args)
    inv.out, inv.json = ns.out, ns.json
    if not ns.capsule:
        return inv.usage("--capsule <dir> is required")
    if ns.now:
        now = stamp_of(ns.now)
        if now is None:
            return inv.usage("--now wants an RFC 3339 time with a zone, not %r" % ns.now)
    else:
        now = datetime.datetime.now(datetime.timezone.utc)
    reader = hub_read

    def lister(list_args: List[str], snapshot: str) -> List[Mapping[str, Any]]:
        nonlocal reader
        if snapshot:
            return read_list_file(snapshot)
        if reader is None:
            reader = hub.runner(env)
        try:
            return read_list(reader, list_args)
        except (RuntimeError, hub.HubError) as err:
            raise NotJudged("%s could not be read through the step's hub: %s" % (" ".join(list_args), err)) from None

    try:
        code = _run(inv, ns, lister, now, env)
    except Refusal as r:
        inv.summary = r.message
        code = 1
    except NotJudged as nj:
        inv.summary = nj.message
        code = 2
    return inv.finish(code)


if __name__ == "__main__":
    raise SystemExit(main())
