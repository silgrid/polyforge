// carries: internal/common/capsule/overrides*.go
// carries: packages/workspace/src/service/ticket-settings.ts, packages/execution/src/tools/start.ts, apps/station/src/engine/routes.ts, apps/pf/src/verbs/exec/verbs_override.ts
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

const pf25ModelsJSON = `{
  "providers": {
    "pf25": {
      "baseUrl": "http://127.0.0.1:1",
      "api": "openai-completions",
      "models": [ {"id": "m1"}, {"id": "m2"}, {"id": "r1"}, {"id": "p1"}, {"id": "p2"}, {"id": "b1"}, {"id": "yaml-r"} ]
    }
  }
}
`

func overrideStation(t *testing.T, reviewChain bool) *v1Daemon {
	t.Helper()
	inst := newV1Install(t)
	d := newSessionDaemon(t, inst)
	if reviewChain {
		w079Yaml(t, d.workspace, "steps:\n  e2e:\n    review: { models: [pi:pf25/yaml-r] }\n")
	}
	src := t.TempDir()
	w348WriteFile(t, filepath.Join(src, "auth.json"), "{}\n")
	w348WriteFile(t, filepath.Join(src, "models.json"), pf25ModelsJSON)
	d.extraArgs = append(d.extraArgs, "--operator-agent-dir", src)
	return d
}

func ticketOverride(t *testing.T, d *v1Daemon, wantExit int, args ...string) string {
	t.Helper()
	return w113PfWant(t, d.inst, wantExit, w113Env{socket: d.sock}, append([]string{"override"}, args...)...)
}

// pf25ProviderErr is the provider-class death that rotates the chain.
const pf25ProviderErr = `upstream provider error: model "fake/pf25-missing" not found (fake harness injected)`

// pf25Setup answers the install, a workspace with the given yaml, and a
// started daemon whose micro copy declares merge skippable and whose
// step-agent models.json is the test's own.
func pf25Setup(t *testing.T, yaml, workflowsDir string) (*v1Install, *w113Daemon, string) {
	t.Helper()
	inst := newV1Install(t)
	ws := t.TempDir()
	if yaml != "" {
		w079Yaml(t, ws, yaml)
	}
	// the operator agent source: auth.json (the explicit-source door) and
	// the models.json the overlay validation reads
	src := t.TempDir()
	if err := os.WriteFile(filepath.Join(src, "auth.json"), []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(src, "models.json"), []byte(pf25ModelsJSON), 0o644); err != nil {
		t.Fatal(err)
	}
	cfg := w113ConfigFile(t, filepath.Join(t.TempDir(), "cli.toml"), inst.url, inst.adminKey, "",
		[]w113WS{{key: ws, projects: []string{"e2e"}}})
	d := w113NewDaemon(t, inst,
		w113DOptConfig(cfg),
		w113DOptArgs("--operator-agent-dir", src),
		w113DOptArgs("--workflows-dir", workflowsDir))
	d.start()
	t.Cleanup(d.stop)
	return inst, d, ws
}

// pf25PlainDir is the harness's standard stripped micro copy (the
// two-step fix → review vehicle the scripted scenarios run on).
func pf25PlainDir(t *testing.T) string {
	t.Helper()
	return strippedWorkflowsDir(t, filepath.Join(v1Root(t), "workflows"))
}

func pf25WorkflowsDir(t *testing.T) string {
	t.Helper()
	dir := copyWorkflowsTrees(t, nil, filepath.Join(v1Root(t), "workflows"))
	writeVehicle(t, dir, 2, false, true)
	return dir
}

func pf25Override(t *testing.T, d *w113Daemon, inst *v1Install, wantExit int, args ...string) string {
	t.Helper()
	return d.pfWant(inst, wantExit, append([]string{"override"}, args...)...)
}

