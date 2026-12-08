# carries: workflows/_shared/scripts/fast_checks.py, workflows/_shared/scripts/pfstep/git.py
"""fast_checks.py — build's written fast/scoped check: the scope engine's
light reports for one task repo, their fast- and scoped-phase commands run
in order, each in its report's root, the full phase never run, the result
file carrying every command's exit code, log and skip reason (polyforge#26;
the engine is the real one, on minimal git fixtures with an origin).

polyforge#24's failure — npm ci run at the repository root because nothing
but the model's guess placed a command in its report's root — is the
scenario the nested-root tests (added with the nested planning) pin.
"""

import json
import os
import shutil
import subprocess
import sys
import typing
import unittest
from typing import Any, Dict, List, Optional, Tuple

from .gitworld import GitCase, Repo, git, write
from .test_verify_light import w403_repo
from .schemacheck import errors as schema_errors

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)
ENGINE = os.path.join(SCRIPTS, "verify-scope")
FAST_CHECKS = os.path.join(SCRIPTS, "fast_checks.py")
# The scoped tier of a Go repo needs go (the engine's go list, the fixtures' go test).
HAVE_GO = shutil.which("go") is not None
NEEDS_GO = "go is not on PATH: the scoped tier of the Go fixture cannot run"
with open(os.path.join(SCRIPTS, "schema", "pf-step-result-1.json"), encoding="utf-8") as _schema_file:
    SCHEMA = json.load(_schema_file)

GO_MOD = "module demo\n\ngo 1.21\n"
APP = "package app\n\n// Answer is the answer.\nfunc Answer() int {\n\treturn 42\n}\n"
APP_TEST = "package app\n\nimport \"testing\"\n\nfunc TestAnswer(t *testing.T) {\n\tif Answer() != 42 {\n\t\tt.Fatal(\"not 42\")\n\t}\n}\n"

# A conf whose fast gates replace the analyzer's defaults, a full tail that
# would leave a file behind when run, and no forced-full path: the report
# stays scoped for a change under app/.
CONF = "stack=go\nfast_gate=pwd > root.txt\nfast_gate=echo fast-two\nfull_command=echo full-ran > full.txt\n"
APP_CHANGE = {"app/app.go": APP.replace("// Answer is the answer.\n", "// Answer is the answer. (changed)\n")}


def env_without(name: str) -> Dict[str, str]:
    env = dict(os.environ)
    env.pop(name, None)
    return env


class FastChecksCase(GitCase):
    """A capsule with one task repo: a clone whose origin carries its
    base, so the engine's default base (merge-base HEAD origin/<default>)
    is the base commit."""

    def setUp(self) -> None:
        super().setUp()
        if not (shutil.which("python3") and os.path.exists(ENGINE)):
            self.skipTest("python3 or the engine missing")
        self.capsule = self.new_dir("capsule")
        self.out = os.path.join(self.capsule, "fast-checks.json")

    def task_repo(self, name: str, files: Dict[str, str], change: Dict[str, str]) -> str:
        """A clone at <capsule>/repos/<name> one commit ahead of its
        origin, the change confined to the files the diff names."""
        bare = os.path.join(self.tmp, name + ".git")
        git(self.tmp, "init", "-q", "--bare", "-b", "main", name + ".git")
        clone = Repo(os.path.join(self.capsule, "repos", name), files)
        git(clone.dir, "remote", "add", "origin", bare)
        git(clone.dir, "push", "-q", "origin", "main")
        git(clone.dir, "remote", "set-head", "origin", "-a")
        clone.commit("the change", change)
        return clone.dir

    def run_checks(self, repo: str, env: Optional[Dict[str, str]] = None, extra: Tuple[str, ...] = ()) -> Tuple[int, Dict[str, Any]]:
        """fast_checks.py on the capsule's repo, as a skill runs it. The
        fixture is not a step context: the engine would read an inherited
        PF_CAPSULE (this suite's own run inside a step) and redirect the
        fixture's diff base to that step's fixed target branch — a branch
        the fixture's origin does not carry, so the report falls back to
        the full tier and the scoped phase never runs. The default child
        environment drops it; a caller's env is taken as given."""
        argv = [sys.executable, FAST_CHECKS, "--capsule", self.capsule,
                "--engine", ENGINE, "--deadline", "10m", "--out", self.out]
        if repo:
            argv += ["--repo", repo]
        argv += list(extra)
        c = subprocess.run(argv, capture_output=True, text=True, env=env if env is not None else env_without("PF_CAPSULE"))
        if not os.path.exists(self.out):
            raise AssertionError("fast_checks.py wrote no result file (exit %d): %s" % (c.returncode, c.stderr[-500:]))
        with open(self.out, encoding="utf-8") as f:
            return c.returncode, json.load(f)

    def go_repo(self, conf: str = CONF, change: Optional[Dict[str, str]] = None) -> str:
        return self.task_repo("app", {
            "go.mod": GO_MOD,
            ".polyforge/verify-scope.conf": conf,
            "app/app.go": APP,
            "app/app_test.go": APP_TEST,
        }, change if change is not None else APP_CHANGE)

    def commands_of(self, res: Dict[str, Any]) -> List[Dict[str, Any]]:
        return typing.cast(List[Dict[str, Any]], res["details"]["commands"])


class RootReportTest(FastChecksCase):
    """AC2/AC4/AC5: a change at the repository's own root — the report's
    root is the clone, the fast gates and the scoped selection run there in
    order, the full tail never runs, and the result file records it all."""

    @unittest.skipUnless(HAVE_GO, NEEDS_GO)
    def test_green(self) -> None:
        clone = self.go_repo()
        code, res = self.run_checks("app")
        self.assertEqual(code, 0, res)
        self.assertEqual(schema_errors(SCHEMA, res), [])
        self.assertEqual(res["heads"], {"app": git(clone, "rev-parse", "HEAD")})
        cmds = self.commands_of(res)
        self.assertEqual([c["name"] for c in cmds], ["fast-1", "fast-2", "scoped-1"])
        self.assertEqual([c["phase"] for c in cmds], ["fast", "fast", "scoped"])
        self.assertEqual([c["root"] for c in cmds], ["repos/app"] * 3)
        self.assertIn("go test", cmds[2]["cmd"])
        for c in cmds:
            self.assertNotIn("skipped", c)
            self.assertEqual(c["exit_code"], 0)
            self.assertTrue(c["log"])
            path = c["log"] if os.path.isabs(c["log"]) else os.path.join(self.capsule, c["log"])
            self.assertTrue(os.path.exists(path), c["log"])
        # the command ran in the report's root: the repository's own root
        with open(os.path.join(clone, "root.txt"), encoding="utf-8") as f:
            self.assertEqual(f.read().strip(), clone)
        # the full phase never ran
        self.assertFalse(os.path.exists(os.path.join(clone, "full.txt")))

    @unittest.skipUnless(HAVE_GO, NEEDS_GO)
    def test_the_plan_is_recorded(self) -> None:
        self.go_repo()
        code, res = self.run_checks("app")
        self.assertEqual(code, 0)
        plans = res["details"]["reports"]
        self.assertEqual(len(plans), 1)
        self.assertEqual(plans[0]["root"], "repos/app")
        self.assertEqual(plans[0]["mode"], "scoped")


