"""review.py — a review's evidence and its record, written to result files
(schema pf-step-result/1, command ``review.py``).

Usage (from the capsule root, or with --capsule)::

    review.py run --id <AC<n>|F<n>> [--expect TEXT] [--capsule DIR] [--deadline D]
        [--json] [--out PATH] -- <command> [args]...
    review.py record [--capsule DIR] [--review artifacts/review.json]
        [--fixup-max N] [--json] [--out PATH]

run — one check the review cites, run by the script so its record is the
machine's, not the reviewer's: the command (argv, no shell; wrap a test or
a replay in ``pf step heavy --``) runs at the capsule root, its exit code
and output tail recorded; a run that exits non-zero runs a second time, and
the two must agree (both non-zero) for the result to count as reproduced.
--out defaults to ``artifacts/review/runs/<id>.json``. Details:
  {id, argv, expect, runs: [{exit_code, timed_out, duration_ms,
   output_tail}], reproduced}
Exit 0: the command exited 0. Exit 1: it failed, and failed again.
Exit 2: it failed once and passed (or failed differently) the second time
— not reproduced — or it could not start.

record — the review record ``artifacts/review.json`` judged against the
work item's acceptance criteria (pfstep/brief.py) and the record's rules,
and ``artifacts/review.md`` rendered from it. The record:

  {"schema": "pf-review/1", "round": <n>, "verdict": "merge|fixup|redo",
   "findings": [{"id": <n>, "severity": "blocking|non-blocking",
     "class": "bug|ac_gap|regression|ruling|project_rule", "ac_id",
     "where", "detail", "expected", "evidence": "<a run file>",
     "fix_scope": ["<repo path>", ...]}],
   "acceptance": [{"ac_id", "result": "pass|fail|undetermined|unreachable",
     "evidence": "<a run file>", "missing": "<the prerequisite>"}]}

The rules: every criterion has exactly one acceptance entry; a pass or a
fail cites a run of its own id, an unreachable one names what is missing;
a fail or an undetermined criterion has a blocking ac_gap finding naming
it; a blocking finding names one of the five classes, its expected outcome
and a run of its own id (``F<n>``) that reproduced; merge has no blocking
finding; fixup has 1..--fixup-max (default 5) of them, none of class
ruling, each with its fix scope; redo has at least one. --out defaults to
``artifacts/review/record.json``: the step's record proof. Details:
  {verdict, status (the hand-off status the record allows: done, fixup,
   fail), blocking, non_blocking, criteria, hits: [{item, reason}]}
Exit 0: the record holds. Exit 1: a hit. Exit 2: the record or the work
item is unreadable.
"""

import os
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import hashlib  # noqa: E402
import json  # noqa: E402
import time  # noqa: E402
from typing import Any, Dict, List, Optional, Tuple  # noqa: E402

from pfstep import brief as briefdoc  # noqa: E402
from pfstep import duration, git, gotext, proc, secretpat  # noqa: E402
from pfstep.invoke import Invocation, Parser, duration_flag  # noqa: E402

COMMAND = "review.py"
RUN = "run"
RECORD = "record"

SCHEMA = "pf-review/1"
VERDICTS = {"merge": "done", "fixup": "fixup", "redo": "fail"}
CLASSES = ("bug", "ac_gap", "regression", "ruling", "project_rule")
RESULTS = ("pass", "fail", "undetermined", "unreachable")
DEFAULT_FIXUP_MAX = 5

DEFAULT_REVIEW = "artifacts/review.json"
DEFAULT_MD = "artifacts/review.md"
DEFAULT_RUNS = "artifacts/review/runs"
DEFAULT_RECORD = "artifacts/review/record.json"
WORK_ITEM_DOC = "runtime-state/work-item.json"
UNITS = "artifacts/build/units.json"
TAIL_CHARS = 4000


def capsule_root(given: str) -> str:
    d = os.path.abspath(given or ".")
    if not os.path.exists(os.path.join(d, "capsule.json")):
        raise ValueError("%s is not a capsule root (no capsule.json)" % d)
    return d


def heads(root: str) -> Dict[str, str]:
    out: Dict[str, str] = {}
    repos = os.path.join(root, "repos")
    try:
        names = sorted(os.listdir(repos))
    except OSError:
        return out
    for name in names:
        d = os.path.join(repos, name)
        if not os.path.isdir(os.path.join(d, ".git")):
            continue
        r = git.run(d, "rev-parse", "HEAD")
        if r.exit_code == 0:
            out[name] = r.stdout.decode("utf-8", "replace").strip()
    return out


def tail(b: bytes) -> str:
    text = secretpat.mask(b.decode("utf-8", "replace"))
    return text[-TAIL_CHARS:]


