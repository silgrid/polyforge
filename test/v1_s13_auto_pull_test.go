package test

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

// v1_s13_auto_pull_test.go: the pull, driver/envelope edition. The station
// pulls nothing by itself: ready tickets wait until someone asks
// (`pf ops pull`, which the butler runs every few seconds); each pull
// enqueues what is claimable, and every ticket runs to completion — each
// member a driver-pinned vehicle-lane (micro) workflow, completed and
// sealed by the terminal wiring. An explicit `pf submit` stays legal, the
// status says auto while pulls keep arriving, and `pf ops auto` is gone.
func TestV1S13AutoPull(t *testing.T) {
	inst := newV1Install(t)
	wiA := inst.newWI(t, "s13: pulled member A", envelopeMicro(), nil)
	wiB := inst.newWI(t, "s13: pulled member B", envelopeMicro(), nil)
	wiC := inst.newWI(t, "s13: pulled member C", envelopeMicro(), nil)

	d := newV1Daemon(t, inst)
	d.start()

	// no pull, no claim: the station keeps no timer of its own
	time.Sleep(8 * time.Second)
	if st := d.status(t); st.Auto || len(st.Jobs) != 0 || st.Queue.Pending != 0 {
		t.Fatalf("the station claimed or says auto without a pull: %+v", st)
	}
	for _, wi := range []string{wiA, wiB, wiC} {
		inst.waitWIStatus(t, wi, "ready", 5*time.Second)
	}

	// pulls claim the ready queue and run every member to done
	var enqueued []string
	waitUntil(t, 60*time.Second, "the pulls never enqueued all three members", func() bool {
		var a struct {
			Enqueued []string `json:"enqueued"`
		}
		if err := json.Unmarshal([]byte(d.pf(t, "--json", "ops", "pull")), &a); err != nil {
			t.Fatalf("ops pull answer: %v", err)
		}
		enqueued = append(enqueued, a.Enqueued...)
		return len(enqueued) >= 3
	})
	if st := d.status(t); !st.Auto {
		t.Fatalf("the status does not say auto right after a pull: %+v", st)
	}
	inst.waitWIStatus(t, wiA, "done", 120*time.Second)
	inst.waitWIStatus(t, wiB, "done", 120*time.Second)
	inst.waitWIStatus(t, wiC, "done", 120*time.Second)

	// Each member ran on this daemon as a driver workflow: the
	// execution.json face shows the completed chain, and the
	// auto-seal pushed the chain server-side.
	for _, wi := range []string{wiA, wiB, wiC} {
		waitWorkflowStatus(t, d, wi, "completed", 30*time.Second)
		x := readExecution(t, d.capsuleDir(wi))
		for _, step := range []string{"fix", "review"} {
			if st := x.Steps[step]; st == nil || st.Status != "done" {
				t.Fatalf("%s: step %s not done: %+v", wi, step, st)
			}
		}
		if inst.bareCommitCount(t, wi) == 0 {
			t.Fatalf("%s never pushed its chain", wi)
		}
	}

	// A manual submit is legal as ever (no DAEMON-409).
	wiD := inst.newWIContent(t, "s13: manual submit",
		"## Acceptance\n\n- AC1 the manual submit runs it — carried by build\n", envelopeMicro(), nil)
	if out := d.pf(t, "submit", wiD); strings.Contains(out, "DAEMON-409") {
		t.Fatalf("manual submit refused: %q", out)
	}
	inst.waitWIStatus(t, wiD, "done", 120*time.Second)

	st := d.status(t)
	if st.Queue.Pending != 0 || len(st.Jobs) != 0 {
		t.Fatalf("queue not drained: %+v", st)
	}
	// the switch is gone: the verb is refused
	inst.pfExit(t, 1, d.sock, "ops", "auto", "off")
}
