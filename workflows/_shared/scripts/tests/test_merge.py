# carries: workflows/_shared/scripts/merge.py, skills/polyforge/SKILL.md
"""回归测试：merge 在执行外部合入前必须重新确认默认分支版本。"""
import importlib.util
import json
import os
import stat
from typing import Callable, Dict, Tuple, cast
import unittest

from .test_scripts import HAVE_GIT, World, repo_of, write

MERGE_PATH = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "merge.py")

_spec = importlib.util.spec_from_file_location("merge_entry", MERGE_PATH)
assert _spec is not None and _spec.loader is not None
merge = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(merge)


class MergeDefaultBranchFreshnessTest(unittest.TestCase):
    def test_same_verified_base_allows_merge(self) -> None:
        check = cast(Callable[[str, str], str], getattr(merge, "default_branch_update_reason", None))
        self.assertIsNotNone(check)
        self.assertEqual(check("base-1", "base-1"), "")

    def test_new_default_commit_routes_back_to_sync(self) -> None:
        check = cast(Callable[[str, str], str], getattr(merge, "default_branch_update_reason", None))
        self.assertIsNotNone(check)
        reason = check("base-1", "base-2")
        self.assertIn("default branch moved since verification", reason)
        self.assertIn("sync", reason)


SWEEP_CONF = ".polyforge/branch-sweep.conf"


def world_with_conf(tc: unittest.TestCase, conf: str) -> World:
    """A world whose main carries conf as the sweep setting ("" = no file),
    the work item's clone rebased onto it before its change."""
    w = World(tc, "app")
    if conf:
        w.main_moves("app", {SWEEP_CONF: conf})
        w.git(w.dir("app"), "fetch", "-q", "origin")
        w.git(w.dir("app"), "reset", "-q", "--hard", "origin/main")
    return w


def merge_inputs(w: World, entry: Dict[str, str]) -> Tuple[str, str, str, str]:
    publish = os.path.join(w.capsule, "artifacts", "publish.json")
    write(w.capsule, "artifacts/publish.json", json.dumps({"repos": [entry]}))
    verified = os.path.join(w.capsule, "artifacts", "verify", "result.json")
    base = w.git(w.dir("app"), "rev-parse", "refs/remotes/origin/main")
    write(w.capsule, "artifacts/verify/result.json", json.dumps({
        "schema": "pf-step-result/1", "heads": {"app": entry["head"]},
        "details": {"repos": [{"name": "app", "base": base}]}}))
    out = os.path.join(w.capsule, "artifacts", "merge", "result.json")
    landing = os.path.join(w.capsule, "artifacts", "merge", "landing.json")
    return publish, verified, out, landing


def origin_has(w: World, branch: str) -> bool:
    refs = w.git(os.path.join(w.origins, "app.git"), "for-each-ref", "--format=%(refname)", "refs/heads/")
    return "refs/heads/" + branch in refs.split()


