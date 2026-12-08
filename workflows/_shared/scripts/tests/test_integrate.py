"""integrate.py on real git history and a fake step hub: the landings a
batch covers (whoever merged them), the per-branch batch line, the
trigger's count, the red hand-off (fix tickets, known reds settled) and
the batch's record."""

import hashlib
import json
import os
from typing import Any, Dict, List, Optional

import integrate
from pfstep import knownred
from pfstep.hub import HubError

from .gitworld import GitCase, git, write


class FakeHub:
    """`pf step hub list/get` answered from work items, every call kept: a
    list's filters (--bundle, --status, --attr path=value) narrow them."""

    def __init__(self, items: List[Dict[str, Any]]) -> None:
        self.items = items
        self.calls: List[str] = []

    def __call__(self, args: List[str]) -> bytes:
        self.calls.append(" ".join(args))
        if args[0] == "list":
            out = list(self.items)
            rest = args[1:]
            while rest:
                flag, v = rest[0], rest[1]
                rest = rest[2:]
                if flag == "--bundle":
                    out = [i for i in out if i.get("bundle_name") == v]
                elif flag == "--status":
                    out = [i for i in out if i.get("status") == v]
                elif flag == "--attr":
                    path, _, want = v.partition("=")
                    out = [i for i in out if _at(i.get("attrs") or {}, path) == want]
            return json.dumps({"items": out}).encode()
        for it in self.items:
            if args[1] in (it.get("id"), it.get("slug")):
                return json.dumps(it).encode()
        raise HubError("DAEMON-404", "get: work item %s not found" % args[1])


def _at(attrs: Dict[str, Any], path: str) -> Any:
    v: Any = attrs
    for p in path.split("."):
        if not isinstance(v, dict):
            return None
        v = v.get(p)
    return v


def wi(wid: str, seq: int, status: str = "done", attrs: Optional[Dict[str, Any]] = None, bundle: str = "",
       reporter: str = "usr_r") -> Dict[str, Any]:
    return {"id": wid, "slug": "p#%d" % seq, "seq": seq, "status": status, "attrs": attrs or {},
            "bundle_name": bundle or None, "reporter": reporter}


class World(GitCase):
    """A bare origin per repo, a capsule cloning each under repos/, a
    capsule.json naming project p and the lane integrate."""

    def setUp(self) -> None:
        super().setUp()
        self.capsule = self.new_dir("capsule")
        write(self.capsule, {"capsule.json": json.dumps({"project": "p", "bundle_name": "integrate"})})
        self.seeds: Dict[str, str] = {}

    def repo(self, name: str) -> str:
        origin = os.path.join(self.tmp, "origins", name + ".git")
        os.makedirs(origin)
        git(origin, "init", "-q", "--bare", "-b", "main")
        seed = self.new_dir("seed-" + name)
        git(seed, "init", "-q", "-b", "main")
        git(seed, "remote", "add", "origin", origin)
        write(seed, {"base.txt": "base\n", ".polyforge/landings.conf": "ref=(?<=[( ])#([0-9]+)(?=(?: #[0-9]+)* [A-Z][A-Z0-9]*-[A-Z0-9]+\\))\n"})
        git(seed, "add", "-A")
        git(seed, "commit", "-q", "-m", "base")
        git(seed, "push", "-q", "origin", "main")
        git(self.tmp, "clone", "-q", origin, os.path.join(self.capsule, "repos", name))
        self.seeds[name] = seed
        return git(seed, "rev-parse", "HEAD")

    def merge(self, repo: str, name: str, msg: str, branch: str = "main") -> str:
        s = self.seeds[repo]
        git(s, "checkout", "-q", branch)
        git(s, "checkout", "-q", "-b", "feat-" + name)
        write(s, {name + ".txt": name + "\n"})
        git(s, "add", "-A")
        git(s, "commit", "-q", "-m", name)
        git(s, "checkout", "-q", branch)
        git(s, "merge", "-q", "--no-ff", "-m", msg, "feat-" + name)
        git(s, "push", "-q", "origin", branch)
        return git(s, "rev-parse", "HEAD")

    def direct(self, repo: str, name: str, msg: str) -> str:
        s = self.seeds[repo]
        git(s, "checkout", "-q", "main")
        write(s, {name + ".txt": name + "\n"})
        git(s, "add", "-A")
        git(s, "commit", "-q", "-m", msg)
        git(s, "push", "-q", "origin", "main")
        return git(s, "rev-parse", "HEAD")

    def call(self, sub: str, hub: FakeHub, *args: str) -> Dict[str, Any]:
        out = os.path.join(self.capsule, "artifacts", "integrate", sub + ".json")
        code = integrate.main([sub, "--capsule", self.capsule, "--out", out, *args], {"PF_WI_ID": "wi_b", "PF_ROUND": "1"}, hub)
        with open(out, encoding="utf-8") as f:
            res: Dict[str, Any] = json.load(f)
        res["exit"] = code
        return res


