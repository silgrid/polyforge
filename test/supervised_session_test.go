// carries: packages/execution/src/guard/*, packages/execution/src/tools/start.ts, packages/session/index.ts, test/fakepi/*

package test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type supervisedChange struct {
	Kind, Step, Session, Model, Cause, Action, Target, Why, Status, Body string
	Round                                                                int
}

type supervisedEntry struct {
	At     time.Time
	Change supervisedChange
}

func supervisedRows[T any](t *testing.T, dir, name string) []T {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(dir, name))
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		t.Fatal(err)
	}
	var rows []T
	for _, line := range bytes.Split(bytes.TrimSpace(raw), []byte{'\n'}) {
		var row T
		if err := json.Unmarshal(line, &row); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		rows = append(rows, row)
	}
	return rows
}

func supervisedLedger(t *testing.T, dir string) []supervisedEntry {
	t.Helper()
	return supervisedRows[supervisedEntry](t, dir, "ledger.jsonl")
}

func supervisedHistory(d *v1Daemon, id string) string {
	return filepath.Join(d.dataDir, "station", "sessions", id, "history.jsonl")
}

func supervisedEvents(t *testing.T, dir, kind string) []map[string]any {
	t.Helper()
	var out []map[string]any
	for _, row := range fakeJournal(t, dir) {
		if row["type"] == kind {
			out = append(out, row)
		}
	}
	return out
}

func supervisedStart(t *testing.T, d *v1Daemon, wi string) string {
	t.Helper()
	t.Cleanup(func() { killOrphans(wi) })
	dir := submitSessionPlan(t, d, wi)
	t.Cleanup(func() {
		if t.Failed() {
			t.Logf("guard: %+v", supervisedLedger(t, dir))
		}
	})
	return dir
}

// Guard commits and harness RPCs are independent witnesses. In particular a
// resume uses the original session id, not a new process's ordinal.
func supervisedDispatches(t *testing.T, dir string, ends ...string) []supervisedEntry {
	t.Helper()
	var starts []supervisedEntry
	var active string
	var outcomes []string
	for _, e := range supervisedLedger(t, dir) {
		c := e.Change
		switch c.Kind {
		case "step.started":
			if active != "" || c.Session == "" {
				t.Fatalf("overlapping or anonymous dispatch: %+v", c)
			}
			active = c.Session
			starts = append(starts, e)
		case "step.handed_off", "step.ended", "step.overtime":
			if active == "" || c.Session != active {
				t.Fatalf("unmatched verdict: %+v", c)
			}
			active = ""
			outcome := c.Kind
			if c.Kind == "step.ended" {
				outcome = c.Cause
			}
			outcomes = append(outcomes, outcome)
		}
	}
	if active != "" || strings.Join(outcomes, ",") != strings.Join(ends, ",") {
		t.Fatalf("outcomes %q, want %q; live=%q", outcomes, ends, active)
	}
	spawns := supervisedEvents(t, dir, "spawn")
	models := supervisedEvents(t, dir, "set_model")
	if len(spawns) != len(starts) || len(models) != len(starts) {
		t.Fatalf("starts=%d processes=%d model RPCs=%v", len(starts), len(spawns), models)
	}
	for i, e := range starts {
		c := e.Change
		model := fmt.Sprintf("pi:%v/%v", models[i]["provider"], models[i]["modelId"])
		if c.Model != model || spawns[i]["spawn_n"] != models[i]["spawn_n"] || !strings.Contains(fmt.Sprint(spawns[i]["argv"]), "--session-id "+c.Session) {
			t.Fatalf("dispatch %d: guard=%+v harness=%v model=%v", i+1, c, spawns[i], models[i])
		}
	}
	return starts
}

func supervisedRetry(t *testing.T, dir, cause string) []supervisedEntry {
	t.Helper()
	s := supervisedDispatches(t, dir, cause, "step.handed_off", "step.handed_off")
	a, b := s[0].Change, s[1].Change
	if a.Step != "fix" || b.Step != "fix" || s[2].Change.Step != "review" || a.Model != fixtureHostChain[0] || b.Model != a.Model || a.Session != b.Session {
		t.Fatalf("expected fix resume without advancing candidate, then review: %+v", s)
	}
	return s
}

// Only the project model needs additional choices. Every step still runs
// through the station's own session adapter and the regular fakepi binary.
func supervisedButler(t *testing.T, d *v1Daemon) {
	t.Helper()
	pi := filepath.Join(t.TempDir(), "pi")
	script := fmt.Sprintf("#!/bin/sh\nif [ \"$PF_ACTOR\" = butler ]; then exec node %q \"$@\"; fi\nexec %q \"$@\"\n", filepath.Join(v1Root(t), "test", "fixtures", "supervised-butler.mjs"), d.inst.fakepiPath)
	if err := os.WriteFile(pi, []byte(script), 0755); err != nil {
		t.Fatal(err)
	}
	d.extraArgs = append(d.extraArgs, "--pi-bin", pi)
	d.extraEnv = append(d.extraEnv, "PF_STATION_PI="+pi, "PATH="+filepath.Dir(d.inst.pfPath)+":"+os.Getenv("PATH"))
}
