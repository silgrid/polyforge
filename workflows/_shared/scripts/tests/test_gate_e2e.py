"""The integrate lane's e2e on a shared environment, gate.py's side: with
the full gate's e2e_env parameter set (PF_PARAM_E2E_ENV), the capsule
mode deploys the batch's pins there through `pf step env deploy` once every
repo passed and before any green tag; a red e2e is a red gate (exit 1,
no tag), a skip, a held environment or a call that fails is not judged
(exit 2); unset, nothing is asked. The triage of a gate whose only red is
the e2e names it as one unit: unattributed, or known_red when an active
known red carries it."""

import json
import os
import stat
import subprocess
import tempfile
import unittest
from typing import Any, Dict, List

import gate
from pfstep import result

from . import schemacheck
from .fakebox import FakeRuntime
from .gatefix import HAVE_BASH, HAVE_GIT, HAVE_PY, gate_clone, git_t, read_json, run_main

ISO = ["--isolation", "container"]

with open(result.SCHEMA_PATH, encoding="utf-8") as _f:
    SCHEMA: Dict[str, Any] = json.load(_f)

FAKE_PF = """#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_PF_CALLS"
cat "$FAKE_PF_ANSWER"
exit "${FAKE_PF_EXIT:-0}"
"""


def answer(result_: str, detail: str) -> Dict[str, Any]:
    return {"env": "staging", "kind": "shared", "repo": "app", "commit": "c0ffee", "result": result_, "step": "e2e",
            "exit": 0 if result_ == "ok" else 1, "detail": detail, "log_tail": "== e2e\n", "evidence": "recorded on p#9 (attrs env_deploy)"}


