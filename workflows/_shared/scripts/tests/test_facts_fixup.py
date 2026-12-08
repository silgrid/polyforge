# carries: workflows/_shared/scripts/facts.py, workflows/_shared/scripts/pfstep/brief.py, workflows/_shared/scripts/tests/test_facts_fixup.py
"""facts.py `brief` and `fixup`.

brief: the work item's goal, criteria (an item's leading AC<n>, else its
position), decided rulings and approved plan (an unconfirmed analysis
left out) written to artifacts/brief.md.

fixup: the targeted fix after a review's fixup verdict — each blocking
finding has a fix unit (X1), each unit is test first and red at its test
commit (X2), each unit's test is listed in the change analysis and every
listed run passes at HEAD (X3), and nothing outside the findings' fix
scope (or the fix units' tests) changed since the heads the review judged
(X4), and every commit of the fix ends with the signature line the
dispatch states (X5). A review whose verdict is not fixup is not judged
(exit 2)."""

import json
import os
import subprocess
import sys
import unittest
from typing import Any, Dict, List, Optional, Tuple

from .gitworld import GitCase, Repo, write

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)
FACTS = os.path.join(SCRIPTS, "facts.py")

TEST = 'test -f fixed.txt && { echo ok; exit 0; }\nexit 1\n'


