"""The human merge's landing rules (polyforge#36): when a pull request a
person merged on the forge counts as the change landed on the default
branch — only as a merge commit whose branch side is the verified head.
Only the human-merge mode applies them (the lane's own merge keeps the
default landing rules); nothing here touches the forge
beyond reading what the caller fetched."""

from dataclasses import dataclass
from typing import List, Tuple

from .ctx import GoError
from .git import Git
from ..gotext import short


@dataclass(frozen=True)
class Landed:
    """One commit a change landed as on the default branch, and whether
    it is a merge commit."""

    sha: str
    merge: bool


# Every landing on the default branch is a merge commit (its branch side the
# verified head): a reader of the default branch's history, a revert, a count of
# landings, all rely on it.
REFUSED = ("what the person merged is %s: only a merge commit lands a change — revert it on %s and merge the PR"
           " again with GitHub's Create a merge commit (Rebase and merge, Squash and merge are refused)")


def human_landing(g: Git, cwd: str, base: str, head: str, merge: str) -> Tuple[List[Landed], str]:
    """Why merge — the forge's mergeCommit of a PR a person merged — is
    not the change at the verified head landed on origin's base: "" and
    the commit set it landed as when it is (each with its merge flag, the
    oldest first). The default branch is fetched.

    Only a merge commit whose branch side is the verified head lands the
    change. A rebase landing (every commit of the branch replayed — a
    consecutive run of patch-id matches, ``git patch-id --stable``, on the
    default branch walking the merge commit's first parents) and a squash
    landing (the branch's whole diff since its fork point in one plain
    commit) are recognised and refused by name; anything else — a commit
    added to the branch before the person merged, a content changed on the
    way — is a mismatch. Either refusal is the caller's to put to the
    owner."""
    if merge == "":
        return [], "the forge names no merge commit for it"
    g.fetch(cwd, base)
    try:
        g.rev(cwd, merge)
        on_base = g.is_ancestor(cwd, merge, "refs/remotes/origin/" + base)
    except GoError:
        on_base = False
    if not on_base:
        return [], "its merge commit %s is not on %s" % (short(merge), base)
    # 1. a merge commit: its branch side is the verified head, exactly
    # the lane's own landing shape (a side that moved — a commit added to
    # the branch before the person merged — is a mismatch)
    try:
        side = g.rev(cwd, merge + "^2")
    except GoError:
        side = ""
    if side != "":
        if side == head:
            return [Landed(merge, True)], ""
        return [], ("its merge commit %s merged %s, which is not the verified head %s — the branch"
                    " moved before the person merged" % (short(merge), short(side), short(head)))
    # 2. the branch's own commits since its fork point with the landing
    fork = g.git(cwd, "merge-base", head, merge).strip()
    if fork == "":
        return [], ("the landing %s and the verified head %s share no fork point"
                    % (short(merge), short(head)))
    pids: List[Tuple[str, str]] = []
    for c in g.git(cwd, "rev-list", "--reverse", "--no-merges", fork + ".." + head).split():
        pid = g.patch_id(cwd, c)
        if pid != "":
            pids.append((c, pid))
    # 3. a rebase landing: a consecutive run of patch-id matches from the
    # merge commit down its first-parent chain, covering every one of the
    # branch's commits
    rest = list(pids)
    run: List[str] = []
    at = merge
    while rest and g.is_ancestor(cwd, fork, at):
        pid = g.patch_id(cwd, at)
        hit = -1
        for i, (_, p) in enumerate(rest):
            if p == pid:
                hit = i
                break
        if hit < 0:
            break
        run.append(at)
        del rest[hit]
        try:
            at = g.rev(cwd, at + "^")
        except GoError:
            break
    if not rest and run:
        return [], (REFUSED % ("a rebase landing (the branch's %d commit(s) replayed onto %s as plain commits, the last"
                               " %s)" % (len(run), base, short(merge)), base))
    # 4. a squash landing: the whole diff of the branch since its fork
    # point, on the landing's parent
    parent = g.rev(cwd, merge + "^")
    if pids and g.patch_id(cwd, fork, head) == g.patch_id(cwd, parent, merge):
        return [], REFUSED % ("a squash landing (one plain commit %s on %s)" % (short(merge), base), base)
    return [], ("what the person merged does not match the verified change at %s — the branch moved"
                " (a commit added before the merge) or the content changed on the way" % short(head))
