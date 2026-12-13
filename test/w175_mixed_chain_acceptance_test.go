// carries: packages/execution/src/tools/start.ts, packages/workspace/src/service/ticket-settings.ts, packages/session/src/adapters/*, apps/station/src/engine/connect.ts

package test

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// The reference must point to the failed session, not merely mention a previous attempt.
func checkHarnessSwitch(t *testing.T, d *v1Daemon, dir, from, to string) boundarySession {
	t.Helper()
	fix := boundaryStarts(t, dir, "fix")
	if len(fix) != 2 || fix[0].Model != from || fix[1].Model != to {
		t.Fatalf("fix dispatches %+v, want %s then %s", fix, from, to)
	}
	first, oldHistory := readBoundarySession(t, d, dir, fix[0])
	second, newHistory := readBoundarySession(t, d, dir, fix[1])
	if oldHistory == newHistory || first.Harness == second.Harness || !strings.HasPrefix(from, first.Harness+":") || !strings.HasPrefix(to, second.Harness+":") {
		t.Fatalf("expected fresh session after switch: %+v -> %+v", first, second)
	}
	if causes := boundaryFailures(t, dir); len(causes) != 1 || causes[0] != "exit_model_class" {
		t.Fatalf("model switch after unexpected failures: %v", causes)
	}
	prompt, err := os.ReadFile(filepath.Join(dir, "logs", "fake"+second.Harness+"-prompt-2.txt"))
	if err != nil || !strings.Contains(string(prompt), "Previous attempt (read-only reference): "+first.ID) {
		t.Fatalf("%s prompt missing read-only reference to %s: %v", second.Harness, first.ID, err)
	}
	return second
}

// A Pi step sets its model and effort by RPC after startup, before the first prompt.
func checkPiPick(t *testing.T, dir string, round float64, model, effort string) {
	t.Helper()
	var calls []string
	for _, row := range fakeJournal(t, dir) {
		if row["spawn_n"] != round {
			continue
		}
		switch row["type"] {
		case "set_model":
			calls = append(calls, fmt.Sprintf("model=%s/%s", row["provider"], row["modelId"]))
		case "set_thinking_level":
			calls = append(calls, fmt.Sprintf("thinking=%s", row["level"]))
		case "prompt":
			calls = append(calls, "prompt")
		}
	}
	var want []string
	if model != "" {
		want = append(want, "model="+model)
	}
	if effort != "" {
		want = append(want, "thinking="+effort)
	}
	want = append(want, "prompt")
	if strings.Join(calls, ",") != strings.Join(want, ",") {
		t.Fatalf("Pi round %v: %v, want %v", round, calls, want)
	}
}

func failedClaudeHead(t *testing.T, yaml string) (*v1Daemon, string) {
	t.Helper()
	inst := newV1Install(t)
	d, _ := boundaryStation(t, inst, yaml)
	wi := inst.newWI(t, "Claude candidate not found", nil, nil)
	writePlanExtra(t, inst, wi, nil, nil, map[string]any{
		"bad_models": []string{"claude-opus-5-5"},
		"actions": []map[string]any{
			{"do": "envelope", "id": "fix", "outcome": "completed"},
			{"do": "envelope", "id": "fix", "outcome": "completed"},
			{"do": "envelope", "id": "review", "outcome": "completed"},
		}})
	dir := boundarySubmit(t, d, wi)
	boundaryDone(t, d, wi, dir, "exit_model_class")
	var failures []any
	for _, e := range w159Journal(t, dir, "fakeclaude.jsonl") {
		if e["type"] == "model_fail" {
			failures = append(failures, e["model"])
		}
	}
	if len(failures) != 1 || failures[0] != "claude-opus-5-5" {
		t.Fatalf("Claude failures: %v", failures)
	}
	return d, dir
}

func TestMixedChainClaudeToPi(t *testing.T) {
	d, dir := failedClaudeHead(t, "steps:\n  e2e:\n    fix: { models: [claude:claude-opus-5-5, pi:w175/pi-b] }\n")
	pi := checkHarnessSwitch(t, d, dir, "claude:claude-opus-5-5", "pi:w175/pi-b")
	if pi.Requested.Model.Provider != "w175" || pi.Requested.Model.ID != "pi-b" {
		t.Fatalf("fix pick: %+v", pi)
	}
	spawns := w159Spawns(t, dir, "fakepi.jsonl")
	if len(spawns) != 2 || spawns[0]["handle"] != pi.ID || spawns[0]["resume"] != false {
		t.Fatalf("expected fresh Pi fix, then review: %v", spawns)
	}
	checkPiPick(t, dir, 2, "w175/pi-b", "")
}

func TestMixedChainPiToClaude(t *testing.T) {
	inst := newV1Install(t)
	d, _ := boundaryStation(t, inst, "")
	// Only the first dispatch fails. The manual head still applies to review.
	wi := inst.newWI(t, "Pi provider error", nil, nil)
	first := map[string]any{"do": "envelope", "id": "fix", "outcome": "completed", "crash": "before", "crash_stderr": w079ProviderErr}
	steps := envelopeMicro()
	writePlanExtra(t, inst, wi, nil, nil, map[string]any{"session_turn": true, "by_step": map[string][]map[string]any{"fix": {first, steps[0]}, "review": {steps[1]}}})
	d.start()
	d.pf(t, "submit", wi, "--models", "pi:w175/pi-a, claude:claude-opus-5-5")
	dir := filepath.Join(d.dataDir, "cells", "default", "capsules", wi)
	w113WaitCapsule(t, dir, 90*time.Second)
	waitUntil(t, 240*time.Second, "workflow never completed", func() bool { return boundaryStatus(t, dir) == "done" })
	cs := checkHarnessSwitch(t, d, dir, "pi:w175/pi-a", "claude:claude-opus-5-5")
	cl := w159Spawns(t, dir, "fakeclaude.jsonl")
	if len(cl) != 1 || cl[0]["step"] != "fix" || cl[0]["model"] != "claude-opus-5-5" || cl[0]["session"] != cs.ID {
		t.Fatalf("claude spawns %v, want exactly the fix step's second candidate", cl)
	}
	if cl[0]["resume"] != false || strings.Contains(w159Argv(cl[0]), "--resume") {
		t.Fatalf("the cross-harness switch resumed: %v", cl[0])
	}
	review := boundaryStarts(t, dir, "review")
	if len(review) != 1 || review[0].Model != "pi:w175/pi-a" {
		t.Fatalf("review must run on the manual head: %+v", review)
	}
	checkPiPick(t, dir, 1, "w175/pi-a", "")
	checkPiPick(t, dir, 4, "w175/pi-a", "")
}
