"""Verification reuses the build close's green runs (verify.py --reuse):
only a command the close itself ran green, over the same head and working
tree (the sync merged nothing), in an equal environment — the same umask,
user, HOME, engine and declared tools, the same isolation. Anything else
runs. A release check never comes from the close: verification runs it on
the host, and a release check whose declared prerequisite is missing is
red, never skipped."""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from typing import Any, Dict, List, Tuple

from .verifyfix import HAVE_BASH, HAVE_GIT, Fixture, Run, cmd_of, fake_engine, report, run_verify, step_env

FAST_CHECKS = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "fast_checks.py")


def close(capsule: str, engine: str, mask: int) -> Tuple[int, Dict[str, Any]]:
    """The build close (fast_checks.py --close-scoped) of repos/app under
    umask mask, its result at the lane's path."""
    out = os.path.join(capsule, "artifacts", "build", "scoped-close", "app.json")
    os.makedirs(os.path.dirname(out), exist_ok=True)

    def pre() -> None:
        os.umask(mask)

    c = subprocess.run([sys.executable, FAST_CHECKS, "--capsule", capsule, "--repo", "app", "--close-scoped",
                        "--engine", engine, "--deadline", "10m", "--out", out],
                       capture_output=True, text=True, env=step_env(), preexec_fn=pre)
    with open(out, encoding="utf-8") as f:
        return c.returncode, json.load(f)


def verify_under(mask: int, capsule: str, engine: str, *extra: str) -> Run:
    old = os.umask(mask)
    try:
        return run_verify(capsule, engine, *extra)
    finally:
        os.umask(old)


