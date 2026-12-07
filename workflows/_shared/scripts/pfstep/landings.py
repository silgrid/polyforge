"""Landings: what landed on a target branch, and whose work it is.

A landing is one commit on the target branch's first-parent chain — a
merge commit or a commit made on the branch directly; the merge's own
side commits are not landings. Each is attributed in this order:

1. a landing record names it (``records``: commit -> work item slugs, the
   lane's own record of what it merged) -> those work items;
2. its message names work items: ``<project>#<seq>`` anywhere in it (a
   forge's merge commit carries the pull request's title in its body), or
   a subject match of a ``ref=`` pattern the repository declares in
   ``.polyforge/landings.conf`` -> those work items;
3. nothing -> its author, marked unticketed.

The conf, read from the target branch's own tree::

    ref=<regexp>     matched against the subject line only; every match's
                     first group is a work item number of the project

``#`` lines and blank lines are ignored; an unknown key or a pattern
without exactly one group fails the read (a pattern that silently
matched nothing would turn every landing unticketed). A forge's own
numbers ("Merge pull request #12") are never a work item by the default
rule: only the project-qualified form is.

The count a batch trigger compares is one per distinct set of work items
(a ticket that landed in several repositories counts once) plus one per
unticketed landing.
"""

import re
from dataclasses import dataclass, field
from typing import Dict, Iterable, List, Mapping, Optional, Pattern, Sequence

from . import git as pgit

CONF_REL = ".polyforge/landings.conf"

HOW_RECORD = "record"
HOW_MESSAGE = "message"
HOW_NONE = "none"

_SEP_FIELD = "\x1f"
_SEP_RECORD = "\x1e"


class ConfError(Exception):
    """A landings.conf that cannot be used: "<path>:<line>: <why>"."""


@dataclass(frozen=True)
class Landing:
    repo: str
    sha: str
    subject: str
    author_name: str
    author_email: str
    tickets: List[str] = field(default_factory=list)
    how: str = HOW_NONE

    @property
    def unticketed(self) -> bool:
        return not self.tickets

    def as_record(self) -> Dict[str, object]:
        """The JSON a batch record keeps for the landing."""
        out: Dict[str, object] = {"repo": self.repo, "sha": self.sha, "subject": self.subject, "how": self.how}
        if self.tickets:
            out["tickets"] = list(self.tickets)
        else:
            out["unticketed"] = True
            out["author"] = {"name": self.author_name, "email": self.author_email}
        return out


def parse_conf(text: str, where: str = CONF_REL) -> List[Pattern[str]]:
    """The ref= patterns of a landings.conf's text."""
    out: List[Pattern[str]] = []
    for n, raw in enumerate(text.splitlines(), 1):
        line = raw.strip()
        if line == "" or line.startswith("#"):
            continue
        key, sep, value = line.partition("=")
        if sep == "" or key.strip() != "ref":
            raise ConfError("%s:%d: unknown line %r (only ref=<regexp>)" % (where, n, line))
        try:
            pat = re.compile(value.strip())
        except re.error as err:
            raise ConfError("%s:%d: bad pattern: %s" % (where, n, err)) from None
        if pat.groups != 1:
            raise ConfError("%s:%d: the pattern needs exactly one group (the work item number), it has %d" % (where, n, pat.groups))
        out.append(pat)
    return out


def read_conf(repo_dir: str, target: str) -> List[Pattern[str]]:
    """The patterns the target branch's tree declares (none without the file)."""
    c = pgit.run(repo_dir, "cat-file", "-e", target + ":" + CONF_REL)
    if c.exit_code != 0:
        return []
    return parse_conf(pgit.git(repo_dir, "show", target + ":" + CONF_REL), CONF_REL)


def tickets_in(message: str, project: str, refs: Sequence[Pattern[str]] = ()) -> List[str]:
    """The work item slugs a commit message names, in first-seen order."""
    seen: List[str] = []

    def add(seq: str) -> None:
        slug = "%s#%d" % (project, int(seq))
        if slug not in seen:
            seen.append(slug)

    qualified = re.compile(r"(?<![\w.-])" + re.escape(project) + r"#([0-9]+)\b")
    for m in qualified.finditer(message):
        add(m.group(1))
    subject = message.split("\n", 1)[0]
    for pat in refs:
        for m in pat.finditer(subject):
            if m.group(1):
                add(m.group(1))
    return seen


def landings(
    repo_dir: str,
    target: str,
    project: str,
    since: Optional[str] = None,
    repo: str = "",
    records: Optional[Mapping[str, Sequence[str]]] = None,
    refs: Optional[Sequence[Pattern[str]]] = None,
) -> List[Landing]:
    """The landings on target after since (all of its history when None),
    oldest first. refs defaults to the target tree's conf."""
    if refs is None:
        refs = read_conf(repo_dir, target)
    span = target if not since else since + ".." + target
    out = pgit.git(repo_dir, "log", "--first-parent", "--reverse", "--format=%H%x1f%an%x1f%ae%x1f%B%x1e", span, timeout=60.0)
    result: List[Landing] = []
    for rec in out.split(_SEP_RECORD):
        rec = rec.lstrip("\n")
        if not rec:
            continue
        sha, name, email, body = rec.split(_SEP_FIELD, 3)
        body = body.rstrip("\n")
        subject = body.split("\n", 1)[0]
        named = list((records or {}).get(sha, ()))
        if named:
            result.append(Landing(repo, sha, subject, name, email, named, HOW_RECORD))
            continue
        tickets = tickets_in(body, project, refs)
        result.append(Landing(repo, sha, subject, name, email, tickets, HOW_MESSAGE if tickets else HOW_NONE))
    return result


def count(found: Iterable[Landing]) -> int:
    """One per distinct set of work items, one per unticketed landing."""
    groups = set()
    unticketed = 0
    for landing in found:
        if landing.unticketed:
            unticketed += 1
        else:
            groups.add(frozenset(landing.tickets))
    return len(groups) + unticketed