class CollectTest(World):
    def test_the_range_runs_from_the_previous_batch_and_counts_every_landing(self) -> None:
        self.repo("app")
        start = self.merge("app", "a", "Merge pull request #1 from o/a\n\np#1: a")
        m2 = self.merge("app", "b", "Merge pull request #2 from o/b\n\nno slug in this one")
        s3 = self.merge("app", "c", "Merge lane/c (123): the session's merge (#3 R2-C)")
        h4 = self.direct("app", "d", "a hand commit")
        hub = FakeHub([
            wi("wi_b", 10, "running", {"integrate": {"branch": "main"}}, bundle="integrate"),
            wi("wi_prev", 9, "done", {"integration_batch": {"result": "green", "branch": "main", "main": {"app": start},
                                                               "flaky": [{"repo": "app", "command": "c", "unit": "TestF"}]}},
               bundle="integrate"),
            wi("wi_2", 2, "done", {"integration": {"state": "landed", "merge_commits": {"app": [{"sha": m2, "merge": True}]}}},
               reporter="usr_two"),
            wi("wi_3", 3, "done", reporter="usr_three"),
            wi("wi_k", 7, "running", {"known_red": {"source": "l2", "branch": "main", "state": "open", "category": "attributed",
                                                    "tests": [{"repo": "app", "command": "c", "unit": "TestK"}]}}),
        ])
        res = self.call("collect", hub)
        self.assertEqual(res["exit"], 0, res["summary"])
        d = res["details"]
        self.assertEqual((d["branch"], d["from"], d["previous"], d["gated"]), ("main", {"app": start}, "p#9", ["app"]))
        self.assertEqual([(ln["sha"], ln.get("tickets"), ln["how"]) for ln in d["landings"]],
                         [(m2, ["p#2"], "record"), (s3, ["p#3"], "message"), (h4, None, "none")])
        self.assertTrue(d["landings"][2]["unticketed"])
        self.assertTrue(all(ln["at"].endswith("Z") and len(ln["at"]) == 20 for ln in d["landings"]), d["landings"])
        self.assertEqual(d["landing_count"], 3)
        self.assertEqual(d["items"], {"p#2": {"id": "wi_2", "reporter": "usr_two"}, "p#3": {"id": "wi_3", "reporter": "usr_three"}})
        self.assertEqual([k["wi"] for k in d["known_reds"]], ["wi_k"])
        self.assertEqual(d["flaky_seen"], [{"repo": "app", "command": "c", "unit": "TestF"}])
        self.assertEqual(res["heads"], {"app": h4})

    def test_one_batch_at_a_time_per_branch(self) -> None:
        self.repo("app")
        self.merge("app", "a", "p#1: a")
        for other, refused in (("main", True), ("epic/7", False)):
            with self.subTest(other):
                hub = FakeHub([wi("wi_b", 10, "running", {}, bundle="integrate"),
                               wi("wi_o", 11, "running", {"integrate": {"branch": other}}, bundle="integrate")])
                d = self.call("collect", hub)["details"]
                self.assertEqual(bool(d.get("refused")), refused, d)

    def test_an_epic_branch_is_its_own_line(self) -> None:
        base = self.repo("app")
        git(self.seeds["app"], "checkout", "-q", "-b", "epic/7")
        git(self.seeds["app"], "push", "-q", "origin", "epic/7")
        e1 = self.merge("app", "e1", "p#21: a child", branch="epic/7")
        self.merge("app", "m1", "p#22: on main")
        hub = FakeHub([wi("wi_b", 10, "running", {"integrate": {"branch": "epic/7"}}, bundle="integrate"),
                       wi("wi_main", 9, "done", {"integration_batch": {"result": "green", "branch": "main", "main": {"app": "x"}}},
                          bundle="integrate")])
        res = self.call("collect", hub)
        d = res["details"]
        self.assertEqual((d["branch"], d["previous"]), ("epic/7", ""), "a main-line batch is no start of the epic's line")
        self.assertEqual([ln["sha"] for ln in d["landings"]][-1], e1)
        self.assertNotIn(base, [ln["sha"] for ln in d["landings"]][-1:])

    def test_nothing_new_is_empty(self) -> None:
        head = self.repo("app")
        hub = FakeHub([wi("wi_b", 10, "running", {}, bundle="integrate"),
                       wi("wi_prev", 9, "done", {"integration_batch": {"result": "green", "main": {"app": head}}}, bundle="integrate")])
        d = self.call("collect", hub)["details"]
        self.assertIn("nothing new to gate", d["empty"])
        self.assertIsNone(d["gated"])


