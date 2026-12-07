"""wrap.py — the wrap step's mechanical half: it carries out what the step
wrote in ``artifacts/wrap/wrap.json`` (schema pf-wrap/1) through the
daemon, and registers the run's conclusion for the work item's close.

Usage (from the capsule root, or with --capsule)::

    wrap.py [--capsule DIR] [--wrap artifacts/wrap/wrap.json]
        [--json] [--out artifacts/wrap/result.json]

The record the step writes::

  {"schema": "pf-wrap/1",
   "conclusion": "<what the run came to, with its evidence>",
   "evidence": ["<a capsule path or a command and its exit code>", ...],
   "marks": [{"note": "<run note id>",
              "as": "handled|pending|follow-up|dropped", "reason": "..."}],
   "followups": [{"title": "<one line>", "body": "...", "area": "...",
                  "severity": "...", "note": "<run note id>",
                  "recurs": "<ledger item id>"}],
   "summary": {"title": "<one line>", "body": "<at most 2 KB>"}}

What it checks first, before anything is written: the record's shape;
every run note still open (``pf step note list``) has exactly one mark; a
mark names no note the work item does not have; every note marked
follow-up has a follow-up citing it. Any hit writes nothing and exits 1.

Then, in order, each step repeatable — a second run after an interrupted
one makes the same end: the marks of the notes still open
(``pf step note mark``; a note already marked keeps its mark), each
follow-up (``pf step followup``: the ledger keeps one row per item, so the
same report again adds nothing), the wrap summary (``pf step remember``:
one per work item and step, a repeat answers the stored one), then the
report ``artifacts/wrap/report.json`` registered for the close
(``pf step hub wrap-attrs wrap_report``). The report counts the work item's
run notes by state and lists every ledger item its wrap step reported, an
earlier run's included, so a run on another host after a takeover — which
finds the notes already marked — registers the same report. A follow-up or the summary that
the daemon cannot take is named in the report and the result; the
registration failing is exit 2.

The result: {schema "pf-wrap-result/1", verdict pass|fail|error, hits,
marked, followups: [{id, title, encode_check}], memory, report}.
Exit 0: pass. Exit 1: a hit (fix wrap.json, run again). Exit 2: the
record cannot be read, or the daemon would not take the registration.
"""

import os
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import argparse  # noqa: E402
import json  # noqa: E402
import shutil  # noqa: E402
import tempfile  # noqa: E402
from typing import Any, Callable, Dict, List, Optional, Tuple  # noqa: E402

from pfstep import proc  # noqa: E402

SCHEMA = "pf-wrap/1"
RESULT_SCHEMA = "pf-wrap-result/1"
DEFAULT_WRAP = "artifacts/wrap/wrap.json"
DEFAULT_OUT = "artifacts/wrap/result.json"
REPORT = "artifacts/wrap/report.json"
MARKS = ("handled", "pending", "follow-up", "dropped")
NOTE_STATE = {"handled": "handled", "pending": "pending", "follow-up": "follow_up", "dropped": "dropped"}
SUMMARY_MAX = 2048
TIMEOUT = 600.0

# Step runs ``pf --json step <args>`` and answers (exit code, stdout, stderr).
Step = Callable[[List[str]], Tuple[int, bytes, bytes]]


def pf_step(environ: Dict[str, str]) -> Step:
    """The step's own pf on its PATH (it reaches the daemon that started it)."""
    def run(args: List[str]) -> Tuple[int, bytes, bytes]:
        pf = shutil.which("pf", path=environ.get("PATH", ""))
        if pf is None:
            return 127, b"", b"the pf binary is not found on PATH"
        c = proc.run([pf, "--json", "step"] + args, env=dict(environ), timeout=TIMEOUT)
        return (c.exit_code if not c.error else 1), c.stdout, c.stderr
    return run


def refusal(stderr: bytes) -> str:
    """The daemon's typed refusal (its last stderr line), else the text."""
    text = stderr.decode("utf-8", "replace").strip()
    try:
        doc = json.loads(text.split("\n")[-1])
    except ValueError:
        return text
    if isinstance(doc, dict) and doc.get("code"):
        return "%s: %s" % (doc.get("code"), doc.get("detail", ""))
    return text


def one_line(v: Any) -> bool:
    return isinstance(v, str) and v.strip() != "" and "\n" not in v and "\r" not in v


