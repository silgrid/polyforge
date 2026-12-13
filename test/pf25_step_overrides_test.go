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

func assertDoneOverrideRefused(t *testing.T, d *v1Daemon, wi, step, flag string) {
	t.Helper()
	out := ticketOverride(t, d, 1, wi, "--step", step, flag)
	if !strings.Contains(out, "DAEMON-409") || !strings.Contains(out, "done") {
		t.Fatalf("a done ticket must refuse %s with DAEMON-409 naming done: %s", flag, out)
	}
}

func TestOverrideChainGovernsDispatchAndRotates(t *testing.T) {
	d := overrideStation(t, true)
	wi := d.inst.newWI(t, "override chain governs and rotates", []map[string]any{
		{"do": "envelope", "id": "fix", "outcome": "completed", "ms": 6000},
		{"do": "envelope", "id": "review", "crash": "before", "crash_stderr": w079ProviderErr},
		{"do": "envelope", "id": "review", "outcome": "completed"},
	}, nil)
	d.start()
	dir := submitModelPlan(t, d, wi, "--models", "pi:pf25/m1,pi:pf25/m2")
	waitModelRun(t, dir, "active", "fix", 90*time.Second)
	out := ticketOverride(t, d, 0, wi, "--step", "review", "--models", "pi:pf25/r1,pi:pf25/p1")
	for _, want := range []string{"overlay models=pi:pf25/r1,pi:pf25/p1", "published: the capsule chain carries it"} {
		if !strings.Contains(out, want) {
			t.Errorf("write's rendering lacks %q:\n%s", want, out)
		}
	}
	out = ticketOverride(t, d, 1, wi, "--step", "review", "--models", "pi:pf25/absent")
	if !strings.Contains(out, "models.json") {
		t.Fatalf("the refusal must name the step-agent models.json:\n%s", out)
	}
	waitModelRun(t, dir, "done", "", 300*time.Second)
	d.inst.waitWIStatus(t, wi, "done", 120*time.Second)
	wantDispatchModels(t, d, wi, dir, "fix=pi:pf25/m1", "review=pi:pf25/r1", "review=pi:pf25/p1")
	var review string
	for _, e := range d.watch(t, wi).Events {
		var s struct{ Step, Session, Model, Cause string }
		eventBody(t, e, &s)
		if e.Kind == "step.started" && s.Step == "review" && s.Model == "pi:pf25/r1" {
			review = s.Session
		}
		if e.Kind == "step.ended" && review != "" && s.Session == review {
			if s.Cause != "exit_model_class" {
				t.Fatalf("review's first failure was %q, want exit_model_class", s.Cause)
			}
			return
		}
	}
	t.Fatal("no failure for the review session on the overlay head")
}

func TestOverrideSurvivesRewindAndClearRestoresSource(t *testing.T) {
	d := overrideStation(t, true)
	wi := d.inst.newWI(t, "overlay survives the rewind", []map[string]any{
		{"do": "envelope", "id": "fix", "outcome": "completed", "ms": 6000},
		{"do": "envelope", "id": "review", "outcome": "gate_failed", "output": map[string]any{"fail_reason": "review verdict: fail"}},
		{"do": "envelope", "id": "fix", "outcome": "completed"},
		{"do": "envelope", "id": "review", "outcome": "completed"},
	}, nil)
	d.start()
	dir := submitModelPlan(t, d, wi)
	waitModelRun(t, dir, "active", "fix", 90*time.Second)
	ticketOverride(t, d, 0, wi, "--step", "review", "--models", "pi:pf25/r1")
	out := ticketOverride(t, d, 0, wi, "--step", "review", "--clear-models")
	if !strings.Contains(out, "overlay cleared") {
		t.Fatalf("the clear's rendering:\n%s", out)
	}
	view := ticketOverride(t, d, 0, wi)
	if !strings.Contains(view, "next dispatch: pi:pf25/yaml-r (step)") || strings.Contains(view, "overlay-models=pi:pf25/r1") {
		t.Fatalf("after clear the view must compose from the step YAML again:\n%s", view)
	}
	ticketOverride(t, d, 0, wi, "--step", "review", "--models", "pi:pf25/r1")
	run := waitModelRun(t, dir, "done", "", 300*time.Second)
	d.inst.waitWIStatus(t, wi, "done", 120*time.Second)
	wantDispatchModels(t, d, wi, dir, "fix=", "review=pi:pf25/r1", "fix=", "review=pi:pf25/r1")
	var reviews []string
	for _, line := range strings.Split(strings.TrimSpace(string(w22Read(t, filepath.Join(dir, "handoffs.jsonl")))), "\n") {
		var h struct{ Step, Status string }
		if err := json.Unmarshal([]byte(line), &h); err != nil {
			t.Fatal(err)
		}
		if h.Step == "review" {
			reviews = append(reviews, h.Status)
		}
	}
	if run.Rework != 1 || !slices.Equal(reviews, []string{"fail", "done"}) {
		t.Fatalf("review handoffs %v, reworks %d; want fail, done and one rework", reviews, run.Rework)
	}
	assertDoneOverrideRefused(t, d, wi, "review", "--clear-models")
}

