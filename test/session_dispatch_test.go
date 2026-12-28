// carries: packages/execution/src/station/projects.ts, packages/execution/src/butler/*, test/fakepi/project.go

package test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
)

func newSessionDaemon(t *testing.T, inst *v1Install, opts ...daemonOpt) *v1Daemon {
	t.Helper()
	d := newV1Daemon(t, inst, opts...)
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
	d.sessionFixture = true
	d.extraEnv = append(d.extraEnv, sessionEnvironment(d)...)
	t.Cleanup(func() {
		if t.Failed() {
			for _, row := range butlerJournal(t, d) {
				if row["type"] == "butler_error" {
					t.Logf("ticket butler: %v", row["detail"])
				}
			}
		}
	})
	return d
}

func sessionEnvironment(d *v1Daemon) []string {
	return []string{"PF_STATION_PI=" + d.inst.fakepiPath, "PF_STATION_STATE=" + filepath.Join(d.dataDir, "station"), "PF_STATION_WORKSPACE=" + d.workspace}
}

// letClaimGo leaves a ticket that asks its owner as an older host's park without a question did: the claim given up, the run
// still here. AIHub holds such tickets.
func letClaimGo(t *testing.T, d *v1Daemon, wi string) {
	t.Helper()
	d.inst.waitWIStatus(t, wi, api.StatusPaused, 180*time.Second)
	if err := d.inst.client.SessionEnd(wi, api.SessionEndRequest{SessionID: claimIntent(t, d, wi), Status: api.StatusParked}); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(v1CellStateDir(d.dataDir), "capsules", ".claims", wi)); err != nil {
		t.Fatal(err)
	}
	wantClaimGivenUp(t, d.inst, wi)
}

// wantClaimGivenUp checks a parked ticket at the hub: it waits for its owner, unclaimed and not claimable.
func wantClaimGivenUp(t *testing.T, inst *v1Install, wi string) {
	t.Helper()
	item, err := inst.client.GetWorkItem(wi)
	if err != nil {
		t.Fatalf("get work item: %v", err)
	}
	if item.WaitingOn == nil || *item.WaitingOn != "owner" {
		t.Fatalf("parked work item waiting_on = %v, want owner", item.WaitingOn)
	}
	if item.ClosedAt != nil {
		t.Fatalf("parked work item must not be closed, got closed_at %q", *item.ClosedAt)
	}
	if sess := inst.sessionOf(t, wi); sess.Fingerprint != "" {
		t.Fatalf("parked work item still names session %q", sess.Fingerprint)
	}
	refuseClaim(t, inst, wi, "NOT_CLAIMABLE")
}

func prepareSessionPlan(t *testing.T, inst *v1Install, wi string, steps ...string) {
	t.Helper()
	path := filepath.Join(inst.planDir, wi+".json")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var plan map[string]json.RawMessage
	if err := json.Unmarshal(raw, &plan); err != nil {
		t.Fatal(err)
	}
	if plan["by_step"] == nil {
		var actions []struct{ ID string }
		if err := json.Unmarshal(plan["actions"], &actions); err != nil {
			t.Fatal(err)
		}
		var bodies []json.RawMessage
		if err := json.Unmarshal(plan["actions"], &bodies); err != nil {
			t.Fatal(err)
		}
		byStep := map[string][]json.RawMessage{}
		infer := len(steps) == 0
		for i, a := range actions {
			if a.ID == "" {
				t.Fatal("session action needs a step id")
			}
			if infer && len(byStep[a.ID]) == 0 {
				steps = append(steps, a.ID)
			}
			byStep[a.ID] = append(byStep[a.ID], bodies[i])
		}
		plan["by_step"], err = json.Marshal(byStep)
		if err != nil {
			t.Fatal(err)
		}
	}
	if len(steps) > 0 {
		plan["project_steps"], err = json.Marshal(steps)
		if err != nil {
			t.Fatal(err)
		}
	}
	plan["session_turn"] = json.RawMessage(`true`)
	raw, err = json.Marshal(plan)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, raw, 0600); err != nil {
		t.Fatal(err)
	}
}

func submitSessionPlan(t *testing.T, d *v1Daemon, wi string) string {
	t.Helper()
	prepareSessionPlan(t, d.inst, wi)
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
			for _, e := range butlerJournal(t, d) {
				t.Logf("butler event=%v", e["type"])
			}
		}
	})
	return dir
}
