// carries: packages/hub/src/cells/heartbeat.ts, packages/execution/src/station/connect.ts, packages/execution/src/station/watch.ts, internal/aihub/server/fleet.go
package test

// Measure from the local change, not from the submission or the claim: each change must reach the Hub in a debounced heartbeat.

import (
	"encoding/json"
	"io"
	"net/http"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
)

// fleetLiveOf answers nil on any hiccup: the caller polls.
func fleetLiveOf(inst *v1Install) *api.FleetLive {
	req, err := http.NewRequest("GET", inst.url+"/api/v1/fleet/live", nil)
	if err != nil {
		return nil
	}
	req.Header.Set("Authorization", "Bearer "+inst.adminKey)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(res.Body)
	if res.StatusCode != http.StatusOK {
		return nil
	}
	var l api.FleetLive
	if json.Unmarshal(body, &l) != nil {
		return nil
	}
	return &l
}

func fleetMachineOf(l *api.FleetLive, machine string) *api.FleetLiveMachine {
	if l == nil {
		return nil
	}
	for i := range l.Machines {
		if l.Machines[i].MachineID == machine {
			return &l.Machines[i]
		}
	}
	return nil
}

func fleetJobOf(l *api.FleetLive, machine, wi string) *api.FleetLiveJob {
	m := fleetMachineOf(l, machine)
	if m == nil {
		return nil
	}
	for i := range m.Jobs {
		if m.Jobs[i].WI == wi {
			return &m.Jobs[i]
		}
	}
	return nil
}

// fleetFollows wants the live view to show a change within 10 s of the station showing it.
func fleetFollows(t *testing.T, inst *v1Install, what string, localBound time.Duration, local func() bool, view func(*api.FleetLive) bool) {
	t.Helper()
	waitUntil(t, localBound, "the station shows "+what, local)
	seen := time.Now()
	var last *api.FleetLive
	for time.Since(seen) < 10*time.Second {
		last = fleetLiveOf(inst)
		if view(last) {
			t.Logf("%s: in the live view %.1f s after the station showed it", what, time.Since(seen).Seconds())
			return
		}
		time.Sleep(200 * time.Millisecond)
	}
	b, _ := json.Marshal(last)
	t.Errorf("%s: not in the live view 10 s after the station showed it; last view: %s", what, b)
}

func TestFleetLiveFollowsAJobWithinTenSeconds(t *testing.T) {
	inst := newV1Install(t)
	hold := t.TempDir()
	plan := []map[string]any{
		holdAction("fix", hold),
		{"do": "envelope", "id": "review", "run": []string{"sleep 12"}, "outcome": "completed"},
	}
	wi := hostSessionWI(t, inst, "fleet live e2e", plan)
	t.Cleanup(func() { killOrphans(wi) })
	d := newSessionDaemon(t, inst)
	t.Cleanup(func() { releaseHold(t, hold) })
	d.start()
	// The first beat carries no summary; its receipt's telemetry_version brings the next one forward with it.
	waitUntil(t, 30*time.Second, "the machine's first live summary", func() bool {
		m := fleetMachineOf(fleetLiveOf(inst), d.machineID)
		return m != nil && m.Slots != nil && len(m.Jobs) == 0
	})

	d.pf(t, "submit", wi)
	jobState := func() string {
		st := statusQuiet(d)
		if st == nil {
			return "?"
		}
		for _, j := range st.Jobs {
			if j.WorkItemID == wi {
				return j.Status
			}
		}
		return ""
	}
	currentStep := func() string {
		snap, err := d.watchOf(wi)
		if err != nil || snap == nil || snap.Execution == nil {
			return ""
		}
		return snap.Execution.CurrentStep
	}
	fleetFollows(t, inst, "the job running at fix", 60*time.Second,
		func() bool { return jobState() == "running" && currentStep() == "fix" },
		func(l *api.FleetLive) bool {
			j := fleetJobOf(l, d.machineID, wi)
			return j != nil && j.State == "running" && j.Step == "fix" && j.Harness == "pi" && j.StepStartedAt != ""
		})
	waitHeld(t, hold, 60*time.Second)
	releaseHold(t, hold)
	fleetFollows(t, inst, "the job running at review", 60*time.Second,
		func() bool { return currentStep() == "review" && jobState() == "running" },
		func(l *api.FleetLive) bool {
			j := fleetJobOf(l, d.machineID, wi)
			return j != nil && j.Step == "review"
		})
	fleetFollows(t, inst, "the job ended", 120*time.Second,
		func() bool { return jobState() == "" },
		func(l *api.FleetLive) bool {
			m := fleetMachineOf(l, d.machineID)
			return m != nil && fleetJobOf(l, d.machineID, wi) == nil
		})
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	checkSessionRun(t, d, wi)
}
