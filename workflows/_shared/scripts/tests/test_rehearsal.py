"""rehearsal.py on real git history, a fake step hub and a fake rehearsal
command: the commit a rehearsal pins and its range, the red handed over
like an integration batch's (flaky standard of one isolated re-run, blame
by bisecting landings, known reds left out and settled) and the record."""

import json
import os
from typing import Any, Callable, Dict, List, Optional, Tuple

import rehearsal
from pfstep import knownred

from .gitworld import git, write
from .test_integrate import FakeHub, World, wi

CONTRACT = json.dumps({"contract": 1, "run": {"command": ["sh", "rehearse.sh"], "timeout_minutes": 5},
                       "rerun": {"command": ["sh", "rehearse.sh", "--rerun"]}})


class FakeRehearsal:
    """The declared command: a check named in red_after fails at every commit
    that carries the commit given (a landing's), the rest pass; flaky
    fails only on the first run. Every call is kept."""

    def __init__(self, repo_dir: Callable[[], str], checks: List[str], red_after: Optional[Dict[str, str]] = None,
                 flaky: Optional[List[str]] = None, code: Optional[int] = None) -> None:
        self.repo_dir = repo_dir
        self.checks = checks
        self.red_after = red_after or {}
        self.flaky = flaky or []
        self.code = code
        self.calls: List[Tuple[List[str], str]] = []

    def fails(self, check: str, commit: str) -> bool:
        if check in self.flaky:
            return len(self.calls) == 1
        since = self.red_after.get(check)
        if since is None:
            return False
        try:
            git(self.repo_dir(), "merge-base", "--is-ancestor", since, commit)
        except AssertionError:
            return False
        return True

    def __call__(self, argv: List[str], cwd: str, env: Dict[str, str], timeout: float, log: str) -> Tuple[int, str]:
        commit = env["PF_REHEARSAL_COMMIT"]
        self.calls.append((list(argv), commit))
        with open(log, "w", encoding="utf-8") as f:
            f.write("ran\n")
        names = argv[-1].split(",") if "--rerun" in argv else self.checks
        checks = [{"name": c, "status": "fail" if self.fails(c, commit) else "pass"} for c in names]
        status = "red" if any(c["status"] == "fail" for c in checks) else "green"
        code = {"green": 0, "red": 1}[status] if self.code is None else self.code
        if self.code not in (None, 0, 1):
            status = "error"
        doc = {"schema": "pf-rehearsal-result/1", "commit": commit, "assembled_commit": commit, "version": "1.0.0-rc.2",
               "status": status, "checks": checks}
        return code, json.dumps(doc)


class RehearsalWorld(World):
    def setUp(self) -> None:
        super().setUp()
        write(self.capsule, {"capsule.json": json.dumps({"project": "p", "bundle_name": "rehearse"})})
        fake = self.new_dir("fakebin")
        write(fake, {"docker": "#!/bin/sh\necho 0.0\n"})
        os.chmod(os.path.join(fake, "docker"), 0o755)
        self.env = {"PF_WI_ID": "wi_r", "PF_ROUND": "1", "PATH": fake + ":/usr/bin:/bin"}

    def declare(self, repo: str, contract: str = CONTRACT) -> str:
        s = self.seeds[repo]
        write(s, {".polyforge/rehearsal.json": contract})
        git(s, "add", "-A")
        git(s, "commit", "-q", "-m", "declare the rehearsal")
        git(s, "push", "-q", "origin", "main")
        return git(s, "rev-parse", "HEAD")

    def call(self, sub: str, hub: FakeHub, *args: str, runner: Any = None) -> Dict[str, Any]:
        out = os.path.join(self.capsule, "artifacts", "rehearse", sub + ".json")
        code = rehearsal.main([sub, "--capsule", self.capsule, "--out", out, *args], self.env, hub, runner)
        with open(out, encoding="utf-8") as f:
            res: Dict[str, Any] = json.load(f)
        res["exit"] = code
        return res

    def path(self, name: str) -> str:
        return os.path.join(self.capsule, "artifacts", "rehearse", name)

    def handoff(self, hub: FakeHub, runner: Any) -> Tuple[Dict[str, Any], List[Dict[str, Any]], Dict[str, Any]]:
        res = self.call("handoff", hub, "--run", self.path("run.json"), "--ops-out", self.path("ops.json"),
                        "--decision-out", self.path("decision.json"), runner=runner)
        with open(self.path("ops.json"), encoding="utf-8") as f:
            ops = json.load(f)
        with open(self.path("decision.json"), encoding="utf-8") as f:
            decision = json.load(f)
        return res, ops, decision