class RedCheckTest(FastChecksCase):
    """AC4: any non-zero exit is red, and every command still runs."""

    def test_a_failing_command_is_red_and_recorded(self) -> None:
        self.go_repo(conf="stack=go\nfast_gate=exit 3\nfast_gate=echo after\n"
                          "full_command=echo full-ran > full.txt\n")
        code, res = self.run_checks("app")
        self.assertEqual(code, 1)
        self.assertEqual(res["verdict"], "fail")
        cmds = self.commands_of(res)
        self.assertEqual([c["exit_code"] for c in cmds[:2]], [3, 0])
        self.assertIn("exit 3", res["summary"])

    def test_a_declared_timeout_kills_the_command(self) -> None:
        self.go_repo(conf="stack=go\ncheck=slow|fast|sleep 5\ncheck_timeout=slow|2s\n")
        code, res = self.run_checks("app")
        self.assertEqual(code, 1)
        slow = [c for c in self.commands_of(res) if c["name"] == "slow"][0]
        self.assertTrue(slow["timed_out"])
        self.assertNotEqual(slow["exit_code"], 0)


# A test that fails on its first run only (the marker file its failure
# writes) and one that always fails, counting its own runs: the fixtures
# the flaky re-run tests derive every expected value from — the counter
# files' contents and the exit codes, never the implementation.
FLAKY_GATE_TEST = ("package app\n\nimport (\n\t\"os\"\n\t\"testing\"\n)\n\n"
                  "// TestFlakyGate fails on its first run only: the marker its\n"
                  "// failure writes turns the one targeted re-run green.\n"
                  "func TestFlakyGate(t *testing.T) {\n"
                  "\tif _, err := os.Stat(\"flaky-marker\"); err != nil {\n"
                  "\t\tos.WriteFile(\"flaky-marker\", []byte(\"1\"), 0o644)\n"
                  "\t\tt.Fatal(\"the first run fails: the marker now exists\")\n"
                  "\t}\n}\n")
ALWAYS_RED_TEST = ("package app\n\nimport (\n\t\"os\"\n\t\"testing\"\n)\n\n"
                   "// TestAlwaysRed fails and counts its own runs: one first\n"
                   "// run plus exactly one re-run writes two marks.\n"
                   "func TestAlwaysRed(t *testing.T) {\n"
                   "\tf, err := os.OpenFile(\"always-red-runs\", os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)\n"
                   "\tif err != nil {\n"
                   "\t\tt.Fatal(err)\n"
                   "\t}\n"
                   "\tf.WriteString(\"x\")\n"
                   "\t\tf.Close()\n"
                   "\t\tt.Fatal(\"always failing\")\n"
                   "}\n")


class FlakyRerunTest(FastChecksCase):
    """AC1 of the flaky re-run ticket: a failing unit the command's output
    locates is re-run once by the check itself, through verification's own
    rules (`pfstep/rerun` + `pfstep/flaky`, the one implementation); a pass
    is recorded flaky beside the first failure's log, and the command turns
    green only when every failing unit is flaky and the whole command is
    then confirmed — its whole re-run exits 0. A unit still red after its
    one re-run keeps the check red, and a command whose output locates no
    unit is never re-run. Expected values come from the fixtures' own
    marker and counter files, never from the implementation."""

    FLAKY_CONF = "stack=go\nfast_gate=echo fast-one\nfull_command=echo full-ran > full.txt\n"

    def flaky_repo(self, test: str) -> str:
        return self.task_repo("app", {
            "go.mod": GO_MOD,
            ".polyforge/verify-scope.conf": self.FLAKY_CONF,
            "app/app.go": APP,
            "app/app_test.go": test,
        }, {"app/app.go": APP.replace("// Answer is the answer.\n", "// Answer is the answer. (changed)\n")})

    def scoped_of(self, res: Dict[str, Any]) -> Dict[str, Any]:
        scoped = [c for c in self.commands_of(res) if c["phase"] == "scoped"]
        self.assertTrue(scoped, res)
        return scoped[0]

    @unittest.skipUnless(HAVE_GO, NEEDS_GO)
    def test_a_flaky_unit_is_rerun_once_and_the_check_stays_green(self) -> None:
        clone = self.flaky_repo(FLAKY_GATE_TEST)
        code, res = self.run_checks("app")
        self.assertEqual(code, 0, res)
        scoped = self.scoped_of(res)
        self.assertNotEqual(scoped["exit_code"], 0, "the first run failed on its assertion")
        self.assertEqual([u["name"] for u in scoped["units"]], ["TestFlakyGate"])
        u = scoped["units"][0]
        self.assertEqual(u["status"], "flaky")
        self.assertEqual(u["flaky"], "flaky 1/2")
        self.assertTrue(u["rerun_log"], "the passing re-run's log is recorded")
        # the whole command was re-run once and exited 0: the confirmation
        self.assertEqual(scoped["confirmed"], scoped["cmd"])
        # the marker exists: the re-run ran the unit's own test, in the repo
        self.assertTrue(os.path.exists(os.path.join(clone, "app", "flaky-marker")))
        # the flaky unit and its first failure's log are visible in the summary
        self.assertIn("flaky", res["summary"])
        self.assertIn("TestFlakyGate", res["summary"])
        self.assertIn(scoped["log"], res["summary"])

    @unittest.skipUnless(HAVE_GO, NEEDS_GO)
    def test_a_pre_existing_unit_still_red_after_its_one_rerun_turns_the_check_green(self) -> None:
        """polyforge#212: a unit still red after its one re-run is judged on
        the base — this fixture's TestAlwaysRed sits in the base commit and
        fails the same way there, so the check records it pre-existing (its
        class, the baseline and its signature) and confirms the command
        whole in its skip form: exit 0, the gate's pass."""
        clone = self.flaky_repo(ALWAYS_RED_TEST)
        code, res = self.run_checks("app")
        self.assertEqual(code, 0, res)
        scoped = self.scoped_of(res)
        u = scoped["units"][0]
        self.assertEqual(u["status"], "pre_existing")
        self.assertEqual(u["class"], "pre_existing")
        self.assertIn("fails the same way on all 1 base runs", u["detail"])
        self.assertIn("fails the same way on all 1 base runs", u.get("base_detail", ""))
        self.assertEqual(scoped["confirmed"], "GOWORK=off go test -count=1 ./app -skip '^(TestAlwaysRed)$'",
                         "a pre-existing failure is excluded by its skip form")
        with open(os.path.join(clone, "app", "always-red-runs"), encoding="utf-8") as f:
            self.assertEqual(len(f.read()), 2, "the first run plus exactly one re-run (the base run is its own worktree)")

    @unittest.skipUnless(HAVE_GO, NEEDS_GO)
    def test_a_flaky_e2e_suite_rerun_and_the_runners_summary_confirms(self) -> None:
        """AC1's e2e half: an aggregate e2e runner's failing suite re-runs
        once by the runner's own re-run template, a pass records it flaky
        (kind e2e-suite, its first-red log kept), and the runner's closing
        summary proves completion — the command turns green with `complete`,
        never a whole re-run (r1#2)."""
        web = w403_repo({
            "web/package.json": '{"name": "web", "version": "1.0.0", "scripts": {"test:e2e:all": "sh e2e/all.sh"}}\n',
            "web/package-lock.json": '{"name": "web", "lockfileVersion": 3}\n',
            "web/.polyforge/verify-scope.conf":
                "stack=npm\n"
                "e2e_runner=FLAKY_STATE=.flaky-state sh e2e/all.sh --\n"
                "rerun=scoped-1|FLAKY_STATE=.flaky-state sh e2e/all.sh -- {unit}\n"
                "full_command=echo nested-full > nested-full.txt\n",
        })
        files = {
            "go.mod": GO_MOD,
            ".polyforge/verify-scope.conf": self.FLAKY_CONF,
            "app/app.go": APP,
            "app/app_test.go": APP_TEST,
        }
        files.update(web)
        # the change reaches the nested root, and s1's carries: cover it
        clone = self.task_repo("app", files, {"web/lib/a.ts": "export const a = 2;\n"})
        # S1 fails its first run only (the marker file the runner reads)
        with open(os.path.join(clone, "web", "S1_FLAKY"), "w", encoding="utf-8") as f:
            f.write("1")
        code, res = self.run_checks("app")
        self.assertEqual(code, 0, res)
        scoped = [c for c in self.commands_of(res) if c["name"] == "web/scoped-1"][0]
        self.assertNotEqual(scoped["exit_code"], 0, "the first run failed")
        u = scoped["units"][0]
        self.assertEqual(u["kind"], "e2e-suite")
        self.assertEqual(u["name"], "e2e/s1.mjs")
        self.assertEqual(u["status"], "flaky")
        self.assertEqual(u["flaky"], "flaky 1/2")
        self.assertTrue(u["rerun_log"], "the passing re-run's log is recorded")
        # the runner's closing summary is the completion proof: no whole re-run
        self.assertIn("the runner's summary shows all 1 suites it announced settled", scoped["complete"])
        self.assertNotIn("confirmed", scoped)
        self.assertIn("e2e/s1.mjs", res["summary"])
        self.assertIn(scoped["log"], res["summary"])

    def test_a_command_no_unit_locates_is_never_rerun(self) -> None:
        self.go_repo(conf="stack=go\nfast_gate=exit 3\nfast_gate=echo after\n"
                          "full_command=echo full-ran > full.txt\n")
        code, res = self.run_checks("app")
        self.assertEqual(code, 1)
        gate = [c for c in self.commands_of(res) if c["name"] == "fast-1"][0]
        self.assertEqual(gate["exit_code"], 3)
        self.assertEqual([u["kind"] for u in gate["units"]], ["command"])
        self.assertIn("no failure unit could be located", gate["units"][0]["detail"])
        self.assertNotIn("confirmed", gate)


