"""Known reds: a red check that has a fix ticket, kept on that ticket.

The record is the fix ticket's attrs ``known_red``::

    {"source": "l2" | "l3", "branch": <target branch>,
     "state": "open" | "fixed" | "not_fixed" | "waived",
     "tests": [{"repo", "command", "unit", "rerun"}],
     "culprit": {"wi", "name", "repo", "commit", "committer"} | null,
     "category": "attributed" | "env_or_flaky" | "pre_existing",
     "batch": <the run that found it>, "first_seen": <stamp>,
     "settled": {"state", "batch", "at"},             # once settled
     "waived": {"reason", "until", "by"}}             # state waived only

A record is active while ``open`` or ``waived``: a later run on the same
branch and source still runs the test but leaves it out of its verdict.
It settles once: ``fixed`` when a run sees every test pass, ``not_fixed``
when its fix ticket landed inside a run whose test still fails (a new
fix ticket, to the same person, carries the test on). A waiver changes
nothing here; only a release reads it.

Every write is the whole record, fenced on the state it was read in.
Nothing here reads aihub: the callers pass the records and register the
writes this module builds.
"""

import copy
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, Iterable, List, Mapping, Optional, Sequence, Tuple

KEY = "known_red"
CLAIM_FOR = "claim_for"

SOURCE_L2 = "l2"
SOURCE_L3 = "l3"
SOURCES = (SOURCE_L2, SOURCE_L3)

OPEN = "open"
FIXED = "fixed"
NOT_FIXED = "not_fixed"
WAIVED = "waived"
STATES = (OPEN, FIXED, NOT_FIXED, WAIVED)
ACTIVE = (OPEN, WAIVED)

ATTRIBUTED = "attributed"
ENV_OR_FLAKY = "env_or_flaky"
PRE_EXISTING = "pre_existing"
CATEGORIES = (ATTRIBUTED, ENV_OR_FLAKY, PRE_EXISTING)

# The isolated passing re-runs a flaky verdict needs by default.
FLAKY_RUNS = 3

# Whether a fix ticket's file write carries its relations (fixes,
# follows_up). TODO(STATE-MODEL): the step hub's file write and aihub's
# create take relations only from the state model on; until then the
# culprit rides the record and the ticket's text. Delete the switch then.
RELATIONS_ON_FILE = False


class ShapeError(ValueError):
    """A known_red record of the wrong shape: never guessed at."""


def test_id(repo: str, command: str, unit: str) -> str:
    """A test's identity across runs."""
    return "%s\x00%s\x00%s" % (repo, command, unit)


def id_of(t: Mapping[str, Any]) -> str:
    return test_id(str(t.get("repo") or ""), str(t.get("command") or ""), str(t.get("unit") or ""))


def _str(v: Any, name: str) -> str:
    if not isinstance(v, str):
        raise ShapeError("known_red.%s is not a string" % name)
    return v


def check(rec: Any) -> Dict[str, Any]:
    """rec as a known_red record; ShapeError naming what is wrong."""
    if not isinstance(rec, dict):
        raise ShapeError("known_red is not an object")
    if rec.get("source") not in SOURCES:
        raise ShapeError("known_red.source is none of %s" % ", ".join(SOURCES))
    if rec.get("state") not in STATES:
        raise ShapeError("known_red.state is none of %s" % ", ".join(STATES))
    if rec.get("category") not in CATEGORIES:
        raise ShapeError("known_red.category is none of %s" % ", ".join(CATEGORIES))
    if not _str(rec.get("branch"), "branch"):
        raise ShapeError("known_red.branch is empty")
    tests = rec.get("tests")
    if not isinstance(tests, list) or not tests:
        raise ShapeError("known_red.tests is not a non-empty list")
    for t in tests:
        if not isinstance(t, dict) or not isinstance(t.get("unit"), str) or not t["unit"] or not isinstance(t.get("repo"), str):
            raise ShapeError("known_red.tests carries an entry without repo and unit")
    if rec["state"] == WAIVED:
        w = rec.get("waived")
        if not isinstance(w, dict) or not all(isinstance(w.get(k), str) and w[k] for k in ("reason", "until", "by")):
            raise ShapeError("a waived known_red carries no waived {reason, until, by}")
    return rec


