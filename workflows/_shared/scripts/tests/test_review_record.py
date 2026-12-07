# carries: workflows/_shared/scripts/review.py, workflows/_shared/scripts/pfstep/brief.py, workflows/_shared/scripts/tests/test_review_record.py
"""review.py — a review's evidence runs and its record.

Expected values come from the record's rules as the lane states them:
the four acceptance results, a pass or fail citing its own run, a fail
or undetermined criterion carried by a blocking ac_gap finding, a
blocking finding with one of the five classes, its expected outcome and a
reproduced run, and the verdict matching the findings (merge none;
fixup 1..5, none ruling, each with a fix scope; redo at least one). The
record result's details.status is the hand-off status the station
matches."""

import json
import os
import subprocess
import sys
import unittest
from typing import Any, Dict, List, Tuple

from .gitworld import GitCase, Repo, write

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)
REVIEW = os.path.join(SCRIPTS, "review.py")

CONTENT = "## 验收\n- AC1 the answer file exists\n- the doc names it\n\n## 已定\n- keep the old flag\n"


class ReviewCase(GitCase):
    maxDiff = None

    def capsule(self, name: str) -> str:
        cap = os.path.join(self.tmp, name)
        Repo(os.path.join(cap, "repos", "app"), {"app.go": "package app\n"})
        write(cap, {
            "capsule.json": json.dumps({"work_item_id": "wi_r", "bundle_name": "develop", "repos": {"app": "app"}}),
            "runtime-state/work-item.json": json.dumps({"goal": "g", "content": CONTENT}),
        })
        return cap

    def env(self) -> Dict[str, str]:
        return {k: v for k, v in os.environ.items() if not k.startswith(("GIT_", "PF_", "BASH_"))}

    def review(self, cap: str, *args: str) -> Tuple[int, Dict[str, Any]]:
        p = subprocess.run([sys.executable, "-B", REVIEW, *args], cwd=cap, env=self.env(), stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        return p.returncode, (json.loads(p.stdout.decode().strip().splitlines()[-1]) if p.stdout.strip() else {"stderr": p.stderr.decode()})

    def run_id(self, cap: str, rid: str, script: str) -> Tuple[int, Dict[str, Any]]:
        return self.review(cap, "run", "--id", rid, "--json", "--", "sh", "-c", script)

    def record(self, cap: str, rec: Dict[str, Any]) -> Tuple[int, Dict[str, Any]]:
        write(cap, {"artifacts/review.json": json.dumps(rec)})
        return self.review(cap, "record", "--json")

    def base(self, verdict: str, findings: List[Dict[str, Any]], acceptance: List[Dict[str, Any]]) -> Dict[str, Any]:
        return {"schema": "pf-review/1", "round": 1, "verdict": verdict, "findings": findings, "acceptance": acceptance}

    def hits(self, res: Dict[str, Any]) -> List[str]:
        return [h["item"] for h in res["details"].get("hits", [])]

    # --- run ------------------------------------------------------------

    def test_run_records_the_command_and_reruns_a_failure(self) -> None:
        cap = self.capsule("run")
        code, res = self.run_id(cap, "AC1", "echo fine")
        self.assertEqual(code, 0, res)
        self.assertEqual(len(res["details"]["runs"]), 1)
        self.assertIn("fine", res["details"]["runs"][0]["output_tail"])
        self.assertTrue(os.path.exists(os.path.join(cap, "artifacts/review/runs/AC1.json")))
        code, res = self.run_id(cap, "F1", "echo broken; exit 3")
        self.assertEqual(code, 1, res)
        self.assertEqual([r["exit_code"] for r in res["details"]["runs"]], [3, 3])
        self.assertTrue(res["details"]["reproduced"])
        # a failure that does not fail again is no evidence
        code, res = self.run_id(cap, "F2", "if [ -f once ]; then exit 0; fi; touch once; exit 1")
        self.assertEqual(code, 2, res)
        self.assertFalse(res["details"]["reproduced"])
        self.assertIn("did not reproduce", res["summary"])

    # --- record ---------------------------------------------------------

    def test_a_merge_record_holds_and_names_done(self) -> None:
        cap = self.capsule("merge")
        self.run_id(cap, "AC1", "true")
        code, res = self.record(cap, self.base("merge", [{"id": 1, "severity": "non-blocking", "detail": "a nit"}], [
            {"ac_id": "AC1", "result": "pass", "evidence": "artifacts/review/runs/AC1.json"},
            {"ac_id": "AC2", "result": "unreachable", "missing": "a macOS host"},
        ]))
        self.assertEqual(code, 0, res["summary"])
        self.assertEqual(res["details"]["status"], "done")
        self.assertEqual(res["heads"].keys(), {"app"})
        with open(os.path.join(cap, "artifacts/review.md"), encoding="utf-8") as fh:
            md = fh.read()
        self.assertIn("units.json sha256:", md)
        self.assertIn("#1 non-blocking", md)

    def test_every_criterion_needs_its_result_and_evidence(self) -> None:
        cap = self.capsule("acc")
        self.run_id(cap, "AC1", "exit 1")
        code, res = self.record(cap, self.base("merge", [], [
            {"ac_id": "AC1", "result": "pass", "evidence": "artifacts/review/runs/AC1.json"},
            {"ac_id": "AC3", "result": "maybe"},
        ]))
        self.assertEqual(code, 1)
        text = json.dumps(res["details"]["hits"])
        self.assertIn("criterion AC1 is recorded pass, but its run exited 1", text)
        self.assertIn("AC3", text)
        self.assertIn("criterion AC2 has no acceptance entry", text)

    def test_a_failed_criterion_needs_a_blocking_ac_gap_and_a_verdict_to_match(self) -> None:
        cap = self.capsule("gap")
        self.run_id(cap, "AC1", "exit 1")
        code, res = self.record(cap, self.base("merge", [], [
            {"ac_id": "AC1", "result": "fail", "evidence": "artifacts/review/runs/AC1.json"},
            {"ac_id": "AC2", "result": "undetermined"},
        ]))
        self.assertEqual(code, 1)
        self.assertEqual(self.hits(res).count("R4"), 2, res["details"]["hits"])

    def test_a_blocking_finding_needs_a_class_an_expectation_and_a_reproduced_run(self) -> None:
        cap = self.capsule("evidence")
        self.run_id(cap, "AC1", "true")
        self.run_id(cap, "F2", "if [ -f once ]; then exit 0; fi; touch once; exit 1")
        acc = [{"ac_id": "AC1", "result": "pass", "evidence": "artifacts/review/runs/AC1.json"},
               {"ac_id": "AC2", "result": "unreachable", "missing": "x"}]
        code, res = self.record(cap, self.base("redo", [
            {"id": 1, "severity": "blocking", "class": "style", "detail": "d"},
            {"id": 2, "severity": "blocking", "class": "bug", "expected": "exit 0", "evidence": "artifacts/review/runs/F2.json"},
        ], acc))
        self.assertEqual(code, 1)
        text = json.dumps(res["details"]["hits"])
        self.assertIn("class \\\"style\\\" is none of bug, ac_gap, regression, ruling, project_rule", text)
        self.assertIn("F1 states no expected outcome", text)
        self.assertIn("F1 cites no run", text)
        self.assertIn("F2: its run did not fail twice alike", text)

    def test_fixup_rules(self) -> None:
        cap = self.capsule("fixup")
        self.run_id(cap, "AC1", "true")
        for i in range(1, 7):
            self.run_id(cap, "F%d" % i, "exit 2")
        acc = [{"ac_id": "AC1", "result": "pass", "evidence": "artifacts/review/runs/AC1.json"},
               {"ac_id": "AC2", "result": "unreachable", "missing": "x"}]

        def f(i: int, cls: str = "bug", scope: Any = ("app.go",)) -> Dict[str, Any]:
            return {"id": i, "severity": "blocking", "class": cls, "expected": "exit 0",
                    "evidence": "artifacts/review/runs/F%d.json" % i, "fix_scope": list(scope)}

        code, res = self.record(cap, self.base("fixup", [f(1), f(2)], acc))
        self.assertEqual(code, 0, res["summary"])
        self.assertEqual(res["details"]["status"], "fixup")
        code, res = self.record(cap, self.base("fixup", [f(i) for i in range(1, 7)], acc))
        self.assertIn("over the 5 a targeted fix takes", json.dumps(res["details"]["hits"]))
        code, res = self.record(cap, self.base("fixup", [f(1, "ruling"), f(2, scope=())], acc))
        text = json.dumps(res["details"]["hits"])
        self.assertIn("fixup over the ruling finding F1", text)
        self.assertIn("F2 declares no fix scope", text)
        code, res = self.record(cap, self.base("redo", [], acc))
        self.assertIn("redo with no blocking finding", json.dumps(res["details"]["hits"]))
        code, res = self.record(cap, self.base("redo", [f(1, "ruling")], acc))
        self.assertEqual(code, 0, res["summary"])
        self.assertEqual(res["details"]["status"], "fail")


if __name__ == "__main__":
    unittest.main()
