// carries: apps/station/test/engine/headless.ts, packages/execution/src/station/projects.ts, packages/execution/src/guard/*, packages/execution/src/tools/records.ts

package test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// The headless station authorizes interactive sessions under its working directory.
func hostProjectDir(t *testing.T, root string) string {
	t.Helper()
	path, err := os.MkdirTemp(root, "project-")
	if err != nil {
		t.Fatal(err)
	}
	return path
}

// Ready-queue discovery and multi-item runs need scripts installed before launch.
func hostSessionPlan(t *testing.T, inst *v1Install, wi string, actions []map[string]any) {
	t.Helper()
	writePlanExtra(t, inst, wi, nil, nil, map[string]any{
		"session_turn": true,
		"by_step":      map[string][]map[string]any{"fix": {actions[0]}, "review": {actions[1]}},
	})
}

func hostSessionWI(t *testing.T, inst *v1Install, goal string, actions []map[string]any) string {
	t.Helper()
	wi := inst.newWI(t, goal, nil, nil)
	hostSessionPlan(t, inst, wi, actions)
	return wi
}

func hostCapsule(d *v1Daemon, wi string) string {
	return filepath.Join(v1CellStateDir(d.dataDir), "capsules", wi)
}

// Each dispatch must have exactly one terminal record, for the same session.
func checkSessionRun(t *testing.T, d *v1Daemon, wi string) map[string]string {
	t.Helper()
	dir := hostCapsule(d, wi)
	waitUntil(t, 30*time.Second, wi+": run never completed", func() bool {
		var run struct{ WI, Status string }
		raw, err := os.ReadFile(filepath.Join(dir, "run.json"))
		return err == nil && json.Unmarshal(raw, &run) == nil && run.WI == wi && run.Status == "done"
	})
	snap := d.watch(t, wi)
	if snap.WorkItem != wi || snap.Execution.WorkflowStatus != "done" || len(snap.Execution.Steps) != 2 {
		t.Fatalf("%s: unexpected completed execution: %+v", wi, snap.Execution)
	}
	sessions := make(map[string]string)
	ended := make(map[string]bool)
	for _, e := range snap.Events {
		var change struct{ Step, Session string }
		if err := json.Unmarshal(e.Body, &change); err != nil {
			t.Fatal(err)
		}
		switch e.Kind {
		case "step.started":
			if change.Session == "" || sessions[change.Session] != "" || change.Step == "" {
				t.Fatalf("%s: invalid dispatch: %+v", wi, change)
			}
			sessions[change.Session] = change.Step
		case "step.handed_off", "step.ended", "step.overtime":
			if sessions[change.Session] == "" || ended[change.Session] || e.Kind != "step.handed_off" {
				t.Fatalf("%s: unexpected %s for %s", wi, e.Kind, change.Session)
			}
			ended[change.Session] = true
		}
	}
	if len(sessions) != 2 || len(ended) != len(sessions) {
		t.Fatalf("%s: dispatches %v, ends %v", wi, sessions, ended)
	}
	body, err := os.ReadFile(filepath.Join(dir, "handoffs.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	doc, err := os.ReadFile(filepath.Join(dir, "handoff.md"))
	if err != nil {
		t.Fatal(err)
	}
	rows := strings.Split(strings.TrimSpace(string(body)), "\n")
	if len(rows) != 2 {
		t.Fatalf("%s: got %d handoffs", wi, len(rows))
	}
	for i, step := range []string{"fix", "review"} {
		var h struct {
			Status, Session, Step string
			Round                 int
		}
		if err := json.Unmarshal([]byte(rows[i]), &h); err != nil || h.Step != step || h.Status != "done" || sessions[h.Session] != step || i == 0 && h.Round != 1 {
			t.Fatalf("%s: invalid %s handoff: %+v (%v)", wi, step, h, err)
		}
		if _, ok := snap.Execution.Steps[step]; !ok {
			t.Fatalf("%s: watch missing %s", wi, step)
		}
		if !strings.Contains(string(doc), "## "+step+"@"+strconv.Itoa(h.Round)+" done · "+h.Session+" · ") {
			t.Fatalf("%s: handoff.md missing %s session %s", wi, step, h.Session)
		}
	}
	return sessions
}
