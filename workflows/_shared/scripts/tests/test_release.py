# carries: workflows/_shared/scripts/release.py, workflows/_shared/scripts/tests/test_release.py
"""release.py as the release step runs it: the release-object resolver's
decisions on real git clones and a fake hub. Expected values come from
the release rules, never from the implementation: the release object is
the latest finished batch of the owner repo's default branch (the newest
``closed_at``), and only when it is green (or ``known_red`` with every
known red waived) and no batch of the branch is unfinished; a known red
blocks until it is fixed or waived with a reason, a signer and an end not
yet reached (the shared vectors, conformance/tables/release-gate.json); a
pinned commit behind the default branch's head is still the release
object, a single ``v*`` tag on the owner pin means the same release
resumed — whoever claimed it — and only two or more tags refuse
``PF-RELEASE-ALREADY_RELEASED``; every batch pin must be on the default
branch's history, the owner repo must be covered, a capsule repo the
batch does not cover is not part of the release, and no finished batch
refuses ``PF-RELEASE-NO_GREEN_BATCH`` (never an invented release object)."""

import json
import os
import unittest
from typing import Any, Dict, List, Optional, Tuple

import release
from pfstep import LIBRARY

from . import schemacheck
from .gitworld import GitCase, git, write


def batch(wid: str, result: str, main: Dict[str, str], closed_at: str, seq: int = 1,
          status: str = "done", branch: str = "main", new_red: Optional[bool] = None) -> Dict[str, Any]:
    """An integrate batch work item as the hub list answers it."""
    rec: Dict[str, Any] = {"branch": branch, "result": result, "main": main, "closed_at": closed_at}
    if new_red is not None:
        rec["new_red"] = new_red
    return {"id": wid, "slug": "", "seq": seq, "status": status, "closed_at": closed_at,
            "updated_at": closed_at, "attrs": {"integration_batch": rec}}


def red(wid: str, state: str = "", waived: Optional[Dict[str, str]] = None, branch: str = "main") -> Dict[str, Any]:
    """A fix ticket carrying a known red of branch: open, or waived when a
    waiver is given."""
    if state == "":
        state = "waived" if waived is not None else "open"
    kr: Dict[str, Any] = {"branch": branch, "state": state, "tests": [{"repo": "app", "command": "make test", "unit": "t1"}]}
    if waived is not None:
        kr["waived"] = waived
    return {"id": wid, "slug": "", "status": "ready", "attrs": {"known_red": kr}}


LIST_BATCHES = "list --bundle integrate --limit 1000"
LIST_REDS = "list --attr known_red.branch=main --limit 1000"


class FakeHub:
    """``pf --json step hub list`` answered from fixed pages (the batches
    and the known reds); every call kept."""

    def __init__(self, items: List[Dict[str, Any]], fail: Optional[Exception] = None,
                 reds: Optional[List[Dict[str, Any]]] = None) -> None:
        self.items, self.fail, self.reds = items, fail, reds or []
        self.calls: List[str] = []

    def __call__(self, args: List[str]) -> bytes:
        self.calls.append(" ".join(args))
        if self.fail is not None:
            raise self.fail
        page = self.reds if "--attr" in args else self.items
        return json.dumps({"items": page}).encode("utf-8")


class RawHub(FakeHub):
    """A hub whose every list answers the same raw bytes."""

    def __init__(self, raw: bytes) -> None:
        super().__init__([])
        self.raw = raw

    def __call__(self, args: List[str]) -> bytes:
        self.calls.append(" ".join(args))
        return self.raw


def read_json(path: str) -> Dict[str, Any]:
    with open(path, encoding="utf-8") as f:
        doc = json.load(f)
    if not isinstance(doc, dict):
        raise AssertionError("not a JSON object: %s" % path)
    return doc


