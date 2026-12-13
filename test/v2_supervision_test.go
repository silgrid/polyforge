// carries: packages/session/src/supervise/*, packages/session/src/service/watch.ts, packages/execution/src/guard/*, apps/station/src/services.ts

package test

import (
	"os"
	"strings"
	"syscall"
	"testing"
	"time"
)

type failEvent struct {
	Cause       string `json:"cause"`
	Disposition string `json:"disposition"`
	Count       int    `json:"failure_count"`
	Next        string `json:"next_dispatch"`
}

func stepFailures(t *testing.T, d *v1Daemon, wi string) []failEvent {
	t.Helper()
	var out []failEvent
	for _, e := range d.eventsOf(t, wi) {
		if e.Kind != "step_failed" {
			continue
		}
		var f failEvent
		eventBody(t, e, &f)
		out = append(out, f)
	}
	return out
}

func healthyTail() []map[string]any {
	return []map[string]any{{"do": "envelope", "id": "review", "outcome": "completed"}}
}

func plan(first []map[string]any) []map[string]any {
	return append(first, healthyTail()...)
}

func TestLongToolWithinYSurvives(t *testing.T) {
	inst := newV1Install(t)
	wi := inst.newWI(t, "a long tool within Y survives", plan([]map[string]any{
		{"do": "envelope", "id": "fix", "outcome": "completed", "tool_ms": 6000, "tool_name": "bash"},
	}), nil)
	d := newSessionDaemon(t, inst, optHostChain(), optSupervision(supBounds{silence: time.Second, tool: 30 * time.Second}))
	dir := supervisedStart(t, d, wi)
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	s := supervisedDispatches(t, dir, "step.handed_off", "step.handed_off")
	var elapsed time.Duration
	for _, e := range supervisedLedger(t, dir) {
		if e.Change.Kind == "step.handed_off" && e.Change.Session == s[0].Change.Session {
			elapsed = e.At.Sub(s[0].At)
		}
	}
	if elapsed < 6*time.Second || len(supervisedEvents(t, dir, "tool_end")) != 1 {
		t.Fatal("long tool did not run to completion")
	}
}

func TestStepTimeoutLongTaskRelaxesThenBlocks(t *testing.T) {
	inst := newV1Install(t)
	wi := inst.newWI(t, "long task gets one more window, second timeout parks", plan([]map[string]any{
		{"do": "envelope", "id": "fix", "outcome": "completed", "tool_ms": 600000, "tool_name": "bash"},
		{"do": "envelope", "id": "fix", "outcome": "completed", "tool_ms": 600000, "tool_name": "bash"},
	}), nil)
	d := newSessionDaemon(t, inst, optHostChain(), optSupervision(supBounds{silence: 30 * time.Second, tool: 5 * time.Minute, stepTimeout: 3 * time.Second}))
	supervisedButler(t, d)
	dir := supervisedStart(t, d, wi)
	inst.waitWIStatus(t, wi, "paused", 120*time.Second)
	s := supervisedDispatches(t, dir, "step.overtime", "step.overtime")
	if len(supervisedEvents(t, dir, "tool_start")) != 2 || len(supervisedEvents(t, dir, "tool_end")) != 0 {
		t.Fatal("both deadlines must interrupt live tools")
	}
	if s[0].Change.Session != s[1].Change.Session || s[0].Change.Model != s[1].Change.Model || s[1].Change.Step != "fix" {
		t.Fatalf("not a same-model resume: %+v", s)
	}
	// Guard gives each dispatch its own budget. One resume doubles the total allowance.
	var wall time.Duration
	parks := 0
	var start time.Time
	for _, e := range supervisedLedger(t, dir) {
		switch e.Change.Kind {
		case "step.started":
			start = e.At
		case "step.overtime":
			elapsed := e.At.Sub(start)
			// The commit follows process teardown, not the instant the timer fired.
			if elapsed < 3*time.Second {
				t.Errorf("dispatch ran for %s, less than its 3s window", elapsed)
			}
			wall += elapsed
		case "decision":
			if e.Change.Action != "park" || !strings.Contains(e.Change.Why, "timed out again") {
				t.Fatalf("unexpected decision: %+v", e)
			}
			parks++
		}
	}
	run := supervisedRows[supervisedChange](t, dir, "run.json")
	if wall < 5*time.Second || wall > 15*time.Second || parks != 1 || len(run) != 1 || run[0].Status != "needs_owner" || run[0].Step != "fix" {
		t.Fatalf("wall=%v parks=%d run=%+v", wall, parks, run)
	}
}