def previous(seq: int, commit: str, result: str = "green", flaky: Optional[List[Dict[str, str]]] = None) -> Dict[str, Any]:
    return wi("wi_p%d" % seq, seq, "done", {"rehearsal": {"result": result, "repos": {"app": {"commit": commit, "result": result}},
                                                       "flaky": flaky or []}}, bundle="rehearse")


class ContractTest(World):
    def test_the_parts_run_reads_and_their_refusals(self) -> None:
        c = rehearsal.contract_of(CONTRACT)
        self.assertEqual(c["run"], ["sh", "rehearse.sh"])
        self.assertEqual(c["timeout_minutes"], 5)
        self.assertEqual(c["release_paths"], [])
        for bad in ({"contract": 2}, {"contract": 1, "run": {"command": ["x"]}},
                    {"contract": 1, "run": {"command": []}, "rerun": {"command": ["x"]}},
                    {"contract": 1, "run": {"command": ["x"], "timeout_minutes": 0}, "rerun": {"command": ["x"]}},
                    {"contract": 1, "run": {"command": ["x"], "timeout_minutes": 181}, "rerun": {"command": ["x"]}},
                    {"contract": 1, "run": {"command": ["x"]}, "rerun": {"command": ["x"]}, "release_paths": "tools/**"},
                    {"contract": 1, "run": {"command": ["x"]}, "rerun": {"command": ["x"]}, "release_paths": [""]}):
            with self.assertRaises(rehearsal.ContractError):
                rehearsal.contract_of(json.dumps(bad))

    def test_the_repositorys_own_declaration_parses(self) -> None:
        root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(rehearsal.__file__)))))
        with open(os.path.join(root, ".polyforge", "rehearsal.json"), encoding="utf-8") as f:
            c = rehearsal.contract_of(f.read())
        self.assertLessEqual(c["timeout_minutes"], rehearsal.MAX_TIMEOUT_MINUTES)

    def test_the_start_key_is_the_trigger_schedules_attr_param(self) -> None:
        root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(rehearsal.__file__))))
        with open(os.path.join(root, "_schedules", "l3-rehearsal", "schedule.yaml"), encoding="utf-8") as f:
            self.assertIn("\n  attr: %s\n" % rehearsal.START_KEY, f.read())

    def test_a_result_its_exit_code_contradicts_is_an_error(self) -> None:
        ok = {"schema": "pf-rehearsal-result/1", "commit": "c", "status": "green", "checks": [{"name": "a", "status": "pass"}]}
        self.assertEqual(rehearsal.result_of(json.dumps(ok), 0)["status"], "green")
        self.assertEqual(rehearsal.result_of(json.dumps(ok), 1)["status"], "error")
        red = dict(ok, status="red")
        self.assertEqual(rehearsal.result_of(json.dumps(red), 1)["status"], "error", "red with no failing check")
        self.assertEqual(rehearsal.result_of("", 0)["status"], "error")
        self.assertEqual(rehearsal.result_of("{}", 2)["status"], "error")

    def test_bisect_finds_the_first_failing_landing(self) -> None:
        commits = ["a", "b", "c", "d"]
        self.assertEqual(rehearsal.bisect("s", commits, lambda c: c in ("c", "d")), 2)
        self.assertEqual(rehearsal.bisect("s", commits, lambda c: True), -1)
        with self.assertRaises(ValueError):
            rehearsal.bisect("s", commits, lambda c: c == "b")