class ReleaseBatchTest(GitCase):
    """One capsule with real clones of real (bare, local) origins."""

    def setUp(self) -> None:
        super().setUp()
        self.cap = self.new_dir("capsule")
        self.env = {"PATH": os.environ.get("PATH", ""), "PF_ROUND": "1"}
        self.calls: List[str] = []  # the hub calls of the last resolve

    # -- the world ---------------------------------------------------------

    def repo(self, name: str, owner: bool = False) -> str:
        """One capsule clone of a fresh bare origin on main; the owner
        carries .polyforge/release.sh in its base commit."""
        origin = self.new_dir(name + ".git")
        git(self.tmp, "init", "-q", "--bare", "-b", "main", origin)
        seed = self.new_dir(name + "-seed")
        git(self.tmp, "clone", "-q", origin, seed)
        write(seed, {".polyforge/release.sh": "# procedure\n"} if owner else {"lib.txt": "x\n"})
        git(seed, "add", "-A")
        git(seed, "commit", "-q", "-m", "base")
        git(seed, "push", "-q", "origin", "main")
        clone = os.path.join(self.cap, "repos", name)
        git(self.tmp, "clone", "-q", origin, clone)
        return clone

    def commit(self, clone: str, msg: str, files: Dict[str, str]) -> str:
        """One pushed commit on the clone's main; answers its sha."""
        write(clone, files)
        git(clone, "add", "-A")
        git(clone, "commit", "-q", "-m", msg)
        git(clone, "push", "-q", "origin", "main")
        return git(clone, "rev-parse", "HEAD")

    def side(self, clone: str, msg: str) -> str:
        """One commit on a branch no default branch carries; answers its sha."""
        git(clone, "checkout", "-q", "-b", "side-" + msg.replace(" ", "-"))
        write(clone, {msg.replace(" ", "_") + ".txt": "side\n"})
        git(clone, "add", "-A")
        git(clone, "commit", "-q", "-m", msg)
        git(clone, "checkout", "-q", "main")
        return git(clone, "rev-parse", "side-" + msg.replace(" ", "-"))

    def tag(self, clone: str, name: str, commit: str, push: bool = True) -> None:
        """One annotated, pushed release tag at commit."""
        git(clone, "tag", "-a", "-m", name, name, commit)
        if push:
            git(clone, "push", "-q", "origin", "refs/tags/" + name)

    def resolve(self, hub: Optional[FakeHub], batches_file: str = "", pre_release: str = "",
            args: Optional[List[str]] = None) -> Tuple[int, Dict[str, Any], Optional[Dict[str, Any]]]:
        """release.py over this capsule; answers (exit code, the result file,
        the pins file when written)."""
        out = os.path.join(self.cap, "release-batch.json")
        pins = os.path.join(self.cap, "release-pins.json")
        argv = ["--capsule", self.cap, "--out", out, "--pins-out", pins]
        if batches_file:
            argv += ["--batches", batches_file]
        if pre_release:
            argv += ["--pre-release", pre_release]
        argv += args or []
        code = release.main(argv, self.env, hub_read=hub)
        res = read_json(out)
        pinsdoc: Optional[Dict[str, Any]] = None
        if os.path.exists(pins):
            pinsdoc = read_json(pins)
        self.calls = hub.calls if hub is not None else []
        return code, res, pinsdoc

    def owner_world(self, extra: List[str] = []) -> Tuple[str, Dict[str, str]]:
        """The owner repo app with two commits on main (the pin is the
        older one, so the batch pins a commit the default branch's head has
        moved past - the shape the origin-head release refused)."""
        app = self.repo("app", owner=True)
        for n in extra:
            self.repo(n)
        first = self.commit(app, "first", {"first.txt": "1\n"})
        second = self.commit(app, "second", {"second.txt": "2\n"})
        return app, {"first": first, "second": second}

    # -- 1. a green batch: the latest one wins, the pins are written -------

    def test_latest_green_batch_wins_and_pins_are_written(self) -> None:
        app, heads = self.owner_world()
        # main moves past the pin: the release object is still the pin
        self.commit(app, "third", {"third.txt": "3\n"})
        hub = FakeHub([
            batch("wi_b1", "green", {"app": heads["first"]}, "2026-11-17T08:00:00Z", seq=1),
            batch("wi_r0", "red", {"app": heads["second"]}, "2026-11-17T12:00:00Z", seq=2),
            batch("wi_b2", "green", {"app": heads["second"]}, "2026-11-18T08:00:00Z", seq=3),
        ])
        code, res, pins = self.resolve(hub)
        self.assertEqual(code, 0, res["summary"])
        self.assertEqual(res["verdict"], "pass")
        self.assertEqual(self.calls, [LIST_BATCHES, LIST_REDS])
        self.assertEqual(pins, {"batch": "wi_b2", "repos": {"app": heads["second"]}})
        d = res["details"]
        self.assertEqual((d["batch"], d["decision"], d["owner"], d["owner_pin"]),
                         ("wi_b2", "fresh", "app", heads["second"]))
        self.assertEqual(res["heads"], {"app": heads["second"]})
        self.assertEqual((d["branch"], d["batch_result"], d["known_red_waived"]), ("main", "green", []))
        self.assertNotIn("version", d)

    def test_a_batch_record_with_its_gates_releases_the_same(self) -> None:
        # a record's per-command gate results are read by no release rule:
        # an older release step meets them and decides as before
        app, heads = self.owner_world()
        b = batch("wi_b2", "green", {"app": heads["second"]}, "2026-11-18T08:00:00Z", seq=3)
        b["attrs"]["integration_batch"]["gates"] = {"app": {"commit": heads["second"], "passed": True, "run": "gate", "commands": [
            {"name": "unit", "phase": "full", "exit": 0, "log": "m1:artifacts/integrate/logs/app/1.log"}]}}
        code, res, pins = self.resolve(FakeHub([b]))
        self.assertEqual((code, res["verdict"]), (0, "pass"), res["summary"])
        self.assertEqual(pins, {"batch": "wi_b2", "repos": {"app": heads["second"]}})

    def test_a_red_batch_after_the_green_one_refuses(self) -> None:
        _, heads = self.owner_world()
        hub = FakeHub([
            batch("wi_r2", "red", {"app": heads["second"]}, "2026-11-19T08:00:00Z", seq=3),
            batch("wi_g", "green", {"app": heads["second"]}, "2026-11-18T08:00:00Z", seq=1),
        ])
        code, res, pins = self.resolve(hub)
        self.assertEqual(code, 1, res["summary"])
        self.assertEqual(res["verdict"], "fail")
        self.assertTrue(res["summary"].startswith("PF-RELEASE-LATEST_NOT_GREEN"), res["summary"])
        self.assertIn("wi_r2", res["summary"])
        self.assertIsNone(pins)

    def test_an_unfinished_batch_of_the_branch_refuses(self) -> None:
        _, heads = self.owner_world()
        hub = FakeHub([
            batch("wi_g", "green", {"app": heads["second"]}, "2026-11-18T08:00:00Z", seq=1),
            batch("wi_n", "green", {}, "2026-11-19T08:00:00Z", seq=2, status="running"),
            batch("wi_e", "red", {}, "2026-11-19T08:00:00Z", seq=3, status="running", branch="epic/4"),
        ])
        code, res, pins = self.resolve(hub)
        self.assertEqual(code, 1, res["summary"])
        self.assertTrue(res["summary"].startswith("PF-RELEASE-BATCH_RUNNING"), res["summary"])
        self.assertIn("wi_n", res["summary"])
        self.assertNotIn("wi_e", res["summary"], "another branch's batch is not this release's")
        self.assertIsNone(pins)

    # -- 1b. known reds: fixed or validly waived, else refuse ----------------

    def test_known_reds_block_until_fixed_or_waived(self) -> None:
        _, heads = self.owner_world()
        g = [batch("wi_g", "green", {"app": heads["second"]}, "2026-11-18T08:00:00Z")]
        now = ["--now", "2026-12-07T12:00:00Z"]
        later = {"reason": "only on one CI host", "until": "2026-12-08T00:00:00Z", "by": "usr_m"}
        ended = dict(later, until="2026-12-07T11:00:00Z")
        for name, reds, want in (
            ("an open red", [red("wi_f")], 1),
            ("an expired waiver", [red("wi_f", waived=ended)], 1),
            ("a waiver without a reason", [red("wi_f", waived=dict(later, reason=""))], 1),
            ("an open red carrying a waiver field", [red("wi_f", state="open", waived=later)], 1),
            ("a fixed red", [red("wi_f", state="fixed")], 0),
            ("a valid waiver", [red("wi_f", waived=later)], 0),
            ("a not-fixed red, carried on by a new fix ticket", [red("wi_f", state="not_fixed")], 0),
            ("another branch's red", [red("wi_f", branch="epic/4")], 0),
        ):
            with self.subTest(name):
                code, res, pins = self.resolve(FakeHub(g, reds=reds), args=now)
                self.assertEqual(code, want, res["summary"])
                if want:
                    self.assertTrue(res["summary"].startswith("PF-RELEASE-KNOWN_RED"), res["summary"])
                    self.assertIn("wi_f", res["summary"])
                    self.assertEqual([e["wi"] for e in res["details"]["known_red_blocking"]], ["wi_f"])
                    self.assertIsNone(pins)
                else:
                    self.assertEqual(pins, {"batch": "wi_g", "repos": {"app": heads["second"]}})

    def test_a_known_red_batch_releases_only_with_every_red_waived(self) -> None:
        _, heads = self.owner_world()
        kb = [batch("wi_k", "red", {"app": heads["second"]}, "2026-11-18T08:00:00Z", new_red=False)]
        later = {"reason": "only on one CI host", "until": "2026-12-08T00:00:00Z", "by": "usr_m"}
        code, res, _ = self.resolve(FakeHub(kb, reds=[red("wi_f")]), args=["--now", "2026-12-07T12:00:00Z"])
        self.assertEqual(code, 1, res["summary"])
        self.assertTrue(res["summary"].startswith("PF-RELEASE-KNOWN_RED"), res["summary"])
        code, res, pins = self.resolve(FakeHub(kb, reds=[red("wi_f", waived=later)]), args=["--now", "2026-12-07T12:00:00Z"])
        self.assertEqual(code, 0, res["summary"])
        self.assertEqual(pins, {"batch": "wi_k", "repos": {"app": heads["second"]}})
        self.assertEqual(res["details"]["batch_result"], "red")
        self.assertEqual([e["wi"] for e in res["details"]["known_red_waived"]], ["wi_f"])
        self.assertIn("1 known red waived", res["summary"])

    def test_a_bad_now_is_a_usage_error(self) -> None:
        self.owner_world()
        code = release.main(["--capsule", self.cap, "--now", "2026-12-07T12:00:00"], self.env, hub_read=FakeHub([]))
        self.assertEqual(code, 2)

    # -- 2. no finished batch: refuse ---------------------------------------

    def test_no_finished_batch_refuses(self) -> None:
        self.owner_world()
        old = batch("wi_o", "green", {"app": "0" * 40}, "2026-11-18T08:00:00Z")
        del old["attrs"]["integration_batch"]["branch"]
        for name, items in (
            ("only empty", [batch("wi_e", "empty", {}, "2026-11-18T09:00:00Z")]),
            ("a record from before branch lines", [old]),
            ("a done integrate item without a record", [{"id": "wi_g", "status": "done", "attrs": {}}]),
            ("nothing at all", []),
        ):
            with self.subTest(name):
                code, res, pins = self.resolve(FakeHub(items))
                self.assertEqual(code, 1)
                self.assertEqual(res["verdict"], "fail")
                self.assertTrue(res["summary"].startswith("PF-RELEASE-NO_GREEN_BATCH"), res["summary"])
                self.assertIsNone(pins)

    def test_the_shared_vectors(self) -> None:
        root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(release.__file__)))))
        with open(os.path.join(root, "conformance", "tables", "release-gate.json"), encoding="utf-8") as f:
            vec = json.load(f)
        self.assertGreaterEqual(len(vec["batch_selection"]), 10)
        for v in vec["batch_selection"]:
            with self.subTest(v["name"]):
                got = release.latest_batch(v["items"], v["branch"])
                self.assertEqual(got["ok"], v["want"]["ok"])
                if v["want"]["ok"]:
                    self.assertEqual((got["batch"], got["result"], got["main"]),
                                     (v["want"]["batch"], v["want"]["result"], v["want"]["main"]))
                else:
                    self.assertEqual(got["code"], v["want"]["code"])
        self.assertGreaterEqual(len(vec["known_red"]), 10)
        for v in vec["known_red"]:
            with self.subTest(v["name"]):
                now = release.stamp_of(v["now"])
                assert now is not None
                got = release.known_red_verdict(v["items"], v["branch"], now)
                self.assertEqual(got["ok"], v["want"]["ok"])
                self.assertEqual([e["wi"] for e in got["blocking"]], v["want"]["blocking"])
                self.assertEqual([e["wi"] for e in got["waived"]], v["want"]["waived"])

    # -- 3. the owner pin already carries its release tag -------------------

    def test_one_tag_on_the_owner_pin_resumes_whatever_claimed_it(self) -> None:
        app, heads = self.owner_world()
        self.commit(app, "third", {"third.txt": "3\n"})
        self.tag(app, "v1.2.3", heads["second"])
        # a list an earlier attempt of this work item kept: it lacks the tag
        pre = os.path.join(self.cap, "pre.txt")
        write(os.path.dirname(pre), {"pre.txt": ""})
        hub = FakeHub([batch("wi_g", "green", {"app": heads["second"]}, "2026-11-18T08:00:00Z")])
        code, res, pins = self.resolve(hub, pre_release=pre)
        self.assertEqual(code, 0, res["summary"])
        self.assertEqual(res["verdict"], "pass")
        d = res["details"]
        self.assertEqual((d["decision"], d["version"]), ("resume", "v1.2.3"))
        self.assertEqual(pins, {"batch": "wi_g", "repos": {"app": heads["second"]}})
        self.assertIn("never a second version", res["summary"])

    def test_two_tags_on_the_owner_pin_refuse(self) -> None:
        app, heads = self.owner_world()
        self.tag(app, "v1.2.3", heads["second"])
        self.tag(app, "v1.2.4", heads["second"])
        hub = FakeHub([batch("wi_g", "green", {"app": heads["second"]}, "2026-11-18T08:00:00Z")])
        code, res, pins = self.resolve(hub)
        self.assertEqual(code, 1)
        self.assertEqual(res["verdict"], "fail")
        self.assertTrue(res["summary"].startswith("PF-RELEASE-ALREADY_RELEASED"), res["summary"])
        for t in ("v1.2.3", "v1.2.4"):
            self.assertIn(t, res["summary"])
        self.assertIsNone(pins)

    def test_a_new_tag_elsewhere_with_a_kept_list_refuses(self) -> None:
        app, heads = self.owner_world()
        self.tag(app, "v0.9.0", heads["first"])
        pre = os.path.join(self.cap, "pre.txt")
        write(os.path.dirname(pre), {"pre.txt": ""})  # recorded before v0.9.0 existed
        hub = FakeHub([batch("wi_g", "green", {"app": heads["second"]}, "2026-11-18T08:00:00Z")])
        code, res, pins = self.resolve(hub, pre_release=pre)
        self.assertEqual(code, 1)
        self.assertEqual(res["verdict"], "fail")
        self.assertTrue(res["summary"].startswith("PF-RELEASE-ALREADY_RELEASED"), res["summary"])
        self.assertIn("v0.9.0", res["summary"])
        self.assertIn("not on the owner pin", res["summary"])
        self.assertIsNone(pins)

    # -- 4. a pin no longer on the default branch ---------------------------

    def test_a_pin_off_the_default_branch_refuses(self) -> None:
        app, heads = self.owner_world()
        off = self.side(app, "off the branch")
        for name, pin in (("a side-branch commit", off), ("a commit the clone does not know", "0" * 39 + "1")):
            with self.subTest(name):
                code, res, pins = self.resolve(FakeHub([batch("wi_g", "green", {"app": pin}, "2026-11-18T08:00:00Z")]))
                self.assertEqual(code, 1)
                self.assertEqual(res["verdict"], "fail")
                self.assertTrue(res["summary"].startswith("PF-RELEASE-PIN_OFF_DEFAULT"), res["summary"])
                self.assertIn("app", res["summary"])
                self.assertIsNone(pins)

    # -- 5. multi-repo: the whole batch is the release object ----------------

    def test_multi_repo_pins_cover_the_batch_and_exclude_the_uncovered(self) -> None:
        app, heads = self.owner_world(extra=["lib", "extra"])
        lib = os.path.join(self.cap, "repos", "lib")
        libhead = self.commit(lib, "lib change", {"lib2.txt": "2\n"})
        hub = FakeHub([batch("wi_g", "green", {"app": heads["second"], "lib": libhead}, "2026-11-18T08:00:00Z")])
        code, res, pins = self.resolve(hub)
        self.assertEqual(code, 0, res["summary"])
        self.assertEqual(pins, {"batch": "wi_g", "repos": {"app": heads["second"], "lib": libhead}})
        self.assertEqual(res["details"]["excluded_repos"], ["extra"])
        self.assertEqual(res["heads"], {"app": heads["second"], "lib": libhead})

    def test_an_uncovered_owner_refuses(self) -> None:
        _, heads = self.owner_world(extra=["lib"])
        lib = os.path.join(self.cap, "repos", "lib")
        libhead = self.commit(lib, "lib change", {"lib2.txt": "2\n"})
        hub = FakeHub([batch("wi_g", "green", {"lib": libhead}, "2026-11-18T08:00:00Z")])
        code, res, pins = self.resolve(hub)
        self.assertEqual(code, 1)
        self.assertEqual(res["verdict"], "fail")
        self.assertTrue(res["summary"].startswith("PF-RELEASE-UNPINNED_OWNER"), res["summary"])
        self.assertIn("app", res["summary"])
        self.assertIsNone(pins)

    def test_owner_resolution(self) -> None:
        # two owners: a loud failure naming every candidate
        self.repo("app", owner=True)
        self.repo("other", owner=True)
        code, res, pins = self.resolve(FakeHub([]))
        self.assertEqual(code, 1)
        self.assertTrue(res["summary"].startswith("PF-RELEASE-AMBIGUOUS_OWNER"), res["summary"])
        for n in ("app", "other"):
            self.assertIn(n, res["summary"])
        self.assertIsNone(pins)
        # zero owners: a release work item without a procedure is an error
        self.cap = self.new_dir("capsule2")
        os.makedirs(os.path.join(self.cap, "repos", "lib"), exist_ok=True)
        code, res, _ = self.resolve(FakeHub([]))
        self.assertEqual(code, 1)
        self.assertIn("no repo in the capsule carries .polyforge/release.sh", res["summary"])

    # -- 6. not judged: fail closed ------------------------------------------

    def test_unreadable_inputs_exit_2(self) -> None:
        _, heads = self.owner_world()
        cases: List[Tuple[str, Any, str]] = [
            ("the hub", FakeHub([], fail=RuntimeError("pf step hub list: exit status 1: DAEMON-403")), "hub"),
            ("a missing closed_at", FakeHub([{"id": "wi_g", "status": "done",
                                              "attrs": {"integration_batch": {"branch": "main", "result": "green", "main": {"app": heads["second"]}}}}]), "closed_at"),
            ("a short sha", FakeHub([batch("wi_g", "green", {"app": "deadbeef"}, "2026-11-18T08:00:00Z")]), "full commit id"),
            ("a repo no clone is of", FakeHub([batch("wi_g", "green", {"ghost": "0" * 40}, "2026-11-18T08:00:00Z")]), "ghost"),
            ("an answer that is no list", RawHub(b'{"items": 3}'), "no work item list"),
            ("an answer that is no JSON", RawHub(b"DAEMON-500"), "not JSON"),
        ]
        for name, hub, want in cases:
            with self.subTest(name):
                code, res, pins = self.resolve(hub)
                self.assertEqual(code, 2, res["summary"])
                self.assertEqual(res["verdict"], "error")
                self.assertIn(want, res["summary"])
                self.assertIsNone(pins)

    def test_an_unresolvable_default_branch_exits_2(self) -> None:
        _, heads = self.owner_world()
        app = os.path.join(self.cap, "repos", "app")
        git(app, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD")
        code, res, _ = self.resolve(FakeHub([batch("wi_g", "green", {"app": heads["second"]}, "2026-11-18T08:00:00Z")]))
        self.assertEqual(code, 2)
        self.assertEqual(res["verdict"], "error")
        self.assertIn("default branch", res["summary"])

    # -- 7. the CLI's own shapes ----------------------------------------------

    def test_snapshot_input_and_result_schema(self) -> None:
        _, heads = self.owner_world()
        snap = os.path.join(self.cap, "batches.json")
        write(os.path.dirname(snap), {"batches.json": json.dumps(
            {"items": [batch("wi_g", "green", {"app": heads["second"]}, "2026-11-18T08:00:00Z")]})})
        reds = os.path.join(self.cap, "reds.json")
        write(os.path.dirname(reds), {"reds.json": json.dumps({"items": [red("wi_f", state="fixed")]})})
        code, res, pins = self.resolve(None, batches_file=snap, args=["--known-red", reds])
        self.assertEqual(code, 0, res["summary"])
        self.assertEqual(pins, {"batch": "wi_g", "repos": {"app": heads["second"]}})
        self.assertEqual(res["command"], "release.py")
        self.assertEqual(res["version"], LIBRARY)
        with open(os.path.join(os.path.dirname(os.path.abspath(release.__file__)), "schema", "pf-step-result-1.json"),
                  encoding="utf-8") as f:
            schema = json.load(f)
        errs = schemacheck.errors(schema, res)
        self.assertEqual(errs, [], str(errs))
        # the snapshot file may also be a bare array
        write(os.path.dirname(snap), {"batches.json": json.dumps(
            [batch("wi_g", "green", {"app": heads["second"]}, "2026-11-18T08:00:00Z")])})
        code, res, pins = self.resolve(None, batches_file=snap, args=["--known-red", reds])
        self.assertEqual(code, 0, res["summary"])
        self.assertEqual(pins, {"batch": "wi_g", "repos": {"app": heads["second"]}})


if __name__ == "__main__":
    unittest.main()
