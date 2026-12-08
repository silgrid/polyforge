# carries: workflows/_shared/scripts/facts.py, workflows/_shared/scripts/verify-scope, workflows/_shared/scripts/pfstep/handoffgate.py, workflows/_shared/scripts/pfstep/reconcile.py
"""facts.py `handoff` — the items past D1–D6: the close's reconcile file
(D7 acceptance, D8 can-fail evidence, D9 behavior changes), the plan's
pinned tests (D10) and test-quality record (D11), the added-line lints
(D12 fixed waits in e2e suites, D13 test hermeticity, D14 swallowed
errors), relaxed gates and their approval (D15), the per-unit push
(D16), the repository's declared hand-off checks (D17), the environment
declarations (D18), and a sub-item
that cannot be judged refusing the hand-off.

Expected values come from the rules as the lane states them: a fixture
starts from a hand-off every item passes and breaks one thing, and the
item that names it must refuse; the red run of this file is every
breaking case passing (the items do not exist yet)."""

import json
import os
import stat
import subprocess
import sys
import unittest
from typing import Any, Dict, List, Optional, Tuple

from . import handoffworld as hw
from .gitworld import GitCase, Repo, write

UNIT_TEST = 'test -f answer.txt && { echo ok; exit 0; }\nexit 1\n'
CLEAN_ANALYSIS: Dict[str, Any] = {"supplement_limit": 10, "changed": [], "uncovered": {}, "tests": [], "selected": {}}
E2E_SEED = {
    "app.go": "package app\n",
    "web/.polyforge/verify-scope.conf": "stack=npm\ne2e_runner=npm run test:e2e:all --\n",
    "web/package.json": '{"scripts":{"test:e2e:all":"node e2e/all.mjs"}}\n',
    "web/lib/panel.ts": "export const panel = 1;\n",
    "web/e2e/all.mjs": 'import "./panel.mjs";\n',
    "web/e2e/panel.mjs": '// carries: lib/panel*\n\nimport "node:assert";\n',
}


def plan(writes: List[str]) -> str:
    entries = ", ".join("`%s` (write)" % p for p in writes)
    return ("## Units\n\n**u1** — the change.\nTouched files: %s\n"
            "Coupled obligations: none — a private constant no document lists\n" % entries)


class GateCase(GitCase):
    maxDiff = None

    def build(self, name: str, base: Optional[Dict[str, str]] = None, extra: Optional[Dict[str, str]] = None,
              writes: Optional[List[str]] = None, push: bool = True, **complete: Any) -> Any:
        """A sound unit (red at its test commit, green after), its
        implementation commit carrying extra, every close artifact
        written and the branch pushed."""
        cap, repo = hw.capsule(self.tmp, name, base)
        test = repo.commit("u1: test", {"test/check_test.sh": UNIT_TEST})
        impl = repo.commit("u1: impl", {"answer.txt": "42\n", **(extra or {})})
        write(cap, {
            "artifacts/plan.md": plan(writes or ["answer.txt"] + sorted((extra or {}).keys())),
            "artifacts/build/units.json": json.dumps([
                {"id": "u1", "test_commit": test, "impl_commit": impl,
                 "run": {"repo": "app", "cwd": ".", "argv": ["sh", "test/check_test.sh"]},
                 "marker": "^ok$"}]),
            "artifacts/build/change-analysis.json": json.dumps(CLEAN_ANALYSIS),
        })
        hw.complete(cap, repo if push else None, **complete)
        return cap, repo

    def handoff(self, cap: str, **kw: Any) -> Tuple[int, Dict[str, Any]]:
        code, res, err = hw.run_handoff(cap, **kw)
        self.assertEqual(code, res["exit_code"], err)
        return code, res

    def refused(self, cap: str, item: str, needle: str, **kw: Any) -> Dict[str, Any]:
        code, res = self.handoff(cap, **kw)
        self.assertEqual(code, 1, res["summary"])
        self.assertIn(item, hw.items(res), res["summary"])
        hits = " ".join(" ".join(str(h.get(k, "")) for k in ("reason", "path", "unit"))
                        for h in res["details"]["hits"] if h.get("item") == item)
        self.assertIn(needle, hits)
        return res

    def passes(self, cap: str, **kw: Any) -> Dict[str, Any]:
        code, res = self.handoff(cap, **kw)
        self.assertEqual(code, 0, res["summary"])
        self.assertEqual(res["details"]["hits"], [])
        return res