class CountTest(World):
    def count(self, *args: str) -> Dict[str, Any]:
        d = os.path.join(self.capsule, "repos", "app")
        git(d, "fetch", "-q", "origin")
        out = os.path.join(self.tmp, "count.json")
        code = integrate.main(["count", "--branch", "main", "--project", "p", "--repo", "app=" + d, "--out", out, *args], {}, FakeHub([]))
        with open(out, encoding="utf-8") as f:
            res: Dict[str, Any] = json.load(f)
        res["exit"] = code
        return res

    def test_three_landings_fire_and_frozen_fires_on_one(self) -> None:
        start = self.repo("app")
        fr = os.path.join(self.tmp, "from.json")
        write(self.tmp, {"from.json": json.dumps({"app": start})})
        self.merge("app", "a", "p#1: a")
        self.merge("app", "b", "p#2: b")
        res = self.count("--from", fr)
        self.assertEqual((res["exit"], res["details"]["landing_count"], res["details"]["fire"]), (1, 2, False))
        self.assertEqual(self.count("--from", fr, "--frozen")["exit"], 0, "frozen: every landing starts a batch")
        self.direct("app", "c", "a hand commit")
        res = self.count("--from", fr)
        self.assertEqual((res["exit"], res["details"]["landing_count"]), (0, 3))
        self.assertEqual(self.count("--from", fr, "--landings", "4")["exit"], 1)

    def test_no_start_fires_once(self) -> None:
        self.repo("app")
        self.merge("app", "a", "p#1: a")
        res = self.count()
        self.assertEqual((res["exit"], res["details"]["threshold"]), (0, 1))


def batch_doc(lands: List[Dict[str, Any]], known: Optional[List[Dict[str, Any]]] = None) -> Dict[str, Any]:
    return {"branch": "main", "heads": {"app": "h"}, "landings": lands, "known_reds": known or [],
            "items": {"p#2": {"id": "wi_2", "reporter": "usr_two"}, "p#5": {"id": "wi_5", "reporter": "usr_five"}}}


def outcome(judged: Dict[str, bool], units: List[Dict[str, Any]]) -> integrate.Outcome:
    o = integrate.Outcome()
    o.judged, o.units, o.triaged = judged, units, True
    return o


