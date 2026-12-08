# carries: workflows/_shared/scripts/facts.py, workflows/_shared/scripts/tests/test_facts_handoff.py
"""facts.py `handoff` — the mechanical facts a build's done gate reads
(polyforge#241, D1–D5): one `pf-step-result/1` summarising the four
existing kinds (`build --replay`, `plan-conformance`, `carries`,
`analysis`) and the two deterministic `test_weakened` markers ("adds a
skip", "changes the `carries:` header") with no finding cited for them.

Expected values come from the ticket's definitions, never from the
implementation: any deterministic hit exits 1 with the hit listed in
`details.hits`; a clean tree exits 0 with an empty hit list; a sub-item
that cannot be judged (exit 2) refuses the hand-off like a hit — a
script that continues past a missing prerequisite proves nothing. An
added skip is a relaxed gate (test_handoff_gate.py, D15). The red run of this file is the exit-code
assertion: the `handoff` kind does not exist yet, so the command answers a
usage exit 2 where a hit (exit 1) is expected."""

import json
import os
import subprocess
import sys
import unittest
from typing import Any, Dict, List, Optional, Tuple

from . import handoffworld as hw
from .gitworld import GitCase, Repo, write

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)
FACTS = os.path.join(SCRIPTS, "facts.py")

CARRIES_SEED = {
    "app.go": "package app\n",
    "web/.polyforge/verify-scope.conf": "stack=npm\ne2e_runner=npm run test:e2e:all --\n",
    "web/package.json": '{"scripts":{"test:e2e:all":"node e2e/all.mjs"}}\n',
    "web/lib/panel.ts": "export const panel = 1;\n",
    "web/e2e/all.mjs": 'import "./run.mjs";\n',
    "web/e2e/run.mjs": '// carries: lib/run*\n\nimport "node:assert";\n',
}

CLEAN_ANALYSIS = {"supplement_limit": 10, "changed": [], "uncovered": {}, "tests": [], "selected": {}}

UNIT_TEST = 'test -f answer.txt && { echo ok; exit 0; }\nexit 1\n'


def plan(writes: List[str]) -> str:
    entries = ", ".join("`%s` (write)" % p for p in writes)
    return "## Units\n\n**u1** — the change.\nTouched files: %s\nCoupled obligations: none — a private constant no document lists\n" % entries


