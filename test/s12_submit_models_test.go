// carries: packages/workitem/src/jobs/laneclaim.ts, packages/execution/src/tools/start.ts, apps/station/src/engine/connect.ts
package test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestManualModelsBeatYamlAndAdvanceOnModelFailure(t *testing.T) {
	inst := newV1Install(t)
	d := newSessionDaemon(t, inst)
	w079Yaml(t, d.workspace, "steps:\n  e2e:\n    default: { models: [pi:fixture/s12-yaml-def] }\n    fix: { models: [pi:fixture/s12-yaml-code] }\n")

	wi := w113NewWI(t, inst, "e2e", "s12 manual models",
		[]map[string]any{
			{"do": "envelope", "id": "fix", "outcome": "completed", "crash": "before", "crash_stderr": w079ProviderErr},
			{"do": "envelope", "id": "fix", "outcome": "completed"},
			{"do": "envelope", "id": "review", "outcome": "completed"},
		})
	d.start()
	capDir := submitModelPlan(t, d, wi, "--models", "pi:fixture/s12-m1, pi:fixture/s12-m2,pi:fixture/s12-m3")
	waitModelRun(t, capDir, "done", "", 300*time.Second)
	inst.waitWIStatus(t, wi, "done", 90*time.Second)
	wantDispatchModels(t, d, wi, capDir, "fix=pi:fixture/s12-m1", "fix=pi:fixture/s12-m2", "review=pi:fixture/s12-m1")
	if raw := w079CapsuleRaw(t, capDir); strings.Contains(raw, "manual_candidates") || strings.Contains(raw, "s12-yaml") || strings.Contains(raw, "effective_candidates") {
		t.Fatalf("capsule.json must not carry a candidate audit (manual, yaml, or effective): %s", raw)
	}

	// an ordinary submit of another WI is unaffected: the yaml chain governs.
	wi2 := w113NewWI(t, inst, "e2e", "s12 plain submit keeps yaml", envelopeMicro())
	cap2 := submitModelPlan(t, d, wi2)
	waitModelRun(t, cap2, "done", "", 240*time.Second)
	inst.waitWIStatus(t, wi2, "done", 90*time.Second)
	wantDispatchModels(t, d, wi2, cap2, "fix=pi:fixture/s12-yaml-code", "review=pi:fixture/s12-yaml-def")
}

// TestManualModelsBadInputRefused: the CLI refuses a malformed list
// before the daemon is involved.
func TestManualModelsBadInputRefused(t *testing.T) {
	inst := newV1Install(t)
	ws := t.TempDir()
	d := w079Setup(t, inst, w113WS{key: ws, projects: []string{"e2e"}})
	wi := w113NewWI(t, inst, "e2e", "s12 bad models", envelopeMicro())
	for _, bad := range []string{"pi:a,,pi:b", "pi:a,pi:a", ",", "codex:a", "claude:"} {
		out := d.pfWant(inst, 1, "submit", wi, "--models", bad)
		if !strings.Contains(out, "--models") {
			t.Fatalf("--models %q: refusal output %q does not name the flag", bad, out)
		}
	}
	// polyforge#175: an unprefixed candidate is refused up front, naming
	// it and the two prefixes
	out := d.pfWant(inst, 1, "submit", wi, "--models", "pi:a/b,example-gateway/model-a")
	if !strings.Contains(out, `submit: --models: "example-gateway/model-a" needs a harness prefix (pi:… or claude:…)`) {
		t.Fatalf("unprefixed --models refusal: %q", out)
	}
	// polyforge#176: an effort the candidate's harness does not take is
	// refused up front too
	out = d.pfWant(inst, 1, "submit", wi, "--models", "pi:a/b:minimal,claude:claude-opus-5-5:minimal")
	if !strings.Contains(out, `submit: --models: "claude:claude-opus-5-5:minimal": effort "minimal" is not accepted by claude (it accepts low|medium|high|xhigh|max)`) {
		t.Fatalf("claude effort --models refusal: %q", out)
	}
	if st := inst.wiStatus(t, wi); st != "ready" {
		t.Fatalf("a refused submit moved the WI to %q", st)
	}
}

