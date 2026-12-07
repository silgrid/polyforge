# carries: workflows/_shared/scripts/verify-scope, workflows/_shared/scripts/tests/test_release_check.py
"""A check the project runs only for a release, registered by the paths
that reach it: ``release_check=<name>|<glob>[,<glob>…]|<command>``. A change
touching one of its paths selects it on the scoped and light reports; the
full tier never carries it; every report echoes the whole declaration (the
seal's list). A malformed declaration fails the conf closed. The env_umask
and env_tool keys belong to env-fingerprint: the engine accepts them
silently."""

import json
import os
import subprocess
from typing import Any, Dict, List, cast

from .gitworld import GitCase, Repo

SCRIPTS = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ENGINE = os.path.join(SCRIPTS, "verify-scope")

CONF = ("stack=none\nfast_gate=echo fast-one\nscoped_command=src/*|echo scoped-src\nfull_command=echo full-one\n"
        "release_check=desktop|app/main/*,app/preload/*|echo desktop-smoke\n"
        "release_check=kit|tools/kit/*|echo kit-selftest\n")


def engine(d: str, *flags: str) -> "subprocess.CompletedProcess[str]":
    return subprocess.run(["python3", ENGINE, "--json", "--base", "HEAD~1", *flags], cwd=d, capture_output=True,
                          text=True, stdin=subprocess.DEVNULL)


def report(c: "subprocess.CompletedProcess[str]") -> Dict[str, Any]:
    return cast(Dict[str, Any], json.loads(c.stdout))


def cmds(c: "subprocess.CompletedProcess[str]") -> List[Dict[str, Any]]:
    return cast(List[Dict[str, Any]], report(c)["commands"])


class ReleaseCheckTest(GitCase):
    def changed(self, conf: str, path: str) -> str:
        d = self.new_dir("r-%d" % abs(hash((conf, path))))
        r = Repo(d, {".polyforge/verify-scope.conf": conf, "README": "x\n"})
        r.commit("change", {path: "changed\n"})
        return d

    def test_a_touched_path_selects_its_release_check(self) -> None:
        # stack=none has no analyzer: its report is full, so the scoped shape needs a pin with one
        d = self.changed(CONF.replace("stack=none", "stack=python"), "app/preload/x.ts")
        for flags in ((), ("--light",)):
            with self.subTest(flags=flags):
                c = engine(d, *flags)
                self.assertEqual(c.returncode, 0, c.stderr)
                rel = [x for x in cmds(c) if x["source"] == "release"]
                self.assertEqual([(x["name"], x["phase"], x["cmd"]) for x in rel],
                                 [("desktop", "scoped", "echo desktop-smoke")])

    def test_an_untouched_path_selects_none(self) -> None:
        c = engine(self.changed(CONF.replace("stack=none", "stack=python"), "docs.md"), "--light")
        self.assertEqual(c.returncode, 0, c.stderr)
        self.assertEqual([x for x in cmds(c) if x["source"] == "release"], [])

    def test_the_full_tier_never_carries_one(self) -> None:
        c = engine(self.changed(CONF, "tools/kit/run.sh"), "--full")
        self.assertEqual(c.returncode, 0, c.stderr)
        self.assertEqual([x for x in cmds(c) if x["source"] == "release"], [])

    def test_every_report_echoes_the_declaration(self) -> None:
        c = engine(self.changed(CONF, "docs.md"), "--full")
        self.assertEqual(c.returncode, 0, c.stderr)
        self.assertEqual(report(c)["release_checks"], [
            {"name": "desktop", "paths": ["app/main/*", "app/preload/*"], "cmd": "echo desktop-smoke"},
            {"name": "kit", "paths": ["tools/kit/*"], "cmd": "echo kit-selftest"},
        ])

    def test_an_undeclared_repository_keeps_its_report_keys(self) -> None:
        c = engine(self.changed("stack=none\nfast_gate=echo f\n", "a.txt"), "--full")
        self.assertEqual(c.returncode, 0, c.stderr)
        self.assertNotIn("release_checks", report(c))

    def test_a_malformed_declaration_fails_closed(self) -> None:
        for bad in ("release_check=x|a/*\n", "release_check=|a/*|echo\n", "release_check=x||echo\n",
                    "release_check=x|a/*|\n", "release_check=-x|a/*|echo\n",
                    "release_check=x|a/*|echo\nrelease_check=x|b/*|echo\n"):
            with self.subTest(bad=bad):
                c = engine(self.changed("stack=python\nfast_gate=echo f\n" + bad, "a/b.txt"), "--light")
                self.assertEqual(c.returncode, 0, c.stderr)
                self.assertIn("release_check", c.stderr)
                self.assertEqual(report(c)["mode"], "full", "a malformed declaration forces the full tier")

    def test_the_environment_keys_are_accepted_silently(self) -> None:
        c = engine(self.changed("stack=none\nfast_gate=echo f\nenv_umask=022\nenv_tool=node git\n", "a.txt"),
                   "--full")
        self.assertEqual(c.returncode, 0, c.stderr)
        self.assertNotIn("env_umask", c.stderr)
        self.assertNotIn("env_tool", c.stderr)

    def test_a_release_check_takes_check_prerequisites(self) -> None:
        conf = CONF.replace("stack=none", "stack=python") + "check_requires_env=desktop|DISPLAY\n"
        c = engine(self.changed(conf, "app/main/a.ts"), "--light")
        self.assertEqual(c.returncode, 0, c.stderr)
        rel = [x for x in cmds(c) if x["source"] == "release"]
        self.assertEqual(rel[0]["requires_env"], ["DISPLAY"])

    def test_a_release_check_never_shares_a_conf_command_name(self) -> None:
        conf = "stack=python\ncheck=dup|fast|echo a\nrelease_check=dup|a/*|echo b\n"
        c = engine(self.changed(conf, "a/b.txt"), "--light")
        self.assertIn("release_check 'dup'", c.stderr)
        self.assertEqual(report(c)["mode"], "full")
