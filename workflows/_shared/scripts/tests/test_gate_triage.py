"""gate.py --triage's library: the gate's container held open on a red
clone (its failing units located with their targeted re-runs, probed one
at a time), the pre-existing rule, a unit's candidates by area, the
bisection, the baseline, the attribution without a re-run, the flaky
standard and the known reds left out. The Go side's twins were verifyrun's
w404_gate_session_test.go and integrate's attribute_test.go,
bisect_test.go, merges_test.go (the baseline) and w404_triage_rules_test.go;
the command end to end is internal/stepscripts' gate_test.go and
w404_rules_test.go."""

import os
import tempfile
import unittest
from typing import Any, Dict, List, Sequence

import gate
from pfstep import knownred
from pfstep.engine import EngineReport
from pfstep.gotext import short
from pfstep.preexisting import ABSENT, PRESENT, UNKNOWN

from .fakebox import FakeRuntime
from .gatefix import HAVE_BASH, HAVE_GIT, HAVE_PY, commit_all, gate_clone, git_t, new_gate, run_gate, write_files

E2E = """#!/bin/sh
if [ $# -eq 0 ]; then
  echo "===== PASS e2e/a.mjs (1s) ====="
  echo "===== failures ====="
  echo "FAIL e2e/b.mjs: expected 1 got 2"
  exit 1
fi
if [ -e "$PWD/.fail-b" ]; then echo "===== failures ====="; echo "FAIL $1: still red"; exit 1; fi
echo "===== PASS $1 (1s) ====="
"""


