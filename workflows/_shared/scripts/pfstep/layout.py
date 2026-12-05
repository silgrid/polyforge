"""What the step scripts share of a capsule's layout: the local log
directories they write (kept out of the capsule chain by a .gitignore,
one numbered run directory per invocation), a log's tail, and the task
repos under ``repos/``."""

import os
from typing import List, Tuple

from . import gotext

# A log directory's .gitignore: logs are local, never capsule chain content.
LOGS_GITIGNORE = "# pf step command logs are local, never capsule chain content\n*\n"


def ensure_log_dir(d: str) -> None:
    """d created, with the .gitignore that keeps it out of the capsule chain
    (one that says anything else, or is no text, rewritten)."""
    os.makedirs(d, exist_ok=True)
    gi = os.path.join(d, ".gitignore")
    try:
        with open(gi, encoding="utf-8") as f:
            if f.read() == LOGS_GITIGNORE:
                return
    except (OSError, ValueError):
        pass
    with open(gi, "w", encoding="utf-8") as f:
        f.write(LOGS_GITIGNORE)


def next_run_dir(root: str) -> str:
    """<root>/<n> allocated, n one past the highest existing run (a name of
    ASCII digits only), root kept out of the chain."""
    ensure_log_dir(root)
    n = 0
    for name in os.listdir(root):
        if name.isdigit() and name.isascii():
            n = max(n, int(name))
    while True:
        n += 1
        d = os.path.join(root, str(n))
        try:
            os.mkdir(d)
            return d
        except FileExistsError:
            continue


def tail_lines(path: str, n: int) -> str:
    """The last n lines of the file at path ("" when it cannot be read)."""
    try:
        with open(path, "rb") as f:
            raw = f.read()
    except OSError:
        return ""
    lines = raw.decode("utf-8", "replace").rstrip("\n").split("\n")
    return "\n".join(lines[-n:])


def task_repos(capsule_dir: str) -> Tuple[str, List[str]]:
    """The capsule root and its task repos (the directories under repos/
    holding .git, symlinks not followed), by name; ValueError naming why
    they are unreadable."""
    root = os.path.abspath(capsule_dir)
    d = os.path.join(root, "repos")
    try:
        entries = list(os.scandir(d))
    except OSError as err:
        raise ValueError("--capsule %s: the task repos: %s" % (root, gotext.os_error("open", err))) from None
    return root, sorted(e.name for e in entries if e.is_dir(follow_symlinks=False) and os.path.exists(os.path.join(d, e.name, ".git")))
