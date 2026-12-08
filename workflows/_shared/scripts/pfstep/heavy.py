"""Machine-wide slots for heavy test commands.

A heavy command (a whole unit suite, a browser suite, an image build) runs
only while it holds one of N slots shared by every process of the user on
the machine, and starts only once the 1-minute load is below a ceiling.
Slot 0 is kept for the ``integrate`` class, so a merge gate never queues
behind a crowd of lane checks; the ``lane`` class uses slots 1..N-1.

A slot is an exclusive ``flock`` on ``<dir>/slot-<i>``: the kernel drops
it when its last descriptor closes, so a holder killed with SIGKILL frees
its slot without any cleanup. Waiting is never a failure: a caller waits
until it gets a slot, or until its own deadline passes (then it holds
nothing and its command reports the deadline as it always would).

Defaults follow the machine: N = CPUs // 8 + 1 (never below 2) and the
load ceiling = CPUs * 1.25. ``PF_HEAVY_SLOTS``, ``PF_HEAVY_MAX_LOAD`` and
``PF_HEAVY_DIR`` override them (default dir ``/tmp/pf-heavy-<uid>``, not
``$TMPDIR``: steps get private temp dirs and the slots must be shared).

Command line (standard library only, so it runs outside a step too)::

    python3 -I pfstep/heavy.py [--class lane|integrate] [--slots N]
                               [--max-load L] [--dir D] -- <command...>
    python3 -I pfstep/heavy.py status [--slots N] [--dir D]

The first form execs the command with the slot's descriptor inherited, so
the slot is held for exactly the command's life and the exit status is the
command's; the second lists each slot, its class and its holder.
"""

import argparse
import contextlib
import fcntl
import os
import sys
import time
from typing import Callable, Iterator, List, Mapping, Optional, Tuple

CLASSES = ("lane", "integrate")
INTEGRATE_SLOT = 0