class SkipTest(FastChecksCase):
    """AC2: a command missing its declared prerequisite is skipped with
    the reason recorded, and a skip is not a red check."""

    def test_missing_prerequisites_are_skipped_with_reasons(self) -> None:
        self.go_repo(conf="stack=go\n"
                          "check=absentcmd|fast|echo never\ncheck_requires_cmd=absentcmd|no-such-bin-xyz\n"
                          "check=absentvar|fast|echo never\ncheck_requires_env=absentvar|FAST_CHECKS_TEST_VAR\n")
        code, res = self.run_checks("app", env=env_without("FAST_CHECKS_TEST_VAR"))
        self.assertEqual(code, 0, res)
        by_name = {c["name"]: c for c in self.commands_of(res)}
        for name in ("absentcmd", "absentvar"):
            self.assertTrue(by_name[name]["skipped"], name)
            self.assertIn("no-such-bin-xyz" if name == "absentcmd" else "FAST_CHECKS_TEST_VAR",
                          by_name[name]["skip_reason"], name)


class NestedRootTest(FastChecksCase):
    """AC3 (polyforge#24's scenario): a change confined to a subdirectory
    with its own verify-scope conf — the nested root — runs that root's
    gates in the subdirectory; the same gate run at the repository root,
    the pre-ticket approach, fails in the same scenario."""

    NESTED_FILES = {
        "webapp/.polyforge/verify-scope.conf":
            "stack=npm\nfast_gate=test -f package-lock.json && pwd > nested-root.txt\n",
        "webapp/package.json": '{"name": "webapp", "version": "1.0.0"}\n',
        "webapp/package-lock.json": '{"name": "webapp", "lockfileVersion": 3}\n',
        "webapp/src/x.js": "1\n",
    }

    def nested_repo(self) -> str:
        files = {
            "go.mod": GO_MOD,
            ".polyforge/verify-scope.conf": CONF,
            "app/app.go": APP,
            "app/app_test.go": APP_TEST,
        }
        files.update(self.NESTED_FILES)
        return self.task_repo("app", files, {"webapp/src/x.js": "2\n"})

    def test_a_change_confined_to_the_nested_root_runs_there(self) -> None:
        clone = self.nested_repo()
        code, res = self.run_checks("app")
        self.assertEqual(code, 0, res)
        where = {(c["name"], c["root"]) for c in self.commands_of(res)}
        self.assertIn(("fast-1", "repos/app"), where)
        self.assertIn(("webapp/fast-1", "repos/app/webapp"), where)
        # the nested gate ran in the nested root, and proved it
        with open(os.path.join(clone, "webapp", "nested-root.txt"), encoding="utf-8") as f:
            self.assertEqual(f.read().strip(), os.path.join(clone, "webapp"))
        # the repository root's own gate still ran at the root
        with open(os.path.join(clone, "root.txt"), encoding="utf-8") as f:
            self.assertEqual(f.read().strip(), clone)
        # the full phase never ran
        self.assertFalse(os.path.exists(os.path.join(clone, "full.txt")))
        self.assertEqual([p["root"] for p in res["details"]["reports"]],
                         ["repos/app", "repos/app/webapp"])

    def test_the_pre_ticket_approach_fails_in_the_same_scenario(self) -> None:
        """The same gate, run at the repository root as the model did in
        #24, exits non-zero there: the root has no package-lock.json."""
        clone = self.nested_repo()
        c = subprocess.run(["bash", "-c", "test -f package-lock.json"], cwd=clone, capture_output=True)
        self.assertNotEqual(c.returncode, 0)


MARKER_23 = "^✔ status and elapsed time are in a separate row below command and description$"
LINE_23 = "✔ status and elapsed time are in a separate row below command and description (6.212729ms)"


