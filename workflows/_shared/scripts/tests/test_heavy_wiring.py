# carries: workflows/_shared/scripts/verify-scope, workflows/_shared/scripts/pfstep/engine.py, workflows/_shared/scripts/verify.py, workflows/_shared/scripts/gate.py
"""The conf's ``heavy=<check>`` declaration: the engine marks the named
command ``heavy: true`` in its report, verification runs such a command in
a lane slot and the merge gate in an integration slot (pfstep.heavy); an
undeclared command and a repository that declares none keep their report
and their run as before."""

import json
import os
import subprocess
import tempfile
import time
import unittest
from typing import Any, Dict, List, cast

from pfstep import duration, heavy
from pfstep.engine import decode_report

from .fakebox import FakeRuntime
from .gatefix import HAVE_BASH, HAVE_GIT, HAVE_PY, gate_clone, run_gate
from .gitworld import GitCase, Repo
from .verifyfix import Fixture, cmd_of, fake_engine, report, run_verify

SCRIPTS = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ENGINE = os.path.join(SCRIPTS, "verify-scope")
CONF = "stack=none\nfast_gate=echo fast-one\nfull_command=echo full-one\ncheck=named|full|echo named\n"


def engine_json(d: str) -> "subprocess.CompletedProcess[str]":
    return subprocess.run(["python3", ENGINE, "--json", "--full", "--base", "HEAD"], cwd=d,
                          capture_output=True, text=True, stdin=subprocess.DEVNULL)


class HeavyDeclarationTest(GitCase):
    def repo(self, name: str, extra: str) -> str:
        d = self.new_dir(name)
        Repo(d, {".polyforge/verify-scope.conf": CONF + extra, "README": "x\n"})
        return d

    def test_declared_commands_are_marked_heavy(self) -> None:
        c = engine_json(self.repo("declared", "heavy=full-1\nheavy=named\n"))
        self.assertEqual(c.returncode, 0, c.stderr)
        cmds = cast(List[Dict[str, Any]], json.loads(c.stdout)["commands"])
        self.assertEqual([x.get("heavy") for x in cmds], [None, True, True])
        self.assertNotIn("heavy", cmds[0], "an undeclared command carries no key")

    def test_a_name_no_command_carries_is_diagnosed_and_dropped(self) -> None:
        c = engine_json(self.repo("unknown", "heavy=nope\n"))
        self.assertEqual(c.returncode, 0, c.stderr)
        self.assertIn("heavy for 'nope'", c.stderr)
        for x in json.loads(c.stdout)["commands"]:
            self.assertNotIn("heavy", x)

    def test_a_repository_that_declares_none_keeps_its_report(self) -> None:
        c = engine_json(self.repo("plain", ""))
        self.assertEqual(c.returncode, 0, c.stderr)
        self.assertNotIn("heavy", c.stdout)
        self.assertNotIn("unknown key", c.stderr)

    def test_the_report_decodes_the_mark(self) -> None:
        rep = report("full", cmd_of("a", "full", "true", heavy=True), cmd_of("b", "full", "true"))
        cmds = decode_report(json.dumps(rep).encode()).commands
        self.assertEqual([c.heavy for c in cmds], [True, False])


class SlotEnv(unittest.TestCase):
    def setUp(self) -> None:
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        self.root = os.path.realpath(td.name)
        self.slots = os.path.join(self.root, "slots")
        self.env = {"PF_HEAVY_DIR": self.slots, "PF_HEAVY_SLOTS": "2", "PF_HEAVY_MAX_LOAD": "100000"}

    def hold(self, index: int) -> heavy.Slot:
        os.makedirs(self.slots, exist_ok=True)
        s = heavy._try(self.slots, index, "test")
        assert s is not None
        self.addCleanup(s.release)
        return s


@unittest.skipUnless(HAVE_GIT and HAVE_BASH, "git and bash are needed")
class VerifyHoldsALaneSlotTest(SlotEnv):
    def run_one(self, heavy_mark: bool, *flags: str) -> Dict[str, Any]:
        fx = Fixture(self.root, {"app": {"a.txt": "base\n"}})
        fx.commit_in_repo("app", {"c.txt": "mine\n"}, "feature")
        extra = {"heavy": True} if heavy_mark else {}
        eng = fake_engine(self.root, {"app": report("full", cmd_of("unit", "full", "true", **extra))})
        return run_verify(fx.capsule, eng, *flags, env=self.env).check("app:unit")

    def test_a_heavy_command_waits_while_the_lane_slots_are_taken(self) -> None:
        self.hold(1)
        c = self.run_one(True, "--deadline", "25s")
        self.assertNotEqual(c["status"], "pass", c)
        self.assertIn("not started", json.dumps(c), c)

    def test_the_integration_slot_is_not_the_lanes_and_a_free_lane_slot_runs_it(self) -> None:
        self.hold(0)
        self.assertEqual(self.run_one(True)["status"], "pass")

    def test_an_undeclared_command_takes_no_slot(self) -> None:
        self.hold(1)
        self.assertEqual(self.run_one(False)["status"], "pass")


@unittest.skipUnless(HAVE_GIT and HAVE_BASH and HAVE_PY, "git, bash and python3 needed")
class GateHoldsAnIntegrationSlotTest(SlotEnv):
    def gate(self) -> Any:
        d = gate_clone(self.root, "stack=none\nfull_command=echo full-one\nheavy=full-1\n")
        fb = FakeRuntime(os.path.join(self.root, "box-tmp"))
        return run_gate(d, fb, os.path.join(self.root, "logs"), env=self.env, deadline=20 * duration.SECOND)

    def test_lanes_on_every_lane_slot_leave_the_gate_its_own(self) -> None:
        self.hold(1)
        r = self.gate()
        self.assertTrue(r.res.passed, r.progress)

    def test_the_gate_waits_while_every_slot_is_taken(self) -> None:
        self.hold(0)
        self.hold(1)
        start = time.time()
        r = self.gate()
        self.assertFalse(r.res.passed, r.progress)
        self.assertIn("full-1", r.res.incomplete, r.progress)
        self.assertGreater(time.time() - start, 5, "it waited for a slot until the deadline")


if __name__ == "__main__":
    unittest.main()