@unittest.skipUnless(HAVE_GIT and HAVE_BASH, "git and bash are required")
class VerifyReuseTest(unittest.TestCase):
    def setUp(self) -> None:
        td = tempfile.mkdtemp(prefix="verify-reuse-")
        self.addCleanup(shutil.rmtree, td, True)
        self.root = os.path.realpath(td)
        self.ran = os.path.join(self.root, "ran.log")
        self.fx = Fixture(self.root, {"app": {"a.txt": "base\n"}})
        self.fx.commit_in_repo("app", {"c.txt": "mine\n"})
        self.reuse = os.path.join(self.fx.capsule, "artifacts", "build", "scoped-close")

    def engine(self, *extra: Dict[str, Any]) -> str:
        return fake_engine(self.root, {"app": report(
            "scoped", cmd_of("fast-1", "fast", "echo fast >> " + self.ran),
            cmd_of("scoped-1", "scoped", "echo scoped >> " + self.ran), *extra)})

    def ran_lines(self) -> List[str]:
        try:
            with open(self.ran, encoding="utf-8") as f:
                return f.read().split()
        except OSError:
            return []

    def reset_ran(self) -> None:
        if os.path.exists(self.ran):
            os.remove(self.ran)

    def commands(self, r: Run) -> Dict[str, Dict[str, Any]]:
        assert r.doc is not None
        return {c["name"]: c for c in r.doc["repos"][0]["commands"]}

    def reuse_of(self, r: Run) -> Dict[str, Any]:
        assert r.doc is not None
        out = r.doc["repos"][0].get("reuse")
        assert isinstance(out, dict), r.doc["repos"][0]
        return out

    def test_an_unchanged_tree_in_the_same_environment_reuses_the_close(self) -> None:
        eng = self.engine()
        code, res = close(self.fx.capsule, eng, 0o022)
        self.assertEqual(code, 0, res.get("summary"))
        self.assertEqual(res["details"]["reuse_basis"]["head"], self.fx.head("app"))
        self.reset_ran()
        r = verify_under(0o022, self.fx.capsule, eng, "--reuse", self.reuse)
        self.assertEqual(r.exit, 0, r.stderr)
        self.assertEqual(self.ran_lines(), [], "nothing ran again")
        cmds = self.commands(r)
        for name in ("fast-1", "scoped-1"):
            self.assertEqual(cmds[name]["status"], "pass")
            self.assertTrue(cmds[name]["reused_from"].endswith("command.log"), cmds[name])
        self.assertEqual(self.reuse_of(r)["reused"], ["fast-1", "scoped-1"])
        self.assertIn("reused", r.check("app:fast-1")["detail"])

    def test_a_change_after_the_close_runs_everything(self) -> None:
        eng = self.engine()
        close(self.fx.capsule, eng, 0o022)
        self.fx.commit_in_repo("app", {"d.txt": "later\n"})
        self.reset_ran()
        r = verify_under(0o022, self.fx.capsule, eng, "--reuse", self.reuse)
        self.assertEqual(r.exit, 0, r.stderr)
        self.assertEqual(sorted(self.ran_lines()), ["fast", "scoped"])
        self.assertIn("head", self.reuse_of(r)["why_not"])
        self.assertNotIn("reused_from", self.commands(r)["fast-1"])

    def test_an_untracked_file_after_the_close_runs_everything(self) -> None:
        eng = self.engine()
        close(self.fx.capsule, eng, 0o022)
        with open(os.path.join(self.fx.repo("app"), "stray.txt"), "w", encoding="utf-8") as f:
            f.write("x\n")
        self.reset_ran()
        r = verify_under(0o022, self.fx.capsule, eng, "--reuse", self.reuse)
        self.assertEqual(sorted(self.ran_lines()), ["fast", "scoped"])
        self.assertIn("working tree", self.reuse_of(r)["why_not"])

    def test_another_umask_runs_everything(self) -> None:
        eng = self.engine()
        code, res = close(self.fx.capsule, eng, 0o077)
        self.assertEqual(code, 0, res.get("summary"))
        self.reset_ran()
        r = verify_under(0o022, self.fx.capsule, eng, "--reuse", self.reuse)
        self.assertEqual(r.exit, 0, r.stderr)
        self.assertEqual(sorted(self.ran_lines()), ["fast", "scoped"], "a 077 green is never a 022 green")
        self.assertIn("env.umask 0077 ≠ 0022", self.reuse_of(r)["why_not"])

    def test_a_command_red_at_the_close_runs_again(self) -> None:
        flag = os.path.join(self.root, "flag")
        eng = self.engine(cmd_of("scoped-2", "scoped", "test -f " + flag))
        code, _ = close(self.fx.capsule, eng, 0o022)
        self.assertEqual(code, 1)
        with open(flag, "w", encoding="utf-8") as f:
            f.write("x\n")
        self.reset_ran()
        r = verify_under(0o022, self.fx.capsule, eng, "--reuse", self.reuse)
        self.assertEqual(r.exit, 0, r.stderr)
        self.assertEqual(sorted(self.ran_lines()), ["fast", "scoped"], "a red close's selection is no evidence")
        self.assertIn("green", self.reuse_of(r)["why_not"])

    def test_without_a_close_result_everything_runs(self) -> None:
        r = verify_under(0o022, self.fx.capsule, self.engine(), "--reuse", self.reuse)
        self.assertEqual(r.exit, 0, r.stderr)
        self.assertEqual(sorted(self.ran_lines()), ["fast", "scoped"])
        self.assertIn("no build close result", self.reuse_of(r)["why_not"])

    def test_without_the_flag_nothing_is_reused(self) -> None:
        eng = self.engine()
        close(self.fx.capsule, eng, 0o022)
        self.reset_ran()
        r = verify_under(0o022, self.fx.capsule, eng)
        self.assertEqual(sorted(self.ran_lines()), ["fast", "scoped"])
        assert r.doc is not None
        self.assertNotIn("reuse", r.doc["repos"][0])

    def test_a_release_check_is_verifications_alone_and_runs_on_the_host(self) -> None:
        rel = cmd_of("desktop", "scoped", "echo release >> " + self.ran, source="release")
        eng = self.engine(rel)
        code, res = close(self.fx.capsule, eng, 0o022)
        self.assertEqual(code, 0, res.get("summary"))
        self.assertEqual(res["details"]["release_checks_left"], ["desktop"])
        self.assertEqual(sorted(self.ran_lines()), ["fast", "scoped"], "the close leaves the release check")
        self.reset_ran()
        r = verify_under(0o022, self.fx.capsule, eng, "--reuse", self.reuse)
        self.assertEqual(r.exit, 0, r.stderr)
        self.assertEqual(self.ran_lines(), ["release"])
        self.assertEqual(self.commands(r)["desktop"]["status"], "pass")

    def test_a_release_check_missing_its_prerequisite_is_red(self) -> None:
        rel = cmd_of("desktop", "scoped", "echo release >> " + self.ran, source="release",
                     requires_cmd=["no-such-release-tool"])
        r = verify_under(0o022, self.fx.capsule, self.engine(rel))
        self.assertEqual(r.exit, 1, r.stderr)
        ck = r.check("app:desktop")
        self.assertEqual(ck["status"], "fail")
        self.assertIn("pf-release-check-unmet", ck["detail"])
        self.assertNotIn("release", self.ran_lines())


if __name__ == "__main__":
    unittest.main()