class RunTest(RehearsalWorld):
    def test_it_pins_the_default_branch_head_and_runs_from_the_last_green_rehearsal(self) -> None:
        self.repo("app")
        self.repo("docs")
        start = self.declare("app")
        self.merge("app", "a", "Merge a\n\np#1: a")
        head = self.merge("app", "b", "Merge b\n\np#2: b")
        hub = FakeHub([previous(5, start), wi("wi_1", 1, reporter="usr_a"), wi("wi_2", 2, reporter="usr_b")])
        fake = FakeRehearsal(lambda: os.path.join(self.capsule, "repos", "app"), ["verify", "stage"])
        res = self.call("run", hub, runner=fake)
        self.assertEqual(res["exit"], 0, res.get("summary"))
        d = res["details"]
        self.assertEqual(sorted(d["repos"]), ["app"], "a repository without the declaration is not rehearsed")
        app = d["repos"]["app"]
        self.assertEqual((app["head"], app["from"], app["result"]), (head, start, "green"))
        self.assertEqual(fake.calls[0][1], head, "the rehearsal runs at the pinned head")
        self.assertEqual((app["env_fingerprint"], d["trigger"]), ("", "manual"), "filed by hand: no trigger, no fingerprint")
        self.assertEqual([ln["tickets"] for ln in d["landings"]], [["p#1"], ["p#2"]])
        self.assertEqual(d["items"]["p#2"]["reporter"], "usr_b")
        self.assertEqual(git(os.path.join(self.capsule, "repos", "app"), "rev-parse", "HEAD"), head)

    def test_it_covers_the_head_back_to_the_newest_release_path_change(self) -> None:
        self.repo("app")
        declared = self.declare("app", json.dumps(dict(json.loads(CONTRACT), release_paths=["rel/**", "a.txt"])))
        touched = self.merge("app", "a", "Merge a\n\np#1: a")
        b = self.merge("app", "b", "Merge b\n\np#2: b")
        head = self.merge("app", "c", "Merge c\n\np#3: c")
        fake = FakeRehearsal(lambda: os.path.join(self.capsule, "repos", "app"), ["verify"])
        res = self.call("run", FakeHub([]), runner=fake)
        self.assertEqual(res["exit"], 0, res.get("summary"))
        self.assertEqual(res["details"]["repos"]["app"]["covers"], [head, b, touched],
                         "a merge that changed a release path is the oldest commit covered; the declaration before it is not")
        self.assertNotIn(declared, res["details"]["repos"]["app"]["covers"])

    def test_no_release_paths_covers_the_whole_first_parent_history(self) -> None:
        base = self.repo("app")
        declared = self.declare("app")
        head = self.merge("app", "a", "Merge a\n\np#1: a")
        res = self.call("run", FakeHub([]), runner=FakeRehearsal(lambda: os.path.join(self.capsule, "repos", "app"), ["verify"]))
        self.assertEqual(res["details"]["repos"]["app"]["covers"], [head, declared, base])

    def test_no_declaration_anywhere_is_none(self) -> None:
        self.repo("app")
        res = self.call("run", FakeHub([]), runner=FakeRehearsal(lambda: "", []))
        self.assertEqual(res["exit"], 0)
        self.assertIn("none", res["details"])