// TestOverrideChainGovernsDispatchAndRotates: the overlay chain
// replaces the step's whole effective list — over the manual list (fix
// keeps it) and the workspace yaml — its head is the next dispatch's
// model, and a model-class death rotates along it (AC1, AC2's control:
// steps without an overlay keep the manual list).
func TestOverrideChainGovernsDispatchAndRotates(t *testing.T) {
	inst, d, ws := pf25Setup(t, "steps:\n  e2e:\n    review: { models: [pi:pf25/yaml-r] }\n", pf25PlainDir(t))
	wi := w113NewWI(t, inst, "e2e", "pf25 override chain governs and rotates",
		[]map[string]any{
			{"do": "envelope", "id": "fix", "outcome": "completed", "ms": 6000},
			{"do": "envelope", "id": "review", "outcome": "completed", "crash": "before", "crash_stderr": pf25ProviderErr},
			{"do": "envelope", "id": "review", "outcome": "completed"},
		})
	t.Cleanup(func() { killOrphans(wi) })
	d.pfWant(inst, 0, "submit", wi, "--models", "pi:pf25/m1,pi:pf25/m2")
	capDir := w079Capsule(t, inst, ws, wi)
	w113WaitCapsule(t, capDir, 90*time.Second)
	w113StepStatus(t, capDir, "fix", "in_progress", 90*time.Second)
	// the overlay on the still-pending review, over manual and yaml alike:
	// its chain shares no candidate with either (r1#3), so only the
	// overlay can put r1 then p1 on review
	out := pf25Override(t, d, inst, 0, wi, "--step", "review", "--models", "pi:pf25/r1,pi:pf25/p1")
	for _, want := range []string{"overlay models=pi:pf25/r1,pi:pf25/p1", "published: the capsule chain carries it"} {
		if !strings.Contains(out, want) {
			t.Fatalf("the write's rendering lacks %q:\n%s", want, out)
		}
	}
	// a pi model outside the step-agent models.json is refused and writes
	// nothing (AC4, through the CLI, while review is still pending)
	out = pf25Override(t, d, inst, 1, wi, "--step", "review", "--models", "pi:pf25/absent")
	if !strings.Contains(out, "models.json") {
		t.Fatalf("the refusal must name the step-agent models.json:\n%s", out)
	}
	w113WaitCompleted(t, capDir, 300*time.Second)
	inst.waitWIStatus(t, wi, "done", 120*time.Second)

	// fix ran the manual list (no overlay of its own); review ran the
	// overlay head and rotated to the overlay's second candidate
	if got := w079Model(t, capDir, "fix"); got != "pf25/m1" {
		t.Fatalf("fix model %q, want the manual list's head pf25/m1 (no overlay on fix)", got)
	}
	if got := w079Model(t, capDir, "review"); got != "pf25/p1" {
		t.Fatalf("review model %q, want the overlay's second candidate pf25/p1 (the provider death rotated along the overlay)", got)
	}
	// the crash attempt itself ran the overlay head (the archived attempt
	// carries its candidate); the accepted retry — whose step_start pins
	// the rotated candidate — is covered by the model assertion above
	x := readExecution(t, capDir)
	archs := x.Steps["review"].Attempts
	if len(archs) == 0 {
		t.Fatal("review has no archived attempts")
	}
	if got, _ := archs[0]["candidate"].(string); got != "pi:pf25/r1" {
		t.Fatalf("the provider-death attempt ran %q, want the overlay head pi:pf25/r1 (over the manual list and the yaml)", got)
	}
	if fc, _ := archs[0]["failure_cause"].(string); fc != "exit_model_class" {
		t.Fatalf("the provider death's class %q, want exit_model_class (the class that rotates)", fc)
	}
}

