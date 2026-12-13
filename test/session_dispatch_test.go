// carries: apps/station/src/engine/projects.ts, packages/execution/src/butler/*, test/fakepi/project.go

package test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func newSessionDaemon(t *testing.T, inst *v1Install) *v1Daemon {
	t.Helper()
	d := newV1Daemon(t, inst)
	// The production entry's interactive workspace must match its execution mapping.
	if host, ok := d.host().(tsStationHost); ok {
		// Headless sessions authorize paths under the station process's cwd.
		if len(host.argv) == 0 {
			d.workspace = filepath.Join(d.dataDir, "workspace")
			if err := os.Mkdir(d.workspace, 0o755); err != nil {
				t.Fatal(err)
			}
		}
		host.argv = append([]string(nil), host.argv...)
		for i, arg := range host.argv {
			if strings.HasPrefix(arg, "PF_STATION_WORKSPACE=") {
				host.argv[i] = "PF_STATION_WORKSPACE=" + d.workspace
			}
		}
		d.entry = host
	}
	d.extraEnv = append(d.extraEnv, "PF_STATION_PI="+inst.fakepiPath, "PF_STATION_STATE="+filepath.Join(d.dataDir, "station"), "PF_STATION_WORKSPACE="+d.workspace)
	t.Cleanup(func() {
		if t.Failed() {
			for _, row := range fakeJournal(t, d.workspace) {
				if row["type"] == "project_error" {
					t.Logf("project session: %v", row["detail"])
				}
			}
		}
	})
	return d
}

func submitSessionPlan(t *testing.T, d *v1Daemon, wi string) string {
	t.Helper()
	path := filepath.Join(d.inst.planDir, wi+".json")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var plan struct {
		Actions []map[string]any `json:"actions"`
	}
	if err := json.Unmarshal(raw, &plan); err != nil {
		t.Fatal(err)
	}
	steps := map[string][]map[string]any{}
	for _, action := range plan.Actions {
		id := action["id"].(string)
		steps[id] = append(steps[id], action)
	}
	writePlanExtra(t, d.inst, wi, nil, nil, map[string]any{"session_turn": true, "by_step": steps})
	d.start()
	d.pf(t, "submit", wi)
	dir := filepath.Join(d.dataDir, "cells", "default", "capsules", wi)
	t.Cleanup(func() {
		if t.Failed() {
			for _, e := range fakeJournal(t, dir) {
				t.Logf("step round=%v event=%v exit=%v", e["spawn_n"], e["type"], e["exit_code"])
				if e["type"] == "step_handoff_failed" {
					t.Logf("handoff: %v", e["output"])
				}
			}
			for _, e := range fakeJournal(t, d.workspace) {
				t.Logf("butler event=%v", e["type"])
			}
		}
	})
	return dir
}