class CheckUnitsTest(FastChecksCase):
    """AC6 (polyforge#23's lesson): recording a unit checks its marker
    against its run's output on the spot, with verification's own rules —
    the #23 marker (anchored $ against node --test's elapsed-time suffix)
    is judged red and the artifact names the closest output line."""

    def units_file(self, units: List[Dict[str, Any]]) -> str:
        p = os.path.join(self.capsule, "artifacts", "build", "units.json")
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, "w", encoding="utf-8") as f:
            json.dump(units, f)
        return p

    def unit(self, id: str, marker: str, argv: List[str], cwd: str = ".") -> Dict[str, Any]:
        return {"id": id, "test_commit": "", "impl_commit": "",
                "run": {"repo": "app", "cwd": cwd, "argv": argv}, "marker": marker}

    def run_units(self, units: List[Dict[str, Any]], extra: Tuple[str, ...] = ()) -> Tuple[int, Dict[str, Any]]:
        if not os.path.isdir(os.path.join(self.capsule, "repos", "app")):
            self.go_repo()
        return self.run_checks("", extra=("--check-units", self.units_file(units), *extra))

    def test_the_23_marker_is_red_with_the_closest_line(self) -> None:
        code, res = self.run_units([
            self.unit("u1", MARKER_23, ["sh", "-c", "echo 'a plain unrelated output line'; echo '%s'" % LINE_23]),
        ])
        self.assertEqual(code, 1, res)
        self.assertEqual(res["verdict"], "fail")
        u = res["details"]["units"][0]
        self.assertEqual(u["id"], "u1")
        self.assertFalse(u["passed"])
        self.assertEqual(u["exit_code"], 0)
        self.assertEqual(u["closest_line"], LINE_23)
        self.assertIn("no output line matches", u["why"])
        self.assertIn(MARKER_23, u["why"])
        self.assertIn("u1", res["summary"])

    def test_a_matching_marker_passes(self) -> None:
        code, res = self.run_units([
            self.unit("u1", "^✔ status and elapsed time are in a separate row below command and description \\(",
                      ["sh", "-c", "echo '%s'" % LINE_23]),
        ])
        self.assertEqual(code, 0, res)
        u = res["details"]["units"][0]
        self.assertTrue(u["passed"])
        self.assertEqual(u["why"], "")
        self.assertNotIn("closest_line", u)

    def test_broken_markers_are_red_without_running(self) -> None:
        for marker, why in (("", "names no marker"), (".*", "matches the empty string"),
                           ("^--- PASS: TestAnswer (", "is not a regexp")):
            with self.subTest(marker=marker or "(empty)"):
                code, res = self.run_units([self.unit("u1", marker, ["sh", "-c", "echo should-not-run"])])
                self.assertEqual(code, 1)
                u = res["details"]["units"][0]
                self.assertFalse(u["passed"])
                self.assertIn(why, u["why"])
                self.assertNotIn("exit_code", u, "a broken marker never runs")

    def test_a_run_that_cannot_run_as_written_is_red(self) -> None:
        for cwd, argv, why in (("no/such/dir", ["true"], "no directory"),
                               (".", [], "no argv")):
            with self.subTest(why=why):
                code, res = self.run_units([self.unit("u1", "^x", argv, cwd=cwd)])
                self.assertEqual(code, 1)
                u = res["details"]["units"][0]
                self.assertFalse(u["passed"])
                self.assertIn(why, u["why"])

    def test_a_unit_naming_a_repo_the_capsule_does_not_carry_is_red(self) -> None:
        unit = {"id": "u1", "test_commit": "", "impl_commit": "",
                "run": {"repo": "nonesuch", "cwd": ".", "argv": ["true"]}, "marker": "^x"}
        code, res = self.run_units([unit])
        self.assertEqual(code, 1, res)
        u = res["details"]["units"][0]
        self.assertFalse(u["passed"])
        self.assertIn("nonesuch", u["why"])

    def test_the_unit_filter_checks_one_unit(self) -> None:
        code, res = self.run_units([
            self.unit("u1", "^PASS23 ", ["sh", "-c", "echo 'PASS23 one'"]),
            self.unit("u2", "^PASS23 ", ["sh", "-c", "echo 'PASS23 two'"]),
        ], extra=("--unit", "u2"))
        self.assertEqual(code, 0, res)
        self.assertEqual([u["id"] for u in res["details"]["units"]], ["u2"])

    def test_an_unusable_units_file_is_not_judged(self) -> None:
        self.go_repo()
        p = os.path.join(self.capsule, "units.json")
        with open(p, "w", encoding="utf-8") as f:
            f.write("not json")
        code, res = self.run_checks("", extra=("--check-units", p))
        self.assertEqual(code, 2)


# A recorded run that counts itself in ./ucount and is red until its
# counter reaches the given mark (or always red, still counting): the
# fixture the --check-units flaky policy tests derive every expected value
# from — the counter file's own contents.
def counting_argv(mark: int, always: bool = False) -> List[str]:
    if always:
        return ["bash", "-c",
                "n=$(cat ucount 2>/dev/null || echo 0); n=$((n+1)); echo $n > ucount; exit 1"]
    return ["bash", "-c",
            "n=$(cat ucount 2>/dev/null || echo 0); n=$((n+1)); echo $n > ucount; "
            "test \"$n\" -ge %d && echo U2PASS || exit 1" % mark]


class FlakyCheckUnitsTest(CheckUnitsTest):
    """AC1's --check-units half, as the owner's ruling scopes it: a red
    unit declared pre_existing_red (its test predates the lane) is re-run
    once, verification's own recorded-run policy — a pass records it flaky
    and passes; a unit this lane just wrote is never re-run here: red it
    stays, a pass on a re-run would not count. Expected values come from
    the fixtures' own counter files and exit codes, never the
    implementation."""

    def pre_existing(self, id: str, marker: str, argv: List[str]) -> Dict[str, Any]:
        unit = self.unit(id, marker, argv)
        unit["pre_existing_red"] = True
        return unit

    def run_count(self) -> int:
        clone = os.path.join(self.capsule, "repos", "app")
        try:
            with open(os.path.join(clone, "ucount"), encoding="utf-8") as f:
                return int(f.read().strip())
        except OSError:
            return 0

    def test_a_pre_existing_red_unit_rerun_pass_is_flaky(self) -> None:
        code, res = self.run_units([self.pre_existing("u2a", "^U2PASS$", counting_argv(2))])
        self.assertEqual(code, 0, res)
        u = res["details"]["units"][0]
        self.assertTrue(u["passed"])
        self.assertTrue(u["flaky"], "the pass came on the re-run: flaky")
        self.assertTrue(u["log"], "the first failure's log stays")
        self.assertTrue(u["rerun_log"], "the passing re-run's log is recorded")
        self.assertEqual(self.run_count(), 2, "the first run plus exactly one re-run")
        self.assertIn("flaky", res["summary"])
        self.assertIn("u2a", res["summary"])
        self.assertIn(u["log"], res["summary"])

    def test_a_unit_this_lane_just_wrote_is_never_rerun(self) -> None:
        code, res = self.run_units([self.unit("u2b", "^NEVERU2B$", counting_argv(2, always=True))])
        self.assertEqual(code, 1, res)
        u = res["details"]["units"][0]
        self.assertFalse(u["passed"])
        self.assertNotIn("flaky", u)
        self.assertNotIn("rerun_log", u, "no re-run ever happened")
        self.assertIn("not re-run", u["why"], "the why names the policy")
        self.assertEqual(self.run_count(), 1, "exactly one run: never re-run")

    def test_a_pre_existing_red_unit_still_red_after_its_one_rerun(self) -> None:
        code, res = self.run_units([self.pre_existing("u2c", "^U2PASS$", counting_argv(2, always=True))])
        self.assertEqual(code, 1, res)
        u = res["details"]["units"][0]
        self.assertFalse(u["passed"])
        self.assertNotIn("flaky", u)
        self.assertTrue(u["rerun_log"], "the re-run happened and its log is recorded")
        self.assertEqual(self.run_count(), 2, "the first run plus exactly one re-run")


class UnitLimitTest(CheckUnitsTest):
    """AC2's --check-units half: a recorded unit's run is bounded by its
    self-reported `timeout` (a Go duration), else the 10m default; a run
    killed at its limit is an evidence problem naming the limit — a
    red-state run must exit non-zero within its limit, never hang.
    Expected values come from the fixtures' own exit behaviour and the
    literal limits, never the implementation."""

    def test_a_run_killed_at_its_self_reported_limit_is_an_evidence_problem(self) -> None:
        unit = self.unit("u3a", "^NEVERU3$", ["bash", "-c", "sleep 30"])
        unit["timeout"] = "2s"
        code, res = self.run_units([unit])
        self.assertEqual(code, 1, res)
        u = res["details"]["units"][0]
        self.assertTrue(u["timed_out"])
        self.assertIn("killed at its time limit (2s)", u["why"])
        self.assertIn("did not exit non-zero within the limit", u["why"])

    def test_a_self_reported_limit_below_the_default_kills_the_run(self) -> None:
        unit = self.unit("u3b", "^U3PASS$", ["bash", "-c", "sleep 1; echo U3PASS"])
        unit["timeout"] = "1ms"
        code, res = self.run_units([unit])
        self.assertEqual(code, 1, res)
        u = res["details"]["units"][0]
        self.assertTrue(u["timed_out"])
        self.assertIn("killed at its time limit (1ms)", u["why"])

    def test_an_invalid_self_reported_timeout_makes_the_file_unusable(self) -> None:
        # a usage error's message names the timeout and its rule on stderr,
        # never the result's summary (r1#N2)
        self.go_repo()
        unit = self.unit("u3c", "^X$", ["true"])
        unit["timeout"] = "abc"
        p = self.units_file([unit])
        argv = [sys.executable, FAST_CHECKS, "--capsule", self.capsule, "--engine", ENGINE,
                "--deadline", "10m", "--out", self.out, "--check-units", p]
        c = subprocess.run(argv, capture_output=True, text=True)
        self.assertEqual(c.returncode, 2)
        self.assertIn("timeout", c.stderr)
        self.assertIn("Go duration", c.stderr)


