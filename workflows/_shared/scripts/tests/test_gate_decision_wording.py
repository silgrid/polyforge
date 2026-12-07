# carries: workflows/integrate/skills/full-gate.md, workflows/integrate/steps/full-gate.md, workflows/_shared/scripts/integrate.py
"""The integrate full-gate's decision file agrees with what its one
reader accepts: the skill writes it by hand only on the repair route
(result red), integrate.py handoff writes every other one, and a blocked
gate writes none (an agent once made up "not_judged", a value close
refuses)."""

import json
import os
import tempfile
import unittest

import integrate
from pfstep import integration as rules

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))))
SKILL = os.path.join(ROOT, "workflows", "integrate", "skills", "full-gate.md")
STEP = os.path.join(ROOT, "workflows", "integrate", "steps", "full-gate.md")


def flat(path: str) -> str:
    with open(path, encoding="utf-8") as f:
        return " ".join(f.read().split())


def close_accepts(result: str) -> bool:
    """Whether integrate.py close takes the decision file's result as decided."""
    with tempfile.TemporaryDirectory() as d:
        art = os.path.join(d, "art")
        os.makedirs(art)
        with open(os.path.join(art, "batch.json"), "w", encoding="utf-8") as f:
            json.dump({"schema": "pf-step-result/1", "command": "integrate.py", "details": {"refused": "x"}}, f)
        with open(os.path.join(art, "d.json"), "w", encoding="utf-8") as f:
            json.dump({"round": 1, "result": result}, f)
        code = integrate.main(["close", "--capsule", d, "--batch", os.path.join(art, "batch.json"), "--decision",
                               os.path.join(art, "d.json"), "--record-out", os.path.join(art, "r.json"),
                               "--out", os.path.join(art, "c.json")], {"PF_WI_ID": "wi_b"}, lambda a: b"{}")
        with open(os.path.join(art, "c.json"), encoding="utf-8") as f:
            summary = json.load(f).get("summary", "")
        return code == 0 or "names no result" not in summary


class GateDecisionWordingTest(unittest.TestCase):
    def test_every_result_the_lane_writes_is_one_close_accepts(self) -> None:
        self.assertIn('{"round": <$PF_ROUND>, "result": "red"}', flat(SKILL))
        for r in rules.RESULTS:
            self.assertTrue(close_accepts(r), r)
        self.assertFalse(close_accepts("not_judged"))

    def test_a_blocked_gate_writes_no_decision(self) -> None:
        text = flat(SKILL)
        self.assertIn("A `blocked` hand-off (exit 2 or 3) writes no decision", text)
        self.assertIn("You never write `gate-decision.json` by hand but on the repair route", text)
        self.assertIn("a `blocked` hand-off", flat(STEP).replace("**", "")) if "blocked" in flat(STEP) else None


if __name__ == "__main__":
    unittest.main()
