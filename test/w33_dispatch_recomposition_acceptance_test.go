// carries: packages/workspace/src/service/ticket-settings.ts, packages/workitem/src/jobs/laneclaim.ts, packages/execution/src/tools/start.ts, test/gate_turns.mjs
package test

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func w33StepModels(t *testing.T, d *v1Daemon, models ...string) {
	t.Helper()
	fixtureProjectSettings(t, d.configPath(), "e2e", w079Steps(map[string]any{
		"fix": w079Models(models...), "review": w079Models(models...),
	}))
}

func waitGateStart(t *testing.T, dir string) {
	t.Helper()
	waitUntil(t, 90*time.Second, "no run opened", func() bool { _, err := os.Stat(filepath.Join(dir, "run.json")); return err == nil })
}

func waitDispatchRun(t *testing.T, dir string, bound time.Duration) {
	t.Helper()
	waitUntil(t, bound, "run did not settle", func() bool { return gateRun(t, dir).Status != "active" })
	if r := gateRun(t, dir); r.Status != "done" {
		t.Fatalf("run did not complete: %+v", r)
	}
}

func firstDispatch(t *testing.T, dir, want string) {
	t.Helper()
	waitGateStart(t, dir)
	waitUntil(t, 60*time.Second, "no first model RPC", func() bool {
		for _, e := range fakeJournal(t, dir) {
			if e["type"] == "set_model" {
				if got := "pi:" + e["provider"].(string) + "/" + e["modelId"].(string); got != want {
					t.Fatalf("first dispatch %q, want %q", got, want)
				}
				return gateRun(t, dir).Session != ""
			}
		}
		return false
	})
}

// A ledger entry is not proof that the harness got the requested model.
func dispatchSequence(t *testing.T, dir string, models, causes []string) []gateChange {
	t.Helper()
	var starts []gateChange
	var ends []string
	for _, row := range gateLedger(t, dir) {
		c := row.Change
		switch c.Kind {
		case "step.started":
			starts = append(starts, c)
		case "step.ended":
			if len(starts) == 0 || starts[len(starts)-1].Session != c.Session {
				t.Fatalf("unmatched end: %+v", c)
			}
			ends = append(ends, c.Cause)
		}
	}
	var rpc []string
	for _, e := range fakeJournal(t, dir) {
		if e["type"] == "set_model" {
			rpc = append(rpc, "pi:"+e["provider"].(string)+"/"+e["modelId"].(string))
		}
	}
	if len(starts) != len(models) || strings.Join(rpc, ",") != strings.Join(models, ",") ||
		len(w159Spawns(t, dir, "fakepi.jsonl")) != len(models) || strings.Join(ends, ",") != strings.Join(causes, ",") {
		t.Fatalf("starts %+v RPC %v causes %v, want %v and %v", starts, rpc, ends, models, causes)
	}
	for i, s := range starts {
		step := "fix"
		if i == len(models)-1 {
			step = "review"
		}
		if s.Step != step || s.Model != models[i] || s.Session == "" {
			t.Fatalf("dispatch %d %+v, want %s on %s", i, s, step, models[i])
		}
	}
	return starts
}

func TestConfigEditGovernsNextDispatch(t *testing.T) {
	inst := newV1Install(t)
	d := gateProject(t, inst)
	a, b, c := fixtureHostChain[0], fixtureHostChain[1], fixtureHostChain[2]
	// Ticket overrides require a registered Pi model, not just a workspace candidate.
	var models []map[string]string
	for _, candidate := range []string{a, b, c} {
		id, ok := strings.CutPrefix(candidate, "pi:fixture-gateway/")
		if !ok {
			t.Fatalf("unexpected fixture candidate %q", candidate)
		}
		models = append(models, map[string]string{"id": id})
	}
	catalog, err := json.Marshal(models)
	if err != nil {
		t.Fatal(err)
	}
	src := t.TempDir()
	w348WriteFile(t, filepath.Join(src, "auth.json"), "{}\n")
	w348WriteFile(t, filepath.Join(src, "models.json"), fmt.Sprintf(`{"providers":{"fixture-gateway":{
		"baseUrl":"http://127.0.0.1:1", "api":"openai-completions", "models":%s
	}}}`, catalog))
	d.extraArgs = append(d.extraArgs, "--operator-agent-dir", src)
	w33StepModels(t, d, a, b)
	wi := inst.newWI(t, "Change the ticket candidates in flight", []map[string]any{
		{"do": "envelope", "id": "fix", "ms": 12000, "crash": "before"}, w222Env("fix"), gatePass(),
	}, nil)
	dir := submitGatePlan(t, d, wi)
	firstDispatch(t, dir, a)
	before := gateRun(t, dir)
	w33StepModels(t, d, c, b)
	engineReloadOK(t, d.sock, "default")
	for _, step := range []string{"fix", "review"} {
		if got := gateRun(t, dir).Settings.Step[step].Models; strings.Join(got, ",") != a+","+b {
			t.Fatalf("%s did not freeze the project chain: %v", step, got)
		}
		d.pf(t, "override", wi, "--step", step, "--models", c+","+b)
	}
	if r := gateRun(t, dir); before.Session == "" || r.Session != before.Session {
		t.Fatalf("override interrupted %s: %+v", before.Session, r)
	}
	waitDispatchRun(t, dir, 180*time.Second)
	inst.waitWIStatus(t, wi, "done", 90*time.Second)
	starts := dispatchSequence(t, dir, []string{a, c, c}, []string{"exit_other"})
	if starts[1].Session == before.Session {
		t.Error("candidate change resumed old session")
	}
	var crashed bool
	for _, e := range fakeJournal(t, dir) {
		if e["type"] == "crash_before" && e["spawn_n"] == float64(1) {
			crashed = true
		}
	}
	if !crashed {
		t.Error("the first dispatch did not reach its scripted exit after the edit")
	}
	var edits int
	for _, row := range gateLedger(t, dir) {
		if row.Change.Kind == "run.settings" {
			edits++
		}
	}
	if edits != 2 {
		t.Errorf("got %d settings changes, want both ticket edits", edits)
	}
}