@unittest.skipUnless(HAVE_GIT and HAVE_BASH and HAVE_PY, "git, bash and python3 needed")
class GateE2ETest(unittest.TestCase):
    def setUp(self) -> None:
        self._td = tempfile.TemporaryDirectory()
        self.root = os.path.realpath(self._td.name)
        self.fb = FakeRuntime(os.path.join(self.root, "box-tmp"))
        self.capsule = os.path.join(self.root, "capsule")
        self.origin = os.path.join(self.root, "app.git")
        seed = gate_clone(self.root, "stack=none\nfast_gate=echo one\n", name="seed")
        git_t(self.root, "init", "-q", "--bare", "-b", "main", self.origin)
        git_t(seed, "push", "-q", self.origin, "main")
        git_t(self.root, "clone", "-q", self.origin, os.path.join(self.capsule, "repos", "app"))
        self.head = git_t(seed, "rev-parse", "HEAD")
        self.pins = os.path.join(self.capsule, "pins.json")
        with open(self.pins, "w", encoding="utf-8") as f:
            json.dump({"heads": {"app": self.head}, "gated": ["app"]}, f)
        self.out = os.path.join(self.capsule, "artifacts", "integrate", "gate.json")
        bin_dir = os.path.join(self.root, "bin")
        os.makedirs(bin_dir)
        pf = os.path.join(bin_dir, "pf")
        with open(pf, "w", encoding="utf-8") as f:
            f.write(FAKE_PF)
        os.chmod(pf, stat.S_IRWXU)
        self.calls = os.path.join(self.root, "calls.txt")
        self.answer_file = os.path.join(self.root, "answer.json")
        self.env = {"PATH": bin_dir + os.pathsep + os.environ.get("PATH", ""), "FAKE_PF_CALLS": self.calls,
                    "FAKE_PF_ANSWER": self.answer_file, "PF_WI_ID": "wi_batch", "PF_ROUND": "1", "PF_DAEMON_ID": "m-gate"}

    def tearDown(self) -> None:
        self._td.cleanup()

    def gate(self, e2e_env: str, ans: Any, code: int = 0) -> Any:
        with open(self.answer_file, "w", encoding="utf-8") as f:
            f.write(ans if isinstance(ans, str) else json.dumps(ans))
        env = dict(self.env, FAKE_PF_EXIT=str(code))
        if e2e_env:
            env["PF_PARAM_E2E_ENV"] = e2e_env
        m = run_main(ISO + ["--capsule", self.capsule, "--pins", self.pins, "--mark-green", "--summary", "batch",
                            "--json", "--out", self.out], self.root, env=env, runtime=self.fb)
        doc = read_json(self.out)
        self.assertEqual(schemacheck.errors(SCHEMA, doc), [], doc)
        return m, doc

    def asked(self) -> List[str]:
        if not os.path.exists(self.calls):
            return []
        with open(self.calls, encoding="utf-8") as f:
            return f.read().splitlines()

    def tags(self) -> str:
        return subprocess.run(["git", "ls-remote", "--tags", self.origin], stdout=subprocess.PIPE, check=True).stdout.decode()

    def test_unset_asks_nothing(self) -> None:
        m, doc = self.gate("", answer("failed", "never asked"))
        self.assertEqual(m.exit, 0, m.stdout + m.stderr)
        self.assertEqual(self.asked(), [])
        self.assertNotIn("e2e", doc["details"])
        self.assertIn("green/", self.tags())

    def test_a_passing_e2e_is_recorded_before_the_green_tag(self) -> None:
        m, doc = self.gate("staging", answer("ok", "deploy and health and e2e passed"))
        self.assertEqual(m.exit, 0, m.stdout + m.stderr)
        self.assertEqual(self.asked(), ["--json step env deploy staging"])
        e = doc["details"]["e2e"]
        self.assertEqual((e["env"], e["result"], e["detail"]), ("staging", "ok", "deploy and health and e2e passed"))
        self.assertIn("e2e on staging passed", doc["summary"])
        self.assertIn("green/", self.tags())

    def test_a_red_e2e_is_a_red_gate_and_no_tag(self) -> None:
        m, doc = self.gate("staging", answer("failed", "e2e exited 3"), code=1)
        self.assertEqual(m.exit, 1, m.stdout + m.stderr)
        self.assertEqual((doc["details"]["e2e"]["result"], doc["details"]["e2e"]["step"]), ("failed", "e2e"))
        self.assertIn("the e2e on staging failed: e2e exited 3", doc["summary"])
        self.assertTrue(doc["details"]["repos"]["app"]["result"]["passed"], "every repo itself passed")
        self.assertNotIn("tags", doc["details"])
        self.assertEqual(self.tags(), "", "a red batch carries no green tag")

    def test_skipped_busy_or_a_failed_call_is_not_judged(self) -> None:
        for ans, code, why in ((answer("skipped", "env staging is not configured on this host"), 0, "not configured"),
                               ("", 75, "exit status 75"),
                               ("not json", 1, "exit status 1")):
            with self.subTest(why):
                m, doc = self.gate("staging", ans, code=code)
                self.assertEqual(m.exit, 2, m.stdout + m.stderr)
                self.assertIn("not judged: the e2e on staging", doc["summary"])
                self.assertIn(why, doc["summary"])
                self.assertEqual(self.tags(), "")

    def triage(self, known: List[Dict[str, Any]]) -> Any:
        self.gate("staging", answer("failed", "e2e exited 3"), code=1)
        batch = os.path.join(self.capsule, "artifacts", "integrate", "batch.json")
        with open(batch, "w", encoding="utf-8") as f:
            json.dump({"schema": "pf-step-result/1", "command": "integrate.py",
                       "details": {"landings": [], "repos": {"app": {"from": self.head}}, "known_reds": known}}, f)
        out = os.path.join(self.capsule, "artifacts", "integrate", "triage.json")
        m = run_main(ISO + ["--triage", "--capsule", self.capsule, "--pins", self.pins, "--gate", self.out, "--batch", batch,
                            "--json", "--out", out], self.root, env=dict(self.env, PF_PARAM_E2E_ENV="staging"), runtime=self.fb)
        return m, read_json(out)

    def test_the_triage_of_a_red_e2e_names_one_unattributed_unit(self) -> None:
        m, doc = self.triage([])
        self.assertEqual(m.exit, 1, m.stdout + m.stderr)
        d = doc["details"]
        self.assertEqual(d["units"], [{"repo": "app", "command": gate.E2E_COMMAND, "unit": "env:staging", "class": "unattributed",
                                       "why": "the e2e on the shared environment staging failed: e2e exited 3"}])
        self.assertEqual((d["new_red"], d["all_flaky"]), (True, False))

    def test_the_triage_leaves_a_known_red_e2e_out(self) -> None:
        rec = {"tests": [{"repo": "app", "command": gate.E2E_COMMAND, "unit": "env:staging"}]}
        m, doc = self.triage([{"wi": "wi_k", "name": "p#8", "record": rec}])
        self.assertEqual(m.exit, 1, m.stdout + m.stderr)
        self.assertEqual([(u["unit"], u["class"]) for u in doc["details"]["units"]], [("env:staging", "known_red")])
        self.assertFalse(doc["details"]["new_red"])


if __name__ == "__main__":
    unittest.main()
