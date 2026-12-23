// carries: packages/execution/src/butler/*, apps/station/src/engine/projects.ts, apps/station/src/engine/routes.ts

package test

import (
	"slices"
	"strings"
	"testing"
	"time"
)

func TestAutoPull(t *testing.T) {
	inst := newV1Install(t)
	d := newSessionDaemon(t, inst)
	d.start()
	members := []string{
		hostSessionWI(t, inst, "pulled member A", envelopeVehicle()),
		hostSessionWI(t, inst, "pulled member B", envelopeVehicle()),
		hostSessionWI(t, inst, "pulled member C", envelopeVehicle()),
	}

	// Auto-run is off and nobody submitted them: discovery finds the three and starts none.
	d.stop()
	d.start()
	waitUntil(t, 60*time.Second, "the station to see the three ready", func() bool {
		seen := readyWakes(t, d)
		return !slices.ContainsFunc(members, func(wi string) bool { return seen[wi] == 0 })
	})
	time.Sleep(2 * time.Second)
	if st := d.status(t); st.Auto || len(st.Jobs) != 0 || st.Queue.Pending != 0 {
		t.Fatalf("the station claimed or says auto without a pull: %+v", st)
	}
	for _, wi := range members {
		inst.waitWIStatus(t, wi, "ready", 5*time.Second)
	}

	// With the setting on, the same discovery starts them with no submit.
	setFixtureProject(t, d, map[string]any{"butler": map[string]any{"auto_run": true}})
	d.stop()
	d.start()
	if !d.status(t).Auto {
		t.Fatal("the station does not say auto with auto-run on")
	}
	waitUntil(t, 60*time.Second, "project discovery never started all three members", func() bool {
		started := make(map[string]bool)
		for _, j := range d.status(t).Jobs {
			started[j.WorkItemID] = j.Status == "running"
		}
		for _, wi := range members {
			if !started[wi] {
				return false
			}
		}
		return true
	})
	checkReadyWake(t, d, members)
	for _, wi := range members {
		if claim := inst.sessionOf(t, wi); claim.Machine != d.machineID || claim.Fingerprint == "" {
			t.Fatalf("%s: missing automatic claim on %s: %+v", wi, d.machineID, claim)
		}
	}
	for _, wi := range members {
		inst.waitWIStatus(t, wi, "done", 120*time.Second)
	}
	onlyTicketButlers(t, d, members...)
	for _, wi := range members {
		checkSessionRun(t, d, wi)
		if inst.bareCommitCount(t, wi) == 0 {
			t.Errorf("%s never pushed its chain", wi)
		}
	}

	wiD := hostSessionWI(t, inst, "manual submit", envelopeVehicle())
	if out := d.pf(t, "submit", wiD); strings.Contains(out, "DAEMON-409") {
		t.Fatalf("manual submit refused: %q", out)
	}
	inst.waitWIStatus(t, wiD, "done", 120*time.Second)
	st := d.status(t)
	if st.Queue.Pending != 0 || len(st.Jobs) != 0 {
		t.Fatalf("queue not drained: %+v", st)
	}
	inst.pfExit(t, 1, d.sock, "ops", "auto", "off")
}

// readyWakes counts how often this station found each ticket ready; nobody may have submitted one.
func readyWakes(t *testing.T, d *v1Daemon) map[string]int {
	t.Helper()
	ready := make(map[string]int)
	for _, event := range recoveryEvents(t, d, "wi/default/"+v1Project) {
		switch event.Kind {
		case "wi.ready":
			ready[event.Data.WI]++
		case "wi.submitted":
			t.Fatalf("unexpected submit during automatic discovery: %s", event.Data.WI)
		}
	}
	return ready
}

// An automatic claim starts from one discovery, never an explicit submission.
func checkReadyWake(t *testing.T, d *v1Daemon, members []string) {
	t.Helper()
	ready := readyWakes(t, d)
	for _, wi := range members {
		if ready[wi] != 1 {
			t.Errorf("%s: expected one automatic discovery, got %v", wi, ready)
		}
	}
}