// TestOverrideSurvivesRewindAndClearRestoresSource: a gate FAIL
// rewinds to fix and the re-dispatched review still runs the overlay
// chain; the clear restores the source below it (AC3).
func TestOverrideSurvivesRewindAndClearRestoresSource(t *testing.T) {
	inst, d, ws := pf25Setup(t, "steps:\n  e2e:\n    review: { models: [pi:pf25/yaml-r] }\n", pf25PlainDir(t))
	wi := w113NewWI(t, inst, "e2e", "pf25 overlay survives the rewind",
		[]map[string]any{
			{"do": "envelope", "id": "fix", "outcome": "completed", "ms": 6000},
			{"do": "envelope", "id": "review", "outcome": "completed", "output": map[string]any{"verdict": "fail"}},
			{"do": "envelope", "id": "fix", "outcome": "completed"},
			{"do": "envelope", "id": "review", "outcome": "completed"},
		})
	t.Cleanup(func() { killOrphans(wi) })
	d.pfWant(inst, 0, "submit", wi)
	capDir := w079Capsule(t, inst, ws, wi)
	w113WaitCapsule(t, capDir, 90*time.Second)
	w113StepStatus(t, capDir, "fix", "in_progress", 90*time.Second)
	pf25Override(t, d, inst, 0, wi, "--step", "review", "--models", "pi:pf25/r1")
	// the clear (while review is still pending) restores the source below:
	// the view composes from the yaml entry again, and re-setting brings
	// the overlay back for the rewind half
	out := pf25Override(t, d, inst, 0, wi, "--step", "review", "--clear-models")
	if !strings.Contains(out, "overlay cleared") {
		t.Fatalf("the clear's rendering:\n%s", out)
	}
	view := pf25Override(t, d, inst, 0, wi)
	if !strings.Contains(view, "steps.e2e.review.models") || strings.Contains(view, "overlay-models=pi:pf25/r1") {
		t.Fatalf("after the clear the view must compose from the yaml again:\n%s", view)
	}
	pf25Override(t, d, inst, 0, wi, "--step", "review", "--models", "pi:pf25/r1")
	w113WaitCompleted(t, capDir, 300*time.Second)
	inst.waitWIStatus(t, wi, "done", 120*time.Second)

	// the overlay survived the rewind: review's first attempt is the
	// gate FAIL verdict that rewound to fix, and the RE-DISPATCHED review
	// — whose step_start pins the candidate — still ran the overlay chain
	x := readExecution(t, capDir)
	archs := x.Steps["review"].Attempts
	if len(archs) != 2 {
		t.Fatalf("review archived %d attempts, want 2 (the gate FAIL and the re-dispatch)", len(archs))
	}
	if got, _ := archs[0]["cause"].(string); got != "gate_fail_verdict" {
		t.Fatalf("review's first attempt cause %q, want gate_fail_verdict (the scripted FAIL rewound)", got)
	}
	if got := w079Model(t, capDir, "review"); got != "pf25/r1" {
		t.Fatalf("the re-dispatched review model %q, want the overlay pf25/r1 (the overlay survived the rewind)", got)
	}
	// the work item is wrapped: a clear on its (done) review is refused
	// as a terminal work item's write (r1#6; a done step's next-dispatch
	// window and the no-rewind-left refusal are pinned by the daemon's
	// TestOverrideNextDispatch and TestOverrideWriteTerminalRefused) —
	// the clear's restoration was pinned above, in the pending window
	if out := pf25Override(t, d, inst, 1, wi, "--step", "review", "--clear-models"); !strings.Contains(out, "DAEMON-409") || !strings.Contains(out, "done") {
		t.Fatalf("a clear on a done work item must be refused DAEMON-409 naming its status:\n%s", out)
	}
}

// TestSkipToggleSkipsStepAndRefusesNonSkippable: the skip switch of
// the skippable tail is accepted while the run goes, the step is never
// dispatched and records skipped with the event visible in `pf watch`;
// a non-skippable step's request is refused naming the waive (AC5, AC6).
func TestSkipToggleSkipsStepAndRefusesNonSkippable(t *testing.T) {
	inst, d, ws := pf25Setup(t, "", pf25WorkflowsDir(t))
	wi := w113NewWI(t, inst, "e2e", "pf25 skip toggle",
		[]map[string]any{
			{"do": "envelope", "id": "fix", "outcome": "completed", "ms": 6000},
			{"do": "envelope", "id": "review", "outcome": "completed",
				"output": map[string]any{"landing": map[string]any{"state": "recorded"}, "summary": "pf25 skip scenario"}},
		})
	t.Cleanup(func() { killOrphans(wi) })
	d.pfWant(inst, 0, "submit", wi)
	capDir := w079Capsule(t, inst, ws, wi)
	w113WaitCapsule(t, capDir, 90*time.Second)
	w113StepStatus(t, capDir, "fix", "in_progress", 90*time.Second)

	// a non-skippable step's skip is refused naming the waive door
	out := pf25Override(t, d, inst, 1, wi, "--step", "review", "--skip")
	if !strings.Contains(out, "waive") {
		t.Fatalf("the refusal must point at the waive door:\n%s", out)
	}
	pf25Override(t, d, inst, 0, wi, "--step", "merge", "--skip")

	w113WaitCompleted(t, capDir, 300*time.Second)
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	x := readExecution(t, capDir)
	if st := x.Steps["merge"]; st == nil || st.Status != "skipped" || len(st.Attempts) != 0 {
		t.Fatalf("merge must record skipped and never dispatch: %+v", x.Steps["merge"])
	}
	// the change is visible in `pf watch --once` (AC6)
	watch := d.pfWant(inst, 0, "watch", wi, "--once", "--events", "200")
	if !strings.Contains(watch, "override_set") {
		t.Fatalf("`pf watch --once` must show the override_set event:\n%s", watch)
	}
	// the work item is wrapped: it will never run again, so even the
	// un-skip of its own skipped step is refused (r1#6 — a terminal work
	// item takes no overlay write)
	out = pf25Override(t, d, inst, 1, wi, "--step", "merge", "--unskip")
	if !strings.Contains(out, "DAEMON-409") || !strings.Contains(out, "done") {
		t.Fatalf("the done work item's un-skip must be refused DAEMON-409 naming its status:\n%s", out)
	}
}