def run(inv: Invocation, args: List[str]) -> int:
    if "--" in args:
        i = args.index("--")
        flags, argv = args[:i], args[i + 1:]
    else:
        flags, argv = args, []
    p = Parser(prog=COMMAND + " " + RUN)
    p.add_argument("--id", required=True, help="the criterion (AC<n>) or finding (F<n>) the run is evidence for")
    p.add_argument("--expect", default="", help="what the command should show when the change is right")
    p.add_argument("--capsule", default="", help="the capsule root (default: the current directory)")
    p.add_argument("--deadline", type=duration_flag, default=0, help="both runs' bound (default: the step's tool window less two minutes)")
    p.add_argument("--json", action="store_true")
    p.add_argument("--out", default="")
    ns = p.parse_args(flags)
    inv.json = ns.json
    try:
        root = capsule_root(ns.capsule)
    except ValueError as err:
        return inv.usage(str(err))
    rid = ns.id.strip()
    if not rid or "/" in rid or rid.startswith("."):
        return inv.usage("--id %s is no run id (AC<n> or F<n>)" % gotext.quote(ns.id))
    inv.out = ns.out or os.path.join(root, DEFAULT_RUNS, rid + ".json")
    if not argv:
        return inv.usage("the command is required after --")
    inv.heads = heads(root)
    window = inv.deadline(ns.deadline)
    end = time.time() + window / duration.SECOND
    runs: List[Dict[str, Any]] = []
    d: Dict[str, Any] = {"id": rid, "argv": argv, "expect": ns.expect, "runs": runs, "reproduced": False}
    inv.details = d
    for attempt in (1, 2):
        left = end - time.time()
        if left <= 0:
            break
        t0 = time.time()
        c = proc.run(argv, cwd=root, env=inv.env, timeout=left, merge_stderr=True)
        runs.append({"exit_code": c.exit_code, "timed_out": c.timed_out, "duration_ms": int((time.time() - t0) * 1000),
                     "output_tail": tail(c.stdout) if not c.error else c.error})
        if c.error:
            inv.summary = "%s: `%s` could not start: %s" % (rid, gotext.shell_join(argv), c.error)
            return 2
        if c.exit_code == 0 and attempt == 1:
            inv.summary = "%s: `%s` exited 0" % (rid, gotext.shell_join(argv))
            return 0
        if attempt == 1:
            inv.say("%s: exited %d; running it again to see it reproduce" % (rid, c.exit_code))
    if len(runs) == 2 and runs[1]["exit_code"] == runs[0]["exit_code"] and not runs[1]["timed_out"]:
        d["reproduced"] = True
        inv.summary = "%s: `%s` exited %d twice" % (rid, gotext.shell_join(argv), runs[0]["exit_code"])
        return 1
    inv.summary = "%s: `%s` did not reproduce (exit %s): no evidence" % (
        rid, gotext.shell_join(argv), " then ".join(str(r["exit_code"]) for r in runs))
    return 2


def read_json(path: str) -> Tuple[Any, str]:
    try:
        with open(path, "rb") as f:
            return json.loads(f.read().decode("utf-8")), ""
    except OSError as err:
        return None, gotext.os_error("open", err)
    except ValueError as err:
        return None, "not valid JSON: %s" % err


def run_of(root: str, ref: Any, rid: str) -> Tuple[Optional[Dict[str, Any]], str]:
    """The run file a record entry cites, checked to be a run of rid."""
    if not isinstance(ref, str) or not ref.strip():
        return None, "cites no run (`evidence`: the file `review.py run --id %s` wrote)" % rid
    path = ref if os.path.isabs(ref) else os.path.join(root, ref)
    doc, why = read_json(path)
    if why or not isinstance(doc, dict):
        return None, "its run %s is unreadable: %s" % (ref, why or "not a JSON object")
    det = raw if isinstance(raw := doc.get("details"), dict) else {}
    if doc.get("command") != COMMAND or det.get("id") != rid:
        return None, "its run %s is no `review.py run --id %s` result" % (ref, rid)
    return det, ""