class FullPhaseNeverRunsTest(FastChecksCase):
    """AC2 (review r1 #1): a report that falls back to the full tier — a
    stack config file changed — never has its full-phase commands run:
    only the fast gates execute, and the run stays green."""

    def test_a_root_report_falling_back_to_full_runs_fast_only(self) -> None:
        clone = self.task_repo("app", {
            "go.mod": GO_MOD,
            ".polyforge/verify-scope.conf":
                "stack=go\nfast_gate=echo fast-one\nfull_command=echo full-ran > full.txt\n",
            "app/app.go": APP,
            "app/app_test.go": APP_TEST,
        }, {"go.mod": GO_MOD + "\n// touched in the change\n"})
        code, res = self.run_checks("app")
        self.assertEqual(code, 0, res)
        self.assertEqual(res["details"]["reports"][0]["mode"], "full")
        cmds = self.commands_of(res)
        self.assertTrue(cmds)
        for c in cmds:
            self.assertEqual(c["phase"], "fast", c)
        self.assertFalse(os.path.exists(os.path.join(clone, "full.txt")), "the full phase ran")

    def test_a_nested_report_falling_back_to_full_runs_fast_only(self) -> None:
        files = {
            "go.mod": GO_MOD,
            ".polyforge/verify-scope.conf": CONF,
            "app/app.go": APP,
            "app/app_test.go": APP_TEST,
            "webapp/.polyforge/verify-scope.conf":
                "stack=npm\nfast_gate=test -f package-lock.json && pwd > nested-root.txt\n"
                "full_command=echo nested-full > nested-full.txt\n",
            "webapp/package.json": '{"name": "webapp", "version": "1.0.0"}\n',
            "webapp/package-lock.json": '{"name": "webapp", "lockfileVersion": 3}\n',
        }
        clone = self.task_repo("app", files, {"webapp/package.json": '{"name": "webapp", "version": "1.0.1"}\n'})
        code, res = self.run_checks("app")
        self.assertEqual(code, 0, res)
        nested = [c for c in self.commands_of(res) if c["root"] == "repos/app/webapp"]
        self.assertTrue(nested, "the nested root is planned")
        for c in nested:
            self.assertEqual(c["phase"], "fast", c)
        with open(os.path.join(clone, "webapp", "nested-root.txt"), encoding="utf-8") as f:
            self.assertEqual(f.read().strip(), os.path.join(clone, "webapp"))
        self.assertFalse(os.path.exists(os.path.join(clone, "webapp", "nested-full.txt")), "the nested full phase ran")
        self.assertFalse(os.path.exists(os.path.join(clone, "full.txt")), "the root full phase ran")


class DefaultTierTest(FastChecksCase):
    """AC5 (review r1 #2): the engine's default report — the one the model
    ran by hand before, no --light — so a root-level change on a
    forced-full path runs its fast gates and nothing more, exactly as
    before; and the #24 shape still works: a change confined to a nested
    root runs that root's gates in the subdirectory even though the root
    report answered full."""

    def test_a_forced_full_root_change_runs_its_fast_gates_and_nothing_more(self) -> None:
        clone = self.task_repo("app", {
            "go.mod": GO_MOD,
            ".polyforge/verify-scope.conf":
                "stack=go\nforced_full=app\nforced_full=app/*\nfast_gate=pwd > root.txt\n"
                "full_command=echo full-ran > full.txt\n",
            "app/app.go": APP,
            "app/app_test.go": APP_TEST,
        }, APP_CHANGE)
        code, res = self.run_checks("app")
        self.assertEqual(code, 0, res)
        self.assertEqual(res["details"]["reports"][0]["mode"], "full")
        cmds = self.commands_of(res)
        self.assertTrue(cmds)
        for c in cmds:
            self.assertEqual(c["phase"], "fast", c)
        self.assertTrue(os.path.exists(os.path.join(clone, "root.txt")))
        self.assertFalse(os.path.exists(os.path.join(clone, "full.txt")), "the full phase ran")

    def test_a_nested_root_change_still_runs_there_when_the_root_report_is_full(self) -> None:
        files = {
            "go.mod": GO_MOD,
            ".polyforge/verify-scope.conf":
                "stack=go\nforced_full=webapp\nforced_full=webapp/*\nfast_gate=pwd > root.txt\n"
                "full_command=echo full-ran > full.txt\n",
            "app/app.go": APP,
            "app/app_test.go": APP_TEST,
            "webapp/.polyforge/verify-scope.conf":
                "stack=npm\nfast_gate=test -f package-lock.json && pwd > nested-root.txt\n",
            "webapp/package.json": '{"name": "webapp", "version": "1.0.0"}\n',
            "webapp/package-lock.json": '{"name": "webapp", "lockfileVersion": 3}\n',
            "webapp/src/x.js": "1\n",
        }
        clone = self.task_repo("app", files, {"webapp/src/x.js": "2\n"})
        code, res = self.run_checks("app")
        self.assertEqual(code, 0, res)
        self.assertEqual(res["details"]["reports"][0]["mode"], "full",
                         "the root conf forces the full tier for every webapp/ path")
        where = {(c["name"], c["root"]) for c in self.commands_of(res)}
        self.assertIn(("webapp/fast-1", "repos/app/webapp"), where)
        with open(os.path.join(clone, "webapp", "nested-root.txt"), encoding="utf-8") as f:
            self.assertEqual(f.read().strip(), os.path.join(clone, "webapp"))
        self.assertFalse(os.path.exists(os.path.join(clone, "full.txt")), "the full phase ran")


# The reuse fixtures (polyforge#182): gates that count their own runs in
# one file OUTSIDE the clone — a counter inside the repository would change
# the working tree and the reuse key with it. The counts are the tests'
# own expected values, never the implementation's output.
def counting_conf(counts: str) -> str:
    return ("stack=go\n"
            "fast_gate=echo fast-one >> %s\n"
            "fast_gate=echo fast-two >> %s\n"
            "scoped_command=app/*|echo scoped >> %s\n" % (counts, counts, counts))


