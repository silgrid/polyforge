// carries: packages/execution/src/guard/*, packages/workflow/src/engine/*, packages/workflow/src/model/run.ts, packages/execution/src/station/connect.ts, packages/execution/src/station/recover.ts, test/session_dispatch_test.go

package test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

type lifecycleRun struct {
	WI, Status, Awaiting, Step, Session string
	Seq                                 int
}

type lifecycleEntry struct {
	Seq    int
	At     string
	Change struct{ Kind, Action, Step, Session, Cause, Why string }
}

func lifecycleDir(d *v1Daemon, wi string) string {
	return filepath.Join(d.dataDir, "cells", "default", "capsules", wi)
}

func lifecycleState(t *testing.T, dir string) lifecycleRun {
	t.Helper()
	var run lifecycleRun
	raw, err := os.ReadFile(filepath.Join(dir, "run.json"))
	if os.IsNotExist(err) {
		return run
	}
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &run); err != nil {
		t.Fatal(err)
	}
	return run
}

func lifecycleLedger(t *testing.T, dir string) []lifecycleEntry {
	t.Helper()
	return committedRows[lifecycleEntry](t, filepath.Join(dir, "ledger.jsonl"))
}

func lifecycleSpawns(t *testing.T, dir string) []map[string]any {
	t.Helper()
	var spawns []map[string]any
	for _, row := range fakeJournal(t, dir) {
		if row["type"] == "spawn" {
			spawns = append(spawns, row)
		}
	}
	return spawns
}

func lifecycleHandoffs(t *testing.T, dir string) {
	t.Helper()
	steps := map[string]string{}
	done := map[string]int{}
	for _, row := range lifecycleLedger(t, dir) {
		c := row.Change
		switch c.Kind {
		case "step.started":
			steps[c.Session] = c.Step
		case "step.handed_off":
			done[steps[c.Session]]++
		}
	}
	if done["fix"] != 1 || done["review"] != 1 || len(done) != 2 {
		t.Fatalf("want one successful handoff per step, got %v", done)
	}
}
