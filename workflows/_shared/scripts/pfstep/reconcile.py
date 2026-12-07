"""The build close's own records the hand-off gate reads beside the units:
the judged acceptance list, ``artifacts/build/reconcile.json`` (the
acceptance table and the behavior-change table), the plan's
``## Pinned tests`` section and each unit's test-quality lines.

Every check answers hits ``{item, reason, repo?, unit?, path?}`` — the
shape facts.py's hand-off summary carries — and never raises on a
malformed input: a record that cannot be read is itself the hit.

reconcile.json::

    {"acceptance": [{"ac": "AC1", "check": "<command, test or manual step>",
                     "result": "pass" | "manual", "reason": "<why manual>",
                     "changes_behavior": true | false,
                     "can_fail": ["<unit id whose red replay proves it>"]}],
     "behavior_changes": [{"what": "", "why": "", "who": "", "goldens": ["<path>"]}]
                         | {"none": "<why nothing observable changed>"}}
"""

import json
import re
from typing import Any, Dict, List, Mapping, Optional, Sequence, Set, Tuple

from . import goglob

RECONCILE = "artifacts/build/reconcile.json"
PINNED_HEADING = "## Pinned tests"
QUALITY_LABELS = ("observes", "expected from", "catches", "stays green on")
RESULTS = ("pass", "manual")

# The acceptance list's grammar is the workflow loader's (its acceptance
# section parser): the two must number criteria alike.
_HEADING = re.compile(r"^##\s+(?:acceptance\b|验收)", re.IGNORECASE)
_ITEM = re.compile(r"^ ?(?:[-*+]|[0-9]+[.)])\s+(.*)$")
_CHECKBOX = re.compile(r"^\[[ xX]\]\s*")
_AC_TOKEN = re.compile(r"^[*_`]*(?:[Aa][Cc])([0-9]+)\b")
_BOLD_ID = re.compile(r"^\s*(?:[-*+]\s+)?\*\*([^*\n]+)\*\*")
_NONE = re.compile(r"^none\b", re.IGNORECASE)
_TICKED = re.compile(r"`([^`]+)`")


def hit(item: str, reason: str, repo: str = "", unit: str = "", path: str = "") -> Dict[str, Any]:
    h: Dict[str, Any] = {"item": item, "reason": reason}
    if repo:
        h["repo"] = repo
    if unit:
        h["unit"] = unit
    if path:
        h["path"] = path
    return h


def acceptance_ids(doc: str) -> Tuple[List[str], bool]:
    """The criterion ids under doc's first acceptance heading (found=False
    without one): each item's leading AC<n>, else AC<k> by position."""
    ids: List[str] = []
    found = inside = fenced = False
    k = 0
    for line in doc.split("\n"):
        t = line.strip()
        if t.startswith("```") or t.startswith("~~~"):
            fenced = not fenced
            continue
        if fenced:
            continue
        if not found and _HEADING.match(t):
            found = inside = True
            continue
        if inside and (t.startswith("# ") or t.startswith("## ")):
            inside = False
        if not inside:
            continue
        m = _ITEM.match(line.rstrip(" \t\r"))
        if m is None:
            continue
        k += 1
        text = _CHECKBOX.sub("", m.group(1).strip())
        tok = _AC_TOKEN.match(text)
        ids.append("AC" + (str(int(tok.group(1))) if tok else str(k)))
    return ids, found


def judged_ids(work_item: str, plan_md: str) -> Tuple[List[str], str]:
    """The judged list: the work item's acceptance, else the plan's
    owner-confirmed `## Acceptance`; and where it came from ("" = none)."""
    ids, _ = acceptance_ids(work_item)
    if ids:
        return ids, "the work item"
    ids, _ = acceptance_ids(plan_md)
    if ids:
        return ids, "the plan"
    return [], ""


def read_json(path: str) -> Tuple[Any, str]:
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f), ""
    except FileNotFoundError:
        return None, "absent"
    except (OSError, ValueError) as err:
        return None, str(err)


def _text(v: Any) -> str:
    return v.strip() if isinstance(v, str) else ""


