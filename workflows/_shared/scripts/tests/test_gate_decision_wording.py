# carries: workflows/integrate/skills/full-gate.md, workflows/integrate/steps/full-gate.md, workflows/integrate/README.md, workflows/_shared/scripts/integrate.py
"""The integrate full-gate's decision file as the skill defines it agrees
with what its one reader accepts. G9 (polyforge#286 dev.30): the skill
said to write the decision "before every hand-off" yet defined only
green, red and empty; on an exit-2 hand-off to blocked the agent made up
`"result": "not_judged"`, a value integrate.py's close refuses. The skill
now writes the decision only before a done or fail hand-off: a blocked
gate decided nothing and leaves the file as it stands (an earlier round's
owner reverts in it stay for the revert step's check), and every value
the skill names is one the reader accepts."""

import json
import os
import re
import tempfile
import unittest

import integrate

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))))
SKILL = os.path.join(ROOT, "workflows", "integrate", "skills", "full-gate.md")
STEP = os.path.join(ROOT, "workflows", "integrate", "steps", "full-gate.md")
README = os.path.join(ROOT, "workflows", "integrate", "README.md")


def flat(path: str) -> str:
    with open(path, encoding="utf-8") as f:
        return " ".join(f.read().split())


def accepted(result: str) -> bool:
    """Whether integrate.py's reader of the decision file takes result as decided."""
    with tempfile.TemporaryDirectory() as d:
        p = os.path.join(d, "gate-decision.json")
        with open(p, "w", encoding="utf-8") as f:
            json.dump({"round": 1, "result": result, "reverts": [], "reruns": 0}, f)
        try:
            integrate.decided_result(p)
        except integrate.InputError:
            return False
        return True


class GateDecisionWordingTest(unittest.TestCase):
    def test_every_result_the_skill_names_is_one_the_reader_accepts(self) -> None:
        m = re.search(r'"result": "([a-z_|]+)"', flat(SKILL))
        self.assertIsNotNone(m, "the skill shows the decision file's shape")
        named = m.group(1).split("|")
        self.assertEqual(sorted(named), ["empty", "green", "red"])
        for r in named:
            self.assertTrue(accepted(r), r)
        # the made-up value of G9 is refused: a blocked gate must not write it
        self.assertFalse(accepted("not_judged"))

    def test_a_blocked_gate_writes_no_decision(self) -> None:
        text = flat(SKILL)
        self.assertNotIn("Write the decision file before every hand-off", text)
        self.assertIn("before every `done` or `fail` hand-off", text)
        self.assertIn("A `blocked` hand-off (exit 2 or 3) writes no decision", text)
        for path in (STEP, README):
            with self.subTest(path):
                t = flat(path)
                self.assertNotRegex(t, r"gate-decision\.json`?[^.]{0,80}before every hand-off|Before every hand-off you write")
                self.assertIn("`done` or `fail` hand-off", t)


if __name__ == "__main__":
    unittest.main()
