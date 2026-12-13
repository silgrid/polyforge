// carries: packages/session/src/service/watch.ts, packages/execution/src/butler/index.ts, packages/execution/src/guard/*, apps/station/src/engine/connect.ts, test/fakepi/project.go

package test

import (
	"bytes"
	"encoding/json"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// Two provider exits exhaust the chain and require an owner decision. The
// hour-long quota reminder belongs to a still-live session, not these exits.
func TestModelWaitSurvivesKill9(t *testing.T) {
	inst := newV1Install(t)
	d := newSessionDaemon(t, inst, optSupervision(supBounds{modelErrorGrace: 2 * time.Second}))
	const a, b = "pi:fixture/mw-a", "pi:fixture/mw-b"
	w33Yaml(t, d.workspace, w33StepYaml(a+", "+b))
	wi := w113NewWI(t, inst, "e2e", "exhausted model chain waits for owner", []map[string]any{
		{"do": "envelope", "id": "fix", "crash": "before", "crash_stderr": w079ProviderErr},
		{"do": "envelope", "id": "fix", "crash": "before", "crash_stderr": w079ProviderErr},
		{"do": "envelope", "id": "fix", "outcome": "completed"},
		{"do": "envelope", "id": "review", "outcome": "completed"},
	})
	d.start()
	dir := submitModelPlan(t, d, wi)
	checkWait := func(station *v1Daemon, bound time.Duration) wiSession {
		t.Helper()
		waitUntil(t, bound, "station and hub did not retain the model wait", func() bool {
			s, err := station.watchOf(wi)
			if err != nil || s.Execution == nil || s.Execution.WorkflowStatus != "needs_owner" {
				return false
			}
			var item struct {
				Status   string
				Comments []struct{ Body string }
			}
			if err := inst.client.Do("GET", "/api/v1/work-items/"+wi, nil, &item); err != nil {
				t.Fatal(err)
			}
			decisions := 0
			for _, c := range item.Comments {
				if strings.Contains(c.Body, "model_wait") && strings.Contains(c.Body, "exit_model_class") {
					decisions++
				}
			}
			if decisions > 1 {
				t.Fatal("duplicate model wait decision on the ticket")
			}
			return item.Status == "paused" && decisions == 1
		})
		events := station.watch(t, wi).Events
		want := []string{"run.opened", "step.started", "step.ended", "step.started", "step.ended", "decision"}
		if len(events) != len(want) {
			t.Fatalf("got %d events, want exactly %v", len(events), want)
		}
		var session string
		for i, event := range events {
			if event.Kind != want[i] || event.Seq != int64(i+1) {
				t.Fatalf("event %d: %s seq %d, want %s seq %d", i, event.Kind, event.Seq, want[i], i+1)
			}
			var c struct{ Session, Cause, Action, Why string }
			eventBody(t, event, &c)
			switch event.Kind {
			case "step.started":
				session = c.Session
			case "step.ended":
				if c.Session != session || c.Cause != "exit_model_class" {
					t.Fatalf("expected provider failure of %s, got %+v", session, c)
				}
			case "decision":
				if c.Action != "park" || !strings.Contains(c.Why, "model_wait") || !strings.Contains(c.Why, "exit_model_class") {
					t.Fatalf("missing reason for waiting for the owner: %+v", c)
				}
			}
		}
		var run struct {
			Status, Step, Awaiting, Session string
			Seq                             int
			Settings                        struct {
				Step map[string]struct{ Models []string }
			}
		}
		if err := json.Unmarshal(w22Read(t, filepath.Join(dir, "run.json")), &run); err != nil {
			t.Fatal(err)
		}
		if run.Seq != len(events) || run.Status != "needs_owner" || run.Step != "fix" || run.Awaiting != "owner" || run.Session != "" ||
			!slices.Equal(run.Settings.Step["fix"].Models, []string{a, b}) {
			t.Fatalf("expected a durable owner wait on fix with the original chain: %+v", run)
		}
		wantDispatchModels(t, station, wi, dir, "fix="+a, "fix="+b)
		holder := inst.sessionOf(t, wi)
		if holder.Fingerprint == "" || holder.CleanPause {
			t.Fatal("model exhaustion must retain the claim without an operator pause")
		}
		return holder
	}
	holder := checkWait(d, 180*time.Second)
	ledger := filepath.Join(dir, "ledger.jsonl")
	before := w22Read(t, ledger)
	d.crash()
	killOrphans(wi)
	w33Yaml(t, d.workspace, w33StepYaml("pi:fixture/replacement"))
	d2 := restartSameDaemon(t, d, "daemon2.log")
	if checkWait(d2, 120*time.Second) != holder {
		t.Fatal("restarting the station replaced the waiting claim")
	}
	if !bytes.Equal(w22Read(t, ledger), before) {
		t.Fatal("recovery must retain the original sessions, wait decision and timestamp without a fresh attempt")
	}
	d2.pf(t, "pause", wi)
	inst.waitWIStatus(t, wi, "paused", 60*time.Second)
	d2.pf(t, "cancel", wi)
	inst.waitWIStatus(t, wi, "canceled", 60*time.Second)
	wantDispatchModels(t, d2, wi, dir, "fix="+a, "fix="+b)
}

// pf471PauseAndCancel ends a work item waiting for a model the owner's
// way: a running work item is paused before it is cancelled.
func pf471PauseAndCancel(t *testing.T, d *w113Daemon, inst *v1Install, wi string) {
	t.Helper()
	d.pfWant(inst, 0, "pause", wi)
	inst.waitWIStatus(t, wi, "paused", 60*time.Second)
	d.pfWant(inst, 0, "cancel", wi)
	inst.waitWIStatus(t, wi, "canceled", 60*time.Second)
}
