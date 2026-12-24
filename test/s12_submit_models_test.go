// carries: packages/workitem/src/jobs/laneclaim.ts, packages/execution/src/tools/start.ts, apps/station/src/engine/connect.ts
package test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestManualModelsBeatYamlAndAdvanceOnModelFailure(t *testing.T) {
	inst := newV1Install(t)
	d := newSessionDaemon(t, inst)
	setFixtureProject(t, d, w079Steps(map[string]any{
		"fix":    w079Models("pi:fixture/s12-yaml-code"),
		"review": w079Models("pi:fixture/s12-yaml-def"),
	}))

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
	wi2 := w113NewWI(t, inst, "e2e", "s12 plain submit keeps yaml", envelopeVehicle())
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
	wi := w113NewWI(t, inst, "e2e", "s12 bad models", envelopeVehicle())
	for _, bad := range []string{"pi:a,,pi:b", "pi:a,pi:a", ",", "codex:a", "claude:"} {
		out := d.pfWant(inst, 1, "submit", wi, "--models", bad)
		if !strings.Contains(out, "--models") {
			t.Fatalf("--models %q: refusal output %q does not name the flag", bad, out)
		}
	}
	// An unprefixed candidate is refused up front, naming
	// it and the three prefixes
	out := d.pfWant(inst, 1, "submit", wi, "--models", "pi:a/b,example-gateway/model-a")
	if !strings.Contains(out, `submit: --models: "example-gateway/model-a" needs a harness prefix (pi:… or claude:… or antigravity:…)`) {
		t.Fatalf("unprefixed --models refusal: %q", out)
	}
	// An effort the candidate's harness does not take is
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
func TestManualModelsSurviveDaemonRestart(t *testing.T) { // suite: kill9
	inst := newV1Install(t)
	d := newSessionDaemon(t, inst)
	setFixtureProject(t, d, stepModels("fix", "pi:fixture/s12-y1", "pi:fixture/s12-y2"))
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
	setFixtureProject(t, d, stepModels("fix", "pi:fixture/s12-n1"))
	d2 := restartSameDaemon(t, d, "daemon2.log")
	waitModelRun(t, capDir, "done", "", 300*time.Second)
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	wantDispatchModels(t, d2, wi, capDir, "fix=pi:fixture/s12-m1", "fix=pi:fixture/s12-m1", "review=pi:fixture/s12-m1")
}

// Losing the local capsule must not lose the station's private claim settings.
func TestManualModelsSurviveReclaim(t *testing.T) { // suite: kill9
	inst := newV1Install(t)
	wi := inst.newWI(t, "s12 reclaim keeps manual models",
		[]map[string]any{
			{"do": "envelope", "id": "fix", "outcome": "completed"},
			{"do": "envelope", "id": "review", "outcome": "completed", "ms": 120000},
			{"do": "envelope", "id": "review", "outcome": "completed"},
		}, nil)
	d := newSessionDaemon(t, inst)
	d.start()
	capA := submitModelPlan(t, d, wi, "--models", "pi:fixture/s12-r1,pi:fixture/s12-r2")
	waitModelRun(t, capA, "active", "review", 90*time.Second)
	// A crash before the review start reaches the hub could replay its long first turn.
	waitUntil(t, 60*time.Second, "the hub chain never carried capsule.json, the fix step done and the review step_start", func() bool {
		if !inst.bareHasPath(t, wi, "capsule.json") || !inst.bareHasPath(t, wi, "run.json") || !inst.bareHasPath(t, wi, "handoffs.jsonl") {
			return false
		}
		var run modelRun
		var fix struct{ Step, Status string }
		return json.Unmarshal([]byte(inst.bareFileAtMain(t, wi, "run.json")), &run) == nil && run.Status == "active" && run.Step == "review" && run.Session != "" &&
			json.Unmarshal([]byte(inst.bareFileAtMain(t, wi, "handoffs.jsonl")), &fix) == nil && fix.Step == "fix" && fix.Status == "done"
	})

	if strings.Contains(inst.bareFileAtMain(t, wi, "capsule.json"), "manual_candidates") {
		t.Fatal("the published capsule must not carry the manual list")
	}
	if raw, err := os.ReadFile(filepath.Join(filepath.Dir(capA), ".claims", wi)); err != nil || !strings.Contains(string(raw), "pi:fixture/s12-r1") || !strings.Contains(string(raw), "pi:fixture/s12-r2") {
		t.Fatalf("missing daemon-side manual record: %v", err)
	}

	// The list the ticket was submitted with outlives a project edit too.
	setFixtureProject(t, d, stepModels("review", "pi:fixture/s12-n1"))
	d.crash()
	if err := os.RemoveAll(capA); err != nil {
		t.Fatal(err)
	}
	d2 := restartSameDaemon(t, d, "daemon2.log")
	inst.waitWIStatus(t, wi, "parked", 60*time.Second)

	d2.pf(t, "answer", wi, "--text", "continue")
	inst.waitWIStatus(t, wi, "done", 180*time.Second)
	wantDispatchModels(t, d2, wi, capA, "fix=pi:fixture/s12-r1", "review=pi:fixture/s12-r1", "review=pi:fixture/s12-r1")
	if got := waitModelRun(t, capA, "done", "", time.Second).Settings; !slices.Equal(got.Models, []string{"pi:fixture/s12-r1", "pi:fixture/s12-r2"}) || len(got.Step) != 0 {
		t.Fatalf("the reclaim did not keep the submitted models: %+v", got)
	}
	if step := d2.watch(t, wi).Execution.Steps["review"]; step.Status != "done" {
		t.Fatalf("reclaimed review: %+v", step)
	}
}