def known(wi_id: str, name: str, unit: str, state: str = "open") -> Dict[str, Any]:
    return {"wi": wi_id, "name": name, "record": knownred.new_record(
        "l2", "main", [{"repo": "app", "command": "c", "unit": unit}],
        {"wi": "wi_2", "name": "p#2", "repo": "app", "commit": "m2", "committer": "x"}, "attributed", "wi_old", "t0") | {"state": state}}


class HandoffTest(GitCase):
    LANDS: List[Dict[str, Any]] = [{"repo": "app", "sha": "m2", "tickets": ["p#2"], "how": "record", "key": "items:p#2"},
             {"repo": "app", "sha": "m3", "unticketed": True, "how": "none", "author": {"name": "h", "email": "hand@x"},
              "key": "commit:app:m3"}]

    def test_a_new_red_files_one_urgent_ticket_per_culprit(self) -> None:
        units = [{"repo": "app", "command": "c", "unit": "TestA", "class": "attributed", "item": "items:p#2", "rerun": "go test -run TestA"},
                 {"repo": "app", "command": "c", "unit": "TestB", "class": "attributed", "item": "items:p#2"},
                 {"repo": "app", "command": "c", "unit": "TestU", "class": "unattributed"},
                 {"repo": "app", "command": "c", "unit": "TestF", "class": "flaky"}]
        ops, d = integrate.settle_outcome(batch_doc(self.LANDS), outcome({"app": False}, units), "wi_b", "develop", "t1")
        self.assertEqual((d["result"], d["new_red"]), ("red", True))
        files = [o for o in ops if o["verb"] == "file"]
        self.assertEqual(len(files), 2, "one ticket for the culprit p#2, one for the unattributed red")
        tk = {t["key"]: t for t in d["tickets"]}
        culprit = [f for f in files if tk[f["key"]]["category"] == "attributed"][0]
        self.assertEqual((culprit["priority"], culprit["lane"], tk[culprit["key"]]["relations"]),
                         ("urgent", "develop", [{"kind": "fixes", "from": "wi_2"}]))
        self.assertEqual(culprit["relations"], [{"kind": "fixes", "from": "wi_2"}], "the edge rides the file write")
        self.assertIn("`go test -run TestA` exits 0", culprit["content"])
        attrs = [o for o in ops if o["verb"] == "attrs" and o["target"] == "key:" + culprit["key"]]
        self.assertEqual({o["name"] for o in attrs}, {"known_red", "claim_for"})
        claim = [o for o in attrs if o["name"] == "claim_for"][0]
        self.assertEqual(claim["value"], {"user": "usr_two", "reason": "fixes:wi_2"}, "the fix goes to the culprit's reporter")
        kr = [o for o in attrs if o["name"] == "known_red"][0]["value"]
        self.assertEqual((kr["state"], kr["category"], [t["unit"] for t in kr["tests"]]), ("open", "attributed", ["TestA", "TestB"]))
        other = [f for f in files if tk[f["key"]]["category"] != "attributed"][0]
        okr = [o for o in ops if o["verb"] == "attrs" and o["target"] == "key:" + other["key"] and o["name"] == "known_red"][0]["value"]
        self.assertEqual(okr["category"], "env_or_flaky")
        self.assertFalse(any(o["name"] == "claim_for" for o in ops if o["verb"] == "attrs" and o["target"] == "key:" + other["key"]),
                         "no culprit: the ticket stays with its reporter")
        self.assertNotIn("relations", other, "no culprit: no edge")
        self.assertEqual(d["flaky"], [{"repo": "app", "command": "c", "unit": "TestF"}])

    def test_only_known_reds_is_red_with_no_new_red_and_files_nothing(self) -> None:
        units = [{"repo": "app", "command": "c", "unit": "TestK", "class": "known_red"}]
        ops, d = integrate.settle_outcome(batch_doc(self.LANDS, [known("wi_k", "p#8", "TestK")]),
                                          outcome({"app": False}, units), "wi_b", "develop", "t1")
        self.assertEqual((d["result"], d["new_red"], ops), ("red", False, []))
        self.assertEqual(d["settled"]["failing"], ["p#8"])

    def test_a_passing_known_red_is_fixed(self) -> None:
        ops, d = integrate.settle_outcome(batch_doc(self.LANDS, [known("wi_k", "p#8", "TestK")]),
                                          outcome({"app": True}, []), "wi_b", "develop", "t1")
        self.assertEqual(d["result"], "green")
        self.assertEqual(d["settled"]["fixed"], ["p#8"])
        w = ops[0]
        self.assertEqual((w["target"], w["value"]["state"], w["if"]), ("wi_k", "fixed", {"known_red.state": "open"}))

    def test_a_landed_fix_still_red_is_not_fixed_and_goes_back(self) -> None:
        lands = self.LANDS + [{"repo": "app", "sha": "m5", "tickets": ["p#8"], "how": "message", "key": "items:p#8"}]
        units = [{"repo": "app", "command": "c", "unit": "TestK", "class": "known_red"}]
        ops, d = integrate.settle_outcome(batch_doc(lands, [known("wi_k", "p#8", "TestK")]),
                                          outcome({"app": False}, units), "wi_b", "develop", "t1")
        self.assertEqual(d["settled"]["not_fixed"], ["p#8"])
        self.assertEqual(ops[0]["value"]["state"], "not_fixed")
        self.assertEqual([o for o in ops if o["verb"] == "file"][0]["priority"], "urgent")
        self.assertEqual(d["tickets"][0]["relations"], [{"kind": "fixes", "from": "wi_2"}, {"kind": "follows_up", "from": "wi_k"}])
        self.assertEqual([o for o in ops if o["verb"] == "file"][0]["relations"], d["tickets"][0]["relations"])
        claim = [o for o in ops if o["verb"] == "attrs" and o["name"] == "claim_for"][0]
        self.assertEqual(claim["value"], {"user": "usr_two", "reason": "fixes:wi_2"}, "back to the same person")

    def test_an_unjudged_repo_settles_nothing(self) -> None:
        ops, d = integrate.settle_outcome(batch_doc(self.LANDS, [known("wi_k", "p#8", "TestK")]),
                                          outcome({"lib": True}, []), "wi_b", "develop", "t1")
        self.assertEqual((ops, d["settled"]["fixed"]), ([], []))


