# carries: workflows/_shared/scripts/facts.py, workflows/_shared/scripts/pfstep/reconcile.py
"""A docs-only ticket closes with no unit: when every criterion of the
judged list is covered `doc` in the plan's `## Coverage` and the change
touches only `docs/` or `*.md` files, the build's facts (the `build` kind
and the hand-off gate's D1) take an empty units.json — the step text
says a doc-type criterion gets no red test and no unit, and the check
says the same. Anything else with no unit stays refused.

Expected values come from that rule: the docs-only fixture passes and
names itself docs-only; the same fixture with a code file in the diff, or
with a criterion covered `test`, is refused at D1. The red run of this
file is the docs-only fixture refused at D1 (no unit is reported)."""

import json
import os
import subprocess
import sys
import unittest
from typing import Any, Dict, Optional, Tuple

from . import handoffworld as hw
from .gitworld import GitCase, write

WORK_ITEM = "## 目标\n\nThe guide names the new flag.\n\n## 验收\n- AC1 docs/guide.md names `--flag`\n"
ANALYSIS: Dict[str, Any] = {"supplement_limit": 10, "changed": [], "uncovered": {}, "tests": [], "selected": {}}


def plan(writes: str, kind: str = "doc") -> str:
    return ("## Acceptance\n\n- AC1 docs/guide.md names `--flag`\n\n"
            "## Units\n\nnone — a documentation change\nTouched files: %s\n"
            "Coupled obligations: none — the guide is the document\n\n"
            "## Coverage\n\n| AC | kind | ref |\n|---|---|---|\n| AC1 | %s | docs/guide.md: read against the flag's help |\n\n"
            "## Pinned tests\n\nnone — no test reads the guide\n" % (writes, kind))


def reconcile() -> Dict[str, Any]:
    return {"acceptance": [{"ac": "AC1", "check": "read docs/guide.md against pf --help", "result": "pass",
                            "changes_behavior": False, "can_fail": []}],
            "behavior_changes": {"none": "documentation only"}}


class DocsOnlyTicketTest(GitCase):
    maxDiff = None

    def capsule(self, name: str, change: Dict[str, str], kind: str = "doc",
                units: Optional[str] = "[]") -> str:
        cap, repo = hw.capsule(self.tmp, name, {"app.go": "package app\n", "docs/guide.md": "# Guide\n"})
        repo.commit("the guide names the flag", change)
        writes = ", ".join("`%s` (write)" % p for p in sorted(change))
        files = {
            "artifacts/plan.md": plan(writes, kind),
            "artifacts/build/change-analysis.json": json.dumps(ANALYSIS),
            "artifacts/build/reconcile.json": json.dumps(reconcile()),
            "runtime-state/work-item.json": json.dumps({"id": "wi_k32", "content": WORK_ITEM}),
        }
        if units is not None:
            files["artifacts/build/units.json"] = units
        write(cap, files)
        hw.push(cap, repo, "")
        return cap

    def build_kind(self, cap: str) -> Tuple[int, Dict[str, Any]]:
        out = os.path.join(cap, "artifacts", "facts", "build.json")
        env = {k: v for k, v in os.environ.items() if not k.startswith(("GIT_", "PF_", "BASH_"))}
        env["GIT_CONFIG_GLOBAL"] = os.devnull
        p = subprocess.run([sys.executable, "-B", hw.FACTS, "build", "--replay", "--isolation", "host",
                            "--capsule", cap, "--json", "--out", out], cwd=cap, env=env,
                           capture_output=True, text=True, timeout=300)
        with open(out, encoding="utf-8") as f:
            res = json.load(f)
        self.assertEqual(p.returncode, res["exit_code"], p.stderr)
        return p.returncode, res

    def test_a_docs_only_ticket_hands_off_with_no_unit(self) -> None:
        cap = self.capsule("docs-only", {"docs/guide.md": "# Guide\n\nUse `--flag`.\n"})
        code, res, err = hw.run_handoff(cap)
        self.assertEqual(code, 0, (res["summary"], err))
        self.assertEqual(res["details"]["hits"], [])
        self.assertIn("docs-only", res["summary"])
        code, res = self.build_kind(cap)
        self.assertEqual(code, 0, res["summary"])
        self.assertTrue(res["details"]["docs_only"])

    def test_a_docs_only_ticket_without_a_units_file_hands_off_too(self) -> None:
        cap = self.capsule("docs-only-nofile", {"README.md": "# App\n\nUse `--flag`.\n"}, units=None)
        code, res, err = hw.run_handoff(cap)
        self.assertEqual(code, 0, (res["summary"], err))

    def test_a_code_file_in_the_change_still_needs_a_unit(self) -> None:
        cap = self.capsule("docs-and-code", {"docs/guide.md": "# Guide\n\nUse `--flag`.\n",
                                             "app.go": "package app\n\nvar Flag = true\n"})
        code, res, _ = hw.run_handoff(cap)
        self.assertEqual(code, 1, res["summary"])
        self.assertIn("D1", hw.items(res))
        self.assertIn("app.go", res["summary"])

    def test_a_criterion_covered_by_a_test_still_needs_a_unit(self) -> None:
        cap = self.capsule("docs-test-kind", {"docs/guide.md": "# Guide\n\nUse `--flag`.\n"}, kind="test")
        code, res, _ = hw.run_handoff(cap)
        self.assertEqual(code, 1, res["summary"])
        self.assertIn("D1", hw.items(res))
        self.assertIn("AC1", res["summary"])


if __name__ == "__main__":
    unittest.main()
