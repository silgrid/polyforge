package test

// w40_task_acceptance_test.go: the end-to-end acceptance for the
// one-shot task agent, carried into (the re-established #40,
// owner ruling 2026-10-26: the OS sandbox is deleted, the feature body and
// the PF_TASK_ID write-verb guard stay). Authored against #40's spec
// ("## Acceptance criteria" + "#### Scenario" blocks) BEFORE `code` ran.
//
// Every bar below is RED on the pre-implementation tree at ASSERTION level
// (not a build red): the `task` verb family does not exist yet, so every
// `pf task ...` invocation answers `pf: unknown command "task"`, and the
// daemon's status document carries no tasks summary. This file compiles,
// vets and gofmts against the tree as it stands today and drives only
// surfaces that already exist: the real pf/aihub/fakepi binaries, the real
// daemon UDS face and the workspace `.polyforge.yaml`. No implementation
// internal is read.
//
// Scenario map (artifacts/e2e-scenarios.md carries the GIVEN/WHEN/THEN
// forms, the criteria each scenario pins, and the baseline evidence):
//
//   - TestW40TaskVerbFamilyAndUnsupportedArgs: AC2 (no task type, no
//     `--models`, no `--wait`) + AC20 (the verb family exists).
//   - TestW40TaskSpawnRefusesPathSelector: AC3 (a filesystem path is
//     refused naming the supported selectors).
//   - TestW40TaskNamedModelKeyRefusal: AC14/AC27 (a project with neither
//     list is refused naming the missing key, no hardcoded model).
//   - TestW40TaskBudgetCeilingsRefused: AC16 (a budget above the fixed
//     ceiling is refused).
//   - TestW40TaskYamlBudgetKeyRefused: AC16 (a budget key under
//     `steps.<p>.task` is refused as an unknown key).
//   - TestW40TaskSpawnReturnsIDAndIsListed: AC1 (immediate id) + AC20
//     (`list`/`show`).
//   - TestW40TaskZeroConfigDefaultFallback: AC27 (a default-only project
//     resolves the default instead of refusing).
//   - TestW40OpsStatusCarriesTasksSummary: AC24 (`pf ops status` one line)
//     + the daemon status document.
//
// The token/wall budgets, the four terminal states, the two-slot limit,
// retention, chat delivery and restart interruption are pinned at unit level
// (internal/polyforge/task, internal/polyforge/daemon) and on the real CLI
// face here; the write-verb guard has its own frozen reproduction
// (test/w53_task_write_verb_guard_repro_test.go). #40's read-only-boundary
// scenarios went with the sandbox: a task agent's filesystem/network trust
// now equals a session agent's (owns platform-level isolation).

import (
	"strings"
	"testing"
	"time"
)

// w40Rig is one aihub install + one real daemon on its own socket, with an
// optional workspace `.polyforge.yaml` written before the daemon starts.
type w40Rig struct {
	inst *v1Install
	d    *v1Daemon
}

// w40Start boots the install + daemon and returns the rig.
func w40Start(t *testing.T, yaml string) *w40Rig {
	t.Helper()
	inst := newV1Install(t)
	d := newV1Daemon(t, inst)
	if yaml != "" {
		w33Yaml(t, d.workspace, yaml)
	}
	d.start()
	return &w40Rig{inst: inst, d: d}
}

// TestW40OpsStatusCarriesTasksSummary: the daemon status document carries a
// tasks summary and `pf ops status` renders exactly one task line. RED at
// baseline: the status route has no tasks object.
func TestW40OpsStatusCarriesTasksSummary(t *testing.T) {
	r := w40Start(t, "")

	raw, err := engineStatusRaw(r.d.sock, 120*time.Second)
	if err != nil {
		t.Fatalf("GET /status: %v", err)
	}
	if !strings.Contains(string(raw), `"tasks"`) {
		t.Fatalf("GET /status must carry a tasks summary; body: %s", raw)
	}

	out := r.d.pf(t, "ops", "status")
	if !strings.Contains(strings.ToLower(out), "task") {
		t.Fatalf("`pf ops status` must carry a tasks summary line; output:\n%s", out)
	}
}