class CleanTest(GateCase):
    def test_a_complete_hand_off_passes(self) -> None:
        cap, _ = self.build("clean")
        res = self.passes(cap)
        self.assertEqual(res["details"]["relaxations"], [])


class ReconcileTest(GateCase):
    def test_d7_no_reconcile_file_is_a_hit(self) -> None:
        cap, _ = self.build("d7-none")
        os.remove(os.path.join(cap, "artifacts", "build", "reconcile.json"))
        self.refused(cap, "D7", "reconcile.json")

    def test_d7_a_criterion_without_a_row_is_a_hit(self) -> None:
        cap, _ = self.build("d7-missing", work_item=hw.WORK_ITEM + "- AC2 the answer is documented\n")
        self.refused(cap, "D7", "AC2")

    def test_d7_a_criterion_whose_result_is_not_pass_is_a_hit(self) -> None:
        recon = hw.reconcile()
        recon["acceptance"][0]["result"] = "undetermined"
        cap, _ = self.build("d7-result", recon=recon)
        self.refused(cap, "D7", "AC1")

    def test_d7_a_manual_criterion_with_a_reason_passes(self) -> None:
        recon = hw.reconcile()
        recon["acceptance"][0].update({"result": "manual", "reason": "needs a real phone", "can_fail": []})
        cap, _ = self.build("d7-manual", recon=recon)
        self.passes(cap)

    def test_d8_a_behavior_changing_criterion_without_red_evidence_is_a_hit(self) -> None:
        recon = hw.reconcile()
        recon["acceptance"][0]["can_fail"] = []
        cap, _ = self.build("d8-none", recon=recon)
        self.refused(cap, "D8", "AC1")

    def test_d8_evidence_naming_no_red_unit_is_a_hit(self) -> None:
        recon = hw.reconcile()
        recon["acceptance"][0]["can_fail"] = ["u9"]
        cap, _ = self.build("d8-unknown", recon=recon)
        self.refused(cap, "D8", "u9")

    def test_d9_no_behavior_change_table_is_a_hit(self) -> None:
        recon = hw.reconcile()
        del recon["behavior_changes"]
        cap, _ = self.build("d9-none", recon=recon)
        self.refused(cap, "D9", "behavior_changes")

    def test_d9_a_changed_golden_not_in_the_table_is_a_hit(self) -> None:
        base = {"app.go": "package app\n", ".polyforge/verify-scope.conf": "golden_path=golden/*\n",
                "golden/out.txt": "41\n"}
        cap, _ = self.build("d9-golden", base=base, extra={"golden/out.txt": "42\n"})
        self.refused(cap, "D9", "golden/out.txt")

    def test_d9_a_changed_golden_named_in_the_table_passes(self) -> None:
        base = {"app.go": "package app\n", ".polyforge/verify-scope.conf": "golden_path=golden/*\n",
                "golden/out.txt": "41\n"}
        recon = hw.reconcile()
        recon["behavior_changes"][0]["goldens"] = ["golden/out.txt"]
        cap, _ = self.build("d9-golden-ok", base=base, extra={"golden/out.txt": "42\n"}, recon=recon)
        self.passes(cap)


class PlanRecordTest(GateCase):
    def test_d10_no_pinned_tests_section_is_a_hit(self) -> None:
        cap, _ = self.build("d10-none", plan_md=plan(["answer.txt"]) + hw.QUALITY)
        self.refused(cap, "D10", "Pinned tests")

    def test_d10_a_pinned_test_verification_will_not_run_is_a_hit(self) -> None:
        md = plan(["answer.txt"]) + hw.QUALITY + "\n## Pinned tests\n\n- `test/old_test.sh` — reads the answer\n"
        cap, _ = self.build("d10-unlisted", plan_md=md)
        self.refused(cap, "D10", "test/old_test.sh")

    def test_d11_a_unit_without_its_test_quality_record_is_a_hit(self) -> None:
        cap, _ = self.build("d11", plan_md=plan(["answer.txt"]) + hw.PINNED_NONE)
        self.refused(cap, "D11", "u1")