class FixupCase(GitCase):
    maxDiff = None

    def capsule(self, name: str, content: str = "") -> Tuple[str, Repo]:
        cap = os.path.join(self.tmp, name)
        repo = Repo(os.path.join(cap, "repos", "app"), {"app.go": "package app\n"})
        repo.git("update-ref", "refs/remotes/origin/main", repo.head())
        write(cap, {
            "capsule.json": json.dumps({"work_item_id": "wi_f", "bundle_name": "develop", "repos": {"app": "app"}}),
            "runtime-state/work-item.json": json.dumps({"goal": "the goal", "content": content}),
        })
        return cap, repo

    def facts(self, cap: str, kind: str, *extra: str, trailer: str = "") -> Tuple[int, Dict[str, Any]]:
        env = {k: v for k, v in os.environ.items() if not k.startswith(("GIT_", "PF_", "BASH_"))}
        if trailer:
            env["PF_COMMIT_TRAILER"] = trailer
        out = os.path.join(cap, "artifacts", "out-%s.json" % kind)
        p = subprocess.run([sys.executable, "-B", FACTS, kind, "--capsule", cap, "--json", "--out", out, *extra],
                           cwd=cap, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        if not os.path.exists(out):
            self.fail("facts.py %s wrote no result (exit %d): %s" % (kind, p.returncode, p.stderr.decode()))
        with open(out, encoding="utf-8") as f:
            return p.returncode, json.load(f)

    def judged(self, cap: str, repo: Repo, findings: List[Dict[str, Any]], verdict: str = "fixup") -> None:
        write(cap, {
            "artifacts/review.json": json.dumps({"schema": "pf-review/1", "verdict": verdict, "findings": findings, "acceptance": []}),
            "artifacts/review/record.json": json.dumps({"schema": "pf-step-result/1", "heads": {"app": repo.head()}}),
        })

    def fix(self, cap: str, repo: Repo, fid: str = "F1", impl: Optional[Dict[str, str]] = None, listed: bool = True) -> None:
        t = repo.commit("%s: test" % fid, {"test/fix_test.sh": TEST})
        i = repo.commit("%s: fix" % fid, impl or {"fixed.txt": "yes\n"})
        tests = [{"id": "a1", "repo": "app", "file": "test/fix_test.sh", "argv": ["sh", "test/fix_test.sh"], "marker": "^ok$",
                  "why": "pins the fix", "evidence": "the finding"}] if listed else []
        write(cap, {
            "artifacts/fixup/units.json": json.dumps([{"id": fid, "test_commit": t, "impl_commit": i,
                                                       "run": {"repo": "app", "cwd": ".", "argv": ["sh", "test/fix_test.sh"]}, "marker": "^ok$"}]),
            "artifacts/build/change-analysis.json": json.dumps({"supplement_limit": 10, "changed": [], "uncovered": {}, "tests": tests, "selected": {}}),
        })

    def items(self, res: Dict[str, Any]) -> List[str]:
        return [h["item"] for h in res["details"]["hits"]]

    def test_brief(self) -> None:
        cap, _ = self.capsule("brief", "## 验收\n- AC3 one\n- two\n\n## 已定\n- keep it\n\n## 分析\n<!-- pf:auto-analysis t unconfirmed -->\ndraft\n")
        code, res = self.facts(cap, "brief")
        self.assertEqual(code, 0, res["summary"])
        self.assertEqual([c["id"] for c in res["details"]["criteria"]], ["AC3", "AC2"])
        self.assertTrue(res["details"]["plan"]["unconfirmed"])
        with open(os.path.join(cap, "artifacts/brief.md"), encoding="utf-8") as f:
            text = f.read()
        self.assertIn("the goal", text)
        self.assertIn("1. keep it", text)
        self.assertIn("(none: the analysis is still unconfirmed)", text)
        self.assertNotIn("draft", text)

    def test_a_sound_fix_passes(self) -> None:
        cap, repo = self.capsule("ok")
        self.judged(cap, repo, [{"id": 1, "severity": "blocking", "fix_scope": ["fixed.txt"]}])
        self.fix(cap, repo)
        code, res = self.facts(cap, "fixup")
        self.assertEqual(code, 0, res["summary"])
        self.assertEqual(res["details"]["hits"], [])

    def test_a_finding_without_its_fix_unit(self) -> None:
        cap, repo = self.capsule("x1")
        self.judged(cap, repo, [{"id": 1, "severity": "blocking", "fix_scope": ["fixed.txt"]},
                                {"id": 2, "severity": "blocking", "fix_scope": ["fixed.txt"]}])
        self.fix(cap, repo)
        code, res = self.facts(cap, "fixup")
        self.assertEqual(code, 1)
        self.assertEqual(self.items(res), ["X1"])
        self.assertIn("F2", res["summary"])

    def test_a_fix_whose_test_was_not_red_before_it(self) -> None:
        cap, repo = self.capsule("x2")
        self.judged(cap, repo, [{"id": 1, "severity": "blocking", "fix_scope": ["fixed.txt"]}])
        repo.commit("already", {"fixed.txt": "yes\n"})
        self.judged(cap, repo, [{"id": 1, "severity": "blocking", "fix_scope": ["fixed.txt", "note.txt"]}])
        self.fix(cap, repo, impl={"note.txt": "n\n"})
        code, res = self.facts(cap, "fixup")
        self.assertEqual(code, 1)
        self.assertIn("X2", self.items(res))

    def test_an_unlisted_test_and_a_change_outside_the_scope(self) -> None:
        cap, repo = self.capsule("x34")
        self.judged(cap, repo, [{"id": 1, "severity": "blocking", "fix_scope": ["fixed.txt"]}])
        self.fix(cap, repo, impl={"fixed.txt": "yes\n", "app.go": "package app // changed\n"}, listed=False)
        code, res = self.facts(cap, "fixup")
        self.assertEqual(code, 1)
        self.assertEqual(sorted(set(self.items(res))), ["X3", "X4"])
        self.assertIn("app.go", json.dumps(res["details"]["hits"]))

    def test_an_unsigned_fix_commit_is_a_hit_and_the_judged_commits_are_not(self) -> None:
        line = "Co-Authored-By: glm-5.3 via pi <noreply@polyforge.invalid>"
        cap, repo = self.capsule("x5")
        repo.commit("build's unsigned commit before the review", {"b.txt": "b\n"})
        self.judged(cap, repo, [{"id": 1, "severity": "blocking", "fix_scope": ["fixed.txt"]}])
        self.fix(cap, repo)
        code, res = self.facts(cap, "fixup", trailer=line)
        self.assertEqual(code, 1, res["summary"])
        self.assertEqual(self.items(res), ["X5", "X5"], "the fix's test and fix commits, not the judged one")
        repo.commit("F1: follow-up\n\n" + line, {"other.txt": "o\n"})
        code, res = self.facts(cap, "fixup", trailer=line)
        self.assertEqual(self.items(res).count("X5"), 2, "a signed commit adds no hit")

    def test_a_review_that_did_not_ask_a_fixup_is_not_judged(self) -> None:
        cap, repo = self.capsule("merge")
        self.judged(cap, repo, [], verdict="merge")
        code, res = self.facts(cap, "fixup")
        self.assertEqual(code, 2)
        self.assertIn("not fixup", res["summary"])


if __name__ == "__main__":
    unittest.main()
