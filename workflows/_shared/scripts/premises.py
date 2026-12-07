"""premises.py — the premises a rework round rests on, checked by the script.

When a work item comes back for its second rework (and every one after), the
step that redoes the work first writes down what the failed rounds both
relied on and checks each of it, before it changes anything. Each check is a
command this script runs and records — the agent states the premise, the
script records the argv, the exit code and the output tail — so the record
is evidence, not prose.

Usage (from the capsule root, inside a step round: PF_ROUND)::

    "$PF_PYTHON" "$PF_SHARED_DIR/scripts/premises.py" run --id <ID> --premise "<one line>" -- <command> [args...]
    "$PF_PYTHON" "$PF_SHARED_DIR/scripts/premises.py" drop --id <ID> --why "<one line>"
    "$PF_PYTHON" "$PF_SHARED_DIR/scripts/premises.py" record [--json] --out artifacts/rework/premises.json

``run`` runs the command (no shell, at most 10 minutes) and records it as
premise <ID> of the round (artifacts/rework/premises/r<round>/<ID>.json); a
second run of the same ID replaces the first. Exit 0: the premise holds (the
command exited 0); 1: it is broken; 2: not recorded.

``drop`` marks a recorded premise as no longer relied on, with why; exit 0,
or 2 when the round has no such premise.

``record`` writes the round's result file (schema pf-step-result/1): exit 0
(pass) when at least one premise holds and none still relied on is broken,
1 (fail) otherwise, 2 when it cannot judge. Its details::

    {"premises": [{id, premise, argv, exit_code, output_tail, state, why}]}

``state`` is ``held``, ``broken`` or ``dropped``.
"""

import os
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import argparse  # noqa: E402
import json  # noqa: E402
import re  # noqa: E402
import subprocess  # noqa: E402
from typing import Any, Dict, List, Optional  # noqa: E402

from pfstep import atomic, jsonout, result  # noqa: E402

NAME = "premises.py"
VERSION = "1"
ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$")
TIMEOUT_S = 600
TAIL_CHARS = 2000


class Usage(Exception):
    pass


def round_dir(capsule: str, rnd: str) -> str:
    return os.path.join(capsule, "artifacts", "rework", "premises", "r" + rnd)


def need_round() -> str:
    rnd = os.environ.get("PF_ROUND", "").strip()
    if not rnd.isdigit():
        raise Usage("PF_ROUND is not set: run inside a step round")
    return rnd


def need_id(value: str) -> str:
    if not ID_RE.match(value or ""):
        raise Usage("--id %r: want letters, digits, '_', '.', '-' (at most 40, a letter or digit first)" % value)
    return value


def one_line(flag: str, value: str) -> str:
    v = (value or "").strip()
    if v == "" or "\n" in v or "\r" in v:
        raise Usage("%s takes one non-empty line" % flag)
    return v


def write_json(path: str, doc: Dict[str, Any]) -> None:
    atomic.write(path, jsonout.dumps(doc).encode("utf-8"), 0o644)


def cmd_run(capsule: str, args: argparse.Namespace, command: List[str]) -> int:
    rnd = need_round()
    pid = need_id(args.id)
    premise = one_line("--premise", args.premise)
    if not command:
        raise Usage("run: the check command follows --")
    try:
        p = subprocess.run(command, cwd=capsule, capture_output=True, timeout=TIMEOUT_S)
        code = p.returncode
        out = (p.stdout + p.stderr).decode("utf-8", "replace")
    except subprocess.TimeoutExpired as e:
        code = 124
        out = ((e.stdout or b"") + (e.stderr or b"")).decode("utf-8", "replace") + "\n(killed at the %d s bound)" % TIMEOUT_S
    except OSError as e:
        code = 127
        out = str(e)
    rec = {"id": pid, "premise": premise, "argv": list(command), "exit_code": code,
           "output_tail": out[-TAIL_CHARS:], "at": result.stamp(), "dropped": ""}
    write_json(os.path.join(round_dir(capsule, rnd), pid + ".json"), rec)
    return 0 if code == 0 else 1


def read_records(capsule: str, rnd: str) -> List[Dict[str, Any]]:
    d = round_dir(capsule, rnd)
    if not os.path.isdir(d):
        return []
    out = []
    for name in sorted(os.listdir(d)):
        if not name.endswith(".json"):
            continue
        with open(os.path.join(d, name), encoding="utf-8") as f:
            out.append(json.load(f))
    return out


def cmd_drop(capsule: str, args: argparse.Namespace) -> int:
    rnd = need_round()
    pid = need_id(args.id)
    why = one_line("--why", args.why)
    path = os.path.join(round_dir(capsule, rnd), pid + ".json")
    if not os.path.isfile(path):
        raise Usage("drop: round %s records no premise %s" % (rnd, pid))
    with open(path, encoding="utf-8") as f:
        rec = json.load(f)
    rec["dropped"] = why
    write_json(path, rec)
    return 0


def state_of(rec: Dict[str, Any]) -> str:
    if rec.get("dropped"):
        return "dropped"
    return "held" if rec.get("exit_code") == 0 else "broken"


def cmd_record(capsule: str, args: argparse.Namespace, argv: List[str]) -> int:
    if not args.out:
        raise Usage("record: --out <path> is required")
    rnd = need_round()
    res = result.begin(NAME, argv, VERSION)
    premises = []
    for rec in read_records(capsule, rnd):
        premises.append({"id": rec.get("id", ""), "premise": rec.get("premise", ""), "argv": rec.get("argv", []),
                         "exit_code": rec.get("exit_code"), "output_tail": rec.get("output_tail", ""),
                         "state": state_of(rec), "why": rec.get("dropped", "")})
    held = [p for p in premises if p["state"] == "held"]
    broken = [p for p in premises if p["state"] == "broken"]
    res.details = {"premises": premises}
    if broken:
        res.summary = "broken premise(s): " + ", ".join(p["id"] for p in broken)
        code = 1
    elif not held:
        res.summary = "no premise of round %s holds: run each one this round rests on" % rnd
        code = 1
    else:
        res.summary = "%d premise(s) hold" % len(held)
        code = 0
    result.finish(res, code, os.path.join(capsule, args.out))
    if args.json:
        sys.stdout.write(jsonout.dumps(res.to_dict()))
    return code


def main(argv: List[str]) -> int:
    command: List[str] = []
    if "--" in argv:
        i = argv.index("--")
        argv, command = argv[:i], argv[i + 1:]
    ap = argparse.ArgumentParser(prog=NAME, add_help=True)
    sub = ap.add_subparsers(dest="verb")
    r = sub.add_parser("run")
    r.add_argument("--id", default="")
    r.add_argument("--premise", default="")
    d = sub.add_parser("drop")
    d.add_argument("--id", default="")
    d.add_argument("--why", default="")
    c = sub.add_parser("record")
    c.add_argument("--json", action="store_true")
    c.add_argument("--out", default="")
    try:
        args = ap.parse_args(argv)
    except SystemExit:
        return 2
    capsule = os.getcwd()
    try:
        if args.verb == "run":
            return cmd_run(capsule, args, command)
        if args.verb == "drop":
            return cmd_drop(capsule, args)
        if args.verb == "record":
            return cmd_record(capsule, args, argv)
        raise Usage("want run, drop or record")
    except Usage as e:
        sys.stderr.write("%s: %s\n" % (NAME, e))
        return 2
    except (OSError, ValueError) as e:
        sys.stderr.write("%s: not judged: %s\n" % (NAME, e))
        return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