// TestManualModelsSurviveDaemonRestart: a daemon crash mid-run keeps
// the manual list (the capsule snapshot), even with the yaml edited.
func TestManualModelsSurviveDaemonRestart(t *testing.T) {
	inst := newV1Install(t)
	d := newSessionDaemon(t, inst)
	w079Yaml(t, d.workspace, "steps:\n  e2e:\n    fix: { models: [pi:fixture/s12-y1, pi:fixture/s12-y2] }\n")
	wi := w113NewWI(t, inst, "e2e", "s12 restart keeps manual models",
		[]map[string]any{
			{"do": "envelope", "id": "fix", "outcome": "completed", "ms": 8000},
			{"do": "envelope", "id": "fix", "outcome": "completed"},
			{"do": "envelope", "id": "review", "outcome": "completed"},
		})
	d.start()
	capDir := submitModelPlan(t, d, wi, "--models", "pi:fixture/s12-m1,pi:fixture/s12-m2")
	waitModelRun(t, capDir, "active", "fix", 90*time.Second)
	time.Sleep(2 * time.Second)
	d.crash()
	w079Yaml(t, d.workspace, "steps:\n  e2e:\n    fix: { models: [pi:fixture/s12-n1] }\n")
	d2 := restartSameDaemon(t, d, "daemon2.log")
	waitModelRun(t, capDir, "done", "", 300*time.Second)
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	wantDispatchModels(t, d2, wi, capDir, "fix=pi:fixture/s12-m1", "fix=pi:fixture/s12-m1", "review=pi:fixture/s12-m1")
}

// TestManualModelsSurviveReclaim: a blocked WI (capsule lost while the
// daemon was down) is re-claimed by `pf resume` without any --models; the
// list comes back from the daemon's own record (manual-models.json in its
// data dir), never from the capsule chain.
func TestManualModelsSurviveReclaim(t *testing.T) {
	inst := newV1Install(t)
	wi := inst.newWI(t, "s12 reclaim keeps manual models",
		[]map[string]any{
			{"do": "envelope", "id": "fix", "outcome": "completed"},
			{"do": "envelope", "id": "review", "outcome": "completed", "ms": 120000},
			{"do": "envelope", "id": "review", "outcome": "completed"},
		}, nil)
	t.Cleanup(func() { killOrphans(wi) })

	d := newV1Daemon(t, inst)
	d.start()
	d.pf(t, "submit", wi, "--models", "pi:s12-r1,pi:s12-r2")
	waitStepStatus(t, d, wi, "review", "in_progress", 90*time.Second)
	capA := d.capsuleDir(wi)
	// The review step_start (in_progress with its dispatch ordinal)
	// reaches the hub by its own push: crashing before it lands would make
	// the re-claim re-derive that dispatch and replay its 120s action.
	waitUntil(t, 60*time.Second, "the hub chain never carried capsule.json, the fix step done and the review step_start", func() bool {
		if !inst.bareHasPath(t, wi, "capsule.json") || !inst.bareHasPath(t, wi, "runtime-state/execution.json") {
			return false
		}
		var x executionView
		if json.Unmarshal([]byte(inst.bareFileAtMain(t, wi, "runtime-state/execution.json")), &x) != nil {
			return false
		}
		fix, ver := x.Steps["fix"], x.Steps["review"]
		return fix != nil && fix.Status == "done" &&
			ver != nil && ver.Status == "in_progress" && ver.Dispatch > 0
	})

	if strings.Contains(inst.bareFileAtMain(t, wi, "capsule.json"), "manual_candidates") {
		t.Fatal("the published capsule must not carry the manual list")
	}
	if raw, err := os.ReadFile(filepath.Join(d.dataDir, "cells", "default", "manual-models.json")); err != nil || !strings.Contains(string(raw), "s12-r1") {
		t.Fatalf("the daemon-side manual record is missing: %v %s", err, raw)
	}

	d.crash()
	if err := os.RemoveAll(capA); err != nil {
		t.Fatal(err)
	}
	d2 := restartSameDaemon(t, d, "daemon2.log")
	inst.waitWIStatus(t, wi, "parked", 60*time.Second)

	d2.pf(t, "answer", wi, "--text", "continue")
	inst.waitWIStatus(t, wi, "done", 180*time.Second)
	capDir := d2.capsuleDir(wi)
	for _, step := range []string{"review"} {
		if got := w079Model(t, capDir, step); got != "s12-r1" {
			t.Fatalf("step %s model %q after the re-claim, want the manual head s12-r1", step, got)
		}
	}
}