class HandoffTest(RehearsalWorld):
    def red_world(self, **kw: Any) -> Tuple[str, str, FakeRehearsal, FakeHub]:
        self.repo("app")
        start = self.declare("app")
        self.merge("app", "a", "Merge a\n\np#1: a")
        culprit = self.merge("app", "b", "Merge b\n\np#2: b")
        self.merge("app", "c", "Merge c\n\np#3: c")
        hub = FakeHub([previous(5, start, flaky=kw.pop("flaky_seen", None)), wi("wi_1", 1), wi("wi_2", 2, reporter="usr_b"),
                       wi("wi_3", 3)] + kw.pop("extra", []))
        fake = FakeRehearsal(lambda: os.path.join(self.capsule, "repos", "app"), ["verify", "smoke-local"],
                             red_after=kw.pop("red_after", {"smoke-local": culprit}), **kw)
        return start, culprit, fake, hub

    def test_a_new_red_is_bisected_to_its_landing_and_handed_to_its_reporter(self) -> None:
        _, culprit, fake, hub = self.red_world()
        self.assertEqual(self.call("run", hub, runner=fake)["details"]["repos"]["app"]["result"], "red")
        res, ops, decision = self.handoff(hub, fake)
        self.assertEqual(res["exit"], 0, res.get("summary"))
        self.assertEqual(decision["result"], "red")
        files = [o for o in ops if o["verb"] == "file"]
        self.assertEqual(len(files), 1)
        self.assertEqual(files[0]["priority"], "urgent")
        rec = next(o for o in ops if o["verb"] == "attrs" and o["name"] == "known_red")["value"]
        self.assertEqual((rec["source"], rec["category"], rec["culprit"]["commit"], rec["culprit"]["name"]),
                         ("l3", "attributed", culprit, "p#2"))
        self.assertEqual(rec["tests"][0]["command"], "l3")
        self.assertEqual(rec["tests"][0]["unit"], "smoke-local")
        self.assertTrue(rec["tests"][0]["rerun"].endswith("--rerun smoke-local"))
        claim = next(o for o in ops if o["verb"] == "attrs" and o["name"] == "claim_for")
        self.assertEqual(claim["value"]["user"], "usr_b")
        reruns = [c for c in fake.calls if "--rerun" in c[0]]
        self.assertTrue(reruns, "the red is re-run")
        self.assertLessEqual(len(reruns), 4, "a bisect over three landings: the head again, the start, at most two more")

    def test_re_runs_beyond_the_tool_window_go_on_from_their_kept_answers(self) -> None:
        _, culprit, fake, hub = self.red_world()
        self.call("run", hub, runner=fake)
        self.env["PF_TOOL_WINDOW_MS"] = str(6 * 60 * 1000)
        res = self.call("handoff", hub, "--run", self.path("run.json"), "--ops-out", self.path("ops.json"),
                        "--decision-out", self.path("decision.json"), runner=fake)
        self.assertEqual(res["exit"], 3, res.get("summary"))
        self.assertFalse(os.path.exists(self.path("ops.json")))
        first = len([c for c in fake.calls if "--rerun" in c[0]])
        self.assertEqual(first, 1, "one re-run, then the rest would not fit")
        self.env["PF_TOOL_WINDOW_MS"] = str(600 * 60 * 1000)
        res, ops, decision = self.handoff(hub, fake)
        self.assertEqual((res["exit"], decision["result"]), (0, "red"))
        commits = [c[1] for c in fake.calls if "--rerun" in c[0]]
        self.assertEqual(len(commits), len(set(commits)), "no commit is re-run twice")
        rec = next(o for o in ops if o["verb"] == "attrs" and o["name"] == "known_red")["value"]
        self.assertEqual(rec["culprit"]["commit"], culprit)

    def test_a_red_that_passes_alone_at_the_head_is_flaky_once(self) -> None:
        _, _, fake, hub = self.red_world(red_after={}, flaky=["smoke-local"])
        self.call("run", hub, runner=fake)
        res, ops, decision = self.handoff(hub, fake)
        self.assertEqual((decision["result"], ops), ("green", []))
        self.assertEqual(res["details"]["flaky"], [{"repo": "app", "command": "l3", "unit": "smoke-local"}])

    def test_a_check_judged_flaky_before_is_not_flaky_again(self) -> None:
        _, _, fake, hub = self.red_world(red_after={}, flaky=["smoke-local"],
                                         flaky_seen=[{"repo": "app", "command": "l3", "unit": "smoke-local"}])
        self.call("run", hub, runner=fake)
        _, ops, decision = self.handoff(hub, fake)
        self.assertEqual(decision["result"], "red")
        self.assertEqual(len([o for o in ops if o["verb"] == "file"]), 1)

    def test_an_active_known_red_is_left_out_and_still_failing(self) -> None:
        rec = knownred.new_record("l3", "main", [{"repo": "app", "command": "l3", "unit": "smoke-local",
                                                  "rerun": "sh rehearse.sh --rerun smoke-local"}], None, "pre_existing", "wi_p5", "t")
        _, _, fake, hub = self.red_world(extra=[wi("wi_k", 9, "running", {"known_red": rec})])
        self.call("run", hub, runner=fake)
        res, ops, decision = self.handoff(hub, fake)
        self.assertEqual(decision["result"], "red")
        self.assertEqual([o for o in ops if o["verb"] == "file"], [])
        self.assertEqual(res["details"]["settled"]["failing"], ["p#9"])
        self.assertFalse([c for c in fake.calls if "--rerun" in c[0]], "a known red is not re-run")

    def test_a_known_red_that_passes_now_is_settled_fixed(self) -> None:
        rec = knownred.new_record("l3", "main", [{"repo": "app", "command": "l3", "unit": "verify", "rerun": ""}], None,
                                  "pre_existing", "wi_p5", "t")
        _, _, fake, hub = self.red_world(extra=[wi("wi_k", 9, "running", {"known_red": rec})])
        self.call("run", hub, runner=fake)
        _, ops, _ = self.handoff(hub, fake)
        w = next(o for o in ops if o["verb"] == "attrs" and o["target"] == "wi_k")
        self.assertEqual((w["value"]["state"], w["if"]), ("fixed", {"known_red.state": "open"}))

    def test_no_green_rehearsal_before_is_pre_existing(self) -> None:
        self.repo("app")
        self.declare("app")
        culprit = self.merge("app", "a", "Merge a\n\np#1: a")
        fake = FakeRehearsal(lambda: os.path.join(self.capsule, "repos", "app"), ["stage"], red_after={"stage": culprit})
        hub = FakeHub([wi("wi_1", 1)])
        self.call("run", hub, runner=fake)
        _, ops, decision = self.handoff(hub, fake)
        rec = next(o for o in ops if o["verb"] == "attrs" and o["name"] == "known_red")["value"]
        self.assertEqual((decision["result"], rec["category"], rec["culprit"]), ("red", "pre_existing", None))

    def test_an_error_is_one_env_or_flaky_ticket(self) -> None:
        _, _, fake, hub = self.red_world(red_after={}, code=2)
        self.assertEqual(self.call("run", hub, runner=fake)["details"]["repos"]["app"]["result"], "error")
        _, ops, decision = self.handoff(hub, fake)
        rec = next(o for o in ops if o["verb"] == "attrs" and o["name"] == "known_red")["value"]
        self.assertEqual((decision["result"], rec["category"], rec["culprit"]), ("error", "env_or_flaky", None))
        self.assertEqual(len([o for o in ops if o["verb"] == "file"]), 1)


