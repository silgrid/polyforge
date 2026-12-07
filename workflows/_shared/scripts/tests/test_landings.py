"""pfstep.landings: the landings on a target branch and whose they are —
a landing record, a slug in the message, a repository-declared subject
pattern, or nobody (unticketed, the author kept). Every repository here is
hermetic: a temporary HOME, the identity given per commit."""

import os
import shutil
import subprocess
import tempfile
import unittest
from typing import Dict, List

from pfstep import landings as L

HAVE_GIT = shutil.which("git") is not None


class Repo:
    def __init__(self, root: str, home: str) -> None:
        self.dir = root
        self.home = home
        self.tick = 0
        self.run("init", "-q", "-b", "main")

    def env(self, who: str) -> Dict[str, str]:
        self.tick += 1
        stamp = "2026-12-01T00:%02d:00Z" % self.tick
        return {
            "HOME": self.home,
            "PATH": os.environ.get("PATH", ""),
            "LC_ALL": "C",
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_AUTHOR_NAME": who,
            "GIT_AUTHOR_EMAIL": who + "@example.com",
            "GIT_COMMITTER_NAME": who,
            "GIT_COMMITTER_EMAIL": who + "@example.com",
            "GIT_AUTHOR_DATE": stamp,
            "GIT_COMMITTER_DATE": stamp,
        }

    def run(self, *args: str, who: str = "nobody") -> str:
        return subprocess.run(["git", *args], cwd=self.dir, env=self.env(who), check=True, capture_output=True, text=True).stdout.strip()

    def commit(self, message: str, who: str = "ann", path: str = "f.txt") -> str:
        with open(os.path.join(self.dir, path), "a", encoding="utf-8") as f:
            f.write(message + "\n")
        self.run("add", "-A")
        self.run("commit", "-q", "-m", message, who=who)
        return self.run("rev-parse", "HEAD")

    def merge(self, branch_commits: List[str], message: str, who: str = "bob") -> str:
        self.run("checkout", "-q", "-b", "side")
        for m in branch_commits:
            self.commit(m, who="carl", path="side.txt")
        self.run("checkout", "-q", "main")
        self.run("merge", "-q", "--no-ff", "-m", message, "side", who=who)
        self.run("branch", "-q", "-D", "side")
        return self.run("rev-parse", "HEAD")


@unittest.skipUnless(HAVE_GIT, "git not on PATH")
class LandingsTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp(prefix="landings-test-")
        self.home = os.path.join(self.tmp, "home")
        os.mkdir(self.home)

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)

    def repo(self, name: str) -> Repo:
        root = os.path.join(self.tmp, name)
        os.mkdir(root)
        return Repo(root, self.home)

    def test_attribution_order_and_unticketed(self) -> None:
        r = self.repo("one")
        base = r.commit("init", who="ann")
        pr = r.merge(["work on it"], "Merge pull request #12 from org/feature\n\nalpha#7: add the thing")
        typo = r.commit("fix a typo", who="dora")
        session = r.merge(["session work"], "Merge lane/x (abc123): the change (#9 R2-X)")
        both = r.commit("alpha#3 and alpha#4 land together")
        recorded = r.merge(["recorded work"], "Merge branch 'side'")
        lookalike = r.commit("betaalpha#8 and alpha-x#8 are other projects")
        got = L.landings(r.dir, "main", "alpha", since=base, repo="one", records={recorded: ["alpha#5"]}, refs=[])
        self.assertEqual([x.sha for x in got], [pr, typo, session, both, recorded, lookalike], "first-parent only, oldest first, after since")
        by = {x.sha: x for x in got}
        self.assertEqual((by[pr].tickets, by[pr].how), (["alpha#7"], L.HOW_MESSAGE), "the forge's own #12 is no work item")
        self.assertTrue(by[typo].unticketed)
        self.assertEqual((by[typo].author_name, by[typo].author_email), ("dora", "dora@example.com"))
        self.assertTrue(by[session].unticketed, "a bare #9 needs the repository's pattern")
        self.assertEqual(by[both].tickets, ["alpha#3", "alpha#4"])
        self.assertEqual((by[recorded].tickets, by[recorded].how), (["alpha#5"], L.HOW_RECORD))
        self.assertTrue(by[lookalike].unticketed)
        rec = by[typo].as_record()
        self.assertEqual((rec["unticketed"], rec["author"]), (True, {"name": "dora", "email": "dora@example.com"}))
        self.assertNotIn("unticketed", by[pr].as_record())
        # alpha#7, typo, session, alpha#3+#4, alpha#5, lookalike
        self.assertEqual(L.count(got), 6)

    def test_declared_subject_pattern(self) -> None:
        r = self.repo("two")
        r.commit("init")
        os.makedirs(os.path.join(r.dir, ".polyforge"), exist_ok=True)
        with open(os.path.join(r.dir, L.CONF_REL), "w", encoding="utf-8") as f:
            f.write("# bare numbers in a session merge's trailing parentheses\nref=(?<=[( ])#([0-9]+)(?=[ )])\n")
        conf = r.commit("declare the landing pattern")
        session = r.merge(["s"], "Merge lane/x (abc): two tickets (#342 #371 R2-X)\n\nbody mentions (#1 R2-Y) which is ignored")
        got = L.landings(r.dir, "main", "alpha", since=conf)
        self.assertEqual([x.sha for x in got], [session])
        self.assertEqual(got[0].tickets, ["alpha#342", "alpha#371"], "the pattern reads the subject only")

    def test_one_ticket_in_two_repos_counts_once(self) -> None:
        a, b = self.repo("a"), self.repo("b")
        a0, b0 = a.commit("init"), b.commit("init")
        a.merge(["x"], "Merge: alpha#7 part one")
        b.merge(["y"], "Merge: alpha#7 part two")
        b.commit("direct, no ticket")
        found = L.landings(a.dir, "main", "alpha", since=a0, refs=[]) + L.landings(b.dir, "main", "alpha", since=b0, refs=[])
        self.assertEqual(len(found), 3)
        self.assertEqual(L.count(found), 2)

    def test_conf_refusals(self) -> None:
        for text, why in [
            ("ref=#[0-9]+\n", "exactly one group"),
            ("ref=(#)([0-9]+)\n", "exactly one group"),
            ("pattern=#([0-9]+)\n", "unknown line"),
            ("ref=([0-9]+\n", "bad pattern"),
        ]:
            with self.assertRaises(L.ConfError) as cm:
                L.parse_conf(text)
            self.assertIn(why, str(cm.exception))
        self.assertEqual(L.parse_conf("\n# only comments\n"), [])

    def test_this_repositorys_conf_when_present(self) -> None:
        # The repository these scripts ship in may declare its own pattern;
        # whatever it declares must load and must not read a forge's number.
        root = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "..", ".."))
        path = os.path.join(root, L.CONF_REL)
        if not os.path.exists(path):
            self.skipTest("no landings.conf in this tree")
        with open(path, encoding="utf-8") as f:
            refs = L.parse_conf(f.read(), path)
        self.assertEqual(L.tickets_in("Merge pull request #12 from org/branch", "p", refs), [])
        self.assertEqual(L.tickets_in("fix it (see #40)", "p", refs), [])


if __name__ == "__main__":
    unittest.main()
