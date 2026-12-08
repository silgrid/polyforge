"""integrate.conf's regen= and regen_region= lines: a conflicted file a
command writes is taken from the integration side and written again by
that command on the merged tree, which must then hold no change outside
the declared files. A file with declared generated regions settles only
the hunks inside them that way; any other hunk stays a real conflict."""

import os
import subprocess
import sys
import unittest
from typing import Dict

from pfstep.gitmerge import merge as gm
from pfstep.gitmerge import regen
from pfstep.gitmerge.conf import Regen, RegenRegion, parse_conf
from pfstep.gitmerge.ctx import GoError

from .test_gitmerge import HAVE_GIT, World, env, git, lane, read, read_conf, sync_branch, write

SCRIPTS = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# out/all.txt and the block of doc.md list src/*.txt, one line each
GEN = """#!/bin/sh
set -e
ls src | sort > out/all.txt
{ sed '/^<!-- gen:begin -->$/q' doc.md; ls src | sort | sed 's/^/- /'; sed -n '/^<!-- gen:end -->$/,$p' doc.md; } > doc.tmp
mv doc.tmp doc.md
"""
GEN_OUT = "#!/bin/sh\nls src | sort > out/all.txt\n"
DOC = "# doc\n\nintro\n\n<!-- gen:begin -->\n<!-- gen:end -->\n\noutro\n"


class ConfTest(unittest.TestCase):
    def test_regen_lines_parse(self) -> None:
        c = parse_conf(b"regen=out/*.json|sh gen.sh --all | tee x\nregen_region=doc.md|<!-- gen:begin -->|<!-- gen:end -->\n")
        self.assertEqual(c.regens, [Regen(glob="out/*.json", command="sh gen.sh --all | tee x")])
        self.assertEqual(c.regions, [RegenRegion(glob="doc.md", begin=b"<!-- gen:begin -->", end=b"<!-- gen:end -->")])
        self.assertTrue(c.regen_of("out/a.json"))
        self.assertFalse(c.regen_of("out/sub/a.txt"))

    def test_malformed_regen_lines_are_refused(self) -> None:
        for raw in (b"regen=out/*.json\n", b"regen=|cmd\n", b"regen=x|\n", b"regen_region=doc.md|a\n",
                    b"regen_region=doc.md|a|a\n"):
            with self.subTest(raw):
                with self.assertRaises(GoError):
                    parse_conf(raw)


class RegenCase(unittest.TestCase):
    def world(self, conf: str, gen: str = GEN) -> World:
        w = World(self)
        write(w.seed, ".polyforge/integrate.conf", conf)
        write(w.seed, "gen.sh", gen)
        write(w.seed, "doc.md", DOC)
        os.makedirs(os.path.join(w.seed, "src"), exist_ok=True)
        os.makedirs(os.path.join(w.seed, "out"), exist_ok=True)
        write(w.seed, "src/base.txt", "x\n")
        subprocess.run(["sh", "gen.sh"], cwd=w.seed, check=True)
        w.commit_push("generated", "main")
        return w

    def branch(self, w: World, name: str, files: Dict[str, str]) -> str:
        git(w.seed, "fetch", "-q", "origin")
        git(w.seed, "checkout", "-q", "-B", name, "origin/main")
        for rel, s in files.items():
            write(w.seed, rel, s)
        subprocess.run(["sh", "gen.sh"], cwd=w.seed, check=True)
        return w.commit_push(name, name)