func TestDaemonRestartNotCountedSameModel(t *testing.T) {
	inst := newV1Install(t)
	wi := inst.newWI(t, "restart: not counted, same model", plan([]map[string]any{
		{"do": "envelope", "id": "fix", "outcome": "completed", "ms": 60000}, w222Env("fix"),
	}), nil)
	d := newSessionDaemon(t, inst, optHostChain())
	dir := supervisedStart(t, d, wi)
	waitUntil(t, 30*time.Second, "no live dispatch with transcript", func() bool {
		spawns := supervisedEvents(t, dir, "spawn")
		if len(spawns) != 1 || len(supervisedEvents(t, dir, "prompt")) != 1 {
			return false
		}
		path, _ := spawns[0]["session"].(string)
		st, err := os.Stat(path)
		return err == nil && st.Size() > 0
	})
	first := supervisedEvents(t, dir, "set_model")
	if len(first) != 1 || first[0]["modelId"] != "model-a" {
		t.Fatalf("model before crash: %v", first)
	}
	d.crash()
	for _, pid := range orphanPIDs(wi) {
		_ = syscall.Kill(pid, syscall.SIGKILL)
	}
	restartSameDaemon(t, d, "daemon2.log")
	inst.waitWIStatus(t, wi, "done", 180*time.Second)
	supervisedRetry(t, dir, "station_restart")
}

func TestTwoRulesAtOnceOneVerdictOneFailure(t *testing.T) {
	inst := newV1Install(t)
	wi := inst.newWI(t, "two rules fire at once", plan([]map[string]any{
		{"do": "envelope", "id": "fix", "silent": true},
		{"do": "envelope", "id": "fix", "outcome": "completed", "ms": 150},
	}), nil)
	d := newSessionDaemon(t, inst, optHostChain(), optSupervision(supBounds{silence: 2 * time.Second, stepTimeout: 2 * time.Second, tool: 30 * time.Second}))
	dir := supervisedStart(t, d, wi)
	waitUntil(t, 30*time.Second, "missing Guard dispatch", func() bool { return len(supervisedLedger(t, dir)) >= 2 })
	waitUntil(t, 120*time.Second, "silent dispatch was not retried", func() bool {
		for _, e := range supervisedLedger(t, dir) {
			if e.Change.Kind == "step.overtime" {
				t.Fatal("overtime beat simultaneous silence verdict")
			}
		}
		return inst.wiStatus(t, wi) == "done"
	})
	supervisedRetry(t, dir, "harness_silent")
	spawns := supervisedEvents(t, dir, "spawn")
	if spawns[1]["spawn_n"] != float64(2) {
		t.Fatalf("retry was not dispatch 2: %v", spawns)
	}
}

func TestOkEndedTurnWithoutResultRetriesSameModel(t *testing.T) {
	inst := newV1Install(t)
	wi := inst.newWI(t, "ok-ended turn without result", plan([]map[string]any{
		{"do": "envelope", "id": "fix", "end_turn": true}, w222Env("fix"),
	}), nil)
	d := newSessionDaemon(t, inst, optHostChain(), optSupervision(supBounds{modelErrorGrace: 2 * time.Second}))
	supervisedButler(t, d)
	dir := supervisedStart(t, d, wi)
	supervisedExit(t, dir, "ended_without_result", 60*time.Second)
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	supervisedRetry(t, dir, "ended_without_result")
	prompts := supervisedEvents(t, dir, "prompt")
	if len(prompts) != 3 || prompts[0]["ended_without_result_hint"] != false || prompts[1]["ended_without_result_hint"] != true {
		t.Fatalf("only the retry should receive feedback: %v", prompts)
	}
}

func isModelClassCause(c string) bool {
	switch c {
	case "model_error", "model_hung", "step_timeout_slow_model", "exit_model_class":
		return true
	}
	return false
}