class HandoffCase(GitCase):
    maxDiff = None

    # --- fixtures --------------------------------------------------------

    def capsule(self, name: str, base: Optional[Dict[str, str]] = None) -> Tuple[str, Repo]:
        return hw.capsule(self.tmp, name, base)

    def sound_unit(self, cap: str, repo: Repo, writes: List[str],
                   analysis: Optional[Dict[str, Any]] = None, sign: str = "") -> Dict[str, Any]:
        """One unit whose test is red at its test commit and green after
        the implementation, with a conformant plan and analysis."""
        tail = "\n\n" + sign if sign else ""
        test = repo.commit("u1: test" + tail, {"test/check_test.sh": UNIT_TEST})
        impl = repo.commit("u1: impl" + tail, {"answer.txt": "42\n"})
        write(cap, {
            "artifacts/plan.md": plan(writes),
            "artifacts/build/units.json": json.dumps([
                {"id": "u1", "test_commit": test, "impl_commit": impl,
                 "run": {"repo": "app", "cwd": ".", "argv": ["sh", "test/check_test.sh"]},
                 "marker": "^ok$"}]),
            "artifacts/build/change-analysis.json": json.dumps(analysis or CLEAN_ANALYSIS),
        })
        hw.complete(cap, repo)
        return {"test": test, "impl": impl}

    def run_handoff(self, cap: str, *extra: str, trailer: str = "") -> Tuple[int, Dict[str, Any]]:
        out = os.path.join(cap, "artifacts", "build", "handoff-facts", "app.json")
        os.makedirs(os.path.dirname(out), exist_ok=True)
        env = {k: v for k, v in os.environ.items() if not k.startswith(("GIT_", "PF_", "BASH_"))}
        if trailer:
            env["PF_COMMIT_TRAILER"] = trailer
        argv = [sys.executable, "-B", FACTS, "handoff", "--capsule", cap, "--json", "--out", out, *extra]
        p = subprocess.run(argv, cwd=cap, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        if not os.path.exists(out):
            self.fail("facts.py handoff wrote no result (exit %d): %s" % (p.returncode, p.stderr.decode()))
        with open(out, encoding="utf-8") as f:
            res = json.load(f)
        self.assertEqual(p.returncode, res["exit_code"], "the result file carries the run's own exit code")
        return p.returncode, res

    def items(self, res: Dict[str, Any]) -> List[str]:
        return [h.get("item", "") for h in res["details"].get("hits", [])]

    # --- D1–D5 -----------------------------------------------------------

    def test_clean_tree_passes(self) -> None:
        cap, repo = self.capsule("clean")
        self.sound_unit(cap, repo, ["answer.txt"])
        code, res = self.run_handoff(cap)
        self.assertEqual(code, 0, res["summary"])
        self.assertEqual(res["verdict"], "pass")
        self.assertEqual(res["details"]["hits"], [])
        self.assertEqual(res["details"]["relaxations"], [])
        self.assertEqual(res["details"]["checks"],
                         {"build": 0, "plan-conformance": 0, "carries": 0, "analysis": 0})

    def test_d19_each_unsigned_commit_is_a_hit_when_the_dispatch_states_a_line(self) -> None:
        line = "Co-Authored-By: glm-5.3 via pi <noreply@polyforge.invalid>"
        cap, repo = self.capsule("unsigned")
        u = self.sound_unit(cap, repo, ["answer.txt"])
        code, res = self.run_handoff(cap, trailer=line)
        self.assertEqual(code, 1, res["summary"])
        d19 = [h for h in res["details"]["hits"] if h["item"] == "D19"]
        self.assertEqual([h["reason"][:len("commit ") + 12] for h in d19], ["commit " + u["test"][:12], "commit " + u["impl"][:12]])
        self.assertIn(line, d19[0]["reason"])
        self.assertEqual(self.items(res), ["D19", "D19"], "nothing else of the sound unit is a hit")
        # the same commits with no line stated (a run outside a dispatch): nothing judged
        code, res = self.run_handoff(cap)
        self.assertEqual(code, 0, res["summary"])

    def test_d19_signed_commits_pass_whatever_model_signed_them(self) -> None:
        cap, repo = self.capsule("signed")
        self.sound_unit(cap, repo, ["answer.txt"], sign="Co-Authored-By: kimi-k3 via claude <noreply@polyforge.invalid>")
        code, res = self.run_handoff(cap, trailer="Co-Authored-By: glm-5.3 via pi <noreply@polyforge.invalid>")
        self.assertEqual(code, 0, res["summary"])

    def test_d1_a_test_green_at_its_test_commit_is_a_hit(self) -> None:
        cap, repo = self.capsule("d1")
        test = repo.commit("u1: test", {"test/check_test.sh": "echo ok\nexit 0\n"})
        impl = repo.commit("u1: impl", {"answer.txt": "42\n"})
        write(cap, {
            "artifacts/plan.md": plan(["answer.txt"]),
            "artifacts/build/units.json": json.dumps([
                {"id": "u1", "test_commit": test, "impl_commit": impl,
                 "run": {"repo": "app", "cwd": ".", "argv": ["sh", "test/check_test.sh"]},
                 "marker": "^ok$"}]),
            "artifacts/build/change-analysis.json": json.dumps(CLEAN_ANALYSIS),
        })
        code, res = self.run_handoff(cap)
        self.assertEqual(code, 1, res["summary"])
        self.assertIn("D1", self.items(res))
        self.assertIn("u1", res["summary"])
        self.assertIn("exited 0 on the tree of test_commit", res["summary"])

    def test_d1_an_unresolvable_unit_is_a_hit(self) -> None:
        # the unit's test_commit names no commit of the task repo: build
        # exits 1 before a replay, and D1 must take it (the unit dict
        # carries the reason under `unresolved`, never `why`)
        cap, repo = self.capsule("d1-unresolved")
        self.sound_unit(cap, repo, ["answer.txt"])
        write(cap, {"artifacts/build/units.json": json.dumps([
            {"id": "u1", "test_commit": "0" * 40, "impl_commit": repo.head(),
             "run": {"repo": "app", "cwd": ".", "argv": ["sh", "test/check_test.sh"]},
             "marker": "^ok$"}])})
        code, res = self.run_handoff(cap)
        self.assertEqual(code, 1, res["summary"])
        self.assertIn("D1", self.items(res))
        self.assertIn("u1", res["summary"])
        self.assertIn("not both commits of one task repo", res["summary"])

    def test_d1_a_unit_without_a_run_is_a_hit(self) -> None:
        # build judges the run declaration before any replay; a unit with
        # no argv is exit 1, and D1 must take it
        cap, repo = self.capsule("d1-norun")
        test = repo.commit("u1: test", {"test/check_test.sh": UNIT_TEST})
        impl = repo.commit("u1: impl", {"answer.txt": "42\n"})
        write(cap, {
            "artifacts/plan.md": plan(["answer.txt"]),
            "artifacts/build/units.json": json.dumps([
                {"id": "u1", "test_commit": test, "impl_commit": impl,
                 "run": {"repo": "app", "cwd": ".", "argv": []}, "marker": "^ok$"}]),
            "artifacts/build/change-analysis.json": json.dumps(CLEAN_ANALYSIS),
        })
        code, res = self.run_handoff(cap)
        self.assertEqual(code, 1, res["summary"])
        self.assertIn("D1", self.items(res))
        self.assertIn("u1", res["summary"])
        self.assertIn("reports no run", res["summary"])

    def test_d1_a_test_commit_touching_non_test_paths_is_a_hit(self) -> None:
        # the test commit holds an implementation file: build's test-first
        # shape is red, and D1 takes it with the commits reason
        cap, repo = self.capsule("d1-mixed")
        test = repo.commit("u1: test and impl", {"test/check_test.sh": UNIT_TEST, "mixed.txt": "x\n"})
        impl = repo.commit("u1: impl", {"answer.txt": "42\n"})
        write(cap, {
            "artifacts/plan.md": plan(["answer.txt", "mixed.txt"]),
            "artifacts/build/units.json": json.dumps([
                {"id": "u1", "test_commit": test, "impl_commit": impl,
                 "run": {"repo": "app", "cwd": ".", "argv": ["sh", "test/check_test.sh"]},
                 "marker": "^ok$"}]),
            "artifacts/build/change-analysis.json": json.dumps(CLEAN_ANALYSIS),
        })
        code, res = self.run_handoff(cap)
        self.assertEqual(code, 1, res["summary"])
        self.assertIn("D1", self.items(res))
        self.assertIn("mixed.txt", res["summary"])

    def test_d2_an_undeclared_write_is_a_hit(self) -> None:
        cap, repo = self.capsule("d2")
        self.sound_unit(cap, repo, ["answer.txt"])
        # app.go changed with no unit declaring it
        repo.commit("an undeclared write", {"app.go": "package app\n\nvar X = 1\n"})
        code, res = self.run_handoff(cap)
        self.assertEqual(code, 1, res["summary"])
        self.assertIn("D2", self.items(res))
        self.assertIn("app.go", res["summary"])

    def test_d3_an_e2e_suite_without_carries_is_a_hit(self) -> None:
        cap, repo = self.capsule("d3", dict(CARRIES_SEED))
        self.sound_unit(cap, repo, ["answer.txt", "web/lib/panel.ts", "web/e2e/new.mjs"])
        repo.commit("a new suite with no carries header",
                    {"web/lib/panel.ts": "export const panel = 2;\n",
                     "web/e2e/new.mjs": 'import "node:assert";\n'})
        code, res = self.run_handoff(cap)
        self.assertEqual(code, 1, res["summary"])
        self.assertIn("D3", self.items(res))
        self.assertIn("web/e2e/new.mjs", res["summary"])

    def test_d4_an_analysis_entry_that_does_not_exist_is_a_hit(self) -> None:
        cap, repo = self.capsule("d4")
        self.sound_unit(cap, repo, ["answer.txt"], analysis={
            "supplement_limit": 10, "changed": [], "uncovered": {},
            "tests": [{"id": "a1", "repo": "app", "file": "test/missing_test.sh",
                       "argv": ["sh", "test/missing_test.sh"], "marker": "^ok$",
                       "why": "pins the change", "evidence": "searched the diff"}],
            "selected": {}})
        code, res = self.run_handoff(cap)
        self.assertEqual(code, 1, res["summary"])
        self.assertIn("D4", self.items(res))
        self.assertIn("a1", res["summary"])

    def test_a_skip_added_after_the_test_commit_is_a_relaxed_gate(self) -> None:
        cap, repo = self.capsule("d5")
        self.sound_unit(cap, repo, ["answer.txt"])
        repo.commit("weaken the test", {"test/check_test.sh": UNIT_TEST + 't.Skip("flaky")\n'})
        hw.push(cap, repo)
        code, res = self.run_handoff(cap)
        self.assertEqual(code, 1, res["summary"])
        self.assertIn("D15", self.items(res))
        self.assertNotIn("D5", self.items(res))
        self.assertIn("skip-added", res["summary"])

    def test_d5_a_go_contract_test_carries_comment_is_no_suite(self) -> None:
        # a Go test file's `// carries:` line is a comment, not a suite
        # declaration (AGENTS.md): changing it is a semantic hunk for review,
        # never D5's deterministic marker (review r2 N15)
        base = {"app.go": "package app\n",
                "internal/contracttest/x_test.go": "// carries: app.go\n\npackage test\n"}
        cap, repo = self.capsule("d5-nonsuite", base)
        test = repo.commit("u1: test", {"test/check_test.sh": UNIT_TEST,
                                        "internal/contracttest/x_test.go": "// carries: app.go\n\npackage test\n\n// pin\n"})
        impl = repo.commit("u1: impl", {"answer.txt": "42\n"})
        repo.commit("rewire the comment", {"internal/contracttest/x_test.go":
                                           "// carries: app.go, internal/contracttest/x_test.go\n\npackage test\n\n// pin\n"})
        hw.push(cap, repo)
        write(cap, {
            "artifacts/plan.md": plan(["answer.txt", "internal/contracttest/x_test.go"]),
            "artifacts/build/units.json": json.dumps([
                {"id": "u1", "test_commit": test, "impl_commit": impl,
                 "run": {"repo": "app", "cwd": ".", "argv": ["sh", "test/check_test.sh"]},
                 "marker": "^ok$"}]),
            "artifacts/build/change-analysis.json": json.dumps(CLEAN_ANALYSIS),
        })
        hw.complete(cap)
        code, res = self.run_handoff(cap)
        self.assertEqual(code, 0, res["summary"])
        self.assertNotIn("D5", self.items(res))
        reasons = " ".join(h["reason"] for h in res["details"]["test_weakened"])
        self.assertIn("deletes or changes", reasons, "the comment change stays a semantic hunk for review")

    def test_d5_an_e2e_suite_carries_header_change_is_a_hit(self) -> None:
        # an e2e suite's carries: header is its selection declaration: a
        # change with no cited finding is D5, suite or not (regression guard)
        cap, repo = self.capsule("d5-suite", dict(CARRIES_SEED))
        test = repo.commit("u1: test", {"test/check_test.sh": UNIT_TEST,
                                        "web/e2e/run.mjs": '// carries: lib/run*\n\nimport "node:assert";\n\n// edit\n'})
        impl = repo.commit("u1: impl", {"answer.txt": "42\n"})
        repo.commit("rewire the suite", {"web/e2e/run.mjs": '// carries: lib/panel*\n\nimport "node:assert";\n\n// edit\n'})
        write(cap, {
            "artifacts/plan.md": plan(["answer.txt", "web/e2e/run.mjs"]),
            "artifacts/build/units.json": json.dumps([
                {"id": "u1", "test_commit": test, "impl_commit": impl,
                 "run": {"repo": "app", "cwd": ".", "argv": ["sh", "test/check_test.sh"]},
                 "marker": "^ok$"}]),
            "artifacts/build/change-analysis.json": json.dumps(CLEAN_ANALYSIS),
        })
        code, res = self.run_handoff(cap)
        self.assertEqual(code, 1, res["summary"])
        self.assertIn("D5", self.items(res))
        self.assertIn("changes the `carries:` header", res["summary"])

    def test_d5_a_go_harness_test_file_carries_change_is_a_hit(self) -> None:
        # a Go repository with a declared go_harness gives its directory's
        # *_test.go files carries headers too (AGENTS.md, polyforge#111):
        # changing one with no cited finding is D5 (review r3#1)
        base = {"app.go": "package app\n",
                ".polyforge/verify-scope.conf": "stack=go\ngo_harness=test/e2e-parallel.sh\n",
                "test/x_test.go": "// carries: app.go\n\npackage test\n"}
        cap, repo = self.capsule("d5-harness", base)
        test = repo.commit("u1: test", {"test/check_test.sh": UNIT_TEST,
                                        "test/x_test.go": "// carries: app.go\n\npackage test\n\n// pin\n"})
        impl = repo.commit("u1: impl", {"answer.txt": "42\n"})
        repo.commit("rewire the harness suite", {"test/x_test.go":
                                                 "// carries: app.go, answer.txt\n\npackage test\n\n// pin\n"})
        write(cap, {
            "artifacts/plan.md": plan(["answer.txt", "test/x_test.go"]),
            "artifacts/build/units.json": json.dumps([
                {"id": "u1", "test_commit": test, "impl_commit": impl,
                 "run": {"repo": "app", "cwd": ".", "argv": ["sh", "test/check_test.sh"]},
                 "marker": "^ok$"}]),
            "artifacts/build/change-analysis.json": json.dumps(CLEAN_ANALYSIS),
        })
        code, res = self.run_handoff(cap)
        self.assertEqual(code, 1, res["summary"])
        self.assertIn("D5", self.items(res))
        self.assertIn("changes the `carries:` header", res["summary"])

    def test_d5_a_plain_deletion_is_listed_not_taken(self) -> None:
        cap, repo = self.capsule("d5-plain")
        self.sound_unit(cap, repo, ["answer.txt"])
        repo.commit("rewrite the test", {"test/check_test.sh": 'test -f answer.txt && { echo ok; exit 0; }\nexit 2\n'})
        hw.push(cap, repo)
        code, res = self.run_handoff(cap)
        self.assertEqual(code, 0, res["summary"])
        self.assertEqual(res["details"]["hits"], [])
        reasons = " ".join(h["reason"] for h in res["details"]["test_weakened"])
        self.assertIn("deletes or changes", reasons, "the semantic hunk stays review's to read")

    def test_a_cited_skip_still_needs_its_approval(self) -> None:
        # a cited finding exempts the hunk from D5, never a relaxed gate
        # from its approval
        cap, repo = self.capsule("d5-cited")
        self.sound_unit(cap, repo, ["answer.txt"])
        repo.commit("weaken the test", {"test/check_test.sh": UNIT_TEST + 't.Skip("flaky")\n'})
        hw.push(cap, repo)
        code, res = self.run_handoff(cap, "--cite", "test/check_test.sh s1#2: the skip is the cited finding")
        self.assertEqual(code, 1, res["summary"])
        self.assertIn("D15", self.items(res))
        self.assertNotIn("D5", self.items(res))

    # --- exit 2 semantics ------------------------------------------------

    def test_a_sub_item_that_cannot_be_judged_refuses(self) -> None:
        cap, repo = self.capsule("exit2")
        self.sound_unit(cap, repo, ["answer.txt"])
        # a container replay the repo cannot provide: build exits 2, and
        # going on without its judgment would pass on no evidence
        code, res = self.run_handoff(cap, "--isolation", "container")
        self.assertEqual(code, 1, res["summary"])
        self.assertEqual(res["verdict"], "fail")
        self.assertEqual(self.items(res), ["D1"])
        self.assertIn("not judged (exit 2)", res["summary"])

    def test_carries_exit_two_still_refuses(self) -> None:
        cap, repo = self.capsule("exit2-carries")
        self.sound_unit(cap, repo, ["answer.txt"])
        write(cap, {"artifacts/build/units.json": "{not a JSON array"})
        code, res = self.run_handoff(cap)
        # carries keeps exit 2 no pass and refuses the hand-off (owner Q3 B)
        self.assertEqual(code, 1, res["summary"])
        self.assertIn("D3", self.items(res))
        self.assertIn("not judged", res["summary"])


if __name__ == "__main__":
    unittest.main()
