package test

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// The same claim must survive both a live resume and a flag clear while the holder is down.
func TestPauseResume(t *testing.T) {
	inst := newV1Install(t)
	// each dispatch of fix holds until released: the pause close interrupts
	// the first two, the third finishes
	first, second, third := t.TempDir(), t.TempDir(), t.TempDir()
	actions := []map[string]any{
		holdAction("fix", first),
		holdAction("fix", second),
		holdAction("fix", third),
		{"do": "envelope", "id": "review", "outcome": "completed"},
	}
	wi := inst.newWI(t, "s03: pause then resume (retained record)", actions, nil)
	// The resumed fix is held, so the owner's answer reaches it as a note.
	writePlanExtra(t, inst, wi, actions, nil, map[string]any{"project_notes": true})
	d := newSessionDaemon(t, inst)
	t.Cleanup(func() { killOrphans(wi) })
	dir := submitSessionPlan(t, d, wi)
	waitHeld(t, first, 30*time.Second)
	sessBefore := inst.sessionOf(t, wi)
	if sessBefore.Fingerprint == "" {
		t.Fatal("running work item carries no session")
	}

	d.pf(t, "pause", wi)
	inst.waitWIStatus(t, wi, "paused", 30*time.Second)

	// The pause is the operator shape: clean_pause rides the same
	// atomic fenced session-end, and the session row is KEPT (M3).
	sess := inst.sessionOf(t, wi)
	if sess.Fingerprint != sessBefore.Fingerprint {
		t.Fatalf("pause changed the session: %q -> %q", sessBefore.Fingerprint, sess.Fingerprint)
	}
	if !sess.CleanPause {
		t.Errorf("operator pause did not set clean_pause: %+v", sess)
	}

	// Paused is a retained claim, not an active agent or a released slot's lost job.
	st := d.status(t)
	if len(st.Jobs) != 1 || st.Jobs[0].WorkItemID != wi || st.Jobs[0].Status != "paused" {
		t.Errorf("the paused job must be retained in the paused state: %+v", st.Jobs)
	} else {
		if st.Jobs[0].SessionFingerprint != sessBefore.Fingerprint {
			t.Errorf("the retained record lost the session fingerprint: %+v", st.Jobs)
		}
		if pid := st.Jobs[0].AgentPID; pid != 0 {
			t.Errorf("the pause close must record no live agent, got pid %d", pid)
		}
	}
	if run := lifecycleState(t, dir); run.Status != "needs_owner" || run.Session != "" || run.Awaiting != "owner" {
		t.Fatalf("expected paused sessionless guard: %+v", run)
	}
	// The retained scene is NOT sealed read-only (no read-only seal on a
	// pause — the later attach must be able to keep working in it).
	cst, err := statPerm(filepath.Join(dir, "capsule.json"))
	if err != nil {
		t.Fatalf("retained capsule.json: %v", err)
	}
	if cst == 0o444 {
		t.Fatal("the paused scene must not be sealed read-only")
	}
	pausedCommits := inst.bareCommitCount(t, wi)
	if pausedCommits == 0 {
		t.Fatal("paused chain never reached the server")
	}

	// A plain claim of the paused work item is refused typed ALREADY_HELD
	// on the wire (the session still holds it — pause is not a release;
	// M1's joint CAS gate names the holder). The CLI submit only enqueues,
	// so the typed refusal is asserted at the claim endpoint itself.
	refuseClaim(t, inst, wi, "ALREADY_HELD")

	// The operator unpause — the LIVE-HOLDER continuation
	// (wi_seWTgHeKtaa8, v2-converge §7): the PATCH clears clean_pause
	// AND the CLI tells the holder daemon, which re-attaches the kept
	// session and continues in place.
	const answer = "continue, and keep the s03 margin"
	d.pf(t, "answer", wi, "--text", answer)
	sess = inst.sessionOf(t, wi)
	if sess.CleanPause {
		t.Fatalf("resume did not clear clean_pause: %+v", sess)
	}
	if sess.Fingerprint != sessBefore.Fingerprint {
		t.Fatalf("unpause changed the session: %+v", sess)
	}
	// The online holder picked the resume up: the work item is RUNNING
	// again under the SAME session — no daemon restart involved — and the
	// resumed driver dispatches fix again on this daemon.
	inst.waitWIStatus(t, wi, "running", 30*time.Second)
	if sess = inst.sessionOf(t, wi); sess.Fingerprint != sessBefore.Fingerprint {
		t.Fatalf("the in-place attach changed the session: %q, want %q", sess.Fingerprint, sessBefore.Fingerprint)
	}
	waitHeld(t, second, 30*time.Second)
	// The answer reaches the step in the resumed round's brief, or as a note when the butler had already resumed it.
	told := func() int {
		n := 0
		for _, row := range fakeJournal(t, dir) {
			switch row["type"] {
			case "prompt":
				brief, _ := os.ReadFile(filepath.Join(dir, "logs", fmt.Sprintf("fakepi-prompt-%v.txt", row["spawn_n"])))
				n += strings.Count(string(brief), answer)
			case "message_queued":
				n += strings.Count(fmt.Sprint(row["message"]), answer)
			}
		}
		return n
	}
	waitUntil(t, 30*time.Second, "the owner's answer to reach the running step", func() bool { return told() > 0 })
	if n := len(lifecycleSpawns(t, dir)); n != 2 {
		t.Fatalf("the in-place resume must dispatch fix once more; spawn journal = %d entries", n)
	}

	// The holder-DOWN fallback: a second operator pause re-parks the
	// work item, the holder daemon stops, and the flag clear lands at the
	// hub with no holder daemon reachable (the CLI's business goes through
	// a daemon, so the clear comes from another face — here the hub API).
	// The fresh daemon's restart reconciliation then attaches: the same
	// continuation, one daemon start later.
	d.pf(t, "pause", wi)
	inst.waitWIStatus(t, wi, "paused", 30*time.Second)
	d.stop()
	if _, err := inst.client.PatchWorkItem(wi, map[string]any{"clean_pause": false}); err != nil {
		t.Fatalf("holder-down flag clear at the hub: %v", err)
	}
	if sess = inst.sessionOf(t, wi); sess.CleanPause {
		t.Fatalf("holder-down resume did not clear clean_pause: %+v", sess)
	}
	d2 := restartSameDaemon(t, d, "daemon2.log")

	inst.waitWIStatus(t, wi, "running", 30*time.Second)
	// The attach kept the session: same public fingerprint as before the
	// whole pause/resume cycle (a force-end + re-claim would have swapped it).
	sess = inst.sessionOf(t, wi)
	if sess.Fingerprint != sessBefore.Fingerprint {
		t.Fatalf("the attach changed the session: %q, want %q", sess.Fingerprint, sessBefore.Fingerprint)
	}
	// The resumed driver dispatches fix a third time; once it finishes the
	// workflow runs to its terminal state and the terminal wiring wraps it.
	waitHeld(t, third, 30*time.Second)
	releaseHold(t, third)
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	sess = inst.sessionOf(t, wi)
	if sess.Fingerprint != "" {
		t.Fatalf("wrapped work item still names session %q", sess.Fingerprint)
	}

	// The chain continued ABOVE the paused tip (the hook admits only
	// fast-forward pushes to main).
	if n := inst.bareCommitCount(t, wi); n <= pausedCommits {
		t.Fatalf("chain did not grow past the pause (%d <= %d)", n, pausedCommits)
	}

	// The continuation's faces: the whole chain done, the spawn journal
	// carrying the two pause interruptions (fix's three dispatches, then
	// the fresh dispatch of review).
	lifecycleHandoffs(t, lifecycleDir(d2, wi))
	spawns := lifecycleSpawns(t, dir)
	// Pi resumes by opening the same session id, not by passing a resume flag.
	if len(spawns) != 4 {
		t.Fatalf("got %d dispatches, want 4", len(spawns))
	}
	fix, _ := spawns[0]["handle"].(string)
	review, _ := spawns[3]["handle"].(string)
	if fix == "" || spawns[1]["handle"] != fix || spawns[2]["handle"] != fix || review == "" || review == fix {
		t.Fatal("expected fix, two resumes of fix, then a fresh review")
	}

	if n := told(); n != 1 {
		t.Errorf("the step was told the owner's answer %d times, want once", n)
	}

	// And no orphan of the paused close survived the whole cycle.
	waitUntil(t, 10*time.Second, "orphan step processes survived the pause/resume cycle", func() bool {
		return len(orphanPIDs(wi)) == 0
	})
}

// statPerm is os.Stat returning just the permission bits (0 on error).
func statPerm(path string) (os.FileMode, error) {
	st, err := os.Stat(path)
	if err != nil {
		return 0, err
	}
	return st.Mode().Perm(), nil
}