def shape_hits(rec: Any) -> List[str]:
    """The record's shape defects ([] = none)."""
    if not isinstance(rec, dict):
        return ["the record is not a JSON object"]
    hits = []
    if rec.get("schema") != SCHEMA:
        hits.append("schema is not %s" % SCHEMA)
    if not isinstance(rec.get("conclusion"), str) or not rec["conclusion"].strip():
        hits.append("conclusion is required")
    ev = rec.get("evidence", [])
    if not isinstance(ev, list) or not all(isinstance(e, str) and e.strip() for e in ev):
        hits.append("evidence is a list of non-empty strings")
    marks = rec.get("marks", [])
    if not isinstance(marks, list):
        hits.append("marks is a list")
        marks = []
    for i, m in enumerate(marks):
        if not isinstance(m, dict) or not one_line(m.get("note")) or m.get("as") not in MARKS:
            hits.append("marks[%d] needs a note id and as one of %s" % (i, ", ".join(MARKS)))
    fus = rec.get("followups", [])
    if not isinstance(fus, list):
        hits.append("followups is a list")
        fus = []
    for i, f in enumerate(fus):
        if not isinstance(f, dict) or not one_line(f.get("title")):
            hits.append("followups[%d] needs a one-line title" % i)
    s = rec.get("summary")
    if not isinstance(s, dict) or not one_line(s.get("title")) or not isinstance(s.get("body"), str) or not s["body"].strip():
        hits.append("summary needs a one-line title and a body")
    elif len(s["body"].encode("utf-8")) > SUMMARY_MAX:
        hits.append("summary.body is %d bytes (at most %d)" % (len(s["body"].encode("utf-8")), SUMMARY_MAX))
    return hits


def note_hits(rec: Dict[str, Any], notes: List[Dict[str, Any]]) -> List[str]:
    """The marks against the work item's run notes ([] = none)."""
    ids = {n.get("id") for n in notes}
    open_ids = [n.get("id") for n in notes if n.get("state") == "open"]
    marks = rec.get("marks", [])
    hits = []
    by_note: Dict[Any, int] = {}
    for m in marks:
        by_note[m["note"]] = by_note.get(m["note"], 0) + 1
        if m["note"] not in ids:
            hits.append("marks name note %s, which the work item does not have" % m["note"])
    for nid in open_ids:
        if by_note.get(nid, 0) != 1:
            hits.append("open note %s needs exactly one mark (it has %d)" % (nid, by_note.get(nid, 0)))
    cited = {f.get("note") for f in rec.get("followups", []) if f.get("note")}
    for m in marks:
        if m["as"] == "follow-up" and m["note"] in open_ids and m["note"] not in cited:
            hits.append("note %s is marked follow-up but no follow-up cites it" % m["note"])
    return hits


def apply(cap: str, rec: Dict[str, Any], step: Step) -> Tuple[int, Dict[str, Any]]:
    """Check, then carry out the record; (exit code, result)."""
    res: Dict[str, Any] = {"schema": RESULT_SCHEMA, "verdict": "fail", "hits": shape_hits(rec), "marked": [],
                           "followups": [], "memory": "", "report": REPORT}
    if res["hits"]:
        return 1, res
    code, out, err = step(["note", "list"])
    if code != 0:
        res["verdict"], res["hits"] = "error", ["pf step note list: " + refusal(err)]
        return 2, res
    notes = json.loads(out or b"{}").get("notes") or []
    res["hits"] = note_hits(rec, notes)
    if res["hits"]:
        return 1, res
    still_open = {n.get("id") for n in notes if n.get("state") == "open"}
    problems: List[str] = []
    for m in rec.get("marks", []):
        if m["note"] not in still_open:
            continue
        code, _, err = step(["note", "mark", m["note"], "--as", m["as"], "--reason", m.get("reason", "")])
        if code != 0:
            res["verdict"], res["hits"] = "error", ["pf step note mark %s: %s" % (m["note"], refusal(err))]
            return 2, res
        res["marked"].append({"note": m["note"], "as": m["as"]})
    for f in rec.get("followups", []):
        args = ["followup", "--title", f["title"]]
        for k in ("area", "severity", "note", "recurs"):
            if f.get(k):
                args += ["--" + k, f[k]]
        if f.get("body"):
            args.append(f["body"])
        code, out, err = step(args)
        if code != 0:
            problems.append("follow-up %r not reported: %s" % (f["title"], refusal(err)))
            continue
        a = json.loads(out or b"{}")
        item = a.get("followup") or {}
        res["followups"].append({"id": item.get("id", ""), "title": f["title"], "encode_check": a.get("encode_check", "")})
    res["memory"] = remember(rec["summary"], step, problems)
    state = {n.get("id"): n.get("state") for n in notes}
    for m in res["marked"]:
        state[m["note"]] = NOTE_STATE[m["as"]]
    report = {
        "conclusion": rec["conclusion"],
        "evidence": rec.get("evidence", []),
        "notes": {k: sum(1 for v in state.values() if v == NOTE_STATE[k]) for k in MARKS},
        "followups": reported(res["followups"], step, problems),
        "encode_checks": [x["encode_check"] for x in res["followups"] if x["encode_check"]],
        "memory": res["memory"],
        "problems": problems,
    }
    path = os.path.join(cap, REPORT)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(report, fh, ensure_ascii=False, indent=2)
        fh.write("\n")
    code, _, err = step(["hub", "wrap-attrs", "wrap_report", "@" + REPORT])
    if code != 0:
        res["verdict"], res["hits"] = "error", ["pf step hub wrap-attrs wrap_report: " + refusal(err)]
        return 2, res
    res["verdict"], res["problems"] = "pass", problems
    return 0, res