def default_slots(cpus: int) -> int:
    return max(2, cpus // 8 + 1)


def default_max_load(cpus: int) -> float:
    return cpus * 1.25


def _cpus() -> int:
    return os.cpu_count() or 1


def settings(environ: Mapping[str, str], cpus: int) -> Tuple[int, float]:
    """The slot count and the load ceiling: the environment's when valid,
    else the machine's defaults. A count below 2 is raised to 2 — the
    integration slot needs a lane slot beside it."""
    slots = default_slots(cpus)
    raw = environ.get("PF_HEAVY_SLOTS", "").strip()
    if raw.isdigit() and int(raw) > 0:
        slots = max(2, int(raw))
    max_load = default_max_load(cpus)
    try:
        v = float(environ.get("PF_HEAVY_MAX_LOAD", ""))
        if v > 0:
            max_load = v
    except ValueError:
        pass
    return slots, max_load


def default_dir(environ: Mapping[str, str]) -> str:
    return environ.get("PF_HEAVY_DIR", "") or "/tmp/pf-heavy-%d" % os.getuid()


def load1() -> float:
    return os.getloadavg()[0]


def class_of(index: int) -> str:
    return "integrate" if index == INTEGRATE_SLOT else "lane"


class Slot:
    """One held slot; released on close, on exit of the with block, or by
    the kernel when the process dies."""

    def __init__(self, fd: int, index: int, path: str) -> None:
        self.fd = fd
        self.index = index
        self.path = path

    def release(self) -> None:
        if self.fd >= 0:
            os.close(self.fd)
            self.fd = -1

    def __enter__(self) -> "Slot":
        return self

    def __exit__(self, *exc: object) -> None:
        self.release()


def _try(directory: str, index: int, cls: str) -> Optional[Slot]:
    path = os.path.join(directory, "slot-%d" % index)
    fd = os.open(path, os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        os.close(fd)
        return None
    os.ftruncate(fd, 0)
    os.write(fd, ("pid %d class %s since %s\n" % (os.getpid(), cls, time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))).encode())
    return Slot(fd, index, path)


def order(cls: str, slots: int) -> List[int]:
    """The slots a class may take, in the order it tries them."""
    if cls == "integrate":
        return list(range(slots))
    if cls == "lane":
        return list(range(1, slots))
    raise ValueError("unknown heavy class %r (want lane or integrate)" % cls)


def acquire(cls: str = "lane", directory: str = "", slots: int = 0, max_load: float = 0.0,
            deadline: Optional[float] = None, load: Callable[[], float] = load1, poll: float = 15.0,
            say: Optional[Callable[[str], None]] = None,
            environ: Optional[Mapping[str, str]] = None) -> Optional[Slot]:
    """A slot of the class, held once the load is under the ceiling; None
    only when deadline (epoch seconds) passed first. 0 / "" take environ's
    (default the process's) or the machine's values."""
    env = os.environ if environ is None else environ
    env_slots, env_load = settings(env, _cpus())
    slots = slots or env_slots
    max_load = max_load or env_load
    directory = directory or default_dir(env)
    tries = order(cls, slots)
    os.makedirs(directory, mode=0o700, exist_ok=True)
    told = False

    def expired() -> bool:
        return deadline is not None and time.time() >= deadline

    while True:
        for i in tries:
            s = _try(directory, i, cls)
            if s is None:
                continue
            while load() >= max_load:
                if expired():
                    s.release()
                    return None
                if not told and say is not None:
                    say("heavy: slot %d held, waiting for the load to drop below %g" % (i, max_load))
                    told = True
                time.sleep(poll)
            if told and say is not None:
                say("heavy: slot %d after waiting" % i)
            return s
        if expired():
            return None
        if not told and say is not None:
            say("heavy: all %d %s slots busy, waiting" % (len(tries), cls))
            told = True
        time.sleep(poll)


@contextlib.contextmanager
def hold(on: bool, cls: str, environ: Mapping[str, str], deadline: float,
         say: Optional[Callable[[str], None]] = None) -> Iterator[Optional[Slot]]:
    """A slot held for the with block when on, else nothing. A deadline
    that passes while waiting yields None: the caller's command then finds
    the deadline passed, as it would without a slot. A slot directory that
    cannot be used (a sandbox without /tmp) yields None too: the slots
    spare the machine, they never decide a verdict."""
    if not on:
        yield None
        return
    try:
        s = acquire(cls, deadline=deadline, say=say, environ=environ)
    except OSError as err:
        if say is not None:
            say("heavy: no slot could be taken (%s): running without one" % err)
        s = None
    try:
        yield s
    finally:
        if s is not None:
            s.release()


def status(directory: str, slots: int) -> List[str]:
    out = []
    for i in range(slots):
        path = os.path.join(directory, "slot-%d" % i)
        state = "free"
        holder = ""
        if os.path.exists(path):
            fd = os.open(path, os.O_RDONLY)
            try:
                try:
                    fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
                except OSError:
                    state = "busy"
                    holder = os.read(fd, 512).decode("utf-8", "replace").strip()
            finally:
                os.close(fd)
        out.append("slot %d (%s): %s%s" % (i, class_of(i), state, (" - " + holder) if holder else ""))
    return out


def main(argv: List[str]) -> int:
    def err(msg: str) -> None:
        sys.stderr.write(msg + "\n")

    if argv[:1] == ["status"]:
        p = argparse.ArgumentParser(prog="heavy.py status")
        p.add_argument("--slots", type=int, default=0)
        p.add_argument("--dir", default="")
        a = p.parse_args(argv[1:])
        n = a.slots or settings(os.environ, _cpus())[0]
        for line in status(a.dir or default_dir(os.environ), n):
            print(line)
        return 0
    p = argparse.ArgumentParser(prog="heavy.py", description="run one heavy command in a machine-wide slot")
    p.add_argument("--class", dest="cls", choices=CLASSES, default="lane")
    p.add_argument("--slots", type=int, default=0)
    p.add_argument("--max-load", type=float, default=0.0)
    p.add_argument("--dir", default="")
    p.add_argument("command", nargs=argparse.REMAINDER)
    a = p.parse_args(argv)
    cmd = a.command[1:] if a.command[:1] == ["--"] else a.command
    if not cmd:
        err("usage: heavy.py [--class lane|integrate] [--slots N] [--max-load L] [--dir D] -- <command...>")
        return 2
    s = acquire(a.cls, directory=a.dir, slots=a.slots, max_load=a.max_load, say=err)
    assert s is not None  # no deadline: acquire waits until it holds one
    os.set_inheritable(s.fd, True)
    try:
        os.execvp(cmd[0], cmd)
    except OSError as e:
        err("heavy.py: %s: %s" % (cmd[0], e.strerror))
        return 127


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
