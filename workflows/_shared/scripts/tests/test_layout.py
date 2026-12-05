"""pfstep.layout: the one copy of the log-directory helpers run.py,
fast_checks.py, gate.py and facts.py write their logs with, the log tail
run.py and facts.py report, and the task repos integrate.py, sync.py and
release.py read."""

import os
import tempfile
import unittest

from pfstep import layout


class LogDirTest(unittest.TestCase):
    def setUp(self) -> None:
        self._td = tempfile.TemporaryDirectory()
        self.dir = self._td.name

    def tearDown(self) -> None:
        self._td.cleanup()

    def gitignore(self, d: str) -> bytes:
        with open(os.path.join(d, ".gitignore"), "rb") as f:
            return f.read()

    def test_ensure_log_dir_writes_the_gitignore(self) -> None:
        d = os.path.join(self.dir, "a", "b")
        layout.ensure_log_dir(d)
        self.assertEqual(self.gitignore(d), layout.LOGS_GITIGNORE.encode())
        before = os.stat(os.path.join(d, ".gitignore")).st_mtime_ns
        layout.ensure_log_dir(d)
        self.assertEqual(os.stat(os.path.join(d, ".gitignore")).st_mtime_ns, before, "an equal one is left alone")

    def test_ensure_log_dir_rewrites_another_or_unreadable_gitignore(self) -> None:
        # a .gitignore that is no UTF-8 text is rewritten, never a crash
        # (run.py, fast_checks.py and gate.py raised UnicodeDecodeError)
        for junk in (b"!keep\n", b"\xff\xfe not utf-8"):
            with self.subTest(junk=junk):
                with open(os.path.join(self.dir, ".gitignore"), "wb") as f:
                    f.write(junk)
                layout.ensure_log_dir(self.dir)
                self.assertEqual(self.gitignore(self.dir), layout.LOGS_GITIGNORE.encode())

    def test_next_run_dir_is_one_past_the_highest_run(self) -> None:
        # (existing names, the run allocated): a run is a name of ASCII
        # digits only — "+9" is no run (gate.py and facts.py counted it 9)
        cases = [([], "1"), (["3", "x"], "4"), (["+9", "2"], "3"), (["-3"], "1"),
                 (["٣"], "1"), (["007"], "8"), (["1", "１"], "2")]
        for names, want in cases:
            with self.subTest(names=names):
                root = tempfile.mkdtemp(dir=self.dir)
                for n in names:
                    os.mkdir(os.path.join(root, n))
                got = layout.next_run_dir(root)
                self.assertEqual(got, os.path.join(root, want))
                self.assertTrue(os.path.isdir(got))
                self.assertEqual(self.gitignore(root), layout.LOGS_GITIGNORE.encode())

    def test_tail_lines(self) -> None:
        p = os.path.join(self.dir, "log")
        with open(p, "wb") as f:
            f.write(b"a\nb\n\xff\nc\n\n")
        self.assertEqual(layout.tail_lines(p, 2), "�\nc")
        self.assertEqual(layout.tail_lines(p, 1), "c")
        self.assertEqual(layout.tail_lines(p, 9), "a\nb\n�\nc")
        self.assertEqual(layout.tail_lines(p, 0), "a\nb\n�\nc")
        self.assertEqual(layout.tail_lines(p + ".none", 2), "")


class TaskReposTest(unittest.TestCase):
    def test_task_repos_are_the_clones_under_repos(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            repos = os.path.join(td, "repos")
            for name, git in (("b", True), ("a", True), ("plain", False)):
                os.makedirs(os.path.join(repos, name))
                if git:
                    os.mkdir(os.path.join(repos, name, ".git"))
            os.symlink(os.path.join(repos, "a"), os.path.join(repos, "link"))
            with open(os.path.join(repos, "file"), "w") as f:
                f.write("x")
            root, names = layout.task_repos(os.path.join(td, "repos", ".."))
            self.assertEqual((root, names), (os.path.abspath(td), ["a", "b"]))

    def test_unreadable_repos_raise_naming_why(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            with self.assertRaises(ValueError) as cm:
                layout.task_repos(td)
            want = "--capsule %s: the task repos: open %s: no such file or directory" % (td, os.path.join(td, "repos"))
            self.assertEqual(str(cm.exception), want)


if __name__ == "__main__":
    unittest.main()
