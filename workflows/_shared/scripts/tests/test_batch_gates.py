# carries: workflows/integrate/skills/full-gate.md, workflows/integrate/skills/close.md, workflows/_shared/scripts/tests/test_batch_gates.py
"""The batch's record carries every gate command's result: the full-gate
skill's gate line run on a batch whose one repo fails one full command and
passes the others, then the close skill's line, and the record's
integration_batch.gates answers the gate run command by command — the
exit codes the gate wrote, each log named by the gate's machine label and
its path inside the capsule, which holds that very command's output. No
host path reaches the record."""

import json
import os
import shlex
import tempfile
import unittest
from typing import Any, Dict, List

import integrate

from .fakebox import FakeRuntime
from .gatefix import HAVE_BASH, HAVE_GIT, HAVE_PY, chdir, commit_all, gate_clone, git_t, read_json, run_main, write_files

HERE = os.path.dirname(os.path.abspath(__file__))
WORKFLOWS = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))
FULL_GATE_SKILL = os.path.join(WORKFLOWS, "integrate", "skills", "full-gate.md")
CLOSE_SKILL = os.path.join(WORKFLOWS, "integrate", "skills", "close.md")

ONE_RED_CONF = "stack=none\nfast_gate=echo one\nfull_command=echo full-ok\nfull_command=sh red.sh\nfull_command=echo after-red\n"
RED_SH = "#!/bin/sh\necho red-marker\nexit 1\n"


def skill_words(path: str, script: str) -> List[str]:
    """The skill's line running script, as the lane's shell splits it, the
    interpreter and the script dropped."""
    with open(path, encoding="utf-8") as f:
        for ln in f.read().splitlines():
            if "scripts/" + script not in ln or (script == "gate.py" and "--triage" in ln):
                continue
            words = shlex.split(ln.strip().strip("`"))
            if len(words) > 2 and words[1].endswith(script):
                return words[2:]
    raise AssertionError("%s carries no %s line" % (path, script))


@unittest.skipUnless(HAVE_GIT and HAVE_BASH and HAVE_PY, "git, bash and python3 needed")
class BatchGatesTest(unittest.TestCase):
    def setUp(self) -> None:
        self._td = tempfile.TemporaryDirectory()
        self.root = os.path.realpath(self._td.name)

    def tearDown(self) -> None:
        self._td.cleanup()

    def capsule(self) -> str:
        seed = gate_clone(self.root, ONE_RED_CONF, name="seed")
        write_files(seed, {"red.sh": RED_SH}, 0o755)
        commit_all(seed, "one red")
        head = git_t(seed, "rev-parse", "HEAD")
        origin = os.path.join(self.root, "app.git")
        git_t(self.root, "init", "-q", "--bare", "-b", "main", origin)
        git_t(seed, "remote", "add", "origin", origin)
        git_t(seed, "push", "-q", "origin", "main")
        capsule = os.path.join(self.root, "capsule")
        art = os.path.join(capsule, "artifacts", "integrate")
        os.makedirs(art)
        git_t(self.root, "clone", "-q", origin, os.path.join(capsule, "repos", "app"))
        docs: Dict[str, Any] = {
            "land.json": {"schema": "pf-step-result/1", "command": "land.py", "heads": {"app": head}, "details": {"gated": ["app"]}},
            "batch.json": {"schema": "pf-step-result/1", "command": "integrate.py", "heads": {"app": head},
                           "details": {"branch": "main", "from": {"app": "h0"}, "heads": {"app": head}, "landing_count": 1,
                                       "landings": [{"repo": "app", "sha": head, "tickets": ["p#1"], "how": "message",
                                                     "at": "2026-12-08T08:00:00Z"}]}},
            "gate-decision.json": {"round": 1, "result": "red"},
        }
        for name, doc in docs.items():
            with open(os.path.join(art, name), "w", encoding="utf-8") as f:
                json.dump(doc, f)
        return capsule

    def test_one_red_command_and_the_rest_green_are_recorded_as_the_gate_ran_them(self) -> None:
        capsule = self.capsule()
        art = os.path.join(capsule, "artifacts", "integrate")
        env = {"PF_WI_ID": "wi_bg", "PF_DAEMON_ID": "m-gate"}
        m = run_main(skill_words(FULL_GATE_SKILL, "gate.py"), capsule, env=env, runtime=FakeRuntime(os.path.join(self.root, "box-tmp")))
        self.assertEqual(m.exit, 1, m.stdout + m.stderr)
        ran = read_json(os.path.join(art, "gate.json"))["details"]["repos"]["app"]["result"]["commands"]
        self.assertEqual([(c["name"], c["exit"]) for c in ran], [("fast-1", 0), ("full-1", 0), ("full-2", 1), ("full-3", 0)])
        with chdir(capsule):
            code = integrate.main(skill_words(CLOSE_SKILL, "integrate.py"), {"PF_WI_ID": "wi_bg", "PF_DAEMON_ID": "m-close"}, lambda a: b"{}")
        self.assertEqual(code, 0, read_json(os.path.join(art, "close.json"))["summary"])
        rec = read_json(os.path.join(art, "integration-batch.json"))
        self.assertEqual(rec["result"], "red")
        app = rec["gates"]["app"]
        self.assertEqual((app["passed"], app["run"]), (False, "gate"))
        self.assertEqual([(c["name"], c["phase"], c["exit"]) for c in app["commands"]], [(c["name"], c["phase"], c["exit"]) for c in ran])
        for got, want in zip(app["commands"], ran):
            machine, _, rel = got["log"].partition(":")
            self.assertEqual(machine, "m-gate", "the gate's machine, not the closing one's")
            self.assertFalse(os.path.isabs(rel), got["log"])
            self.assertEqual(os.path.join(capsule, rel), want["log"], "the record names the log the gate wrote")
        with open(os.path.join(capsule, app["commands"][2]["log"].partition(":")[2]), encoding="utf-8") as f:
            self.assertIn("red-marker", f.read(), "the red command's log holds its output")
        self.assertNotIn(self.root, json.dumps(rec), "no host path in the record")


if __name__ == "__main__":
    unittest.main()