// TestOverrideWhileBlockedAppliesAfterResumeClaim: a write while the
// work item is PARKED BLOCKED (the owner's change-before-wake window)
// rides the daemon-local pending record into the next claim's fresh
// capsule, so the woken step's first dispatch runs it (the owner ruling
// of 2026-11-14; the sealed scene of the blocked close is not written).
func TestOverrideWhileBlockedAppliesAfterResumeClaim(t *testing.T) {
	inst, d, ws := pf25Setup(t, "", pf25PlainDir(t))
	wi := w113NewWI(t, inst, "e2e", "pf25 blocked-window overlay",
		[]map[string]any{
			{"do": "envelope", "id": "fix", "outcome": "completed"},
			{"do": "envelope", "id": "review", "outcome": "incomplete", "blocker": map[string]any{"reason": "pf25: blocked for the overlay window"}},
			{"do": "envelope", "id": "review", "outcome": "completed"},
		})
	t.Cleanup(func() { killOrphans(wi) })
	d.pfWant(inst, 0, "submit", wi)
	capDir := w079Capsule(t, inst, ws, wi)
	w113WaitCapsule(t, capDir, 90*time.Second)
	w113StepStatus(t, capDir, "review", "in_progress", 120*time.Second)
	inst.waitWIStatus(t, wi, "parked", 120*time.Second)

	// the write while blocked: the frozen current step (review) accepts a
	// model chain, into the pending record (the sealed scene stays
	// untouched)
	out := pf25Override(t, d, inst, 0, wi, "--step", "review", "--models", "pi:pf25/b1")
	if !strings.Contains(out, "recorded locally") {
		t.Fatalf("the blocked write's rendering must name the pending record:\n%s", out)
	}
	if raw, err := os.ReadFile(filepath.Join(capDir, "runtime-state", "step-overrides.json")); err == nil {
		t.Fatalf("the sealed scene must not carry the overlay: %s", raw)
	}
	pend := filepath.Join(d.dataDir, "cells", "default", "pending-step-overrides.json")
	raw, err := os.ReadFile(pend)
	if err != nil || !strings.Contains(string(raw), "pi:pf25/b1") {
		t.Fatalf("the daemon-local pending record is missing: %v %s", err, raw)
	}

	// the resume's fresh claim carries it: review's first dispatch runs it
	d.pfWant(inst, 0, "answer", wi, "--text", "continue")
	inst.waitWIStatus(t, wi, "done", 300*time.Second)
	x := readExecution(t, capDir)
	if st := x.Steps["review"]; st == nil || st.Status != "done" || w079Model(t, capDir, "review") != "pf25/b1" {
		t.Fatalf("the re-claimed review must run the recorded overlay: %+v", st)
	}
	// the claim consumed the record
	if raw, err := os.ReadFile(pend); err == nil && strings.Contains(string(raw), wi) {
		t.Fatalf("the claim must consume the pending record: %s", raw)
	}
}

func TestOverrideWhilePausedAppliesAfterInPlaceResume(t *testing.T) {
	d := overrideStation(t, false)
	wi := d.inst.newWI(t, "paused-window overlay", []map[string]any{
		{"do": "envelope", "id": "fix", "outcome": "completed", "ms": 30000},
		{"do": "envelope", "id": "fix", "outcome": "completed"},
		{"do": "envelope", "id": "review", "outcome": "completed"},
	}, nil)
	d.start()
	dir := submitModelPlan(t, d, wi)
	waitModelRun(t, dir, "active", "fix", 120*time.Second)
	d.pf(t, "pause", wi)
	d.inst.waitWIStatus(t, wi, "paused", 60*time.Second)
	ticketOverride(t, d, 0, wi, "--step", "fix", "--models", "pi:pf25/p2")
	ticketOverride(t, d, 0, wi, "--step", "review", "--models", "pi:pf25/p1")
	var run modelRun
	if err := json.Unmarshal(w22Read(t, filepath.Join(dir, "run.json")), &run); err != nil {
		t.Fatal(err)
	}
	if got := run.Settings.Overrides["fix"].Models; !slices.Equal(got, []string{"pi:pf25/p2"}) {
		t.Fatalf("paused write missing from kept scene: %v", got)
	}
	d.pf(t, "answer", wi, "--text", "continue")
	waitModelRun(t, dir, "done", "", 300*time.Second)
	d.inst.waitWIStatus(t, wi, "done", 120*time.Second)
	wantDispatchModels(t, d, wi, dir, "fix=", "fix=pi:pf25/p2", "review=pi:pf25/p1")
}