func TestInvalidYamlBlocksAndResumeContinues(t *testing.T) {
	inst := newV1Install(t)
	d := newSessionDaemon(t, inst)
	a := fixtureHostChain[0]
	w33StepModels(t, d, a)
	wi := inst.newWI(t, "Keep the accepted fix across a configuration repair", []map[string]any{
		{"do": "envelope", "id": "fix", "outcome": "completed", "ms": 12000}, w222Env("review"),
	}, nil)
	// The scripted butler must not jump from the fix hand-off to review
	// while the configuration is broken. Its step list starts with an
	// unknown id, so the run-open wake does nothing and the fix hand-off
	// is not advanced; the answer starts review directly and review's
	// hand-off closes the run.
	prepareSessionPlan(t, inst, wi)
	rawPlan, err := os.ReadFile(filepath.Join(inst.planDir, wi+".json"))
	if err != nil {
		t.Fatal(err)
	}
	var plan map[string]json.RawMessage
	if err := json.Unmarshal(rawPlan, &plan); err != nil {
		t.Fatal(err)
	}
	plan["project_steps"] = json.RawMessage(`["unknown-step","review"]`)
	if rawPlan, err = json.Marshal(plan); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(inst.planDir, wi+".json"), rawPlan, 0o644); err != nil {
		t.Fatal(err)
	}
	d.start()
	if out := d.pf(t, "submit", wi); !strings.Contains(out, "accepted") {
		t.Fatalf("submit: %s", out)
	}
	dir := filepath.Join(d.dataDir, "cells", "default", "capsules", wi)
	waitGateStart(t, dir)
	d.pf(t, "agent", "start", "--role", "step", wi, "fix")
	firstDispatch(t, dir, a)
	cfg := d.configPath()
	valid := string(w22Read(t, cfg))
	w079Edit(t, cfg, valid+"\n[broken\n")
	// Frozen settings keep the existing run independent of the next claim.
	// Invalid input must still be refused where the project file is read.
	other := inst.newWI(t, "Refuse a fresh claim with malformed settings", []map[string]any{w222Env("fix")}, nil)
	code, msg := v26cPfStderr(t, inst, d.sock, "submit", other)
	if code == 0 || !strings.Contains(msg, "DAEMON-414") || !strings.Contains(msg, "config.toml") {
		t.Fatalf("invalid project accepted or missing config diagnostic: exit=%d %s", code, msg)
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(dir), other, "run.json")); !os.IsNotExist(err) {
		t.Errorf("invalid settings must not open the next run: %v", err)
	}
	waitUntil(t, 120*time.Second, "no review checkpoint", func() bool {
		r := gateRun(t, dir)
		return r.Step == "fix" && r.Awaiting == "butler" && r.Session == ""
	})
	// Let the fix hand-off wake finish before the operator checkpoint, so
	// the two operator decisions do not race a butler decision; a paused
	// host's minute check wakes nobody in between either.
	d.pf(t, "pause", "--host")
	waitUntil(t, 30*time.Second, "the fix hand-off wake settled", func() bool {
		for _, row := range butlerJournal(t, d) {
			if row["type"] == "butler_error" && row["wi"] == wi && row["event"] == "step.handed_off" {
				return true
			}
		}
		return false
	})
	d.pf(t, "run", "decide", wi, "--next", "review", "--why", "fix handed off", "--expect", "fix@1")
	d.pf(t, "run", "decide", wi, "--park", "--question", "Repair the workspace configuration and continue?", "--why", "Workspace repair: "+msg, "--expect", "review@2")
	inst.waitWIStatus(t, wi, "paused", 60*time.Second)
	if r := gateRun(t, dir); r.Status != "needs_owner" || r.Step != "review" {
		t.Fatalf("lost review checkpoint: %+v", r)
	}
	entries := gateLedger(t, dir)
	if decision := entries[len(entries)-1].Change; decision.Action != "park" || !strings.Contains(decision.Why, "DAEMON-414") {
		t.Errorf("missing configuration error in park decision: %+v", decision)
	}
	if status := inst.wiStatus(t, other); status != "ready" {
		t.Errorf("malformed settings allowed claim: %s", status)
	}
	w079Edit(t, cfg, valid)
	engineReloadOK(t, d.sock, "default")
	d.pf(t, "resume", "--host")
	d.pf(t, "answer", wi, "--text", "continue")
	waitDispatchRun(t, dir, 180*time.Second)
	inst.waitWIStatus(t, wi, "done", 90*time.Second)
	dispatchSequence(t, dir, []string{a, a}, nil)
	checkGateRun(t, dir, "done", 0, "fix:done", "review:done")
}