def judge(root: str, rec: Dict[str, Any], crit: List[Dict[str, str]], fixup_max: int) -> Tuple[List[Dict[str, str]], Dict[str, Any]]:
    hits: List[Dict[str, str]] = []

    def hit(item: str, reason: str) -> None:
        hits.append({"item": item, "reason": reason})

    if rec.get("schema") != SCHEMA:
        hit("R0", "schema is %s, not %s" % (gotext.quote(str(rec.get("schema", ""))), SCHEMA))
    verdict = rec.get("verdict")
    if verdict not in VERDICTS:
        hit("R0", "verdict %s is none of merge, fixup, redo" % gotext.quote(str(verdict)))
    ids = [c["id"] for c in crit]
    acc = [a for a in rec.get("acceptance") or [] if isinstance(a, dict)]
    seen: Dict[str, Dict[str, Any]] = {}
    for a in acc:
        aid = str(a.get("ac_id", ""))
        if aid not in ids:
            hit("R1", "acceptance entry %s names no criterion of the work item (%s)" % (gotext.quote(aid), ", ".join(ids) or "none"))
            continue
        if aid in seen:
            hit("R1", "criterion %s has two acceptance entries" % aid)
        seen[aid] = a
        res = a.get("result")
        if res not in RESULTS:
            hit("R1", "criterion %s: result %s is none of %s" % (aid, gotext.quote(str(res)), ", ".join(RESULTS)))
        elif res in ("pass", "fail"):
            det, why = run_of(root, a.get("evidence"), aid)
            if why:
                hit("R1", "criterion %s (%s) %s" % (aid, res, why))
            elif det is not None and res == "pass" and det.get("runs") and det["runs"][0].get("exit_code") != 0:
                hit("R1", "criterion %s is recorded pass, but its run exited %s" % (aid, det["runs"][0].get("exit_code")))
        elif res == "unreachable" and not str(a.get("missing", "")).strip():
            hit("R1", "criterion %s is unreachable without naming the missing prerequisite (`missing`)" % aid)
    for aid in ids:
        if aid not in seen:
            hit("R1", "criterion %s has no acceptance entry" % aid)
    findings = [f for f in rec.get("findings") or [] if isinstance(f, dict)]
    blocking = [f for f in findings if f.get("severity") == "blocking"]
    fids = set()
    for f in findings:
        fid = "F%s" % f.get("id")
        if fid in fids:
            hit("R2", "finding %s is numbered twice" % fid)
        fids.add(fid)
        sev = f.get("severity")
        if sev not in ("blocking", "non-blocking"):
            hit("R2", "finding %s: severity %s is neither blocking nor non-blocking" % (fid, gotext.quote(str(sev))))
        if sev != "blocking":
            continue
        cls = f.get("class")
        if cls not in CLASSES:
            hit("R2", "blocking finding %s: class %s is none of %s" % (fid, gotext.quote(str(cls)), ", ".join(CLASSES)))
        if cls == "ac_gap" and f.get("ac_id") not in ids:
            hit("R2", "blocking ac_gap finding %s names no criterion of the work item" % fid)
        if not str(f.get("expected", "")).strip():
            hit("R3", "blocking finding %s states no expected outcome" % fid)
        det, why = run_of(root, f.get("evidence"), fid)
        if why:
            hit("R3", "blocking finding %s %s" % (fid, why))
        elif det is None or not det.get("reproduced"):
            hit("R3", "blocking finding %s: its run did not fail twice alike — it is not reproduced, so it is not kept" % fid)
    for aid, a in seen.items():
        if a.get("result") in ("fail", "undetermined") and not any(f.get("class") == "ac_gap" and f.get("ac_id") == aid for f in blocking):
            hit("R4", "criterion %s is %s, and no blocking ac_gap finding names it" % (aid, a.get("result")))
    if verdict == "merge" and blocking:
        hit("R5", "merge with %d blocking finding(s): fixup or redo" % len(blocking))
    if verdict in ("fixup", "redo") and not blocking:
        hit("R5", "%s with no blocking finding: merge" % verdict)
    if verdict == "fixup":
        if len(blocking) > fixup_max:
            hit("R5", "fixup with %d blocking findings, over the %d a targeted fix takes: redo" % (len(blocking), fixup_max))
        for f in blocking:
            fid = "F%s" % f.get("id")
            if f.get("class") == "ruling":
                hit("R5", "fixup over the ruling finding %s: a departure from what was decided is rework — redo" % fid)
            scope = f.get("fix_scope")
            if not isinstance(scope, list) or not [x for x in scope if isinstance(x, str) and x.strip()]:
                hit("R5", "fixup finding %s declares no fix scope (the files its fix may change)" % fid)
    counts = {"blocking": len(blocking), "non_blocking": len(findings) - len(blocking), "criteria": len(ids)}
    return hits, counts


