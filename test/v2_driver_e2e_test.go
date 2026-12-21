// carries: packages/execution/src/guard/*, packages/execution/src/tools/start.ts, packages/execution/src/tools/records.ts, apps/station/src/engine/connect.ts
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

// The smoke bound is shorter than three project wake windows. Use the public
// owner tools for the first dispatch; the project still handles both handoffs.
func TestDriverEndToEnd(t *testing.T) {
	inst, _ := newV1InstallTaskRepo(t)
	wi := inst.newWI(t, "Two successful handoffs", []map[string]any{w222Env("fix"), gatePass()}, nil)
	d := gateProject(t, inst)
	dir := submitGatePlan(t, d, wi)
	d.pf(t, "run", "start", wi)
	d.pf(t, "agent", "start", "--role", "step", wi, "fix")
	inst.waitWIStatus(t, wi, "done", 60*time.Second)
	checkGateRun(t, dir, "done", 0, "fix:done", "review:done")
}

type gateState struct {
	Status, Step, Session, Awaiting string
	Round, Rework, Seq              int
	Settings                        struct {
		Step map[string]struct{ Models []string }
	}
}

type gateChange struct{ Kind, Step, Session, Model, Cause, Action, Target, Why string }
type gateEntry struct {
	Seq    int
	Change gateChange
}
type gateHandoff struct {
	Step, Status, Session, Body string
	Round                       int
	Header                      map[string]string
	Heads                       map[string]struct{ Head string }
}

func gateRead(t *testing.T, dir, file string) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(dir, file))
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func gateRows[T any](t *testing.T, raw string) []T {
	t.Helper()
	var rows []T
	for _, line := range strings.Split(strings.TrimSpace(raw), "\n") {
		var row T
		if err := json.Unmarshal([]byte(line), &row); err != nil {
			t.Fatal(err)
		}
		rows = append(rows, row)
	}
	return rows
}

func gateLedger(t *testing.T, dir string) []gateEntry {
	return gateRows[gateEntry](t, gateRead(t, dir, "ledger.jsonl"))
}

func gateRun(t *testing.T, dir string) gateState {
	t.Helper()
	var r gateState
	if err := json.Unmarshal([]byte(gateRead(t, dir, "run.json")), &r); err != nil {
		t.Fatal(err)
	}
	return r
}

// A process exit alone is not a hand-off. Correlate the archived record,
// the stamped document and the guard's completion with that exact session.
func checkGateRun(t *testing.T, dir, status string, rework int, want ...string) []gateHandoff {
	t.Helper()
	r := gateRun(t, dir)
	entries := gateLedger(t, dir)
	last := entries[len(entries)-1]
	if r.Status != status || r.Rework != rework || r.Seq != last.Seq || r.Session != "" ||
		last.Change.Kind != "decision" || last.Change.Action != status {
		t.Fatalf("run %+v, final decision %+v", r, last)
	}
	hs := gateRows[gateHandoff](t, gateRead(t, dir, "handoffs.jsonl"))
	if len(hs) != len(want) {
		t.Fatalf("handoffs %+v, want %v", hs, want)
	}
	doc := gateRead(t, dir, "handoff.md")
	var starts, ends []gateChange
	for _, e := range entries {
		switch e.Change.Kind {
		case "step.started":
			starts = append(starts, e.Change)
		case "step.handed_off":
			ends = append(ends, e.Change)
		}
	}
	if len(starts) != len(want) || len(ends) != len(want) {
		t.Fatalf("starts %+v, accepted %+v", starts, ends)
	}
	for i, h := range hs {
		title := fmt.Sprintf("## %s@%d %s · %s · ", h.Step, h.Round, h.Status, h.Session)
		if h.Step+":"+h.Status != want[i] || h.Session == "" || starts[i].Step != h.Step ||
			starts[i].Session != h.Session || ends[i].Session != h.Session || !strings.Contains(doc, title) {
			t.Fatalf("handoff %d: %+v not matched by %+v / %+v / %s", i, h, starts[i], ends[i], doc)
		}
	}
	return hs
}

func submitGatePlan(t *testing.T, d *v1Daemon, wi string, args ...string) string {
	t.Helper()
	prepareSessionPlan(t, d.inst, wi)
	d.start()
	if out := d.pf(t, append([]string{"submit", wi}, args...)...); !strings.Contains(out, "accepted") {
		t.Fatalf("submit: %s", out)
	}
	return filepath.Join(d.dataDir, "cells", "default", "capsules", wi)
}