class LintTest(GateCase):
    def test_d12_a_fixed_wait_in_an_e2e_suite_is_a_hit(self) -> None:
        suite = '// carries: lib/panel*\n\nimport "node:assert";\nawait page.waitForTimeout(500);\n'
        cap, _ = self.build("d12", base=dict(E2E_SEED), extra={"web/e2e/panel.mjs": suite})
        self.refused(cap, "D12", "web/e2e/panel.mjs")

    def test_d12_a_sleep_inside_a_poll_loop_passes(self) -> None:
        suite = ('// carries: lib/panel*\n\nimport "node:assert";\n'
                 'while (!(await ready())) {\n  await sleep(50);\n}\n')
        cap, _ = self.build("d12-poll", base=dict(E2E_SEED), extra={"web/e2e/panel.mjs": suite})
        self.passes(cap)

    def test_d13_a_hard_coded_home_path_in_a_test_is_a_hit(self) -> None:
        cap, _ = self.build("d13", extra={"test/paths_test.sh": 'cat /home/alice/.config/app.toml\n'})
        self.refused(cap, "D13", "test/paths_test.sh")

    def test_d13_a_fixed_port_in_a_test_is_a_hit(self) -> None:
        cap, _ = self.build("d13-port", extra={"test/port_test.sh": 'curl http://127.0.0.1:8080/health\n'})
        self.refused(cap, "D13", "test/port_test.sh")

    def test_an_exempt_path_skips_the_added_line_rules(self) -> None:
        # the gate's own fixtures spell what it refuses; exempting them is
        # itself a relaxed gate (judged when the exemption is added)
        base = {"app.go": "package app\n", ".polyforge/verify-scope.conf": "handoff_exempt=test/lint_fixture_test.sh\n"}
        cap, _ = self.build("exempt", base=base, extra={"test/lint_fixture_test.sh": "make build || true\nt.Skip(\"x\")\n"})
        self.passes(cap)
        cap, _ = self.build("exempt-other", base=base, extra={"test/other_test.sh": "make build || true\n"})
        self.refused(cap, "D14", "test/other_test.sh")

    def test_adding_an_exemption_is_a_relaxed_gate(self) -> None:
        base = {"app.go": "package app\n", ".polyforge/verify-scope.conf": "stack=none\n"}
        cap, _ = self.build("exempt-added", base=base,
                            extra={".polyforge/verify-scope.conf": "stack=none\nhandoff_exempt=test/*\n"})
        self.refused(cap, "D15", ".polyforge/verify-scope.conf")

    def test_d14_or_true_is_a_hit(self) -> None:
        cap, _ = self.build("d14", extra={"scripts/setup.sh": "#!/bin/sh\nmake build || true\n"})
        self.refused(cap, "D14", "scripts/setup.sh")

    def test_d14_a_missing_tool_that_skips_is_a_hit(self) -> None:
        cap, _ = self.build("d14-skip", extra={"scripts/check.sh": '#!/bin/sh\ncommand -v shellcheck || exit 0\nshellcheck x.sh\n'})
        self.refused(cap, "D14", "scripts/check.sh")

    def test_d14_a_pipe_in_a_shell_file_without_pipefail_is_a_hit(self) -> None:
        cap, _ = self.build("d14-pipe", extra={"scripts/run.sh": "#!/bin/bash\nset -e\nmake test | tail -n 20\n"})
        self.refused(cap, "D14", "scripts/run.sh")