def check_acceptance(doc: Any, ids: Sequence[str], source: str) -> List[Dict[str, Any]]:
    """D7: every criterion of the judged list has exactly one row naming
    its check and a passing (or manual, with a reason) result."""
    if not ids:
        return [hit("D7", "no judged acceptance list (the work item's `## 验收`/`## Acceptance`, else the plan's): "
                           "nothing to reconcile")]
    rows = doc.get("acceptance") if isinstance(doc, dict) else None
    if not isinstance(rows, list):
        return [hit("D7", "%s carries no `acceptance` table" % RECONCILE)]
    out: List[Dict[str, Any]] = []
    seen: Dict[str, int] = {}
    for r in rows:
        ac = _text(r.get("ac")) if isinstance(r, dict) else ""
        if not ac:
            out.append(hit("D7", "an `acceptance` row names no criterion (`ac`)"))
            continue
        seen[ac] = seen.get(ac, 0) + 1
        if ac not in ids:
            out.append(hit("D7", "%s is no criterion of the judged list (%s: %s)" % (ac, source, ", ".join(ids))))
            continue
        if not _text(r.get("check")):
            out.append(hit("D7", "%s names no check (the command, test or manual step that judged it)" % ac))
        res = _text(r.get("result"))
        if res not in RESULTS:
            out.append(hit("D7", "%s result %r: every criterion hands off pass, or manual with its reason" % (ac, res or None)))
        elif res == "manual" and not _text(r.get("reason")):
            out.append(hit("D7", "%s is manual but states no reason" % ac))
    for ac in ids:
        if seen.get(ac, 0) == 0:
            out.append(hit("D7", "%s has no row in %s's acceptance table" % (ac, RECONCILE)))
        elif seen[ac] > 1:
            out.append(hit("D7", "%s has %d rows (exactly one each)" % (ac, seen[ac])))
    return out


def check_can_fail(doc: Any, red_units: Set[str]) -> List[Dict[str, Any]]:
    """D8: a row whose criterion changes behavior names the units whose
    red replay shows the check fails without the change (a manual row
    excepted)."""
    rows = doc.get("acceptance") if isinstance(doc, dict) else None
    if not isinstance(rows, list):
        return []
    out: List[Dict[str, Any]] = []
    for r in rows:
        if not isinstance(r, dict) or not _text(r.get("ac")):
            continue
        ac = _text(r.get("ac"))
        cb = r.get("changes_behavior")
        if not isinstance(cb, bool):
            out.append(hit("D8", "%s does not state changes_behavior (true or false)" % ac))
            continue
        if not cb or _text(r.get("result")) == "manual":
            continue
        units = r.get("can_fail")
        names = [u.strip() for u in units if isinstance(u, str) and u.strip()] if isinstance(units, list) else []
        if not names:
            out.append(hit("D8", "%s changes behavior but names no unit whose red replay shows it can fail" % ac))
            continue
        for u in names:
            if u not in red_units:
                out.append(hit("D8", "%s cites %s, which is no unit the replay saw red" % (ac, u), unit=u))
    return out


def check_behavior(doc: Any, goldens: Sequence[str]) -> List[Dict[str, Any]]:
    """D9: the behavior-change table, or its stated none — every changed
    golden file named by a row."""
    if not isinstance(doc, dict) or "behavior_changes" not in doc:
        return [hit("D9", "%s carries no `behavior_changes` table (a list, or {\"none\": \"<why>\"})" % RECONCILE)]
    bc = doc["behavior_changes"]
    named: Set[str] = set()
    out: List[Dict[str, Any]] = []
    if isinstance(bc, dict):
        if not _text(bc.get("none")):
            out.append(hit("D9", "`behavior_changes` is neither a list nor {\"none\": \"<why>\"}"))
    elif isinstance(bc, list) and bc:
        for i, r in enumerate(bc, 1):
            if not isinstance(r, dict) or not all(_text(r.get(k)) for k in ("what", "why", "who")):
                out.append(hit("D9", "behavior change %d does not state what, why and who sees it" % i))
                continue
            gs = r.get("goldens")
            if isinstance(gs, list):
                named.update(g.strip() for g in gs if isinstance(g, str))
    else:
        out.append(hit("D9", "`behavior_changes` is empty: list the changes, or state {\"none\": \"<why>\"}"))
    for g in goldens:
        short = g.split("/", 1)[1] if "/" in g else g
        if g not in named and short not in named:
            out.append(hit("D9", "a golden file changed but no behavior change names it", path=g))
    return out


def section(md: str, heading: str) -> Optional[List[str]]:
    lines = md.split("\n")
    for i, line in enumerate(lines):
        if line.startswith(heading):
            out: List[str] = []
            for nxt in lines[i + 1:]:
                if nxt.startswith("## ") or nxt.startswith("# "):
                    break
                out.append(nxt)
            return out
    return None