class RepoReuseTest(FastChecksCase):
    """AC1's core: the --repo run reuses the previous run's green command
    when its key — the command text, its root's subtree tree hash of the
    working tree, its declared prerequisites — is unchanged: the entry is
    recorded `reused` and not executed, its evidence (the original log
    path, exit code 0) kept; a changed root subtree runs the command
    again. Expected values come from the counting fixtures' own files and
    the logs' own bytes, never the implementation."""

    def counting_repo(self, conf: Optional[str] = None) -> Tuple[str, str]:
        """A repo whose two fast gates and one scoped command append to one
        counting file outside the clone; the change keeps the scoped
        command selected."""
        self.counts = os.path.join(self.tmp, "gate-runs")
        files = {
            "go.mod": GO_MOD,
            ".polyforge/verify-scope.conf": conf if conf is not None else counting_conf(self.counts),
            "app/app.go": APP,
            "app/app_test.go": APP_TEST,
        }
        clone = self.task_repo("app", files, APP_CHANGE)
        return clone, self.counts

    def runs_of(self, counts: str) -> List[str]:
        try:
            with open(counts, encoding="utf-8") as f:
                return f.read().splitlines()
        except OSError:
            return []

    def log_abs(self, res: Dict[str, Any], entry: Dict[str, Any]) -> str:
        path = entry["log"]
        return path if os.path.isabs(path) else os.path.join(self.capsule, path)

    def log_bytes(self, res: Dict[str, Any], entry: Dict[str, Any]) -> str:
        with open(self.log_abs(res, entry), encoding="utf-8") as f:
            return f.read()

    @unittest.skipUnless(HAVE_GO, NEEDS_GO)
    def test_an_unchanged_root_reuses_the_green_run(self) -> None:
        clone, counts = self.counting_repo()
        code, first = self.run_checks("app")
        self.assertEqual(code, 0, first)
        self.assertEqual(len(self.runs_of(counts)), 3, "the first run executed every command")
        first_logs = {c["name"]: self.log_bytes(first, c) for c in self.commands_of(first)}
        code, second = self.run_checks("app")
        self.assertEqual(code, 0, second)
        # the recorded first red: a command whose key did not change is
        # reused, not executed — the counting file still holds three runs
        self.assertEqual(len(self.runs_of(counts)), 3,
                         "the second run executed a command whose key did not change")
        self.assertEqual([c["name"] for c in self.commands_of(second)],
                         [c["name"] for c in self.commands_of(first)])
        for c in self.commands_of(second):
            self.assertTrue(c.get("reused"), "%s must be recorded reused" % c["name"])
            self.assertEqual(c.get("exit_code"), 0, c)
            # the original log path is kept, and its content was not overwritten
            self.assertEqual(c["log"], [f["log"] for f in self.commands_of(first) if f["name"] == c["name"]][0])
            self.assertEqual(self.log_bytes(second, c), first_logs[c["name"]],
                             "the reused entry's original log was overwritten")

    @unittest.skipUnless(HAVE_GO, NEEDS_GO)
    def test_a_changed_root_subtree_reruns(self) -> None:
        clone, counts = self.counting_repo()
        code, first = self.run_checks("app")
        self.assertEqual(code, 0, first)
        self.assertEqual(len(self.runs_of(counts)), 3)
        # a committed change in the repository moves the whole-tree hash
        # (the repo root's key counts every nested root too, the owner's
        # Q2): every command runs again — a comment change keeps the
        # scoped go test green
        write(clone, {"app/app.go": APP.replace("// Answer is the answer.", "// Answer is the answer. (twice)")})
        git(clone, "add", "-A")
        git(clone, "commit", "-q", "-m", "change the tree")
        code, second = self.run_checks("app")
        self.assertEqual(code, 0, second)
        self.assertEqual(len(self.runs_of(counts)), 6,
                         "a changed root subtree must re-run, not reuse")
        for c in self.commands_of(second):
            self.assertFalse(c.get("reused"), c)
            self.assertNotIn("carried", c)


class RepoReuseBoundaryTest(FastChecksCase):
    """AC1's boundaries: any change of the key's dimensions — the root
    subtree, the command text, the declared prerequisites — re-runs, and
    so does a previous red, timed-out or never-started result; uncommitted
    edits move the key like committed ones; a nested root's green run
    survives a change outside it, while the repository root's key counts
    the whole tree (the owner's Q2: never a missed re-run); a green entry
    of a root or command this run never planned is carried. Expected
    values come from the counting fixtures' own files and the previous
    result file the test rewrites itself, never the implementation."""

    def plain_repo(self, conf: str, change: Optional[Dict[str, str]] = None) -> Tuple[str, str]:
        """A repo whose gates count into one file outside the clone, the
        change at notes/ (no package test is selected: the gates are the
        whole plan)."""
        self.counts = os.path.join(self.tmp, "gate-runs")
        counts = self.counts
        files = {
            "go.mod": GO_MOD,
            ".polyforge/verify-scope.conf": conf % {"counts": counts},
            "notes/x.txt": "x\n",
        }
        clone = self.task_repo("app", files, change if change is not None else {"notes/x.txt": "x (changed)\n"})
        return clone, counts

    def runs_of(self, counts: str) -> List[str]:
        try:
            with open(counts, encoding="utf-8") as f:
                return f.read().splitlines()
        except OSError:
            return []

    def rewrite_previous(self, name: str, field: str, value: Any) -> None:
        """One field of one command's entry in the previous result file —
        the key dimension the test varies, the tree untouched."""
        with open(self.out, encoding="utf-8") as f:
            doc = json.load(f)
        for e in doc["details"]["commands"]:
            if e.get("name") == name:
                e[field] = value
        with open(self.out, "w", encoding="utf-8") as f:
            json.dump(doc, f)

    def gate_conf(self, *gates: str) -> str:
        return "stack=go\n" + "".join("fast_gate=%s\n" % g for g in gates)

    def test_a_prereq_declaration_change_reruns(self) -> None:
        clone, counts = self.plain_repo(
            self.gate_conf("echo g1 >> %(counts)s", "echo g2 >> %(counts)s"))
        del clone
        code, first = self.run_checks("app")
        self.assertEqual(code, 0, first)
        self.assertEqual(len(self.runs_of(counts)), 2)
        # the same tree, a differently declared prerequisite: the key
        # changed, the command runs again (the declarations are the key,
        # never the values they name)
        self.rewrite_previous("fast-1", "prereq_key", '{"cmd": [], "env": ["CHANGED_VAR"]}')
        code, second = self.run_checks("app")
        self.assertEqual(code, 0, second)
        by_name = {c["name"]: c for c in self.commands_of(second)}
        self.assertNotIn("reused", by_name["fast-1"], "a changed declaration must re-run")
        self.assertTrue(by_name["fast-2"].get("reused"))
        self.assertEqual(self.runs_of(counts).count("g1"), 2)
        self.assertEqual(self.runs_of(counts).count("g2"), 1)

    def test_a_command_text_change_reruns(self) -> None:
        clone, counts = self.plain_repo(
            self.gate_conf("echo g1 >> %(counts)s", "echo g2 >> %(counts)s"))
        del clone
        code, first = self.run_checks("app")
        self.assertEqual(code, 0, first)
        # the same tree, a differently spelled command: the key changed
        self.rewrite_previous("fast-1", "cmd", "echo g1-renamed >> somewhere")
        code, second = self.run_checks("app")
        self.assertEqual(code, 0, second)
        by_name = {c["name"]: c for c in self.commands_of(second)}
        self.assertNotIn("reused", by_name["fast-1"], "a changed command text must re-run")
        self.assertTrue(by_name["fast-2"].get("reused"))
        self.assertEqual(self.runs_of(counts).count("g1"), 2)

    def test_a_previous_red_result_reruns(self) -> None:
        clone, counts = self.plain_repo(
            self.gate_conf("echo r1 >> %(counts)s; exit 3", "echo r2 >> %(counts)s"))
        del clone
        code, first = self.run_checks("app")
        self.assertEqual(code, 1, first)
        code, second = self.run_checks("app")
        self.assertEqual(code, 1, second)
        by_name = {c["name"]: c for c in self.commands_of(second)}
        self.assertEqual(by_name["fast-1"]["exit_code"], 3)
        self.assertNotIn("reused", by_name["fast-1"], "a red result is never reuse evidence")
        self.assertEqual(self.runs_of(counts).count("r1"), 2, "the red command ran again")

    def test_a_previous_timeout_reruns(self) -> None:
        clone, counts = self.plain_repo(
            "stack=go\ncheck=slow|fast|sleep 5\ncheck_timeout=slow|2s\n")
        del clone
        code, first = self.run_checks("app")
        self.assertEqual(code, 1, first)
        code, second = self.run_checks("app")
        self.assertEqual(code, 1, second)
        slow = [c for c in self.commands_of(second) if c["name"] == "slow"][0]
        self.assertTrue(slow["timed_out"])
        self.assertNotIn("reused", slow, "a killed result is never reuse evidence")

    def test_uncommitted_edits_move_the_key(self) -> None:
        clone, counts = self.plain_repo(self.gate_conf("echo u1 >> %(counts)s"))
        code, first = self.run_checks("app")
        self.assertEqual(code, 0, first)
        self.assertEqual(len(self.runs_of(counts)), 1)
        # an untracked, unignored file is part of the working tree: the
        # key moves without any commit
        write(clone, {"notes/uncommitted.txt": "new\n"})
        code, second = self.run_checks("app")
        self.assertEqual(code, 0, second)
        self.assertEqual(len(self.runs_of(counts)), 2, "an uncommitted edit must re-run")
        self.assertNotIn("reused", self.commands_of(second)[0])

    def test_unselected_green_entries_are_carried(self) -> None:
        clone, counts = self.plain_repo(
            self.gate_conf("echo g1 >> %(counts)s", "echo g2 >> %(counts)s"))
        code, first = self.run_checks("app")
        self.assertEqual(code, 0, first)
        g2_log = [c["log"] for c in self.commands_of(first) if c["name"] == "fast-2"][0]
        # the conf drops the second gate and adds a third: g1 re-runs (the
        # tree moved), g3 runs, g2's green record is carried — not dropped
        write(clone, {".polyforge/verify-scope.conf":
                      self.gate_conf("echo g1 >> %(counts)s", "echo g3 >> %(counts)s") % {"counts": counts}})
        git(clone, "add", "-A")
        git(clone, "commit", "-q", "-m", "swap the second gate for a third")
        code, second = self.run_checks("app")
        self.assertEqual(code, 0, second)
        by_cmd = {c["cmd"]: c for c in self.commands_of(second)}
        self.assertNotIn("reused", by_cmd["echo g1 >> %s" % counts])
        self.assertIn("echo g2 >> %s" % counts, by_cmd,
                      "the unselected green entry stays in the file")
        carried = by_cmd["echo g2 >> %s" % counts]
        self.assertTrue(carried.get("carried"), "the unselected green entry stays in the file")
        self.assertEqual(carried["exit_code"], 0)
        self.assertEqual(carried["log"], g2_log, "the carried entry keeps its original log path")
        self.assertNotIn("carried", by_cmd["echo g3 >> %s" % counts])
        self.assertEqual(self.runs_of(counts).count("g1"), 2)
        self.assertEqual(self.runs_of(counts).count("g3"), 1)

    def test_a_nested_root_survives_a_change_outside_it(self) -> None:
        counts = os.path.join(self.tmp, "gate-runs")
        files = {
            "go.mod": GO_MOD,
            ".polyforge/verify-scope.conf":
                "stack=go\nfast_gate=echo root-one >> %s\n" % counts,
            "app/app.go": APP,
            "app/app_test.go": APP_TEST,
            "webapp/.polyforge/verify-scope.conf":
                "stack=npm\nfast_gate=echo nested-one >> %s\n" % counts,
            "webapp/package.json": '{"name": "webapp", "version": "1.0.0"}\n',
            "webapp/package-lock.json": '{"name": "webapp", "lockfileVersion": 3}\n',
            "webapp/src/x.js": "1\n",
        }
        clone = self.task_repo("app", files, {
            "app/app.go": APP.replace("// Answer is the answer.\n", "// Answer is the answer. (changed)\n"),
            "webapp/src/x.js": "2\n"})
        code, first = self.run_checks("app")
        self.assertEqual(code, 0, first)
        self.assertEqual(self.runs_of(counts).count("root-one"), 1)
        self.assertEqual(self.runs_of(counts).count("nested-one"), 1)
        # a change outside the nested root: the nested subtree is
        # unchanged (its green run is reused), the repository root's key
        # counts the whole tree (Q2) and re-runs
        write(clone, {"notes/root-only.txt": "edit\n"})
        git(clone, "add", "-A")
        git(clone, "commit", "-q", "-m", "a root-only change")
        code, second = self.run_checks("app")
        self.assertEqual(code, 0, second)
        by_name = {c["name"]: c for c in self.commands_of(second)}
        self.assertNotIn("reused", by_name["fast-1"],
                         "the repository root's key counts the whole tree, nested roots included")
        self.assertTrue(by_name["webapp/fast-1"].get("reused"),
                        "a change outside the nested root keeps its green run")
        self.assertEqual(self.runs_of(counts).count("root-one"), 2)
        self.assertEqual(self.runs_of(counts).count("nested-one"), 1)