class RelaxTest(GateCase):
    def skip_test(self, exc: str = "") -> Dict[str, str]:
        return {"test/flaky_test.go": 'package app\n\nfunc TestFlaky(t *testing.T) {\n\tt.Skip("flaky")%s\n}\n' % exc}

    def test_d15_an_added_skip_without_approval_is_a_hit(self) -> None:
        cap, _ = self.build("d15", extra=self.skip_test())
        res = self.refused(cap, "D15", "test/flaky_test.go")
        self.assertEqual(len(res["details"]["relaxations"]), 1)

    def test_d15_an_exception_approved_by_a_decided_ruling_passes(self) -> None:
        exc = " // pf-relax: upstream outage; until=2999-01-01; by=maintainer; approval=decided:1"
        wi = hw.WORK_ITEM + "\n## 已定\n- the flaky test may be skipped until the upstream fix lands\n"
        md = plan(["answer.txt", "test/flaky_test.go"]) + hw.QUALITY + hw.PINNED_NONE + \
            "\n## 已定对照\n\n- 已定 1: u1\n"
        cap, _ = self.build("d15-decided", extra=self.skip_test(exc), work_item=wi, plan_md=md)
        res = self.passes(cap)
        rel = res["details"]["relaxations"]
        self.assertEqual([r["rule"] for r in rel], ["skip-added"])
        self.assertEqual(rel[0]["approval"], "decided:1")

    def test_d15_an_approval_naming_no_decided_ruling_is_a_hit(self) -> None:
        exc = " // pf-relax: upstream outage; until=2999-01-01; by=maintainer; approval=decided:3"
        cap, _ = self.build("d15-nodecided", extra=self.skip_test(exc))
        self.refused(cap, "D15", "decided:3")

    def test_d15_an_expired_exception_is_a_hit(self) -> None:
        exc = " // pf-relax: upstream outage; until=2000-01-01; by=maintainer; approval=decided:1"
        wi = hw.WORK_ITEM + "\n## 已定\n- skip it\n"
        md = plan(["answer.txt", "test/flaky_test.go"]) + hw.QUALITY + hw.PINNED_NONE + "\n## 已定对照\n\n- 已定 1: u1\n"
        cap, _ = self.build("d15-expired", extra=self.skip_test(exc), work_item=wi, plan_md=md)
        self.refused(cap, "D15", "2000-01-01")

    def fake_pf(self, notes: List[Dict[str, Any]]) -> str:
        d = self.new_dir("bin")
        p = os.path.join(d, "pf")
        with open(p, "w", encoding="utf-8") as f:
            f.write("#!/bin/sh\nif [ \"$2\" = step ] && [ \"$3\" = note ] && [ \"$4\" = list ]; then\n"
                    "  cat <<'EOF'\n%s\nEOF\n  exit 0\nfi\necho \"fake pf: $*\" >&2\nexit 1\n" % json.dumps({"notes": notes}))
        os.chmod(p, os.stat(p).st_mode | stat.S_IXUSR)
        return d

    def test_d15_an_exception_approved_by_an_agreed_run_note_passes(self) -> None:
        exc = " // pf-relax: upstream outage; until=2999-01-01; by=maintainer; approval=note:win_1"
        cap, _ = self.build("d15-note", extra=self.skip_test(exc))
        bin_dir = self.fake_pf([{"id": "win_1", "state": "agreed", "resolved_by": "maintainer"}])
        res = self.passes(cap, env_over={"PATH": bin_dir + os.pathsep + os.environ.get("PATH", "")})
        self.assertEqual(res["details"]["relaxations"][0]["approval"], "note:win_1")

    def test_d15_a_run_note_not_agreed_is_a_hit(self) -> None:
        exc = " // pf-relax: upstream outage; until=2999-01-01; by=maintainer; approval=note:win_1"
        cap, _ = self.build("d15-note-open", extra=self.skip_test(exc))
        bin_dir = self.fake_pf([{"id": "win_1", "state": "open"}])
        self.refused(cap, "D15", "win_1", env_over={"PATH": bin_dir + os.pathsep + os.environ.get("PATH", "")})

    def test_d15_a_raised_timeout_is_a_relaxation(self) -> None:
        base = {"app.go": "package app\n", "ci/job.yaml": "steps:\n  - run: make\n    timeout_minutes: 10\n"}
        cap, _ = self.build("d15-timeout", base=base, extra={"ci/job.yaml": "steps:\n  - run: make\n    timeout_minutes: 30\n"})
        self.refused(cap, "D15", "ci/job.yaml")

    def test_d15_a_lowered_timeout_is_no_relaxation(self) -> None:
        base = {"app.go": "package app\n", "ci/job.yaml": "steps:\n  - run: make\n    timeout_minutes: 30\n"}
        cap, _ = self.build("d15-timeout-down", base=base, extra={"ci/job.yaml": "steps:\n  - run: make\n    timeout_minutes: 10\n"})
        self.passes(cap)

    def test_d15_a_lint_exception_is_itself_a_relaxation(self) -> None:
        exc = "  # pf-relax: a fixture path; until=2999-01-01; by=maintainer; approval=decided:1"
        wi = hw.WORK_ITEM + "\n## 已定\n- the fixture may name a home path\n"
        md = plan(["answer.txt", "test/paths_test.sh"]) + hw.QUALITY + hw.PINNED_NONE + "\n## 已定对照\n\n- 已定 1: u1\n"
        cap, _ = self.build("d13-excepted", extra={"test/paths_test.sh": "echo /home/alice/x" + exc + "\n"},
                            work_item=wi, plan_md=md)
        res = self.passes(cap)
        self.assertEqual([r["rule"] for r in res["details"]["relaxations"]], ["host-home-path"])

    def test_d15_dropping_a_conf_check_is_a_relaxation(self) -> None:
        base = {"app.go": "package app\n", ".polyforge/verify-scope.conf": "stack=none\nfast_gate=make lint\n"}
        cap, _ = self.build("d15-conf", base=base, extra={".polyforge/verify-scope.conf": "stack=none\n"})
        self.refused(cap, "D15", ".polyforge/verify-scope.conf")

    def test_d15_dropping_a_release_check_or_an_environment_key_is_a_relaxation(self) -> None:
        for i, line in enumerate(("release_check=smoke|app/*|make smoke\n", "env_umask=022\n", "env_tool=node\n")):
            with self.subTest(line=line):
                base = {"app.go": "package app\n", ".polyforge/verify-scope.conf": "stack=none\n" + line}
                cap, _ = self.build("d15-rel-%d" % i, base=base, extra={".polyforge/verify-scope.conf": "stack=none\n"})
                self.refused(cap, "D15", ".polyforge/verify-scope.conf")


