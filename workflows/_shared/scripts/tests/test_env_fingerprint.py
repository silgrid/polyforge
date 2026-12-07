"""The environment a check result holds for (env-fingerprint, pfstep/envprint)
and the umask a repository declares for every run of its checks: two runs
whose umask differs never share a result, and a declared umask is the one the
commands run under whatever the caller's."""

import os
import subprocess
import time
import unittest
from typing import List, Optional

from pfstep import envprint, runner

from .gitworld import GitCase, Repo

SCRIPTS = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPT = os.path.join(SCRIPTS, "env-fingerprint")


def run_script(args: List[str], mask: int, path: Optional[str] = None) -> "subprocess.CompletedProcess[str]":
    env = {"PATH": path if path is not None else os.environ.get("PATH", ""), "HOME": "/nonexistent-home",
           "LANG": "C.UTF-8"}

    def pre() -> None:
        os.umask(mask)

    return subprocess.run(["bash", SCRIPT, *args], env=env, capture_output=True, text=True, timeout=60,
                          preexec_fn=pre, stdin=subprocess.DEVNULL)


def lines_of(c: "subprocess.CompletedProcess[str]") -> List[str]:
    return [ln for ln in c.stdout.split("\n") if ln]


class EnvFingerprintScriptTest(GitCase):
    def repo(self, conf: str) -> str:
        d = self.new_dir("repo")
        Repo(d, {".polyforge/verify-scope.conf": conf, "README": "x\n"})
        return d

    def test_the_umask_is_a_line_of_its_own(self) -> None:
        d = self.repo("stack=none\n")
        a, b = run_script([d], 0o077), run_script([d], 0o022)
        self.assertEqual(a.returncode, 0, a.stderr)
        self.assertEqual(b.returncode, 0, b.stderr)
        self.assertIn("env.umask\t0077", lines_of(a))
        self.assertIn("env.umask\t0022", lines_of(b))
        self.assertNotEqual(lines_of(a), lines_of(b), "a different umask is a different environment")
        keys = [ln.split("\t", 1)[0] for ln in lines_of(a)]
        self.assertEqual(keys, ["env.umask", "env.user", "env.home", "env.engine"])
        self.assertIn("env.home\t/nonexistent-home", lines_of(a))

    def test_declared_tools_add_their_resolved_path(self) -> None:
        d = self.repo("env_tool=bash no-such-tool-here\n")
        c = run_script([d], 0o022)
        self.assertEqual(c.returncode, 0, c.stderr)
        tools = [ln for ln in lines_of(c) if ln.startswith("env.tool.")]
        self.assertEqual(len(tools), 2, c.stdout)
        self.assertTrue(tools[0].startswith("env.tool.bash\t/"), tools[0])
        self.assertEqual(tools[1], "env.tool.no-such-tool-here\t-")

    def test_the_declared_umask_setting(self) -> None:
        self.assertEqual(run_script(["--setting", "umask", self.repo("env_umask=022\n")], 0o077).stdout, "022\n")

    def test_no_declaration_sets_nothing(self) -> None:
        c = run_script(["--setting", "umask", self.repo("stack=none\n")], 0o077)
        self.assertEqual((c.returncode, c.stdout), (0, ""))

    def test_a_malformed_declaration_is_refused(self) -> None:
        for conf in ("env_umask=999\n", "env_umask=022\nenv_umask=002\n", "env_umask=\n", "env_tool=a;b\n",
                     "env_tool=\n"):
            with self.subTest(conf=conf):
                d = self.new_dir("bad-%d" % abs(hash(conf)))
                Repo(d, {".polyforge/verify-scope.conf": conf})
                c = run_script([d], 0o022)
                self.assertEqual(c.returncode, 2, c.stdout)
                self.assertIn("env-fingerprint: conf", c.stderr)
                self.assertEqual(run_script(["--setting", "umask", d], 0o022).returncode, 2)


class DeclaredUmaskTest(GitCase):
    def repo(self, conf: str) -> str:
        d = self.new_dir("repo-%d" % abs(hash(conf)))
        Repo(d, {".polyforge/verify-scope.conf": conf})
        return d

    def umask_seen(self, d: str, sub: str = "") -> str:
        r = runner.Runner(self.tmp, time.time() + 60, env={"PATH": os.environ.get("PATH", "")})
        old = os.umask(0o077)
        try:
            er = r.exec_to(runner.ExecSpec(argv=runner.bash_argv("umask"), dir=os.path.join(d, sub), cwd=".",
                                           timeout=30, capture=True), os.path.join(self.tmp, "log-%d" % time.time_ns()))
        finally:
            os.umask(old)
        self.assertEqual(er.exit, 0, er.error)
        return er.stdout.decode().strip()

    def test_commands_run_under_the_declared_umask(self) -> None:
        self.assertEqual(self.umask_seen(self.repo("env_umask=022\n")), "0022")

    def test_a_subdirectory_takes_its_repository_declaration(self) -> None:
        d = self.repo("env_umask=0027\n")
        os.makedirs(os.path.join(d, "a", "b"))
        self.assertEqual(self.umask_seen(d, "a/b"), "0027")

    def test_without_a_declaration_the_caller_umask_stands(self) -> None:
        self.assertEqual(self.umask_seen(self.repo("stack=none\n")), "0077")

    def test_a_repository_declaring_no_umask_never_needs_the_script(self) -> None:
        # a partial copy of the step scripts (a test tree, an older snapshot)
        # gates a repository that declares nothing exactly as before
        d = self.repo("stack=none\nenv_tool=git\n")
        old = envprint.SCRIPT
        envprint.SCRIPT = os.path.join(self.tmp, "no-such-env-fingerprint")
        try:
            self.assertEqual(envprint.declared_umask(d), "")
        finally:
            envprint.SCRIPT = old

    def test_a_malformed_declaration_runs_nothing(self) -> None:
        d = self.repo("env_umask=8\n")
        r = runner.Runner(self.tmp, time.time() + 60, env={"PATH": os.environ.get("PATH", "")})
        er = r.exec_to(runner.ExecSpec(argv=runner.bash_argv("touch ran"), dir=d, cwd=".", timeout=30),
                       os.path.join(self.tmp, "bad.log"))
        self.assertNotEqual(er.exit, 0)
        self.assertIn("env_umask", er.error)
        self.assertFalse(os.path.exists(os.path.join(d, "ran")))


class BasisTest(unittest.TestCase):
    def test_differs_names_the_first_difference(self) -> None:
        a = envprint.basis(["env.umask\t0077", "env.home\t/h"], "host", "")
        b = envprint.basis(["env.umask\t0022", "env.home\t/h"], "host", "")
        self.assertEqual(envprint.differs(a, a), "")
        self.assertIn("env.umask 0077 ≠ 0022", envprint.differs(a, b))
        self.assertIn("isolation", envprint.differs(a, envprint.basis(a["env"], "container", "img")))
        self.assertIn("image", envprint.differs(envprint.basis([], "container", "x"),
                                                envprint.basis([], "container", "y")))
        self.assertIn("env.home", envprint.differs(a, envprint.basis(["env.umask\t0077"], "host", "")))


if __name__ == "__main__":
    unittest.main()