class RepoReuseTrackedIgnoredTest(FastChecksCase):
    """已跟踪文件即使匹配忽略规则，其修改也必须使旧绿结果失效。"""

    def test_tracked_ignored_file_changes_invalidate_reuse(self) -> None:
        counts = os.path.join(self.tmp, "tracked-ignored-runs")
        clone = self.task_repo("app", {
            "go.mod": GO_MOD,
            ".polyforge/verify-scope.conf": "stack=go\nfast_gate=echo ran >> %s\n" % counts,
            "notes/input.txt": "before\n",
        }, {".gitignore": "notes/input.txt\n"})
        code, first = self.run_checks("app")
        self.assertEqual(code, 0, first)
        # 期望来自命令自己的执行计数；索引不应被快检改写。
        index_before = git(clone, "write-tree")
        write(clone, {"notes/input.txt": "after\n"})
        code, second = self.run_checks("app")
        self.assertEqual(code, 0, second)
        with open(counts, encoding="utf-8") as f:
            self.assertEqual(len(f.read().splitlines()), 2,
                             "已跟踪但匹配忽略规则的文件变化后，命令必须重新执行")
        self.assertNotIn("reused", self.commands_of(second)[0])
        self.assertEqual(git(clone, "write-tree"), index_before,
                         "快检不得改写仓库自己的索引")


class RepoReuseCarrySummaryTest(FastChecksCase):
    """收窄检查范围后，复用条目与保留条目按本次动作分别计数。"""

    @unittest.skipUnless(HAVE_GO, NEEDS_GO)
    def test_carried_reused_entries_are_counted_once(self) -> None:
        counts = os.path.join(self.tmp, "carry-summary-runs")
        self.task_repo("app", {
            "go.mod": GO_MOD,
            ".polyforge/verify-scope.conf": counting_conf(counts),
            "app/app.go": APP,
            "app/app_test.go": APP_TEST,
        }, APP_CHANGE)
        for _ in range(2):
            code, res = self.run_checks("app")
            self.assertEqual(code, 0, res)
        code, narrowed = self.run_checks("app", extra=("--phase", "fast", "--root", "."))
        self.assertEqual(code, 0, narrowed)
        self.assertIn("0 command(s) ran", narrowed["summary"],
                      "保留的旧复用条目不能同时计作本次复用，造成负执行数")
        self.assertIn("2 reused", narrowed["summary"])
        # 两条 scoped：配置的计数命令，以及 Go 分析器选出的 app 包测试。
        self.assertIn("2 carried over", narrowed["summary"])
        with open(counts, encoding="utf-8") as f:
            self.assertEqual(len(f.read().splitlines()), 3)