class PushAndChecksTest(GateCase):
    def test_d16_an_unpushed_branch_is_a_hit(self) -> None:
        cap, _ = self.build("d16", push=False)
        self.refused(cap, "D16", "polyforge/d16")

    def test_d16_a_unit_never_pushed_is_a_hit(self) -> None:
        cap, repo = self.build("d16-late", push=False)
        repo.git("push", "-q", "origin", "HEAD:refs/heads/" + hw.branch_of(cap))
        self.refused(cap, "D16", "u1")

    def test_d17_a_declared_hand_off_check_that_fails_is_a_hit(self) -> None:
        base = {"app.go": "package app\n",
                ".polyforge/verify-scope.conf": 'handoff_check=answer-sane|test "$(cat answer.txt)" = 41 || { echo "answer.txt: not 41"; exit 1; }\n'}
        cap, _ = self.build("d17", base=base)
        self.refused(cap, "D17", "answer-sane")

    def test_d17_the_check_sees_the_change_base(self) -> None:
        base = {"app.go": "package app\n",
                ".polyforge/verify-scope.conf": 'handoff_check=base-given|git cat-file -e "$PF_CHANGE_BASE^{commit}"\n'}
        cap, _ = self.build("d17-base", base=base)
        self.passes(cap)

    def test_a_sub_item_that_cannot_be_judged_refuses(self) -> None:
        cap, _ = self.build("exit2")
        code, res, _ = hw.run_handoff(cap, "--isolation", "container")
        self.assertEqual(code, 1, res["summary"])
        self.assertIn("D1", hw.items(res))
        self.assertIn("not judged", res["summary"])
        self.assertNotIn("not_judged", res["details"])


