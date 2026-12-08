# carries: workflows/_shared/scripts/branch_push.py, workflows/_shared/scripts/tests/test_branch_push.py
"""branch_push.py — the build pushes its feature branch after each
verified unit, so another host can take the work up: the branch is the
one publish opens its PR from, pushed at HEAD only when origin lacks it
or holds an ancestor (never forced), each push recorded for the hand-off
gate.

Expected values come from those rules: origin's branch equals HEAD after
a push, a diverged origin branch is refused with both shas and left as it
was, and the record carries one line per push naming the unit."""

import json
import os
import subprocess
import sys
import unittest
from typing import Any, Dict, List, Tuple

from . import handoffworld as hw
from .gitworld import GitCase

SCRIPT = os.path.join(hw.SCRIPTS, "branch_push.py")


class BranchPushTest(GitCase):
    def run_push(self, cap: str, *extra: str, trailer: str = "") -> Tuple[int, Dict[str, Any]]:
        out = os.path.join(cap, "artifacts", "build", "push.json")
        env = {k: v for k, v in os.environ.items() if not k.startswith(("GIT_", "PF_", "BASH_"))}
        env["GIT_CONFIG_GLOBAL"] = os.devnull
        if trailer:
            env["PF_COMMIT_TRAILER"] = trailer
        p = subprocess.run([sys.executable, "-B", SCRIPT, "--capsule", cap, "--json", "--out", out, *extra],
                           cwd=cap, env=env, capture_output=True, text=True, timeout=120)
        with open(out, encoding="utf-8") as f:
            res = json.load(f)
        self.assertEqual(p.returncode, res["exit_code"], p.stderr)
        return p.returncode, res

    def remote(self, repo: Any, cap: str) -> str:
        out = repo.git("ls-remote", "origin", "refs/heads/" + hw.branch_of(cap))
        return out.split()[0] if out else ""

    def records(self, cap: str) -> List[Dict[str, Any]]:
        with open(os.path.join(cap, "artifacts", "build", "pushes.jsonl"), encoding="utf-8") as f:
            return [json.loads(line) for line in f if line.strip()]

    def test_the_first_push_creates_the_branch_and_records_the_unit(self) -> None:
        cap, repo = hw.capsule(self.tmp, "first")
        head = repo.commit("u1", {"a.txt": "a\n"})
        code, res = self.run_push(cap, "--unit", "u1")
        self.assertEqual(code, 0, res["summary"])
        self.assertEqual(self.remote(repo, cap), head)
        rec = self.records(cap)
        self.assertEqual([(r["repo"], r["sha"], r["unit"], r["branch"]) for r in rec],
                         [("app", head, "u1", hw.branch_of(cap))])

    def test_a_later_unit_fast_forwards_the_branch(self) -> None:
        cap, repo = hw.capsule(self.tmp, "later")
        repo.commit("u1", {"a.txt": "a\n"})
        self.run_push(cap, "--unit", "u1")
        head = repo.commit("u2", {"b.txt": "b\n"})
        code, res = self.run_push(cap, "--unit", "u2")
        self.assertEqual(code, 0, res["summary"])
        self.assertEqual(self.remote(repo, cap), head)
        self.assertEqual([r["unit"] for r in self.records(cap)], ["u1", "u2"])

    def test_a_diverged_branch_is_refused_and_left_alone(self) -> None:
        cap, repo = hw.capsule(self.tmp, "diverged")
        base = repo.head()
        other = repo.commit("elsewhere", {"x.txt": "x\n"})
        repo.git("push", "-q", "origin", "HEAD:refs/heads/" + hw.branch_of(cap))
        repo.git("reset", "-q", "--hard", base)
        repo.commit("u1", {"a.txt": "a\n"})
        code, res = self.run_push(cap, "--unit", "u1")
        self.assertEqual(code, 1, res["summary"])
        self.assertIn(other[:12], res["summary"])
        self.assertEqual(self.remote(repo, cap), other, "never forced")

    def test_a_repo_without_a_commit_of_its_own_pushes_nothing(self) -> None:
        cap, repo = hw.capsule(self.tmp, "none")
        code, res = self.run_push(cap)
        self.assertEqual(code, 0, res["summary"])
        self.assertEqual(self.remote(repo, cap), "")
        self.assertFalse(os.path.exists(os.path.join(cap, "artifacts", "build", "pushes.jsonl")))

    def test_an_unsigned_commit_is_not_pushed_until_its_message_carries_the_line(self) -> None:
        line = "Co-Authored-By: glm-5.3 via pi <noreply@polyforge.invalid>"
        cap, repo = hw.capsule(self.tmp, "unsigned")
        repo.commit("u1 test\n\n" + line, {"a_test.txt": "t\n"})
        bare = repo.commit("u1 impl", {"a.txt": "a\n"})
        code, res = self.run_push(cap, "--unit", "u1", trailer=line)
        self.assertEqual(code, 1, res["summary"])
        self.assertIn(bare[:12], res["summary"])
        self.assertIn(line, res["summary"])
        self.assertEqual(self.remote(repo, cap), "", "nothing pushed")
        repo.git("commit", "-q", "--amend", "-m", "u1 impl\n\n" + line)
        code, res = self.run_push(cap, "--unit", "u1", trailer=line)
        self.assertEqual(code, 0, res["summary"])
        self.assertEqual(self.remote(repo, cap), repo.head())

    def test_a_commit_signed_by_an_earlier_model_passes_and_no_line_wanted_judges_nothing(self) -> None:
        cap, repo = hw.capsule(self.tmp, "earlier")
        repo.commit("u1\n\nCo-Authored-By: kimi-k3 via claude <noreply@polyforge.invalid>", {"a.txt": "a\n"})
        code, res = self.run_push(cap, "--unit", "u1", trailer="Co-Authored-By: glm-5.3 via pi <noreply@polyforge.invalid>")
        self.assertEqual(code, 0, res["summary"])
        cap2, repo2 = hw.capsule(self.tmp, "nowant")
        repo2.commit("u1 without a line", {"a.txt": "a\n"})
        code, res = self.run_push(cap2, "--unit", "u1")
        self.assertEqual(code, 0, res["summary"])

    def test_an_unreachable_origin_is_not_judged(self) -> None:
        cap, repo = hw.capsule(self.tmp, "gone")
        repo.commit("u1", {"a.txt": "a\n"})
        repo.git("remote", "set-url", "origin", os.path.join(self.tmp, "no-such-origin.git"))
        code, res = self.run_push(cap, "--unit", "u1")
        self.assertEqual(code, 2, res["summary"])


if __name__ == "__main__":
    unittest.main()