class PhaseRootTest(FastChecksCase):
    """AC2's entry point: `--phase fast` narrows the per-unit bar to the
    fast commands and a repeatable `--root <dir>` to the named engine
    roots (. is the repository's own root, a nested root its directory);
    the roots a narrowed run never asks keep their green entries carried;
    without the flags the default report's fast and scoped commands of
    every reached root run, and the close modes and --check-units refuse
    the new flags. Expected values come from the counting fixtures' own
    files, never the implementation."""

    def phase_repo(self) -> Tuple[str, str]:
        """A plain repo whose two fast gates and one scoped command count
        into one file outside the clone (u1's counting shape)."""
        self.counts = os.path.join(self.tmp, "gate-runs")
        clone = self.task_repo("app", {
            "go.mod": GO_MOD,
            ".polyforge/verify-scope.conf": counting_conf(self.counts),
            "app/app.go": APP,
            "app/app_test.go": APP_TEST,
        }, APP_CHANGE)
        return clone, self.counts

    def nested_repo(self) -> Tuple[str, str]:
        """One repository root (a counting fast gate) and one nested root
        (a counting fast gate); the change reaches both, and the root
        report answers full for the nested root's paths (the #24 shape),
        so each root contributes its fast gate."""
        self.counts = os.path.join(self.tmp, "gate-runs")
        counts = self.counts
        files = {
            "go.mod": GO_MOD,
            ".polyforge/verify-scope.conf":
                "stack=go\nfast_gate=echo root-one >> %s\n" % counts,
            "app/app.go": APP,
            "app/app_test.go": APP_TEST,
            "webapp/.polyforge/verify-scope.conf":
                "stack=npm\nfast_gate=echo nested-one >> %s\n" % counts,
            "webapp/package.json": '{"name": "webapp", "version": "1.0.0"}\n',
            "webapp/package-lock.json": '{"name": "webapp", "lockfileVersion": 3}\n',
            "webapp/src/x.js": "1\n",
        }
        clone = self.task_repo("app", files, {
            "app/app.go": APP.replace("// Answer is the answer.\n", "// Answer is the answer. (changed)\n"),
            "webapp/src/x.js": "2\n"})
        return clone, counts

    def runs_of(self, counts: str) -> List[str]:
        try:
            with open(counts, encoding="utf-8") as f:
                return f.read().splitlines()
        except OSError:
            return []

    def test_phase_fast_runs_no_scoped_command(self) -> None:
        clone, counts = self.phase_repo()
        del clone
        code, res = self.run_checks("app", extra=("--phase", "fast"))
        self.assertEqual(code, 0, res)
        cmds = self.commands_of(res)
        self.assertTrue(cmds)
        for c in cmds:
            self.assertEqual(c["phase"], "fast", "the per-unit bar runs no scoped command: %s" % c)
        self.assertNotIn("scoped", self.runs_of(counts), "a scoped command executed")

    def test_root_dot_runs_only_the_repository_root(self) -> None:
        clone, counts = self.nested_repo()
        del clone
        code, res = self.run_checks("app", extra=("--root", "."))
        self.assertEqual(code, 0, res)
        cmds = self.commands_of(res)
        self.assertTrue(cmds)
        for c in cmds:
            self.assertEqual(c["root"], "repos/app", c)
        self.assertNotIn("nested-one", self.runs_of(counts), "a nested root's command executed")

    def test_root_nested_runs_only_the_named_root(self) -> None:
        clone, counts = self.nested_repo()
        del clone
        code, res = self.run_checks("app", extra=("--root", "webapp"))
        self.assertEqual(code, 0, res)
        cmds = self.commands_of(res)
        self.assertTrue(cmds)
        for c in cmds:
            self.assertEqual(c["root"], "repos/app/webapp", c)
        self.assertEqual([r["root"] for r in res["details"]["reports"]], ["repos/app/webapp"])
        self.assertNotIn("root-one", self.runs_of(counts), "the repository root's command executed")

    def test_a_narrowed_run_carries_the_other_roots_green(self) -> None:
        clone, counts = self.nested_repo()
        code, first = self.run_checks("app")
        self.assertEqual(code, 0, first)
        root_log = {c["log"] for c in self.commands_of(first) if c["root"] == "repos/app"}
        self.assertTrue(root_log)
        # the per-unit shape: only the touched nested root, fast only — the
        # repository root's green entry stays in the file, carried
        code, second = self.run_checks("app", extra=("--phase", "fast", "--root", "webapp"))
        self.assertEqual(code, 0, second)
        by_root: Dict[str, List[Dict[str, Any]]] = {}
        for c in self.commands_of(second):
            by_root.setdefault(c["root"], []).append(c)
        self.assertEqual(set(by_root), {"repos/app", "repos/app/webapp"})
        self.assertTrue(by_root["repos/app/webapp"][0].get("reused"))
        carried = by_root["repos/app"]
        for c in carried:
            self.assertTrue(c.get("carried"), "the root this run never asked keeps its green entry: %s" % c)
            self.assertEqual(c["exit_code"], 0)
            self.assertIn(c["log"], root_log, "the carried entry keeps its original log path")
        # nothing executed: the counting files hold the first run's runs only
        self.assertEqual(self.runs_of(counts).count("root-one"), 1)
        self.assertEqual(self.runs_of(counts).count("nested-one"), 1)

    def test_an_unknown_root_is_a_usage_error(self) -> None:
        self.nested_repo()
        argv = [sys.executable, FAST_CHECKS, "--capsule", self.capsule, "--repo", "app",
                "--engine", ENGINE, "--deadline", "10m", "--out", self.out,
                "--root", "no-such-dir"]
        c = subprocess.run(argv, capture_output=True, text=True)
        self.assertEqual(c.returncode, 2)
        self.assertIn("no-such-dir", c.stderr)
        self.assertIn("webapp", c.stderr, "the message names the roots there are")

    def test_the_close_modes_and_check_units_refuse_the_flags(self) -> None:
        self.nested_repo()
        for extra in (("--close-scoped", "--phase", "fast"),
                      ("--close-scoped", "--root", ".")):
            with self.subTest(close=" ".join(extra)):
                argv = [sys.executable, FAST_CHECKS, "--capsule", self.capsule, "--repo", "app",
                        "--engine", ENGINE, "--deadline", "10m", "--out", self.out, *extra]
                c = subprocess.run(argv, capture_output=True, text=True)
                self.assertEqual(c.returncode, 2, c.stderr)
        units = os.path.join(self.capsule, "units.json")
        with open(units, "w", encoding="utf-8") as f:
            f.write("[]")
        argv = [sys.executable, FAST_CHECKS, "--capsule", self.capsule, "--check-units", units,
                "--engine", ENGINE, "--deadline", "10m", "--out", self.out, "--root", "."]
        c = subprocess.run(argv, capture_output=True, text=True)
        self.assertEqual(c.returncode, 2, c.stderr)

    @unittest.skipUnless(HAVE_GO, NEEDS_GO)
    def test_without_the_flags_the_default_report_runs_fast_and_scoped(self) -> None:
        clone, counts = self.phase_repo()
        del clone
        code, res = self.run_checks("app")
        self.assertEqual(code, 0, res)
        phases = {c["phase"] for c in self.commands_of(res)}
        self.assertEqual(phases, {"fast", "scoped"}, "the default run keeps its current shape")


class UsageTest(FastChecksCase):

    def test_no_repo_is_a_usage_error(self) -> None:
        argv = [sys.executable, FAST_CHECKS, "--capsule", self.capsule, "--engine", ENGINE, "--out", self.out]
        c = subprocess.run(argv, capture_output=True, text=True)
        self.assertEqual(c.returncode, 2)

    def test_an_unknown_repo_is_not_judged(self) -> None:
        self.go_repo()
        code, res = self.run_checks("nonesuch")
        self.assertEqual(code, 2)


if __name__ == "__main__":
    unittest.main()