def reported(now: List[Dict[str, str]], step: Step, problems: List[str]) -> List[str]:
    """The ledger items the work item's wrap step reported: this run's, then any
    an earlier run reported (a run on another host before a takeover)."""
    ids = [x["id"] for x in now if x["id"]]
    code, out, err = step(["followup", "list", "--mine", "--state", "all"])
    if code != 0:
        problems.append("the earlier follow-ups are not listed: " + refusal(err))
        return ids
    wi = os.environ.get("PF_WI_ID", "")
    for f in json.loads(out or b"{}").get("followups") or []:
        mine = any(s.get("step") == "wrap" and (not wi or s.get("work_item_id") == wi) for s in f.get("sources") or [])
        if mine and f.get("id") and f["id"] not in ids:
            ids.append(f["id"])
    return ids


def remember(summary: Dict[str, str], step: Step, problems: List[str]) -> str:
    """The wrap summary's memory id ("" when the daemon would not take it)."""
    fd, path = tempfile.mkstemp(prefix="pf-wrap-summary-", suffix=".md")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(summary["body"])
        code, out, err = step(["remember", "--type", "experience.wrap", "--title", summary["title"], "@" + path])
    finally:
        os.unlink(path)
    if code == 0:
        try:
            return str(json.loads(out or b"{}").get("id", ""))
        except ValueError:
            return ""
    why = refusal(err)
    stored = "already stored its summary "
    if stored in why:
        return why.split(stored, 1)[1].split(";", 1)[0].strip()
    problems.append("the wrap summary was not stored: " + why)
    return ""


def main(argv: Optional[List[str]] = None, step: Optional[Step] = None) -> int:
    p = argparse.ArgumentParser(prog="wrap.py")
    p.add_argument("--capsule", default=".")
    p.add_argument("--wrap", default=DEFAULT_WRAP)
    p.add_argument("--json", action="store_true")
    p.add_argument("--out", default=DEFAULT_OUT)
    a = p.parse_args(argv)
    cap = os.path.abspath(a.capsule)
    try:
        with open(os.path.join(cap, a.wrap), encoding="utf-8") as fh:
            rec = json.load(fh)
        code, res = apply(cap, rec, step or pf_step(dict(os.environ)))
    except (OSError, ValueError) as e:
        code, res = 2, {"schema": RESULT_SCHEMA, "verdict": "error", "hits": ["%s: %s" % (a.wrap, e)]}
    out = os.path.join(cap, a.out)
    os.makedirs(os.path.dirname(out), exist_ok=True)
    with open(out, "w", encoding="utf-8") as fh:
        json.dump(res, fh, ensure_ascii=False, indent=2)
        fh.write("\n")
    if a.json:
        print(json.dumps(res, ensure_ascii=False))
    else:
        print("wrap: %s%s" % (res["verdict"], "".join("\n  " + h for h in res.get("hits", []))))
    return code


if __name__ == "__main__":
    sys.exit(main())