@dataclass
class Known:
    """One fix ticket's known red as a caller read it."""

    wi: str
    name: str
    record: Dict[str, Any]

    def tests(self) -> List[Dict[str, Any]]:
        return list(self.record.get("tests") or [])

    def ids(self) -> List[str]:
        return [id_of(t) for t in self.tests()]


def active(knowns: Iterable[Known], source: str, branch: str) -> List[Known]:
    """The records a run of source on branch leaves out of its verdict."""
    return [k for k in knowns if k.record.get("source") == source and k.record.get("branch") == branch
            and k.record.get("state") in ACTIVE]


def flaky_verdict(isolated: Sequence[bool], control: Optional[bool], seen_before: bool,
                  runs: int = FLAKY_RUNS) -> Tuple[bool, str]:
    """Whether a red unit is flaky, and why. isolated are its isolated
    re-runs at the red head (True = passed); control is a run under the
    gate's own parallelism (None = not applicable to this kind of check);
    seen_before says an earlier run on the branch judged it flaky already —
    a second red is a real one."""
    if seen_before:
        return False, "it was judged flaky in an earlier run on this branch: a second red is not flaky"
    passed = sum(1 for p in isolated if p)
    if len(isolated) < runs or passed < runs:
        return False, "its isolated re-runs passed %d of %d (a flaky verdict needs %d passing)" % (passed, len(isolated), runs)
    if control is False:
        return False, "its %d isolated re-runs passed, but its run under the gate's parallelism failed again" % passed
    tail = "" if control is None else " and so did its run under the gate's parallelism"
    return True, "its %d isolated re-runs passed%s" % (passed, tail)


def new_record(source: str, branch: str, tests: Sequence[Mapping[str, Any]], culprit: Optional[Mapping[str, Any]],
               category: str, batch: str, at: str) -> Dict[str, Any]:
    rec = {"source": source, "branch": branch, "state": OPEN,
           "tests": [{k: str(t.get(k) or "") for k in ("repo", "command", "unit", "rerun")} for t in tests],
           "culprit": dict(culprit) if culprit else None, "category": category, "batch": batch, "first_seen": at}
    return check(rec)


def write(target: str, value: Mapping[str, Any], read_state: Optional[str] = None) -> Dict[str, Any]:
    """The hub write of a record, fenced on the state it was read in."""
    op: Dict[str, Any] = {"verb": "attrs", "target": target, "name": KEY, "value": dict(value)}
    if read_state is not None:
        op["if"] = {KEY + ".state": read_state}
    return op


@dataclass
class FixTicket:
    """One fix ticket to file: its stable key and its record."""

    key: str
    goal: str
    content: str
    record: Dict[str, Any]
    lane: str = "develop"
    claim_for: str = ""
    # the culprit's work item the ticket fixes (relation fixes), and the
    # earlier fix ticket it follows up (relation follows_up)
    fixes: str = ""
    follows_up: str = ""

    def relations(self) -> List[Dict[str, str]]:
        out: List[Dict[str, str]] = []
        if self.fixes:
            out.append({"kind": "fixes", "from": self.fixes})
        if self.follows_up:
            out.append({"kind": "follows_up", "from": self.follows_up})
        return out

    def ops(self) -> List[Dict[str, Any]]:
        f: Dict[str, Any] = {"verb": "file", "key": self.key, "lane": self.lane, "goal": self.goal,
                             "content": self.content, "priority": "urgent"}
        if RELATIONS_ON_FILE and self.relations():
            f["relations"] = self.relations()
        out = [f, write("key:" + self.key, self.record)]
        if self.claim_for:
            # AIHub's reserved shape: whose host claims it, and the culprit it fixes
            claim = {"user": self.claim_for, "reason": "fixes:" + (self.fixes or self.key)}
            out.append({"verb": "attrs", "target": "key:" + self.key, "name": CLAIM_FOR, "value": claim})
        return out


