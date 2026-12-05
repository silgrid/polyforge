// carries: packages/pf-station/src/cells/heartbeat.ts, packages/pf-station/src/engine/live.ts, packages/pf-station/src/watch/watchsnap.ts, internal/aihub/server/fleet.go
package test

// pf286_fleet_live_e2e_test.go (polyforge#286 dev.31 FLEET; ARCH-TELEMETRY §6
// dev.31 acceptance 2): a job's start, its step change, its question, the
// owner's answer and its end each reach AIHub's live view (GET
// /api/v1/fleet/live) within 10 s of the REAL station showing them — the
// station's heartbeat carries the live summary once the real aihub's receipt
// negotiated telemetry_version, and a change sends the next beat early
// (debounced 5 s). The aihub is the real `aihub` process, the station the
// real TS pf daemon, the step agent fakepi.

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
)

// fleetLiveOf reads the live view with the install's admin key (nil on any
// hiccup: the caller polls).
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

// fleetMachineOf answers the view's row of machine (nil = not listed).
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

// fleetJobOf answers the view's job of wi on machine (nil = not listed).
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

// fleetFollows waits for the station to show a change (local), then requires
// the live view to show it (view) within 10 s of that moment.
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
	t.Fatalf("%s: not in the live view 10 s after the station showed it; last view: %s", what, b)
}

func TestPF286FleetLiveFollowsAJobWithinTenSeconds(t *testing.T) {
	inst := newV1Install(t)
	const question = "Which branch should the fix take?"
	plan := []map[string]any{
		{"do": "envelope", "id": "fix", "end_turn": true, "run": []string{"sleep 12", "pf step ask " + shellQuote(question)},
			"on_message": map[string]any{"do": "envelope", "id": "fix", "outcome": "completed"}},
		{"do": "envelope", "id": "review", "run": []string{"sleep 12"}, "outcome": "completed"},
	}
	wi := inst.newWI(t, "pf286 fleet live e2e", plan, nil)
	t.Cleanup(func() { killOrphans(wi) })
	d := newV1Daemon(t, inst, func(d *v1Daemon) {
		d.extraArgs = append(d.extraArgs, "--ask-warm-window", "2m")
	})
	d.start()
	// the first beat carries no summary; its receipt's telemetry_version brings
	// the next beat forward with one (an idle machine: no job)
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
	// 1 start: running at fix
	fleetFollows(t, inst, "the job running at fix", 60*time.Second,
		func() bool { return jobState() == "running" && currentStep() == "fix" },
		func(l *api.FleetLive) bool {
			j := fleetJobOf(l, d.machineID, wi)
			return j != nil && j.State == "running" && j.Step == "fix" && j.Harness == "pi" && j.StepStartedAt != ""
		})
	// 2 the question
	var qid string
	fleetFollows(t, inst, "the waiting question", 60*time.Second,
		func() bool { qid = questionIDOf(statusQuiet(d), wi); return qid != "" && jobState() == "needs_input" },
		func(l *api.FleetLive) bool {
			j := fleetJobOf(l, d.machineID, wi)
			return j != nil && j.State == "needs_input" && j.Question != nil && j.Question.ID == qid && j.Question.Summary == question
		})
	// 3 the owner's answer: the question leaves the view; the next step shows
	if out := d.pf(t, "answer", wi, "--text", "lean", "--by", "usr_root"); !strings.Contains(out, "delivered to the step's agent") {
		t.Fatalf("pf answer: %s", out)
	}
	fleetFollows(t, inst, "the answered question gone", 30*time.Second,
		func() bool { return questionIDOf(statusQuiet(d), wi) == "" },
		func(l *api.FleetLive) bool {
			j := fleetJobOf(l, d.machineID, wi)
			return j == nil || (j.State != "needs_input" && j.Question == nil)
		})
	fleetFollows(t, inst, "the job running at review", 60*time.Second,
		func() bool { return currentStep() == "review" && jobState() == "running" },
		func(l *api.FleetLive) bool {
			j := fleetJobOf(l, d.machineID, wi)
			return j != nil && j.Step == "review"
		})
	// 4 the end: the job leaves the view
	fleetFollows(t, inst, "the job ended", 120*time.Second,
		func() bool { return jobState() == "" },
		func(l *api.FleetLive) bool {
			m := fleetMachineOf(l, d.machineID)
			return m != nil && fleetJobOf(l, d.machineID, wi) == nil
		})
	inst.waitWIStatus(t, wi, "wrapped", 120*time.Second)
	// every dispatch end left one dispatch_ended event in the station's events log
	kinds := d.eventKinds(t, wi)
	if n, s := countOf(kinds, "dispatch_ended"), countOf(kinds, "step_started"); n != s || n == 0 {
		t.Fatalf("dispatch_ended %d for %d dispatches: %v", n, s, kinds)
	}
}
