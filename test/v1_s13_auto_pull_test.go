// carries: packages/execution/src/butler/*, apps/station/src/engine/projects.ts, apps/station/src/engine/routes.ts

package test

import (
	"encoding/json"
	"os"
	"path/filepath"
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

	// No claim between the empty startup scan and the next discovery.
	time.Sleep(8 * time.Second)
	if st := d.status(t); st.Auto || len(st.Jobs) != 0 || st.Queue.Pending != 0 {
		t.Fatalf("the station claimed or says auto without a pull: %+v", st)
	}
	for _, wi := range members {
		inst.waitWIStatus(t, wi, "ready", 5*time.Second)
	}

	// Restart forces discovery with no submit, independently of the periodic scan.
	d.stop()
	d.start()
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

// An automatic claim must originate in wi.ready, never an explicit submission.
func checkReadyWake(t *testing.T, d *v1Daemon, members []string) {
	t.Helper()
	paths, err := filepath.Glob(filepath.Join(d.dataDir, "station", "sessions", "*", "history.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	ready := make(map[string]int)
	for _, path := range paths {
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		for _, row := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
			var entry struct {
				Message struct {
					Role    string
					Content []struct{ Text string }
				}
			}
			if json.Unmarshal([]byte(row), &entry) != nil || entry.Message.Role != "user" {
				continue
			}
			for _, block := range entry.Message.Content {
				countReadyEvents(t, block.Text, ready)
			}
		}
	}
	for _, wi := range members {
		if ready[wi] != 1 {
			t.Errorf("%s: expected one automatic discovery, got %v", wi, ready)
		}
	}
}

func countReadyEvents(t *testing.T, prompt string, ready map[string]int) {
	t.Helper()
	for _, line := range strings.Split(prompt, "\n") {
		var batch struct {
			Hub, Project string
			Events       []struct{ Kind, WI string }
		}
		if json.Unmarshal([]byte(line), &batch) != nil || batch.Project != v1Project || batch.Hub != "default" {
			continue
		}
		for _, event := range batch.Events {
			switch event.Kind {
			case "wi.ready":
				ready[event.WI]++
			case "wi.submitted":
				t.Fatalf("unexpected submit during automatic discovery: %s", event.WI)
			}
		}
	}
}