class CloseTest(RehearsalWorld):
    def test_the_record_names_the_commit_the_trigger_and_the_fix_tickets(self) -> None:
        self.repo("app")
        start = self.declare("app")
        culprit = self.merge("app", "a", "Merge a\n\np#1: a")
        me = wi("wi_r", 20, "running", bundle="rehearse")
        me["attrs"] = {"rehearsal_start": {"trigger": "release_paths", "env_fingerprint": "f" * 64, "repo": "app", "head": culprit}}
        hub = FakeHub([previous(5, start), wi("wi_1", 1), me])
        fake = FakeRehearsal(lambda: os.path.join(self.capsule, "repos", "app"), ["stage"], red_after={"stage": culprit})
        self.call("run", hub, runner=fake)
        self.handoff(hub, fake)
        calls = os.path.join(self.capsule, "calls.jsonl")
        write(self.capsule, {"calls.jsonl": json.dumps({"kind": "exec", "verb": "hub.file", "outcome": "done", "ref": "p#21"}) + "\n"})
        res = self.call("close", hub, "--run", self.path("run.json"), "--decision", self.path("decision.json"),
                        "--handoff", self.path("handoff.json"), "--calls", calls, "--record-out", self.path("record.json"))
        self.assertEqual(res["exit"], 0, res.get("summary"))
        with open(self.path("record.json"), encoding="utf-8") as f:
            rec = json.load(f)
        self.assertEqual((rec["result"], rec["trigger"], rec["fix_tickets"]), ("red", "release_paths", ["p#21"]))
        self.assertEqual(rec["repos"]["app"]["env_fingerprint"], "f" * 64, "the fingerprint the trigger computed, recorded as it is")
        self.assertEqual(rec["repos"]["app"]["commit"], culprit)
        self.assertEqual(rec["repos"]["app"]["from"], start)
        self.assertEqual(rec["repos"]["app"]["covers"][0], culprit, "the commits the rehearsal covers, its head first")
        self.assertEqual(rec["culprits"][0]["commit"], culprit)

    def test_a_decision_handoff_contradicts_is_refused(self) -> None:
        self.repo("app")
        self.declare("app")
        hub = FakeHub([])
        fake = FakeRehearsal(lambda: os.path.join(self.capsule, "repos", "app"), ["stage"])
        self.call("run", hub, runner=fake)
        self.handoff(hub, fake)
        write(os.path.dirname(self.path("x")), {"decision.json": json.dumps({"round": 1, "result": "red"})})
        res = self.call("close", hub, "--run", self.path("run.json"), "--decision", self.path("decision.json"),
                        "--handoff", self.path("handoff.json"), "--record-out", self.path("record.json"))
        self.assertEqual(res["exit"], 2)