def env_doc(run: str, **extra: Any) -> str:
    doc: Dict[str, Any] = {"format": "pf-env/1", "kind": "personal", "deploy": {"run": run, "timeout_minutes": 5},
                           "vars": [{"name": "TARGET_HOST", "purpose": "where it deploys"}], "credentials": []}
    doc.update(extra)
    return json.dumps(doc) + "\n"


class EnvDeclarationTest(GateCase):
    """D18: the change's environment declarations. The token is built at
    run time, so no secret-shaped literal sits in this file."""

    TOKEN = "ghp_" + "Zz9" * 12

    def test_d18_a_token_in_a_declaration_is_a_hit(self) -> None:
        cap, _ = self.build("d18-secret", extra={".polyforge/envs/staging.json": env_doc("TOKEN=%s ./deploy.sh" % self.TOKEN)})
        res = self.refused(cap, "D18", "deploy.run: carries a secret-shaped literal (github_token)")
        self.assertNotIn(self.TOKEN, json.dumps(res))

    def test_d18_a_token_in_any_file_under_envs_is_a_hit(self) -> None:
        cap, _ = self.build("d18-notes", extra={".polyforge/envs/README.md": "token %s\n" % self.TOKEN})
        self.refused(cap, "D18", "secret-shaped literal (github_token)")

    def test_d18_an_unknown_key_is_a_hit(self) -> None:
        cap, _ = self.build("d18-key", extra={".polyforge/envs/staging.json": env_doc("./deploy.sh", region="eu")})
        self.refused(cap, "D18", "env staging: region: unknown key")

    def test_d18_an_ip_address_is_only_a_notice(self) -> None:
        cap, _ = self.build("d18-ip", extra={".polyforge/envs/staging.json": env_doc("scp app 10.20.30.40:/srv")})
        res = self.passes(cap)
        self.assertEqual([n["notice"] for n in res["details"]["env_notices"]],
                         ["env staging: deploy.run: an address-shaped literal (ip address): name a variable and keep the value on the host"])
        self.assertIn("1 environment declaration notice(s)", res["summary"])

    def test_d18_a_sound_declaration_passes_without_notices(self) -> None:
        cap, _ = self.build("d18-ok", extra={".polyforge/envs/staging.json": env_doc('./deploy.sh "$TARGET_HOST"')})
        res = self.passes(cap)
        self.assertNotIn("env_notices", res["details"])


class EngineAcceptsTheGateKeysTest(GitCase):
    """The scope engine owns none of the gate's conf keys: a conf naming
    them draws no unknown-key diagnostic (another tool's keys, read by
    facts.py)."""

    def test_no_unknown_key_diagnostic(self) -> None:
        conf = ("stack=none\nfast_gate=true\nhandoff_rule=hermetic|no-tmp|tests|/tmp/fixed\n"
                "handoff_rule_off=locale-default\nrelax_path=allow.txt\ngolden_path=golden/*\n"
                "handoff_check=lint|true\nhandoff_exempt=fixtures/*\n")
        d = os.path.join(self.tmp, "engine")
        Repo(d, {".polyforge/verify-scope.conf": conf, "a.txt": "a\n"})
        engine = os.path.join(os.path.dirname(hw.HERE), "verify-scope")
        c = subprocess.run([sys.executable, engine, "--json", "--base", "HEAD"], cwd=d, capture_output=True,
                           text=True, stdin=subprocess.DEVNULL, timeout=120)
        self.assertEqual(c.returncode, 0, c.stderr)
        doc = json.loads(c.stdout)
        for line in (c.stderr + "\n" + "\n".join(doc["diagnostics"])).splitlines():
            self.assertNotRegex(line, "handoff_|relax_path|golden_path")  # handoff_exempt included


if __name__ == "__main__":
    unittest.main()