E2E_UNIT = {"repo": "app", "command": "e2e", "unit": "env:staging"}


def known_e2e(wi_id: str, name: str) -> Dict[str, Any]:
    return {"wi": wi_id, "name": name, "record": knownred.new_record(
        "l2", "main", [dict(E2E_UNIT)], None, "env_or_flaky", "wi_old", "t0") | {"state": "open"}}


class E2EHandoffTest(GitCase):
    """The e2e on a shared environment: red makes the batch red even when
    every repo passed, and goes the unattributed way (one env_or_flaky fix
    ticket carrying it as a known red); a known red e2e is fixed only by a
    batch whose e2e ran and passed."""

    def test_a_red_e2e_is_a_red_batch_with_one_unattributed_fix_ticket(self) -> None:
        o = outcome({"app": True}, [dict(E2E_UNIT, **{"class": "unattributed", "why": "the e2e failed"})])
        o.e2e = {"env": "staging", "result": "failed", "detail": "e2e exited 3"}
        ops, d = integrate.settle_outcome(batch_doc([]), o, "wi_b", "develop", "t1")
        self.assertEqual((d["result"], d["new_red"]), ("red", True))
        self.assertEqual([(t["category"], [x["unit"] for x in t["tests"]]) for t in d["tickets"]], [("env_or_flaky", ["env:staging"])])
        self.assertEqual(len([o for o in ops if o["verb"] == "file"]), 1)

    def test_a_known_red_e2e_settles_only_on_an_e2e_run(self) -> None:
        o = outcome({"app": True}, [])
        _, d = integrate.settle_outcome(batch_doc([], [known_e2e("wi_k", "p#8")]), o, "wi_b", "develop", "t1")
        self.assertEqual((d["result"], d["settled"]["fixed"]), ("green", []), "no e2e ran: the record stands")
        o.e2e = {"env": "staging", "result": "ok"}
        ops, d = integrate.settle_outcome(batch_doc([], [known_e2e("wi_k", "p#8")]), o, "wi_b", "develop", "t1")
        self.assertEqual((d["result"], d["settled"]["fixed"], ops[0]["value"]["state"]), ("green", ["p#8"], "fixed"))
        o = outcome({"app": True}, [dict(E2E_UNIT, **{"class": "known_red"})])
        o.e2e = {"env": "staging", "result": "failed"}
        ops, d = integrate.settle_outcome(batch_doc([], [known_e2e("wi_k", "p#8")]), o, "wi_b", "develop", "t1")
        self.assertEqual((d["result"], d["new_red"], d["settled"]["failing"], ops), ("red", False, ["p#8"], []))


