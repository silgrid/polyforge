package test

import (
	"testing"
	"time"
)

// v1_s17: an aihub outage during a run, end to end with the REAL daemon
// riding PRODUCTION defaults, driver/envelope edition. The version stream
// is the DRIVER's own write face: a fix/review ladder (micro's review gate
// failing back to fix, a test-local rewind budget large enough) where each
// fix dispatch holds until the test releases it, so every released round
// writes new execution.json Versions — every new Version is pushed at
// once. The outage is a REAL stopped aihub process; the push path is the
// real git-over-HTTP lane. Every failed push writes push_failed while the
// driver keeps working — no recovery/respawn signal fires. After the aihub
// returns, the chain catches up (the versions written during the outage
// reach the server-side bare repo) and a fresh published event lands. (The
// backoff cap's degradation event is pinned in v1_s18 with a shrunk
// ladder.)
func TestV1S17PushOutageKeepsDriverAndCatchesUp(t *testing.T) {
	inst := newV1Install(t)
	// outageRounds: the outage needs >= 5 push_failed below; each released
	// round writes several Versions (fix's result, review's start and its
	// fail, fix's next start), so 9 rounds land well over the 5 needed.
	const outageRounds = 9
	// one hold per round: the first, the outage rounds and one spare
	// catch-up round released after the aihub is back
	holds := make([]string, outageRounds+2)
	for i := range holds {
		holds[i] = t.TempDir()
	}
	inst.microMaxRewinds = len(holds) + 1
	verdict := map[string]any{"fail_reason": "s17: the version-stream ladder goes round again", "verdict": "fail"}
	var actions []map[string]any
	for i, dir := range holds {
		fix := holdAction("fix", dir)
		if i >= 2 {
			// a rewind target reworked twice checks its premises before its done
			fix["run"] = append(premisesRun(), fix["run"].([]string)...)
		}
		actions = append(actions, fix, map[string]any{"do": "envelope", "id": "review", "outcome": "gate_failed", "output": verdict})
	}
	actions = append(actions,
		map[string]any{"do": "envelope", "id": "fix", "outcome": "completed", "run": premisesRun()},
		map[string]any{"do": "envelope", "id": "review", "outcome": "completed"},
	)
	wi := inst.newWI(t, "s17: push failures during an aihub outage", actions, nil)
	d := newV1Daemon(t, inst)
	d.start()
	t.Cleanup(func() { killOrphans(wi) })
	d.pf(t, "submit", wi)

	// round is the index of the CURRENTLY HELD fix dispatch of the ladder
	round := 0
	advance := func(bound time.Duration) {
		releaseHold(t, holds[round])
		round++
		if round < len(holds) {
			waitHeld(t, holds[round], bound)
		}
	}
	waitHeld(t, holds[0], 30*time.Second)

	// The push path is proven healthy before the outage: at least one
	// version reached the aihub's bare repo.
	waitForEvent(t, d, wi, "published", 30*time.Second)

	// The outage: stop the REAL aihub mid-run. Every boundary's push
	// fails (one push_failed per attempt).
	inst.stopAihub()
	// The outage's first boundary is the next released round (the held
	// version's wave already landed).
	advance(30 * time.Second)
	waitForEvent(t, d, wi, "push_failed", 60*time.Second)
	// Every outage round keeps the driver writing versions, each pushed
	// at once against the dead aihub.
	for round < outageRounds {
		advance(30 * time.Second)
	}
	waitUntil(t, 60*time.Second, "five push_failed events during the outage", func() bool {
		return countOf(d.eventKinds(t, wi), "push_failed") >= 5
	})

	// Push failures never kill the driver: no recovery/respawn signal, no
	// new attempt instance, and the work item is still running.
	kinds := d.eventKinds(t, wi)
	for _, bad := range []string{"wi_agent_rederived", "needs_recovery", "job_stopped"} {
		if n := countOf(kinds, bad); n != 0 {
			t.Fatalf("%s fired %d times during the outage: %v", bad, n, kinds)
		}
	}
	if n := countOf(kinds, "job_started"); n != 1 {
		t.Fatalf("job_started fired %d times, want 1 (no new attempt instance): %v", n, kinds)
	}
	if n := countOf(kinds, "push_failed"); n < 5 {
		t.Fatalf("push_failed fired %d times during the outage, want >= 5: %v", n, kinds)
	}

	// The catch-up baseline: what the driver wrote during the outage lives
	// as local commits in the capsule's chain. Bring the aihub back,
	// produce one more boundary, and demand the server-side bare repo
	// reach that history plus a fresh published event — the failed pushes
	// were never lost work.
	local := capsuleCommitCount(t, d.dataDir, wi)
	if local == 0 {
		t.Fatal("no local commits after the outage episode")
	}
	publishedBefore := countOf(kinds, "published")
	inst.restartAihub()
	advance(30 * time.Second) // the catch-up boundary
	inst.waitBareCommits(t, wi, local, 60*time.Second)
	waitUntil(t, 60*time.Second, "no published event after the recovery push", func() bool {
		return countOf(d.eventKinds(t, wi), "published") > publishedBefore
	})

	// The last release completes the workflow; the terminal wiring seals
	// it with the aihub back up.
	advance(30 * time.Second)
	waitWorkflowStatus(t, d, wi, "completed", 120*time.Second)
	inst.waitWIStatus(t, wi, "done", 60*time.Second)
	x := readExecution(t, d.capsuleDir(wi))
	for _, step := range []string{"fix", "review"} {
		if st := x.Steps[step]; st == nil || st.Status != "done" {
			t.Fatalf("step %s: %+v, want done", step, st)
		}
	}
	// Still exactly the one attempt instance across the whole episode (and
	// the completion records no needs_recovery).
	if n := countOf(d.eventKinds(t, wi), "needs_recovery"); n != 0 {
		t.Fatalf("needs_recovery fired %d times, want 0 (the completion is no death): %v", n, d.eventKinds(t, wi))
	}
}