@unittest.skipUnless(HAVE_GIT and HAVE_BASH and HAVE_PY, "git, bash and python3 needed")
class SessionTest(unittest.TestCase):
    def test_a_failing_suite_reruns_by_its_template(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = os.path.realpath(td)
            d = gate_clone(root, "stack=none\nfull_command=sh run-e2e.sh\nrerun=full-1|sh run-e2e.sh {unit}\n")
            write_files(d, {"run-e2e.sh": E2E, "e2e/b.mjs": "// carries: web/Panel*\nconsole.log(1)\n"})
            commit_all(d, "e2e")
            fb = FakeRuntime(os.path.join(root, "box-tmp"))
            r = run_gate(d, fb, os.path.join(root, "logs"))
            self.assertFalse(r.res.passed)
            self.assertEqual(r.res.incomplete, "", r.progress)
            g = new_gate(fb)
            s = gate.Session.open(g, d, "app", os.path.join(root, "triage"))
            try:
                us = s.units(r.res)
                self.assertEqual([(u.kind, u.name, u.file) for u in us], [("e2e-suite", "e2e/b.mjs", "e2e/b.mjs")])
                self.assertEqual((us[0].rerun, us[0].carries), ("sh run-e2e.sh e2e/b.mjs", ["web/Panel*"]))
                self.assertEqual(us[0].timeout, gate.DEFAULT_COMMAND_TIMEOUT)
                p = s.probe(us[0])
                self.assertEqual((p.passed, p.presence), (True, PRESENT), "the re-run passes: flaky")
                write_files(d, {".fail-b": "x\n"})
                p = s.probe(us[0])
                self.assertEqual((p.passed, p.failed), (False, True), "still red stays red")
                rep = s.select("HEAD~1")
                self.assertIsInstance(rep, EngineReport)
            finally:
                s.close()
            self.assertEqual(fb.removes, ["cid-1", "cid-2"], "the session removes its container")

    def test_a_tree_without_an_engine_is_triaged_by_the_lanes(self) -> None:
        # the red gate of a tree that carries no engine and no tools/gate-id
        # opens a session and triages: the lane's engine selects, locates
        # and re-runs (AC2 — no TriageError names a missing engine)
        with tempfile.TemporaryDirectory() as td:
            root = os.path.realpath(td)
            d = gate_clone(root, "stack=none\nfull_command=sh run-e2e.sh\nrerun=full-1|sh run-e2e.sh {unit}\n",
                           engine=False, gate_id=False)
            write_files(d, {"run-e2e.sh": E2E, "e2e/b.mjs": "// carries: web/Panel*\nconsole.log(1)\n"})
            commit_all(d, "e2e")
            fb = FakeRuntime(os.path.join(root, "box-tmp"))
            r = run_gate(d, fb, os.path.join(root, "logs"))
            self.assertFalse(r.res.passed)
            self.assertEqual(r.res.incomplete, "", r.progress)
            g = new_gate(fb)
            try:
                s = gate.Session.open(g, d, "app", os.path.join(root, "triage"))
            except gate.TriageError as e:
                self.fail("a tree without an engine is triaged by the lane's: %s" % e)
            try:
                us = s.units(r.res)
                self.assertEqual([(u.kind, u.name, u.file) for u in us], [("e2e-suite", "e2e/b.mjs", "e2e/b.mjs")])
                p = s.probe(us[0])
                self.assertEqual((p.passed, p.presence), (True, PRESENT), "the re-run passes: flaky")
                rep = s.select("HEAD~1")
                self.assertIsInstance(rep, EngineReport)
            finally:
                s.close()
            self.assertEqual(fb.removes, ["cid-1", "cid-2"], "the session removes its container")

    def test_no_engine_anywhere_is_a_triage_error(self) -> None:
        # neither the tree nor the lane carries an engine: the session is
        # refused before any container is spent, naming both homes
        import unittest.mock
        with tempfile.TemporaryDirectory() as td:
            root = os.path.realpath(td)
            d = gate_clone(root, "stack=none\nfull_command=echo one\n", engine=False)
            fb = FakeRuntime(os.path.join(root, "box-tmp"))
            g = new_gate(fb)
            with unittest.mock.patch.object(gate, "LANE_ENGINE", os.path.join(root, "no-such-engine")):
                with self.assertRaises(gate.TriageError) as got:
                    gate.Session.open(g, d, "app", os.path.join(root, "triage"))
            self.assertIn("neither the tree nor the lane", str(got.exception))
            self.assertEqual(fb.starts, [], "no container was started for a tree no engine can judge")

    def test_a_command_whose_output_locates_nothing_is_one_unit_rerun_whole(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = os.path.realpath(td)
            d = gate_clone(root, "stack=none\nfull_command=echo nothing to see; exit 5\n")
            fb = FakeRuntime(os.path.join(root, "box-tmp"))
            r = run_gate(d, fb, os.path.join(root, "logs"))
            s = gate.Session.open(new_gate(fb), d, "app", os.path.join(root, "triage"))
            try:
                us = s.units(r.res)
                self.assertEqual([(u.kind, u.name, u.rerun) for u in us], [("command", "app:full-1", "echo nothing to see; exit 5")])
                self.assertIn("nothing to see", us[0].excerpt)
                p = s.probe(us[0])
                self.assertEqual((p.passed, p.failed), (False, True))
            finally:
                s.close()


class PreExistingRuleTest(unittest.TestCase):
    def test_pre_existing_is_the_verifications_rule(self) -> None:
        u = gate.GateUnit(command="full-1", kind="go", name="TestX", file="x_test.go", signature="x_test.go: want 1 got 2")
        head = gate.UnitProbe(presence=PRESENT, failed=True, signature=u.signature)
        for name, h, b, pre in (
            ("same failure at the baseline", head, gate.UnitProbe(presence=PRESENT, failed=True, signature=u.signature), True),
            ("absent at the baseline", head, gate.UnitProbe(presence=ABSENT, presence_why="x_test.go does not exist"), False),
            ("passes at the baseline", head, gate.UnitProbe(presence=PRESENT, passed=True), False),
            ("fails differently", head, gate.UnitProbe(presence=PRESENT, failed=True, signature="other"), False),
            ("no existence proof", head, gate.UnitProbe(presence=UNKNOWN, failed=True, signature=u.signature), False),
            ("head fails otherwise", gate.UnitProbe(presence=PRESENT, failed=True, signature="other"),
             gate.UnitProbe(presence=PRESENT, failed=True, signature="other"), False),
        ):
            with self.subTest(name):
                got, why = gate.gate_pre_existing(u, h, b)
                self.assertEqual(got, pre, why)


def unit(kind: str, name: str, file: str = "", carries: Any = None) -> gate.GateUnit:
    return gate.GateUnit(command="c", kind=kind, name=name, file=file, carries=list(carries or []))


class AttributionTest(unittest.TestCase):
    def test_candidates_by_area_and_the_engines_selection(self) -> None:
        changes = [
            gate.Change(item="i1", slug="", repo="r", merge="m1", paths=["internal/a/a.go"]),
            gate.Change(item="i2", slug="", repo="r", merge="m2", paths=["internal/lib/x.go"],
                        selection=gate.Selection(commands=["go test ./internal/lib/... ./internal/b"])),
            gate.Change(item="i3", slug="", repo="r", merge="m3", paths=["web/Panel.tsx"]),
        ]
        cs = gate.candidates(unit("go", "TestB", "internal/b/b_test.go"), "r", changes)
        self.assertEqual([c.item for c in cs], ["i2"])
        self.assertIn("scope engine", cs[0].why)
        self.assertEqual([c.item for c in gate.candidates(unit("e2e-suite", "e2e/panel.mjs", "e2e/panel.mjs", ["web/Panel*"]), "r", changes)], ["i3"])
        self.assertEqual([c.item for c in gate.candidates(unit("go", "TestA", "internal/a/a_test.go"), "r", changes)], ["i1"])
        self.assertEqual(gate.candidates(unit("go", "TestZ", "internal/z/z_test.go"), "r", changes), [])
        self.assertEqual(gate.candidates(unit("go", "TestA", "internal/a/a_test.go"), "other", changes), [], "another repo's changes")
        full = [gate.Change(item="i9", slug="", repo="r", merge="m9", paths=["README"], selection=gate.Selection(full=True))]
        self.assertIn("full tier", gate.candidates(unit("go", "TestZ", "internal/z/z_test.go"), "r", full)[0].why)

    def test_candidates_name_each_merge_of_an_item(self) -> None:
        changes = [
            gate.Change(item="i1", slug="", repo="r", merge="m1", paths=["internal/a/a.go"]),
            gate.Change(item="i2", slug="", repo="r", merge="m2", paths=["docs/x.md"]),
            gate.Change(item="i1", slug="", repo="r", merge="m3", paths=["internal/a/b.go"]),
            gate.Change(item="i1", slug="", repo="r", merge="m4", paths=["README"]),
        ]
        cs = gate.candidates(unit("go", "TestA", "internal/a/a_test.go"), "r", changes)
        self.assertEqual(len(cs), 1)
        self.assertEqual([m for m, _ in cs[0].within], ["m1", "m3"])
        self.assertIn("internal/a/b.go", cs[0].within[1][1])
        self.assertEqual(cs[0].why, cs[0].within[0][1])
        self.assertEqual(cs[0].why_at("m4"), cs[0].why + " (at another merge of it)")

    def test_package_dirs_and_named_packages(self) -> None:
        self.assertEqual(gate.pkg_dir("github.com/o/r/internal/x"), "internal/x")
        self.assertEqual(gate.pkg_dir("./internal/x"), "internal/x")
        self.assertEqual(gate.pkg_dir("."), "")
        self.assertEqual(gate.unit_dir("go-pkg", "example.invalid/demo/pkg", "", ""), "example.invalid/demo/pkg")
        self.assertTrue(gate.names_package("go test ./internal/...", "internal/b"))
        self.assertTrue(gate.names_package("go test ./...", "internal/b"))
        self.assertTrue(gate.names_package("go test './internal/b/'", "internal/b"))
        self.assertFalse(gate.names_package("go test ./internal/bb", "internal/b"))
        self.assertFalse(gate.names_package("go test ./web/...", "internal/b"))

    def test_the_bisection_tests_both_ends(self) -> None:
        commits = ["c1", "c2", "c3", "c4", "head"]

        def fail_from(first: str) -> Any:
            return lambda c: c in commits and commits.index(c) >= commits.index(first)

        self.assertEqual(gate.bisect("base", commits, fail_from("c3")), 2)
        self.assertEqual(gate.bisect("base", commits, fail_from("head")), 4)
        self.assertEqual(gate.bisect("base", commits, lambda c: True), -1, "red at the base predates the window")
        tested: List[str] = []

        def never(c: str) -> bool:
            tested.append(c)
            return False

        with self.assertRaises(gate.TriageError):
            gate.bisect("base", commits, never)
        self.assertIn("head", tested, "the red head was run")
        with self.assertRaises(gate.TriageError):
            gate.bisect("base", [], never)

@unittest.skipUnless(HAVE_GIT, "git needed")
class BaselineTest(unittest.TestCase):
    def test_the_baseline_is_the_batch_start_or_the_newest_green_tag(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            d = os.path.join(td, "r")
            os.makedirs(d)
            git_t(d, "init", "-q", "-b", "main")
            write_files(d, {"README": "base\n"})
            first = commit_all(d, "base")
            write_files(d, {"a.txt": "a\n"})
            start = commit_all(d, "a")
            write_files(d, {"b.txt": "b\n"})
            head = commit_all(d, "b")
            g = gate.Git()
            rev, label = gate.triage_baseline(g, d, head, start)
            self.assertEqual(rev, start)
            self.assertIn(short(start), label)
            self.assertEqual(gate.triage_baseline(g, d, head, ""), ("", ""), "no start and no tag: the history is bisected")
            git_t(d, "tag", "-a", "-m", "{}", "green/20261102-1", first)
            self.assertEqual(gate.triage_baseline(g, d, head, ""), ("refs/tags/green/20261102-1", "green/20261102-1"))
            git_t(d, "checkout", "-q", "-b", "side", first)
            write_files(d, {"s.txt": "s\n"})
            side = commit_all(d, "side")
            self.assertEqual(gate.triage_baseline(g, d, head, side)[0], "refs/tags/green/20261102-1",
                             "a start off the head's history is no baseline")


class NoRerunSession:
    """A gate session whose failing unit has no targeted re-run and whose
    engine selects nothing."""

    def units(self, res: gate.GateResult) -> List[gate.GateUnit]:
        return [gate.GateUnit(command="full-1", kind="go", name="TestBroken", note="no targeted re-run")]

    def probe(self, u: gate.GateUnit) -> gate.UnitProbe:
        raise gate.TriageError("no targeted re-run")

    def control(self, u: gate.GateUnit) -> bool:
        raise gate.TriageError("no control run")

    def select(self, base: str) -> EngineReport:
        raise gate.TriageError("no engine")


class ScriptedSession:
    """A gate session whose units' probes answer from a script: per unit
    name the passes of its successive re-runs, and its control run."""

    def __init__(self, units: List[gate.GateUnit], runs: Dict[str, List[bool]], control: Dict[str, bool]) -> None:
        self._units = units
        self.runs = {k: list(v) for k, v in runs.items()}
        self.ctl = control
        self.probes: List[str] = []
        self.controls: List[str] = []

    def units(self, res: gate.GateResult) -> List[gate.GateUnit]:
        return list(self._units)

    def probe(self, u: gate.GateUnit) -> gate.UnitProbe:
        self.probes.append(u.name)
        seq = self.runs.get(u.name) or [False]
        passed = seq.pop(0) if len(seq) > 1 else seq[0]
        return gate.UnitProbe(presence=PRESENT, passed=passed, failed=not passed, signature="" if passed else "red")

    def control(self, u: gate.GateUnit) -> bool:
        self.controls.append(u.name)
        return self.ctl.get(u.name, True)

    def select(self, base: str) -> EngineReport:
        raise gate.TriageError("no engine")


def one_commit_repo(td: str, human: bool = False) -> "tuple[str, str]":
    d = os.path.join(td, "app")
    os.makedirs(d)
    git_t(d, "init", "-q", "-b", "main")
    write_files(d, {"README": "base\n"})
    commit_all(d, "base")
    git_t(d, "tag", "-a", "-m", "{}", "green/20261101-1")
    if human:
        write_files(d, {"human.txt": "x\n"})
        commit_all(d, "a human commit")
    git_t(d, "checkout", "-q", "-b", "feat-r")
    write_files(d, {"broken": "x\n"})
    commit_all(d, "the item")
    git_t(d, "checkout", "-q", "main")
    git_t(d, "merge", "-q", "--no-ff", "-m", "Merge p#1", "feat-r")
    return d, git_t(d, "rev-parse", "HEAD")


def landing(d: str, commit: str, items: List[str]) -> Dict[str, Any]:
    key = "items:" + ",".join(items) if items else "commit:app:" + commit
    return {"repo": "app", "sha": commit, "tickets": items, "key": key}


@unittest.skipUnless(HAVE_GIT, "git needed")
class TriageRulesTest(unittest.TestCase):
    def test_without_a_rerun_only_the_windows_only_landing_is_blamed(self) -> None:
        for human in (False, True):
            with self.subTest("beside a human commit" if human else "the only commit"), tempfile.TemporaryDirectory() as td:
                d, merge = one_commit_repo(td, human)
                lands = [landing(d, merge, ["p#1"])]
                if human:
                    lands.insert(0, landing(d, git_t(d, "rev-parse", merge + "^1"), []))
                units, base = gate.triage(gate.Git(), NoRerunSession(), gate.RedRepo(
                    repo="app", dir=d, head=merge, result=gate.GateResult(), landings=lands))
                self.assertEqual(base, "green/20261101-1")
                self.assertEqual(len(units), 1)
                u = units[0]
                if human:
                    self.assertEqual((u.item, u.klass()), ("", gate.CLASS_UNATTRIBUTED), u)
                else:
                    self.assertEqual((u.item, u.commit), ("items:p#1", merge), u)
                    self.assertIn("the only commit", u.why)
                self.assertEqual(git_t(d, "rev-parse", "HEAD"), merge, "the clone is left at the red head")

    def run_triage(self, td: str, runs: Dict[str, List[bool]], control: Dict[str, bool], known: Sequence[str] = (),
                   seen: Sequence[str] = ()) -> "tuple[List[gate.TriagedUnit], ScriptedSession]":
        d, merge = one_commit_repo(td)
        us = [gate.GateUnit(command="full-1", kind="go", name=n, rerun="go test -run " + n, cmd="go test ./...") for n in sorted(runs)]
        sess = ScriptedSession(us, runs, control)
        units, _ = gate.triage(gate.Git(), sess, gate.RedRepo(
            repo="app", dir=d, head=merge, result=gate.GateResult(), landings=[landing(d, merge, ["p#1"])],
            known=[knownred.test_id("app", "full-1", n) for n in known],
            flaky_seen=[knownred.test_id("app", "full-1", n) for n in seen]))
        return units, sess

    def test_flaky_needs_three_isolated_passes_and_the_parallel_control(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            units, sess = self.run_triage(td, {"TestA": [True, True, True]}, {"TestA": True})
            self.assertEqual(units[0].klass(), gate.CLASS_FLAKY, units[0].why)
            self.assertEqual((sess.probes.count("TestA"), sess.controls), (3, ["TestA"]))
        with tempfile.TemporaryDirectory() as td:
            units, _ = self.run_triage(td, {"TestA": [True, True, True]}, {"TestA": False})
            self.assertNotEqual(units[0].klass(), gate.CLASS_FLAKY,
                                "SYMPTOM: a unit red under the gate's parallelism was judged flaky on isolated runs alone")
            self.assertTrue(units[0].no_repro)
            self.assertIn("parallelism failed", units[0].why)
        with tempfile.TemporaryDirectory() as td:
            units, sess = self.run_triage(td, {"TestA": [True, False, False]}, {})
            self.assertNotEqual(units[0].klass(), gate.CLASS_FLAKY, "SYMPTOM: one passing re-run made a flaky verdict")
            self.assertEqual(sess.controls, [], "no control run once an isolated re-run failed")

    def test_a_second_red_of_a_flaky_unit_is_never_flaky(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            units, _ = self.run_triage(td, {"TestA": [True, True, True]}, {"TestA": True}, seen=["TestA"])
            self.assertNotEqual(units[0].klass(), gate.CLASS_FLAKY)
            self.assertIn("a second red is not flaky", units[0].why)

    def test_a_known_red_is_left_out_unprobed(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            units, sess = self.run_triage(td, {"TestK": [False], "TestN": [False]}, {}, known=["TestK"])
            by = {u.unit.name: u for u in units}
            self.assertEqual(by["TestK"].klass(), gate.CLASS_KNOWN_RED)
            self.assertNotIn("TestK", sess.probes, "a known red is never re-run")
            self.assertTrue(gate.new_red(units), "TestN is a new red")
            self.assertFalse(gate.new_red([by["TestK"]]))


if __name__ == "__main__":
    unittest.main()