class CloseTest(World):
    def files(self, decision: str, passed: bool) -> List[str]:
        art = os.path.join(self.capsule, "artifacts", "integrate")
        os.makedirs(art, exist_ok=True)
        batch = {"schema": "pf-step-result/1", "command": "integrate.py", "heads": {"app": "h1"},
                 "details": {"branch": "main", "from": {"app": "h0"}, "heads": {"app": "h1"}, "landing_count": 1,
                             "landings": [{"repo": "app", "sha": "h1", "tickets": ["p#1"], "how": "message", "at": "2026-12-07T08:00:00Z"}]}}
        gate_ = {"schema": "pf-step-result/1", "command": "gate.py", "round": "1",
                 "details": {"repos": {"app": {"result": {"commit": "h1", "passed": passed}, "tag": "green/20261207-1" if passed else ""}}}}
        for name, doc in (("batch.json", batch), ("gate.json", gate_), ("gate-decision.json", {"round": 1, "result": decision})):
            with open(os.path.join(art, name), "w", encoding="utf-8") as f:
                json.dump(doc, f)
        return ["--batch", os.path.join(art, "batch.json"), "--gate", os.path.join(art, "gate.json"),
                "--decision", os.path.join(art, "gate-decision.json"), "--record-out", os.path.join(art, "record.json")]

    def test_the_record(self) -> None:
        self.repo("app")
        res = self.call("close", FakeHub([]), *self.files("green", True))
        self.assertEqual(res["exit"], 0, res["summary"])
        r = res["details"]["integration_batch"]
        self.assertEqual((r["result"], r["branch"], r["from"], r["main"], r["tags"], r["items"]),
                         ("green", "main", {"app": "h0"}, {"app": "h1"}, {"app": "green/20261207-1"}, ["p#1"]))
        self.assertEqual(r["landings"], [{"repo": "app", "sha": "h1", "ticket": "p#1", "tickets": ["p#1"], "how": "message",
                                          "at": "2026-12-07T08:00:00Z"}])

    def test_a_decision_the_files_contradict(self) -> None:
        self.repo("app")
        res = self.call("close", FakeHub([]), *self.files("green", False))
        self.assertEqual(res["exit"], 2)
        self.assertIn("the gate files give red", res["summary"])


    def gate_files(self, details: Dict[str, Any], triage: Optional[Dict[str, Any]] = None) -> List[str]:
        """The batch, a gate result of details, its red decision and, when
        given, a triage of that very gate run."""
        args = self.files("red", False)
        art = os.path.join(self.capsule, "artifacts", "integrate")
        gpath = os.path.join(art, "gate.json")
        with open(gpath, "w", encoding="utf-8") as f:
            json.dump({"schema": "pf-step-result/1", "command": "gate.py", "round": "1", "details": details}, f)
        if triage is None:
            return args
        with open(gpath, "rb") as fh:
            triage["gate_run"] = hashlib.sha256(fh.read()).hexdigest()
        tpath = os.path.join(art, "triage.json")
        with open(tpath, "w", encoding="utf-8") as f:
            json.dump({"schema": "pf-step-result/1", "command": "gate.py", "round": "1", "details": triage}, f)
        return args + ["--triage", tpath]

    def red_app(self, logs: str) -> Dict[str, Any]:
        return {"commit": "h1", "passed": False, "commands": [
            {"name": "fast-1", "phase": "fast", "cmd": "echo one", "exit": 0, "duration_ns": 5, "log": os.path.join(logs, "1.log")},
            {"name": "full-1", "phase": "full", "cmd": "sh e2e.sh", "exit": 1, "timed_out": True, "duration_ns": 9,
             "log": os.path.join(logs, "2.log")},
            {"name": "full-2", "phase": "full", "cmd": "sh other.sh", "exit": 0, "unmet": "node", "duration_ns": 0},
            {"name": "full-3", "phase": "full", "cmd": "sh last.sh", "exit": 0, "not_run": True}]}

    def test_the_record_carries_every_commands_gate_result(self) -> None:
        # each gated repo's commands: the exit, the marks and the log as the
        # gate's machine label and a capsule-relative path, never the host's
        self.repo("app")
        logs = os.path.join(self.capsule, "artifacts", "integrate", "logs", "app")
        outside = os.path.join(self.tmp, "elsewhere", "3.log")
        app = self.red_app(logs)
        app["commands"][2]["log"] = outside
        details = {"mode": "capsule", "gated": ["app"], "machine": "m-gate",
                   "repos": {"app": {"head": "h1", "branch": "main", "result": app}}}
        res = self.call("close", FakeHub([]), *self.gate_files(details))
        self.assertEqual(res["exit"], 0, res["summary"])
        gates = res["details"]["integration_batch"]["gates"]
        self.assertEqual(gates, {"app": {"commit": "h1", "passed": False, "run": "gate", "commands": [
            {"name": "fast-1", "phase": "fast", "exit": 0, "log": "m-gate:artifacts/integrate/logs/app/1.log"},
            {"name": "full-1", "phase": "full", "exit": 1, "timed_out": True, "log": "m-gate:artifacts/integrate/logs/app/2.log"},
            {"name": "full-2", "phase": "full", "exit": 0, "unmet": "node"},
            {"name": "full-3", "phase": "full", "exit": 0, "not_run": True}]}})
        self.assertNotIn(self.tmp, json.dumps(res["details"]["integration_batch"]), "no host path in the record")

    def test_a_gate_without_its_machine_takes_the_closing_machines_or_none(self) -> None:
        self.repo("app")
        logs = os.path.join(self.capsule, "artifacts", "integrate", "logs", "app")
        details = {"mode": "capsule", "gated": ["app"], "repos": {"app": {"head": "h1", "branch": "main", "result": self.red_app(logs)}}}
        args = ["close", "--capsule", self.capsule, *self.gate_files(details)]
        for env, want in (({"PF_DAEMON_ID": "m-close"}, "m-close:artifacts/integrate/logs/app/1.log"),
                          ({}, "artifacts/integrate/logs/app/1.log")):
            with self.subTest(env):
                out = os.path.join(self.capsule, "artifacts", "integrate", "close.json")
                self.assertEqual(integrate.main(args + ["--out", out], env, FakeHub([])), 0)
                with open(out, encoding="utf-8") as f:
                    rec = json.load(f)["details"]["integration_batch"]
                self.assertEqual(rec["gates"]["app"]["commands"][0]["log"], want)

    def test_a_regate_is_the_recorded_gate(self) -> None:
        # every failure re-ran green: the regate decided the batch, so its
        # commands are the record's
        self.repo("app")
        art = os.path.join(self.capsule, "artifacts", "integrate")
        first = {"mode": "capsule", "gated": ["app"], "machine": "m1",
                 "repos": {"app": {"head": "h1", "branch": "main", "result": self.red_app(os.path.join(art, "logs", "app"))}}}
        regate = {"mode": "capsule", "gated": ["app"], "machine": "m1", "repos": {"app": {"head": "h1", "branch": "main", "tag": "green/20261207-2",
                  "result": {"commit": "h1", "passed": True, "commands": [
                      {"name": "full-1", "phase": "full", "exit": 0, "log": os.path.join(art, "logs", "regate", "app", "1.log")}]}}}}
        args = self.gate_files(first, {"units": [], "regate": regate})
        with open(os.path.join(art, "gate-decision.json"), "w", encoding="utf-8") as f:
            json.dump({"round": 1, "result": "green"}, f)
        res = self.call("close", FakeHub([]), *args)
        self.assertEqual(res["exit"], 0, res["summary"])
        self.assertEqual(res["details"]["integration_batch"]["gates"], {"app": {"commit": "h1", "passed": True, "run": "regate", "commands": [
            {"name": "full-1", "phase": "full", "exit": 0, "log": "m1:artifacts/integrate/logs/regate/app/1.log"}]}})

    def test_a_red_e2e_closes_red_and_is_recorded(self) -> None:
        self.repo("app")
        e2e = {"env": "staging", "kind": "shared", "repo": "app", "commit": "h1", "result": "failed", "step": "e2e", "exit": 3,
               "detail": "e2e exited 3"}
        details = {"mode": "capsule", "gated": ["app"], "e2e": e2e,
                   "repos": {"app": {"head": "h1", "branch": "main", "result": {"commit": "h1", "passed": True, "commands": []}}}}
        args = self.gate_files(details, {"units": [dict(E2E_UNIT, **{"class": "unattributed"})], "new_red": True})
        res = self.call("close", FakeHub([]), *args)
        self.assertEqual(res["exit"], 0, res["summary"])
        r = res["details"]["integration_batch"]
        self.assertEqual((r["result"], r["e2e"]), ("red", e2e))
        art = os.path.join(self.capsule, "artifacts", "integrate")
        with open(os.path.join(art, "gate-decision.json"), "w", encoding="utf-8") as f:
            json.dump({"round": 1, "result": "green"}, f)
        res = self.call("close", FakeHub([]), *args)
        self.assertEqual(res["exit"], 2)
        self.assertIn("the gate files give red", res["summary"])

    def test_no_gate_records_no_gates(self) -> None:
        self.repo("app")
        args = self.files("empty", False)
        os.remove(os.path.join(self.capsule, "artifacts", "integrate", "gate.json"))
        res = self.call("close", FakeHub([]), *args)
        self.assertEqual(res["exit"], 0, res["summary"])
        self.assertNotIn("gates", res["details"]["integration_batch"])