@unittest.skipUnless(HAVE_GIT, "git or bash not installed")
class MergeDeletesTheTicketBranchTest(unittest.TestCase):
    """After every PR landed, merge.py deletes the ticket's published
    branch where the target branch's .polyforge/branch-sweep.conf says
    delete=true; a refused or impossible deletion is recorded and never
    changes the verdict."""

    def run_merge(self, w: World, hook: str = "") -> Tuple[int, Dict[str, object], str, str]:
        head = w.change("app", {"feature.txt": "f\n"}, "app-section")
        publish, verified, out, landing = merge_inputs(w, w.publish("app"))
        if hook:
            p = os.path.join(w.gh, "app", "prs", "1", "after-merge")
            write(os.path.dirname(p), "after-merge", hook)
            os.chmod(p, os.stat(p).st_mode | stat.S_IXUSR)
        code, res, err = w.run("merge.py", "--publish", publish, "--verified", verified, "--landing-out", landing,
                               "--capsule", w.capsule, "--json", "--out", out)
        assert res is not None
        self.assertEqual(code, 0, err)
        self.assertTrue(os.path.exists(landing))
        return code, res, err, head

    def test_delete_true_deletes_the_landed_branch(self) -> None:
        w = world_with_conf(self, "# landed ticket branches go\ndelete=true\n")
        _, res, _, head = self.run_merge(w)
        r = repo_of(res, "app")
        self.assertFalse(origin_has(w, World.BRANCH))
        self.assertEqual(r.get("branch_deleted"), head, r)
        self.assertIn("deleted", str(res["summary"]))
        self.assertIn(head, str(res["summary"]))  # the head it can be pushed back from

    def test_no_conf_keeps_the_branch(self) -> None:
        w = world_with_conf(self, "")
        _, res, _, _ = self.run_merge(w)
        r = repo_of(res, "app")
        self.assertTrue(origin_has(w, World.BRANCH))
        self.assertNotIn("branch_deleted", r)
        self.assertIn("delete=true", str(r.get("branch_kept")), r)
        self.assertNotIn("ticket branch", str(res["summary"]))  # the repository's choice, not news

    def test_delete_false_keeps_the_branch(self) -> None:
        w = world_with_conf(self, "delete=false\n")
        _, res, _, _ = self.run_merge(w)
        self.assertTrue(origin_has(w, World.BRANCH))
        self.assertIn("delete=true", str(repo_of(res, "app").get("branch_kept")))

    def test_the_conf_takes_delete_only(self) -> None:
        parse = cast(Callable[[str], bool], getattr(merge, "parse_sweep_conf"))
        self.assertTrue(parse("# c\n\ndelete=true\n"))
        self.assertFalse(parse(""))
        with self.assertRaises(ValueError):
            parse("delete=true\ncanceled_days=7\n")

    def test_an_unreadable_conf_keeps_the_branch_and_still_lands(self) -> None:
        w = world_with_conf(self, "delete=yes please\n")
        _, res, _, _ = self.run_merge(w)
        self.assertTrue(origin_has(w, World.BRANCH))
        self.assertIn(SWEEP_CONF, str(repo_of(res, "app").get("branch_kept")))

    def test_a_branch_pushed_after_the_merge_is_kept(self) -> None:
        # the compare-and-set: a commit pushed to the branch after the
        # merge is work nobody landed, so the deletion is refused
        w = world_with_conf(self, "delete=true\n")
        hook = "\n".join([
            "#!/bin/sh", "set -e", "c=$(mktemp -d)", 'git clone -q "$1" "$c/x"', 'cd "$c/x"',
            "git checkout -q " + World.BRANCH, "echo late > late.txt", "git add late.txt",
            "git -c user.name=t -c user.email=t@invalid commit -q -m late",
            "git push -q origin HEAD:refs/heads/" + World.BRANCH, 'rm -rf "$c"', ""])
        _, res, _, _ = self.run_merge(w, hook)
        r = repo_of(res, "app")
        self.assertTrue(origin_has(w, World.BRANCH))
        self.assertNotIn("branch_deleted", r)
        self.assertIn("ticket branch kept", str(res["summary"]))
        self.assertIn("not deleted", str(r.get("branch_kept")), r)

    def test_a_rerun_after_the_branch_is_gone_still_passes(self) -> None:
        w = world_with_conf(self, "delete=true\n")
        _, res, _, _ = self.run_merge(w)
        self.assertFalse(origin_has(w, World.BRANCH))
        publish, verified, out, landing = (os.path.join(w.capsule, "artifacts", "publish.json"),
                                           os.path.join(w.capsule, "artifacts", "verify", "result.json"),
                                           os.path.join(w.capsule, "artifacts", "merge", "result.json"),
                                           os.path.join(w.capsule, "artifacts", "merge", "landing.json"))
        code, res2, err = w.run("merge.py", "--publish", publish, "--verified", verified, "--landing-out", landing,
                                "--capsule", w.capsule, "--json", "--out", out)
        assert res2 is not None
        self.assertEqual(code, 0, err)
        r = repo_of(res2, "app")
        self.assertEqual(r["how"], "merged", r)
        self.assertNotIn("branch_deleted", r)


if __name__ == "__main__":
    unittest.main()
