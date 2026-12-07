"""premises.py: the premises a second rework round rests on — each one's
check run by the script itself (argv, exit, output tail recorded, never
filled in by the agent), dropped with a reason when the work stops relying
on it, and the round's result file: pass only when at least one premise
holds and none it still relies on is broken."""

import json
import os
import subprocess
import sys
import tempfile
import unittest
from typing import Any, Dict, Optional, Tuple

from .schemacheck import errors as schema_errors

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)
SCRIPT = os.path.join(SCRIPTS, "premises.py")

with open(os.path.join(SCRIPTS, "schema", "pf-step-result-1.json"), encoding="utf-8") as _f:
    SCHEMA = json.load(_f)


class PremisesTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.capsule = self.tmp.name
        self.env = {"PATH": os.environ.get("PATH", ""), "PF_ROUND": "3", "LANG": "C.UTF-8"}

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def pf(self, *args: str, env: Optional[Dict[str, str]] = None) -> Tuple[int, str, str]:
        p = subprocess.run([sys.executable, "-I", SCRIPT] + list(args), cwd=self.capsule,
                           env=env or self.env, capture_output=True, text=True, timeout=60)
        return p.returncode, p.stdout, p.stderr

    def record(self) -> Tuple[int, Any, str]:
        code, out, err = self.pf("record", "--json", "--out", "artifacts/rework/premises.json")
        doc = json.loads(out) if out.strip() else None
        return code, doc, err

    def test_held_premise_passes_and_the_script_records_the_run(self) -> None:
        code, _, err = self.pf("run", "--id", "P1", "--premise", "the fixture still parses", "--", sys.executable, "-c", "print('ok')")
        self.assertEqual(code, 0, err)
        code, doc, err = self.record()
        self.assertEqual(code, 0, err)
        self.assertEqual(schema_errors(SCHEMA, doc), [])
        self.assertEqual((doc["verdict"], doc["round"]), ("pass", "3"))
        p = doc["details"]["premises"][0]
        self.assertEqual((p["id"], p["state"], p["exit_code"]), ("P1", "held", 0))
        self.assertIn("ok", p["output_tail"])
        with open(os.path.join(self.capsule, "artifacts", "rework", "premises.json"), encoding="utf-8") as f:
            self.assertEqual(json.load(f)["verdict"], "pass")

    def test_a_broken_premise_fails_the_round_until_it_holds_or_is_dropped(self) -> None:
        self.pf("run", "--id", "P1", "--premise", "the service answers", "--", sys.executable, "-c", "import sys; sys.exit(4)")
        code, doc, _ = self.record()
        self.assertEqual((code, doc["verdict"]), (1, "fail"))
        self.assertEqual(doc["details"]["premises"][0]["state"], "broken")
        code, _, err = self.pf("drop", "--id", "P1", "--why", "the change no longer calls the service")
        self.assertEqual(code, 0, err)
        code, doc, _ = self.record()
        self.assertEqual(code, 1, "a round must rest on one premise that holds")
        self.pf("run", "--id", "P2", "--premise", "the schema file is valid", "--", sys.executable, "-c", "pass")
        code, doc, _ = self.record()
        self.assertEqual((code, doc["verdict"]), (0, "pass"))
        states = {p["id"]: p["state"] for p in doc["details"]["premises"]}
        self.assertEqual(states, {"P1": "dropped", "P2": "held"})

    def test_premises_of_another_round_do_not_count(self) -> None:
        self.pf("run", "--id", "P1", "--premise", "x", "--", sys.executable, "-c", "pass")
        env = dict(self.env, PF_ROUND="4")
        code, out, _ = self.pf("record", "--json", "--out", "artifacts/rework/premises.json", env=env)
        self.assertEqual(code, 1)
        self.assertEqual(json.loads(out)["details"]["premises"], [])

    def test_usage_errors_exit_2(self) -> None:
        for args in (["run", "--id", "P1", "--premise", "x"], ["run", "--id", "bad id", "--premise", "x", "--", "true"],
                     ["drop", "--id", "P9", "--why", "x"], ["record"], []):
            code, _, _ = self.pf(*args)
            self.assertEqual(code, 2, args)
        code, _, _ = self.pf("record", "--json", "--out", "x.json", env={"PATH": self.env["PATH"]})
        self.assertEqual(code, 2, "outside a step round there is no round to record")


if __name__ == "__main__":
    unittest.main()
