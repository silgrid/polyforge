"""The integration lane's reading of the records it shares with others.

A work item the develop lane merged into its target branch wraps with
attrs ``integration`` (``state: landed``, ``repos``, ``merge_commits``,
``waived``); the integration lane only reads it — its ``merge_commits``
tell which work item a landing commit belongs to (pfstep.landings). A
batch is a work item of the lane: it is created with attrs ``integrate``
(``{branch, trigger}``) and wraps with ``integration_batch``, its record.
"""

import re
from typing import Any, Dict, List, Mapping, Optional, Sequence

KEY = "integration"
BATCH_KEY = "integration_batch"
START_KEY = "integrate"

LANDED = "landed"
# PUBLISHED is the record of a develop work item whose lane does not merge
# its PRs (the merge step skipped; published.py).
PUBLISHED = "published"

# The hub's statuses the lane reads; one place, so the vocabulary changes
# here alone. TODO(STATE-MODEL): the new words are done / failed / canceled.
STATUS_DONE = "wrapped"
FINISHED = ("wrapped", "failed", "canceled")

# A green tag's name: green/<yyyymmdd>-<n>.
GREEN_NAME = re.compile(r"green/([0-9]{8})-([0-9]+)", re.ASCII)

# A batch's results: green (every gated repo passed, tagged), red (a
# repo failed; the record's new_red says whether anything but known reds
# did), empty (nothing gated, or refused).
GREEN = "green"
RED = "red"
EMPTY = "empty"
RESULTS = (GREEN, RED, EMPTY)


def newest_green_of(names: Sequence[str]) -> str:
    """The newest well-formed green tag of names: its date, then its number."""
    best, bd, bn = "", "", -1
    for t in names:
        m = GREEN_NAME.fullmatch(t)
        if m is None:
            continue
        k = int(m.group(2))
        if m.group(1) > bd or (m.group(1) == bd and k > bn):
            best, bd, bn = t, m.group(1), k
    return best


def merge_commits_of(integration: Optional[Mapping[str, Any]]) -> Dict[str, List[str]]:
    """A hand-off's merge_commits (repo -> the shas of the commits the
    change landed as, oldest first); a record of any other shape names
    none. Each entry is ``{"sha": ..., "merge": ...}``; a bare string is
    an older record's entry, a merge commit. Delete the string leg when no
    hub record of that older shape remains."""
    v = (integration or {}).get("merge_commits")
    if not isinstance(v, dict):
        return {}
    out: Dict[str, List[str]] = {}
    for repo, cs in v.items():
        if not isinstance(repo, str) or not repo or not isinstance(cs, list):
            return {}
        for c in cs:
            if isinstance(c, str):
                if c:
                    out.setdefault(repo, []).append(c)
                continue
            if not isinstance(c, dict):
                return {}
            sha, merge = c.get("sha"), c.get("merge")
            if not (isinstance(sha, str) and sha and isinstance(merge, bool)):
                return {}
            out.setdefault(repo, []).append(sha)
    return out


def record_of(item: Mapping[str, Any], key: str = KEY) -> Optional[Dict[str, Any]]:
    """A work item's attrs record under key (None when it carries none)."""
    attrs = item.get("attrs")
    rec = attrs.get(key) if isinstance(attrs, dict) else None
    return dict(rec) if isinstance(rec, dict) else None


def strings_of(v: Any) -> List[str]:
    """v as a list of non-empty strings."""
    if not isinstance(v, list):
        return []
    return [x for x in v if isinstance(x, str) and x]
