"""The environment a check result holds for, and the umask a repository
declares for its checks — both read through the one definition,
``scripts/env-fingerprint`` (bash), so a release tool that runs the script
from its checkout and these steps can never disagree on either.

A result is reused only under an equal basis: the fingerprint lines
(probed where the commands run — on the host, or inside the verification
container), the isolation (host or container) and, in a container, its
image."""

import os
import subprocess
import threading
from typing import TYPE_CHECKING, Any, Dict, List, Optional, Sequence, Tuple

if TYPE_CHECKING:  # pragma: no cover
    from . import container, runner

SCRIPT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "env-fingerprint")
CONF = os.path.join(".polyforge", "verify-scope.conf")
TIMEOUT = 60.0


class DeclarationError(Exception):
    """A repository's environment declaration the script refuses."""


_mu = threading.Lock()
_umasks: Dict[str, Tuple[str, str]] = {}


def repo_root(directory: str) -> str:
    """The repository directory lies in (the nearest ancestor carrying
    .git, itself included), or "" outside any."""
    d = os.path.abspath(directory)
    while True:
        if os.path.exists(os.path.join(d, ".git")):
            return d
        up = os.path.dirname(d)
        if up == d:
            return ""
        d = up


def _declares_umask(conf: str) -> bool:
    """Whether conf has an env_umask line at all: a repository declaring
    none never needs the script, so a partial copy of the step scripts
    gates it exactly as before (the script still judges every value)."""
    try:
        with open(conf, encoding="utf-8", errors="replace") as f:
            return any(ln.lstrip().startswith("env_umask=") for ln in f)
    except OSError:
        return False


def declared_umask(directory: str) -> str:
    """The umask directory's repository declares ("" = none), read once per
    repository; DeclarationError when the declaration is malformed."""
    root = repo_root(directory)
    if root == "" or not _declares_umask(os.path.join(root, CONF)):
        return ""
    with _mu:
        hit = _umasks.get(root)
    if hit is None:
        try:
            c = subprocess.run(["bash", SCRIPT, "--setting", "umask", root], capture_output=True, text=True,
                               timeout=TIMEOUT, stdin=subprocess.DEVNULL)
            hit = (c.stdout.strip(), "") if c.returncode == 0 else ("", c.stderr.strip() or "exit %d" % c.returncode)
        except (OSError, subprocess.SubprocessError) as err:
            hit = ("", "%s could not run: %s" % (SCRIPT, err))
        with _mu:
            _umasks[root] = hit
    if hit[1]:
        raise DeclarationError(hit[1])
    return hit[0]


def umask_wrap(mask: str, argv: Sequence[str]) -> List[str]:
    """argv run under mask (the umask applies to it and everything it starts)."""
    return ["sh", "-c", 'umask "$0" && exec "$@"', mask] + list(argv)


def script_argv(root: str) -> List[str]:
    """The script's own text run by bash with root: the same bytes on the
    host and inside a container that never mounted the scripts."""
    with open(SCRIPT, encoding="utf-8") as f:
        return ["bash", "-c", f.read(), "env-fingerprint", root]


def probe(r: "runner.Runner", root: str, log_path: str,
          box: "Optional[container.Box]" = None) -> Tuple[List[str], str]:
    """The fingerprint lines where root's commands run (box, else the host),
    under the umask the runner gives them, or why there are none."""
    from . import runner as _runner
    try:
        argv = script_argv(root)
    except OSError as err:
        return [], "%s is unreadable: %s" % (SCRIPT, err)
    er = r.exec_to(_runner.ExecSpec(argv=argv, dir=root, cwd=".", timeout=TIMEOUT, capture=True), log_path, box)
    if er.error or er.not_started or er.exit != 0:
        return [], "the environment probe failed (%s)" % (er.error or "exit %d" % er.exit)
    return [ln for ln in er.stdout.decode("utf-8", "replace").split("\n") if ln], ""


def image_of(box: "Optional[container.Box]") -> str:
    """The image a container runs (its local ID when the run names one,
    else its tag, which the Dockerfile's bytes key); "" on the host."""
    if box is None:
        return ""
    return box.report.digest or box.report.image


def basis(lines: Sequence[str], isolation: str, image: str) -> Dict[str, Any]:
    """The record a reuse compares: the fingerprint lines, the isolation
    (host | container) and the container's image ("" on the host)."""
    return {"env": list(lines), "isolation": isolation, "image": image}


def _pairs(lines: Any) -> Dict[str, str]:
    out: Dict[str, str] = {}
    for ln in lines if isinstance(lines, list) else []:
        if isinstance(ln, str):
            k, _, v = ln.partition("\t")
            out[k] = v
    return out


def differs(was: Any, now: Dict[str, Any]) -> str:
    """Why the recorded basis was is not now's ("" = equal)."""
    if not isinstance(was, dict):
        return "no environment recorded"
    for key in ("isolation", "image"):
        if was.get(key) != now.get(key):
            return "%s %s ≠ %s" % (key, was.get(key) or "-", now.get(key) or "-")
    a, b = _pairs(was.get("env")), _pairs(now.get("env"))
    if not a or not b:
        return "no environment recorded"
    for k in list(a) + [k for k in b if k not in a]:
        if a.get(k) != b.get(k):
            return "%s %s ≠ %s" % (k, a.get(k, "(none)"), b.get(k, "(none)"))
    return ""