class KnownRedTest(GitCase):
    def test_the_flaky_standard(self) -> None:
        for name, isolated, control, seen, runs, flaky in (
            ("three isolated passes and the control", [True] * 3, True, False, 3, True),
            ("the control failed", [True] * 3, False, False, 3, False),
            ("one pass is not enough", [True], None, False, 3, False),
            ("an isolated re-run failed", [True, False], None, False, 3, False),
            ("seen before", [True] * 3, True, True, 3, False),
            ("a long check: one run, no control", [True], None, False, 1, True),
        ):
            with self.subTest(name):
                got, why = knownred.flaky_verdict(isolated, control, seen, runs)
                self.assertEqual(got, flaky, why)

    def test_the_shape_is_checked(self) -> None:
        good = knownred.new_record("l2", "main", [{"repo": "app", "command": "c", "unit": "T"}], None, "attributed", "b", "t")
        self.assertEqual(knownred.check(good)["state"], "open")
        for bad in ({**good, "state": "gone"}, {**good, "tests": []}, {**good, "source": "l9"}, {**good, "state": "waived"}):
            with self.subTest(bad):
                with self.assertRaises(knownred.ShapeError):
                    knownred.check(bad)
        waived = {**good, "state": "waived", "waived": {"reason": "r", "until": "2026-12-31", "by": "usr_m"}}
        self.assertEqual(knownred.check(waived)["state"], "waived")
        self.assertEqual([k.wi for k in knownred.active([knownred.Known("a", "a", waived), knownred.Known("b", "b", {**good, "state": "fixed"})],
                                                        "l2", "main")], ["a"], "a waiver stays known; fixed is history")
