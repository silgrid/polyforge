"""The short brief a work item carries into its run: its goal, its
acceptance criteria (each with its id), its decided rulings and its
approved plan, read from the verbatim content of
``runtime-state/work-item.json``. One implementation: ``facts.py brief``
writes it for the steps to read, ``review.py record`` judges the review's
acceptance list against the same criteria.

A criterion is one item of the acceptance section (``## Acceptance`` or
``## 验收``); its id is the item's leading ``AC<n>`` token, else ``AC<n>``
by 1-based position. The decided rulings are every item of every section
opening ``## 已定``. The approved plan is the analysis section
(``## 分析`` / ``## Analysis``) once it carries no unconfirmed marker,
and the ``## 方案`` / ``## Plan`` section."""

import re
from typing import Any, Dict, List, Optional, Tuple

# The headings a section opens with (a level-two heading starting with
# the text: `## 已定（补充）` is a decided section too).
ACCEPTANCE_HEADINGS = ("## acceptance", "## 验收")
DECIDED_HEADINGS = ("## 已定",)
ANALYSIS_HEADINGS = ("## analysis", "## 分析")
PLAN_HEADINGS = ("## 方案", "## plan")

_UNCONFIRMED = re.compile(r"^<!--\s*pf:auto-analysis\s+\S+\s+unconfirmed\s*-->")
_ITEM = re.compile(r"^(?:[-*+]|\d{1,9}[.)])\s+(.+)$")
_AC_ID = re.compile(r"^\**\s*(AC\d+)\b[\s:：.)\]*-]*", re.IGNORECASE)


def _is_heading(line: str, heads: Tuple[str, ...]) -> bool:
    low = line.strip().lower()
    return any(low.startswith(h) for h in heads)


def sections(content: str, heads: Tuple[str, ...]) -> List[List[str]]:
    """The lines of every section opening one of heads, each up to the
    next level-one or level-two heading."""
    out: List[List[str]] = []
    cur: Optional[List[str]] = None
    for line in content.split("\n"):
        t = line.strip()
        if t.startswith("# ") or t.startswith("## "):
            cur = None
            if _is_heading(t, heads):
                cur = []
                out.append(cur)
            continue
        if cur is not None:
            cur.append(line.rstrip())
    return out


def items(lines: List[str]) -> List[str]:
    """A section's list items, each with its continuation lines folded in;
    a paragraph that is no list counts as one item."""
    out: List[List[str]] = []
    cur = -1
    for line in lines:
        t = line.strip()
        if not t:
            cur = -1
            continue
        m = _ITEM.match(line)
        if m is not None:
            out.append([m.group(1)])
            cur = len(out) - 1
        elif cur >= 0:
            out[cur].append(t)
        else:
            out.append([t])
            cur = len(out) - 1
    return [" ".join(" ".join(x).split()) for x in out if " ".join(x).strip()]


def criteria(content: str) -> List[Dict[str, str]]:
    """The acceptance criteria, each {id, text}."""
    out: List[Dict[str, str]] = []
    for sec in sections(content, ACCEPTANCE_HEADINGS):
        for text in items(sec):
            m = _AC_ID.match(text)
            cid = m.group(1).upper() if m else "AC%d" % (len(out) + 1)
            out.append({"id": cid, "text": text})
    return out


def decided(content: str) -> List[Dict[str, Any]]:
    """The decided rulings, each {n, text}, numbered across the sections."""
    out: List[Dict[str, Any]] = []
    for sec in sections(content, DECIDED_HEADINGS):
        for text in items(sec):
            out.append({"n": len(out) + 1, "text": text})
    return out


def approved_plan(content: str) -> Dict[str, Any]:
    """The approved plan: {text, source, unconfirmed} — source names the
    sections taken; an analysis still carrying the unconfirmed marker is
    left out and reported."""
    parts: List[str] = []
    source: List[str] = []
    unconfirmed = False
    analysis = sections(content, ANALYSIS_HEADINGS)
    if analysis:
        body = analysis[0]
        if any(_UNCONFIRMED.match(x.strip()) for x in body):
            unconfirmed = True
        elif "\n".join(body).strip():
            parts.append("\n".join(body).strip())
            source.append("analysis")
    for sec in sections(content, PLAN_HEADINGS):
        if "\n".join(sec).strip():
            parts.append("\n".join(sec).strip())
            source.append("plan")
    return {"text": "\n\n".join(parts), "source": source, "unconfirmed": unconfirmed}


def render(goal: str, content: str) -> str:
    """The brief as artifacts/brief.md carries it."""
    crit = criteria(content)
    dec = decided(content)
    plan = approved_plan(content)
    lines = ["# Brief", "", "## Goal", "", goal.strip() or "(none)", "", "## Acceptance", ""]
    lines += [("- " + c["text"]) if _AC_ID.match(c["text"]) else ("- %s %s" % (c["id"], c["text"])) for c in crit] or ["(none)"]
    lines += ["", "## Decided", ""]
    lines += ["%d. %s" % (d["n"], d["text"]) for d in dec] or ["(none)"]
    lines += ["", "## Approved plan", ""]
    if plan["text"]:
        lines.append(plan["text"])
    elif plan["unconfirmed"]:
        lines.append("(none: the analysis is still unconfirmed)")
    else:
        lines.append("(none)")
    return "\n".join(lines) + "\n"