@unittest.skipUnless(HAVE_GIT, "git not installed")
class RegenSyncTest(RegenCase):
    def test_a_conflicted_generated_file_is_written_again(self) -> None:
        w = self.world("regen=out/*.txt|sh gen.sh\nregen_region=doc.md|<!-- gen:begin -->|<!-- gen:end -->\n"
                       "regen=doc.md|sh gen.sh\n")
        a = self.branch(w, "a", {"src/a.txt": "a\n"})
        self.branch(w, "b", {"src/b.txt": "b\n", "doc.md": DOC.replace("outro", "outro, the branch's own words")})
        w.land(a)
        work, g = w.work(), lane()
        s = sync_branch(g, work, "b", read_conf(w.seed))
        self.assertEqual(s.conflicts, [], s.notes)
        self.assertEqual(sorted(s.resolved), ["doc.md", "out/all.txt"])
        self.assertEqual(read(work, "out/all.txt"), "a.txt\nb.txt\nbase.txt\n")
        doc = read(work, "doc.md")
        self.assertIn("- a.txt\n- b.txt\n- base.txt\n", doc)
        self.assertIn("the branch's own words", doc, "a change outside the region is merged as git merges it")
        self.assertNotEqual(s.updated, "")
        self.assertEqual(git(work, "status", "--porcelain"), "")

    def test_a_conflict_outside_the_region_stays_real(self) -> None:
        w = self.world("regen=out/*.txt|sh gen.sh\nregen_region=doc.md|<!-- gen:begin -->|<!-- gen:end -->\n"
                       "regen=doc.md|sh gen.sh\n")
        a = self.branch(w, "a", {"src/a.txt": "a\n", "doc.md": DOC.replace("intro", "intro A")})
        self.branch(w, "b", {"src/b.txt": "b\n", "doc.md": DOC.replace("intro", "intro B")})
        w.land(a)
        work = w.work()
        s = sync_branch(lane(), work, "b", read_conf(w.seed))
        self.assertIn("doc.md", s.conflicts)
        self.assertTrue(any("outside its generated regions" in n for n in s.notes), s.notes)
        gm.abort(lane(), work)

    def test_a_command_that_writes_an_undeclared_file_leaves_a_real_conflict(self) -> None:
        w = self.world("regen=out/*.txt|sh gen.sh && echo stray > stray.txt\n", GEN_OUT)
        a = self.branch(w, "a", {"src/a.txt": "a\n"})
        self.branch(w, "b", {"src/b.txt": "b\n"})
        w.land(a)
        work = w.work()
        s = sync_branch(lane(), work, "b", read_conf(w.seed))
        self.assertIn("out/all.txt", s.conflicts)
        self.assertTrue(any("stray.txt" in n for n in s.notes), s.notes)
        gm.abort(lane(), work)

    def test_a_failing_command_leaves_a_real_conflict(self) -> None:
        w = self.world("regen=out/*.txt|exit 3\n", GEN_OUT)
        a = self.branch(w, "a", {"src/a.txt": "a\n"})
        self.branch(w, "b", {"src/b.txt": "b\n"})
        w.land(a)
        work = w.work()
        s = sync_branch(lane(), work, "b", read_conf(w.seed))
        self.assertEqual(s.conflicts, ["out/all.txt"])
        self.assertTrue(any("exit status 3" in n for n in s.notes), s.notes)
        gm.abort(lane(), work)

    def test_another_real_conflict_holds_the_command_back(self) -> None:
        w = self.world("regen=out/*.txt|sh gen.sh\n", GEN_OUT)
        a = self.branch(w, "a", {"src/a.txt": "a\n", "code.go": "package x\n\nfunc F() int { return 2 }\n"})
        self.branch(w, "b", {"src/b.txt": "b\n", "code.go": "package x\n\nfunc F() int { return 3 }\n"})
        w.land(a)
        work = w.work()
        s = sync_branch(lane(), work, "b", read_conf(w.seed))
        self.assertEqual(sorted(s.conflicts), ["code.go", "out/all.txt"])
        self.assertTrue(any("sh gen.sh" in n for n in s.notes), s.notes)
        gm.abort(lane(), work)


@unittest.skipUnless(HAVE_GIT, "git not installed")
class RegenCommandLineTest(RegenCase):
    def test_a_merge_into_the_integration_branch_keeps_its_side(self) -> None:
        w = self.world("regen=out/*.txt|sh gen.sh\n", GEN_OUT)
        a = self.branch(w, "a", {"src/a.txt": "a\n"})
        b = self.branch(w, "b", {"src/b.txt": "b\n"})
        main = w.land(a)
        work = w.work()
        git(work, "checkout", "-q", "--detach", main)
        # the test's own identity, never the host's git config: without one git refuses the merge before it conflicts
        merged = subprocess.run(["git", "merge", "--no-ff", "--no-edit", b], cwd=work, capture_output=True,
                                env=env(GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@invalid",
                                        GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@invalid"))
        self.assertNotEqual(merged.returncode, 0, "the merge conflicts")
        c = subprocess.run([sys.executable, "-B", "-m", "pfstep.gitmerge.regen", "--side", "ours", "--repo", work],
                           cwd=SCRIPTS, capture_output=True, text=True, timeout=120)
        self.assertEqual(c.returncode, 0, c.stdout + c.stderr)
        self.assertIn("out/all.txt", c.stdout)
        self.assertEqual(read(work, "out/all.txt"), "a.txt\nb.txt\nbase.txt\n")
        self.assertEqual(git(work, "diff", "--name-only", "--diff-filter=U"), "")
        self.assertEqual(regen.SIDES, ("ours", "theirs"))


if __name__ == "__main__":
    unittest.main()
