"""The signature line a step's commits end with: the station exports it as
``PF_COMMIT_TRAILER`` (``Co-Authored-By: <model> via <harness>
<noreply@polyforge.invalid>``), the step writes it as the last line of
every commit message, and the push and the done gates check it.

A commit is signed when one line of its message has that shape — any
model and harness, so the commits of an earlier round on another model
stay signed. Merge commits and the daemon's own commits (author
``polyforge-daemon``) are not the step's and are never judged. With the
variable unset (a script run outside a dispatch) nothing is judged.
"""

import re
from typing import Callable, List, Mapping, Optional, Sequence, Tuple

ENV = "PF_COMMIT_TRAILER"
SHAPE = re.compile(r"^Co-Authored-By: \S.* via \S+ <noreply@polyforge\.invalid>$")
DAEMON_AUTHOR = "polyforge-daemon"

# Read runs ``git <args>`` in the repo and answers (stdout, error or None).
Read = Callable[[Sequence[str]], Tuple[str, Optional[str]]]


def wanted(environ: Mapping[str, str]) -> str:
    """The line this dispatch signs with ("" = not a dispatch: judge nothing)."""
    return environ.get(ENV, "").strip()


def signed(message: str) -> bool:
    return any(SHAPE.match(line.strip()) for line in message.splitlines())


def unsigned(read: Read, rev_range: Sequence[str]) -> Tuple[List[str], str]:
    """The step's commits in rev_range (git log arguments) whose message has
    no signature line, oldest first; ("", why) when the log is unreadable."""
    out, err = read(["log", "--no-merges", "--reverse", "--format=%H%x00%an%x00%B%x1e"] + list(rev_range))
    if err is not None:
        return [], err
    shas: List[str] = []
    for rec in out.split("\x1e"):
        rec = rec.strip("\n")
        if not rec:
            continue
        parts = rec.split("\x00", 2)
        if len(parts) != 3:
            continue
        sha, author, body = parts
        if author == DAEMON_AUTHOR or signed(body):
            continue
        shas.append(sha)
    return shas, ""