func TestSkipToggleSkipsStepAndRefusesNonSkippable(t *testing.T) {
	d := overrideStation(t, false)
	// A sync tool with a brief permits a session but cannot be switched off.
	root := d.inst.workflowsPath()
	writeVehicle(t, root, 2, false, true)
	lane := filepath.Join(root, vehicleLane, "LANE.md")
	w348WriteFile(t, lane, strings.Replace(string(w22Read(t, lane)), "id: review\n    run: session", "id: review\n    run: tool:sync", 1))
	wi := d.inst.newWI(t, "skip toggle", []map[string]any{
		{"do": "envelope", "id": "fix", "outcome": "completed", "ms": 6000},
		{"do": "envelope", "id": "review", "outcome": "completed", "output": map[string]any{"landing": map[string]any{"state": "recorded"}, "summary": "skip scenario"}},
		{"do": "envelope", "id": "merge", "outcome": "completed"},
	}, nil)
	d.start()
	dir := submitModelPlan(t, d, wi)
	waitModelRun(t, dir, "active", "fix", 90*time.Second)
	out := ticketOverride(t, d, 1, wi, "--step", "review", "--skip")
	if !strings.Contains(out, "waive") {
		t.Errorf("the refusal must point at the waive door:\n%s", out)
	}
	ticketOverride(t, d, 0, wi, "--step", "merge", "--skip")
	run := waitModelRun(t, dir, "done", "", 300*time.Second)
	d.inst.waitWIStatus(t, wi, "done", 120*time.Second)
	wantDispatchModels(t, d, wi, dir, "fix=", "review=")
	if !run.Settings.Overrides["merge"].Skip || d.watch(t, wi).Execution.Steps["merge"].Status != "skipped" {
		t.Errorf("merge must be recorded as skipped")
	}
	watch := d.pf(t, "watch", wi, "--once", "--events", "200")
	if !strings.Contains(watch, "run.settings") {
		t.Errorf("pf watch must show the override change:\n%s", watch)
	}
	assertDoneOverrideRefused(t, d, wi, "merge", "--unskip")
}

func TestOverrideWhileBlockedAppliesAfterResumeClaim(t *testing.T) {
	d := overrideStation(t, false)
	wi := d.inst.newWI(t, "blocked-window overlay", []map[string]any{
		{"do": "envelope", "id": "fix", "outcome": "completed"},
		{"do": "envelope", "id": "review", "outcome": "ask", "blocker": map[string]any{"reason": "env: blocked for the overlay window"}},
		{"do": "envelope", "id": "review", "outcome": "completed"},
	}, nil)
	d.start()
	dir := submitModelPlan(t, d, wi)
	waitModelRun(t, dir, "active", "review", 120*time.Second)
	d.inst.waitWIStatus(t, wi, "parked", 120*time.Second)
	hs := gateRows[gateHandoff](t, gateRead(t, dir, "handoffs.jsonl"))
	if len(hs) != 2 || hs[1].Step != "review" || hs[1].Status != "ask" {
		t.Fatalf("expected review question: %+v", hs)
	}
	out := ticketOverride(t, d, 0, wi, "--step", "review", "--models", "pi:pf25/b1")
	if !strings.Contains(out, "recorded locally") {
		t.Errorf("blocked write must name the pending record: %s", out)
	}
	if strings.Contains(d.inst.bareFileAtMain(t, wi, "run.json"), "pi:pf25/b1") || strings.Contains(string(w22Read(t, filepath.Join(dir, "run.json"))), "pi:pf25/b1") {
		t.Fatal("blocked write modified the sealed scene")
	}
	pending := filepath.Join(filepath.Dir(dir), ".overrides", wi)
	if !strings.Contains(string(w22Read(t, pending)), "pi:pf25/b1") {
		t.Fatal("missing local pending model")
	}
	view := ticketOverride(t, d, 0, wi)
	if !strings.Contains(view, "pending") || !strings.Contains(view, "overlay-models=pi:pf25/b1") {
		t.Fatalf("no pending record: %s", view)
	}
	d.pf(t, "answer", wi, "--text", "continue")
	d.inst.waitWIStatus(t, wi, "done", 300*time.Second)
	wantDispatchModels(t, d, wi, dir, "fix=", "review=", "review=pi:pf25/b1")
	if step := d.watch(t, wi).Execution.Steps["review"]; step.Status != "done" {
		t.Fatalf("review not done after reclaim: %+v", step)
	}
	if _, err := os.Stat(pending); !os.IsNotExist(err) || !strings.Contains(d.inst.bareFileAtMain(t, wi, "run.json"), "pi:pf25/b1") {
		t.Fatalf("claim did not persist and consume pending model: %v", err)
	}
	if view := ticketOverride(t, d, 0, wi); strings.Contains(view, "pending") {
		t.Fatalf("claim must consume pending record: %s", view)
	}
}

func TestOverrideWhilePausedAppliesAfterInPlaceResume(t *testing.T) {
	t.Run("live", func(t *testing.T) { pausedOverride(t, false) })
	t.Run("restart", func(t *testing.T) { pausedOverride(t, true) })
}

func pausedOverride(t *testing.T, restart bool) {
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
	held := d.inst.sessionOf(t, wi).Fingerprint
	ticketOverride(t, d, 0, wi, "--step", "fix", "--models", "pi:pf25/p2")
	ticketOverride(t, d, 0, wi, "--step", "review", "--models", "pi:pf25/p1")
	var run modelRun
	if err := json.Unmarshal(w22Read(t, filepath.Join(dir, "run.json")), &run); err != nil {
		t.Fatal(err)
	}
	if got := run.Settings.Overrides["fix"].Models; !slices.Equal(got, []string{"pi:pf25/p2"}) {
		t.Fatalf("paused write missing from kept scene: %v", got)
	}
	if restart {
		d.crash()
		d = restartSameDaemon(t, d, "paused-restart.log")
	}
	d.pf(t, "answer", wi, "--text", "continue")
	if held == "" || d.inst.sessionOf(t, wi).Fingerprint != held {
		t.Fatal("model change lost the paused claim")
	}
	waitModelRun(t, dir, "done", "", 300*time.Second)
	d.inst.waitWIStatus(t, wi, "done", 120*time.Second)
	wantDispatchModels(t, d, wi, dir, "fix=", "fix=pi:pf25/p2", "review=pi:pf25/p1")
}