def render(rec: Dict[str, Any], units_sha: str, hits: List[Dict[str, str]]) -> str:
    v = str(rec.get("verdict", ""))
    blocking = [f for f in rec.get("findings") or [] if isinstance(f, dict) and f.get("severity") == "blocking"]
    word = {"merge": "PASS", "fixup": "FIXUP", "redo": "FAIL"}.get(v, v)
    lines = ["# Review — round %s" % rec.get("round", ""), "",
             "Conclusion: %s (%s), %d blocking" % (word, v, len(blocking)),
             "units.json sha256: %s" % units_sha, ""]
    lines += ["## Acceptance", ""]
    for a in rec.get("acceptance") or []:
        if isinstance(a, dict):
            extra = (" — missing: %s" % a.get("missing")) if a.get("result") == "unreachable" else ""
            lines.append("- %s: %s%s%s" % (a.get("ac_id", ""), a.get("result", ""), (" (" + str(a.get("evidence")) + ")") if a.get("evidence") else "", extra))
    lines += ["", "## Findings", ""]
    for f in rec.get("findings") or []:
        if not isinstance(f, dict):
            continue
        head = "#%s %s" % (f.get("id", ""), f.get("severity", ""))
        if f.get("severity") == "blocking":
            head += " %s%s" % (f.get("class", ""), (" " + str(f.get("ac_id"))) if f.get("ac_id") else "")
        lines.append("%s — %s: %s" % (head, f.get("where", ""), f.get("detail", "")))
        if f.get("expected"):
            lines.append("  expected: %s" % f.get("expected"))
        if f.get("evidence"):
            lines.append("  evidence: %s" % f.get("evidence"))
        if f.get("fix_scope"):
            lines.append("  fix scope: %s" % ", ".join(str(x) for x in f.get("fix_scope") or []))
    if rec.get("documents"):
        lines += ["", "## Documents compared", ""] + ["- %s" % x for x in rec.get("documents") or []]
    if hits:
        lines += ["", "## Record check", ""] + ["- %s: %s" % (h["item"], h["reason"]) for h in hits]
    return "\n".join(lines) + "\n"


def record(inv: Invocation, args: List[str]) -> int:
    p = Parser(prog=COMMAND + " " + RECORD)
    p.add_argument("--capsule", default="")
    p.add_argument("--review", default="", help="the review record (default: the capsule's %s)" % DEFAULT_REVIEW)
    p.add_argument("--fixup-max", type=int, default=DEFAULT_FIXUP_MAX, help="the most blocking findings a fixup verdict takes (default 5)")
    p.add_argument("--json", action="store_true")
    p.add_argument("--out", default="")
    ns = p.parse_args(args)
    inv.json = ns.json
    try:
        root = capsule_root(ns.capsule)
    except ValueError as err:
        return inv.usage(str(err))
    inv.out = ns.out or os.path.join(root, DEFAULT_RECORD)
    inv.heads = heads(root)
    rec, why = read_json(ns.review or os.path.join(root, DEFAULT_REVIEW))
    if why or not isinstance(rec, dict):
        inv.summary = "not judged: the review record is unreadable: %s" % (why or "not a JSON object")
        return 2
    doc, why = read_json(os.path.join(root, WORK_ITEM_DOC))
    if why or not isinstance(doc, dict):
        inv.summary = "not judged: %s is unreadable: %s" % (WORK_ITEM_DOC, why or "not a JSON object")
        return 2
    content = raw if isinstance(raw := doc.get("content"), str) else ""
    crit = briefdoc.criteria(content)
    hits, counts = judge(root, rec, crit, ns.fixup_max)
    units_sha = ""
    try:
        with open(os.path.join(root, UNITS), "rb") as f:
            units_sha = hashlib.sha256(f.read()).hexdigest()
    except OSError:
        units_sha = "(none)"
    try:
        with open(os.path.join(root, DEFAULT_MD), "w", encoding="utf-8") as f:
            f.write(render(rec, units_sha, hits))
    except OSError as err:
        inv.summary = "not judged: %s could not be written: %s" % (DEFAULT_MD, gotext.os_error("open", err))
        return 2
    verdict = str(rec.get("verdict", ""))
    inv.details = {"verdict": verdict, "status": VERDICTS.get(verdict, ""), **counts, "hits": hits}
    if hits:
        inv.summary = "%d record hit(s): %s" % (len(hits), "; ".join("%s %s" % (h["item"], h["reason"]) for h in hits[:6]))
        return 1
    inv.summary = "the record holds: %s (hand off %s), %d blocking and %d non-blocking finding(s) over %d criterion(s)" % (
        verdict, VERDICTS[verdict], counts["blocking"], counts["non_blocking"], counts["criteria"])
    return 0


def main(argv: Optional[List[str]] = None, environ: Optional[Dict[str, str]] = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if args and args[0] in ("-h", "--help"):
        print(__doc__)
        return 0
    inv = Invocation(COMMAND, args, environ)
    if not args or args[0] not in (RUN, RECORD):
        return inv.finish(inv.usage("a kind is required as the first argument: run | record"))
    try:
        code = run(inv, args[1:]) if args[0] == RUN else record(inv, args[1:])
    except SystemExit as e:
        return int(e.code or 0) if not isinstance(e.code, str) else 2
    return inv.finish(code)


if __name__ == "__main__":
    sys.exit(main())
