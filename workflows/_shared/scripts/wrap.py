"""wrap.py — the wrap step's mechanical half: it carries out what the step
wrote in ``artifacts/wrap/wrap.json`` (schema pf-wrap/1) through the
daemon, and registers the run's conclusion for the work item's close.

Usage (from the capsule root, or with --capsule)::

    wrap.py [--capsule DIR] [--wrap artifacts/wrap/wrap.json]
        [--json] [--out artifacts/wrap/result.json]
    wrap.py --digest [--capsule DIR] [--out artifacts/wrap/digest.json]

--digest writes nothing through the daemon: it reads what the step judges
from — the hand-off document, the run notes, the ledger, the review, the
delivery note, an earlier wrap — and writes the parts the wrap needs as one
small record (schema pf-wrap-digest/1), printed on stdout as well: per
stamped section its header facts and its conclusion, problems and open
items; the event sections; the acceptance list; the open run notes in full
and the others counted; this work item's ledger reports and the project's
open items (id, title, area); the review's non-blocking findings; the
delivery note's head; an earlier wrap.json and result.json. Each text is
cut to a limit and marked ``truncated`` where it was, so the step reads the
source only there. A daemon read that fails is named in ``unavailable``.
Exit 0: written. Exit 2: the hand-off document is unreadable.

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
DIGEST_SCHEMA = "pf-wrap-digest/1"
DEFAULT_DIGEST = "artifacts/wrap/digest.json"
HANDOFF = "artifacts/handoff.md"
# the digest's size the limits are lowered toward (bytes of its JSON); every limit halves until it fits or bottoms out
DIGEST_BUDGET = 24 * 1024
LEDGER_MAX = 60

# a stamped section's header rows and the body headings the digest keeps, in both hand-off languages
HEADER_ROWS = {"Step": "step", "步骤": "step", "Round": "round", "轮次": "round", "Dispatch": "dispatch",
               "派发": "dispatch", "Status": "status", "状态": "status", "Duration": "duration", "耗时": "duration",
               "Model": "model", "模型": "model", "Reason": "reason", "原因": "reason"}
BODY_PARTS = {"Conclusion": "conclusion", "结论": "conclusion",
              "Problems and risks found": "problems", "发现的问题和风险": "problems",
              "For downstream, and what is open": "open", "给下游与未决": "open"}
ACCEPTANCE_TITLES = ("Acceptance (verbatim from the work item)", "验收清单（工单原文）")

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


def clip(text: str, limit: int) -> Dict[str, Any]:
    """text cut to limit characters, marked when it was."""
    text = text.strip()
    if len(text) <= limit:
        return {"text": text}
    return {"text": text[:limit], "truncated": True}


def handoff_parts(doc: str) -> Tuple[str, List[Dict[str, Any]]]:
    """The acceptance list and every section after the opening, in order:
    a stamped one as its header rows and body parts, an event as its text."""
    chunks = doc.split("\n---\n\n## ")
    acceptance = ""
    for title in ACCEPTANCE_TITLES:
        mark = "## " + title + "\n"
        if mark in chunks[0]:
            acceptance = chunks[0].split(mark, 1)[1].split("\n## ", 1)[0]
    out: List[Dict[str, Any]] = []
    for chunk in chunks[1:]:
        title, _, rest = chunk.partition("\n")
        rows: Dict[str, str] = {}
        parts: Dict[str, str] = {}
        current = ""
        for line in rest.split("\n"):
            if line.startswith("### "):
                current = BODY_PARTS.get(line[4:].strip(), "")
                if current:
                    parts[current] = ""
                continue
            if current:
                parts[current] += line + "\n"
            elif not parts and line.startswith("| ") and line.endswith(" |"):
                cells = line[2:-2].split(" | ", 1)
                if len(cells) == 2 and cells[0] in HEADER_ROWS and HEADER_ROWS[cells[0]] not in rows:
                    rows[HEADER_ROWS[cells[0]]] = cells[1].replace("\\|", "|")
        if "step" in rows and "status" in rows:
            out.append({"title": title.strip(), "header": rows, "body": parts})
        else:
            out.append({"title": title.strip(), "event": rest})
    return acceptance, out


def daemon_json(step: Step, args: List[str], key: str, unavailable: List[str]) -> List[Dict[str, Any]]:
    code, out, err = step(args)
    if code != 0:
        unavailable.append("pf step %s: %s" % (" ".join(args), refusal(err)))
        return []
    try:
        items = json.loads(out or b"{}").get(key) or []
    except (ValueError, AttributeError):
        unavailable.append("pf step %s: the answer is not JSON" % " ".join(args))
        return []
    return [x for x in items if isinstance(x, dict)]


def read_optional(path: str) -> Optional[str]:
    try:
        with open(path, encoding="utf-8") as fh:
            return fh.read()
    except OSError:
        return None


def digest(cap: str, step: Step) -> Dict[str, Any]:
    """The wrap's reading in one record (see the module text); raises
    OSError when the hand-off document cannot be read."""
    with open(os.path.join(cap, HANDOFF), encoding="utf-8") as fh:
        acceptance, sections = handoff_parts(fh.read())
    unavailable: List[str] = []
    notes = daemon_json(step, ["note", "list"], "notes", unavailable)
    mine = daemon_json(step, ["followup", "list", "--mine", "--state", "all"], "followups", unavailable)
    ledger = daemon_json(step, ["followup", "list"], "followups", unavailable)
    review = None
    raw = read_optional(os.path.join(cap, "artifacts", "review.json"))
    if raw is not None:
        try:
            review = json.loads(raw)
        except ValueError:
            unavailable.append("artifacts/review.json: not JSON")
    delivery = read_optional(os.path.join(cap, "artifacts", "delivery.md"))
    earlier = {}
    for name in ("wrap.json", "result.json"):
        text = read_optional(os.path.join(cap, "artifacts", "wrap", name))
        if text is not None:
            earlier[name] = text
    mine_ids = {f.get("id") for f in mine}

    # a step's later dispatch supersedes its earlier ones: those keep a quarter of the room
    latest = {sec["header"]["step"]: i for i, sec in enumerate(sections) if "header" in sec}

    def build(limit: int) -> Dict[str, Any]:
        secs: List[Dict[str, Any]] = []
        for i, sec in enumerate(sections):
            if "event" in sec:
                secs.append({"title": sec["title"], "event": clip(sec["event"], limit)})
                continue
            room = limit if latest.get(sec["header"]["step"]) == i else max(150, limit // 4)
            # the title already names the step, round, dispatch and status
            h = {k: v for k, v in sec["header"].items() if k in ("duration", "model", "reason")}
            if "model" in h:
                h["model"] = h["model"].rsplit("/", 1)[-1]
            if "reason" in h:
                h["reason"] = clip(h["reason"], room)["text"]
            secs.append({"title": sec["title"], "header": h, "superseded": room != limit,
                         "body": {k: clip(v, room) for k, v in sec["body"].items()}})
        state: Dict[str, int] = {}
        for n in notes:
            state[str(n.get("state", ""))] = state.get(str(n.get("state", "")), 0) + 1
        findings = []
        if isinstance(review, dict):
            for f in review.get("findings") or []:
                if isinstance(f, dict) and f.get("severity") == "non-blocking":
                    findings.append({"id": f.get("id"), "class": f.get("class", ""), "where": f.get("where", ""),
                                     "detail": clip(str(f.get("detail", "")), limit)})
        others = [{"id": f.get("id", ""), "title": f.get("title", ""), "area": f.get("area", "")}
                  for f in ledger if f.get("id") not in mine_ids]
        ledger_max = max(LEDGER_MAX // 4, LEDGER_MAX * limit // 1600)
        return {
            "schema": DIGEST_SCHEMA,
            "acceptance": clip(acceptance, limit * 2),
            "sections": secs,
            "notes": {"open": [{"id": n.get("id", ""), "kind": n.get("kind", ""), "title": n.get("title", ""),
                                "body": clip(str(n.get("body", "")), limit)} for n in notes if n.get("state") == "open"],
                      "by_state": state},
            "followups": {"mine": [{"id": f.get("id", ""), "title": f.get("title", ""), "area": f.get("area", ""),
                                    "state": f.get("state", "")} for f in mine],
                          "project_open": others[:ledger_max], "project_open_truncated": len(others) > ledger_max},
            "review_non_blocking": findings,
            "delivery": None if delivery is None else clip(delivery, limit * 2),
            "earlier_wrap": {k: clip(v, limit * 3) for k, v in earlier.items()},
            "unavailable": unavailable,
        }

    limit = 1600
    rec = build(limit)
    while limit > 400 and len(json.dumps(rec, ensure_ascii=False).encode("utf-8")) > DIGEST_BUDGET:
        limit //= 2
        rec = build(limit)
    return rec


def main(argv: Optional[List[str]] = None, step: Optional[Step] = None) -> int:
    p = argparse.ArgumentParser(prog="wrap.py")
    p.add_argument("--capsule", default=".")
    p.add_argument("--wrap", default=DEFAULT_WRAP)
    p.add_argument("--json", action="store_true")
    p.add_argument("--digest", action="store_true")
    p.add_argument("--out", default="")
    a = p.parse_args(argv)
    cap = os.path.abspath(a.capsule)
    if a.digest:
        try:
            rec = digest(cap, step or pf_step(dict(os.environ)))
        except OSError as e:
            print("wrap: digest: %s: %s" % (HANDOFF, e), file=sys.stderr)
            return 2
        out = os.path.join(cap, a.out or DEFAULT_DIGEST)
        os.makedirs(os.path.dirname(out), exist_ok=True)
        with open(out, "w", encoding="utf-8") as fh:
            json.dump(rec, fh, ensure_ascii=False, indent=1)
            fh.write("\n")
        print(json.dumps(rec, ensure_ascii=False))
        return 0
    a.out = a.out or DEFAULT_OUT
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