def acceptance(tests: Sequence[Mapping[str, Any]], branch: str) -> str:
    lines = []
    for t in tests:
        rr = str(t.get("rerun") or "")
        how = ("`%s` exits 0" % rr) if rr else "it passes in the full gate"
        lines.append("- %s / %s / `%s`: %s on %s" % (t.get("repo"), t.get("command"), t.get("unit"), how, branch))
    lines.append("- the light verification passes")
    return "\n".join(lines)


def ticket_text(rec: Mapping[str, Any], why: str) -> Tuple[str, str]:
    """A fix ticket's goal and content for rec."""
    tests = rec.get("tests") or []
    culprit = rec.get("culprit") or {}
    who = str(culprit.get("name") or culprit.get("commit") or "")
    first = tests[0] if tests else {}
    more = " (+%d)" % (len(tests) - 1) if len(tests) > 1 else ""
    goal = "Fix the red %s%s on %s" % (first.get("unit"), more, rec.get("branch"))
    body = ["A %s run on %s found tests red (category %s)." % (rec.get("source"), rec.get("branch"), rec.get("category"))]
    if who:
        body.append("It turned red at %s (commit %s in %s, committed by %s)." % (
            who, str(culprit.get("commit") or "")[:12], culprit.get("repo") or "", culprit.get("committer") or "unknown"))
    if why:
        body.append("")
        body.append(why)
    body += ["", "## Tests"] + ["- %s / %s / `%s`" % (t.get("repo"), t.get("command"), t.get("unit")) for t in tests]
    body += ["", "## Acceptance", acceptance(tests, str(rec.get("branch")))]
    return goal, "\n".join(body) + "\n"


@dataclass
class Settlement:
    writes: List[Dict[str, Any]] = field(default_factory=list)
    tickets: List[FixTicket] = field(default_factory=list)
    fixed: List[str] = field(default_factory=list)
    not_fixed: List[str] = field(default_factory=list)
    failing: List[str] = field(default_factory=list)


def settle(knowns: Sequence[Known], judged: Callable[[Mapping[str, Any]], bool], failing: Callable[[Mapping[str, Any]], bool],
           landed: Callable[[Known], bool], batch: str, at: str, claim_for: Callable[[Known], str]) -> Settlement:
    """The settlement of the active records after a run. judged says the
    run ran a test's repository, failing that the test failed, landed that
    the record's fix ticket landed inside the run."""
    out = Settlement()
    for k in knowns:
        rec = k.record
        tests = k.tests()
        if not tests or not all(judged(t) for t in tests):
            continue
        red = [t for t in tests if failing(t)]
        ref = k.name or k.wi
        if not red:
            new = copy.deepcopy(rec)
            new["state"] = FIXED
            new["settled"] = {"state": FIXED, "batch": batch, "at": at}
            out.writes.append(write(k.wi, new, rec.get("state")))
            out.fixed.append(ref)
            continue
        out.failing.append(ref)
        if rec.get("state") != OPEN or not landed(k):
            continue
        new = copy.deepcopy(rec)
        new["state"] = NOT_FIXED
        new["settled"] = {"state": NOT_FIXED, "batch": batch, "at": at}
        out.writes.append(write(k.wi, new, OPEN))
        out.not_fixed.append(ref)
        carry = new_record(rec["source"], rec["branch"], red, rec.get("culprit"), rec["category"], batch, at)
        carry["first_seen"] = rec.get("first_seen") or at
        goal, content = ticket_text(carry, "The fix %s landed, yet these tests are still red." % ref)
        culprit = rec.get("culprit") or {}
        out.tickets.append(FixTicket(key="%s/refix/%s" % (batch, k.wi), goal=goal, content=content, record=carry,
                                     claim_for=claim_for(k), fixes=str(culprit.get("wi") or ""), follows_up=k.wi))
    return out
