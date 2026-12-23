// carries: apps/station/src/engine/watch.ts, apps/station/src/engine/connect.ts, packages/execution/src/guard/*, packages/session/index.ts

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

func TestConcurrentTwoWI(t *testing.T) {
	inst := newV1Install(t)
	wiA := inst.newWI(t, "concurrent member A", nil, nil)
	wiB := inst.newWI(t, "concurrent member B", nil, nil)
	d := newSessionDaemon(t, inst)

	// A serialized runner can never reach both markers before release.
	hold := t.TempDir()
	release := filepath.Join(hold, "release")
	t.Cleanup(func() { _ = os.WriteFile(release, nil, 0o644) })
	hostSessionPlan(t, inst, wiA, s14HeldMicro(hold, wiA))
	hostSessionPlan(t, inst, wiB, s14HeldMicro(hold, wiB))
	heldA, heldB := filepath.Join(hold, wiA+".held"), filepath.Join(hold, wiB+".held")
	exists := func(p string) bool { _, err := os.Stat(p); return err == nil }

	d.start()
	// The first submission flushes the startup wake, which starts the other ready ticket too: a second submit would race it.
	d.pf(t, "submit", wiA)

	jobState := func() string {
		var parts []string
		for _, j := range d.status(t).Jobs {
			parts = append(parts, j.WorkItemID+"="+j.Status)
		}
		return strings.Join(parts, " ")
	}
	waitDeadline(t, 30*time.Second, func() string {
		return fmt.Sprintf("the two steps never ran concurrently: A held=%v B held=%v (jobs: %s)",
			exists(heldA), exists(heldB), jobState())
	}, func() bool { return exists(heldA) && exists(heldB) })
	waitDeadline(t, 10*time.Second, func() string {
		return "both members are held mid-step, yet the status face does not show both jobs running (jobs: " + jobState() + ")"
	}, func() bool {
		var a, b bool
		for _, j := range d.status(t).Jobs {
			a = a || (j.WorkItemID == wiA && j.Status == "running")
			b = b || (j.WorkItemID == wiB && j.Status == "running")
		}
		return a && b
	})
	for _, wi := range []string{wiA, wiB} {
		waitUntil(t, 30*time.Second, wi+": missing first spawn", func() bool {
			for _, row := range fakeJournal(t, hostCapsule(d, wi)) {
				if row["type"] == "spawn" && row["wi"] == wi {
					return true
				}
			}
			return false
		})
	}

	// The public Hub audit block and the local step sessions are distinct identities.
	sessA := inst.sessionOf(t, wiA)
	sessB := inst.sessionOf(t, wiB)
	if sessA.Fingerprint == "" || sessB.Fingerprint == "" {
		t.Fatalf("a concurrent member carries no session: %+v %+v", sessA, sessB)
	}
	if sessA.Fingerprint == sessB.Fingerprint {
		t.Fatalf("the two concurrent work items share one session: %q", sessA.Fingerprint)
	}
	if err := os.WriteFile(release, nil, 0o644); err != nil {
		t.Fatal(err)
	}

	for _, wi := range []string{wiA, wiB} {
		waitUntil(t, 30*time.Second, wi+": steps never showed", func() bool {
			s := d.watch(t, wi)
			_, fix := s.Execution.Steps["fix"]
			_, review := s.Execution.Steps["review"]
			return s.WorkItem == wi && len(s.Execution.Steps) == 2 && fix && review
		})
	}
	inst.waitWIStatus(t, wiA, "done", 90*time.Second)
	inst.waitWIStatus(t, wiB, "done", 90*time.Second)

	owners := make(map[string]string)
	for wi, peer := range map[string]string{wiA: wiB, wiB: wiA} {
		sessions := checkSessionRun(t, d, wi)
		spawns := 0
		for _, row := range fakeJournal(t, hostCapsule(d, wi)) {
			if row["type"] != "spawn" {
				continue
			}
			spawns++
			handle, _ := row["handle"].(string)
			if row["wi"] != wi || handle == "" || sessions[handle] == "" || owners[handle] != "" {
				t.Fatalf("%s: crossed or missing session handle %q, previous owner %s", wi, handle, owners[handle])
			}
			if _, exists := row["session_id"]; exists {
				t.Fatal("the capsule must not carry a session_id in the spawn journal")
			}
			// The session in the hand-off must have received this ticket's step brief.
			prompt, err := os.ReadFile(filepath.Join(hostCapsule(d, wi), "logs", fmt.Sprintf("fakepi-prompt-%.0f.txt", row["spawn_n"])))
			prefix := fmt.Sprintf("Language: English.\n\n%s · %s@%.0f\n\n", wi, sessions[handle], row["spawn_n"])
			if err != nil || !strings.HasPrefix(string(prompt), prefix) || strings.Contains(string(prompt), peer) {
				t.Fatalf("%s: wrong brief for %s session %s (%v)", wi, sessions[handle], handle, err)
			}
			owners[handle] = wi
		}
		if spawns != 2 {
			t.Fatalf("%s: got %d spawns, want fix and review", wi, spawns)
		}
		if inst.bareCommitCount(t, wi) == 0 {
			t.Errorf("%s sealed an empty chain", wi)
			continue
		}
		chain := inst.bareFileAtMain(t, wi, "run.json")
		var run struct{ WI, Status string }
		if json.Unmarshal([]byte(chain), &run) != nil || run.WI != wi || run.Status != "done" || strings.Contains(chain, peer) {
			t.Errorf("chain of %s carries foreign or unfinished state", wi)
		}
	}
}

// The bounded wait frees even a waiter whose test process died.
func s14HeldMicro(hold, wi string) []map[string]any {
	held := shellQuote(filepath.Join(hold, wi+".held"))
	release := shellQuote(filepath.Join(hold, "release"))
	plan := envelopeVehicle()
	plan[0]["run"] = []string{"touch " + held + "; i=0; while [ ! -e " + release + " ] && [ $i -lt 1200 ]; do sleep 0.05; i=$((i+1)); done"}
	return plan
}