def pinned_tests(plan_md: str) -> Tuple[Optional[List[str]], str]:
    """The plan's pinned tests (each list item's first backquoted path, a
    `<path>: <name>` kept whole), or None; the stated none's reason."""
    lines = section(plan_md, PINNED_HEADING)
    if lines is None:
        return None, ""
    items: List[str] = []
    for line in lines:
        t = line.strip()
        if not t:
            continue
        body = t.lstrip("-*+ ").strip()
        if _NONE.match(body):
            return [], body[4:].strip(" —-–:,") or "none"
        if t[:1] not in "-*+" and not t[:1].isdigit():
            continue
        m = _TICKED.search(body)
        items.append(m.group(1).strip() if m else body.split()[0])
    return items, ""


def check_pinned(plan_md: str, analysis: Any) -> List[Dict[str, Any]]:
    """D10: the plan names the existing tests that pin the change (or
    states none), and each one is a test verification will run — an entry
    of the change analysis's `tests` or a suite of its `selected` record."""
    items, none_reason = pinned_tests(plan_md)
    if items is None:
        return [hit("D10", "the plan has no `%s` section (the existing tests that pin the change, or `none — <why>`)"
                    % PINNED_HEADING)]
    if not items:
        return [] if none_reason else [hit("D10", "`%s` lists nothing and states no none" % PINNED_HEADING)]
    runs: Set[str] = set()
    if isinstance(analysis, dict):
        for t in analysis.get("tests") or []:
            if isinstance(t, dict):
                f, n, repo = _text(t.get("file")), _text(t.get("name")), _text(t.get("repo"))
                for key in (f, repo + "/" + f, f + ": " + n, repo + "/" + f + ": " + n):
                    runs.add(key)
        sel = analysis.get("selected")
        if isinstance(sel, dict):
            for repo, rec in sel.items():
                if isinstance(rec, dict):
                    for s in rec.get("suites") or []:
                        if isinstance(s, str):
                            runs.update((s, str(repo) + "/" + s))
    out: List[Dict[str, Any]] = []
    for it in items:
        path = it.split(":", 1)[0].strip()
        if it in runs or path in runs:
            continue
        out.append(hit("D10", "a pinned test the change analysis does not list, so verification would not run it",
                       path=it))
    return out


def unit_blocks(plan_md: str) -> Dict[str, List[str]]:
    """Each unit of the plan's `## Units` (a line opening with its bold
    id) and the lines up to the next unit."""
    lines = section(plan_md, "## Units") or []
    out: Dict[str, List[str]] = {}
    cur = ""
    for line in lines:
        m = _BOLD_ID.match(line)
        if m:
            cur = m.group(1).strip()
            out.setdefault(cur, [])
            continue
        if cur:
            out[cur].append(line)
    return out


def check_quality(plan_md: str, unit_ids: Sequence[str]) -> List[Dict[str, Any]]:
    """D11: every unit carries its four test-quality lines, each filled."""
    blocks = unit_blocks(plan_md)
    out: List[Dict[str, Any]] = []
    for uid in unit_ids:
        lines = blocks.get(uid)
        if lines is None:
            out.append(hit("D11", "the plan's `## Units` has no entry for the unit", unit=uid))
            continue
        got: Dict[str, str] = {}
        for line in lines:
            k, sep, v = line.strip().lstrip("-*+ ").partition(":")
            if sep:
                got[k.strip("*_ ").lower()] = v.strip()
        missing = [lab for lab in QUALITY_LABELS if not got.get(lab)]
        if missing:
            out.append(hit("D11", "the test-quality record lacks %s" % ", ".join(
                "`%s:`" % lab.capitalize() for lab in missing), unit=uid))
    return out


def coverage_kinds(plan_md: str) -> Dict[str, str]:
    """The plan's `## Coverage` table: criterion id -> its kind (`test`,
    `existing` or `doc`, lower-cased), header and separator rows skipped."""
    out: Dict[str, str] = {}
    for line in section(plan_md, "## Coverage") or []:
        t = line.strip()
        if not t.startswith("|"):
            continue
        cells = [c.strip().strip("`*_ ") for c in t.strip("|").split("|")]
        if len(cells) < 2 or not cells[0] or set(cells[0]) <= set("-: "):
            continue
        tok = _AC_TOKEN.match(cells[0])
        if tok is None:
            continue
        out["AC" + str(int(tok.group(1)))] = cells[1].lower()
    return out


def golden_changes(changed: Mapping[str, Sequence[str]], globs: Mapping[str, Sequence[str]]) -> List[str]:
    """The changed paths a repo's `golden_path=` globs match (repo/path
    when the capsule has more than one repo)."""
    out: List[str] = []
    many = len(changed) > 1
    for repo in sorted(changed):
        gl = globs.get(repo) or []
        for p in changed[repo]:
            if any(goglob.case_match(g, p) for g in gl):
                out.append(repo + "/" + p if many else p)
    return out
