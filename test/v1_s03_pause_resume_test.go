package test

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

// v1_s03: operator pause → unpause under the v1.5 session model,
// driver/envelope edition — a step holding its dispatch open (one long
// tool call) is the live proof, and the pause/resume machinery around it
// is the thing under test.
//
//   - pf pause = the daemon close path carrying session-end(paused,
//     clean_pause=true): the hub keeps the session row (M3 — paused is
//     not terminal) and marks the operator-pause flag. Locally the close
//     terminates the driver (and its live step process with it), commits
//     and pushes the dirty capsule state, then RETAINS the job record in
//     the runtime's paused state. There is NO read-only seal and NO fresh
//     claim: the SAME session keeps owning the paused work item.
//   - pf resume = the whitelisted WI PATCH clean_pause=false, then the
//     CLI tells the holder daemon (the resume-paused route,
//     wi_seWTgHeKtaa8 / v2-converge §7): a LIVE holder re-attaches the
//     kept session and continues IN PLACE (the scenario asserts exactly
//     that below); a holder that was down attaches on its next start.
//   - the scenario drives both faces: after the resume flag lands on a
//     live holder, the work item continues in place (no restart needed);
//     then a second pause + holder-down resume exercises the restart
//     reconciliation fallback — the holder daemon restarts (graceful
//     stop + fresh start on the same data dir/workspace), the attach
//     fires, the resumed driver dispatches the step again (a resume of the
//     same session), and once it finishes the workflow completes — the
//     terminal wiring wraps it.
func TestV1S03PauseResume(t *testing.T) {
	inst := newV1Install(t)
	// each dispatch of fix holds until released: the pause close interrupts
	// the first two, the third finishes
	first, second, third := t.TempDir(), t.TempDir(), t.TempDir()
	wi := inst.newWI(t, "s03: pause then resume (retained record)",
		[]map[string]any{
			holdAction("fix", first),
			holdAction("fix", second),
			holdAction("fix", third),
			{"do": "envelope", "id": "review", "outcome": "completed"},
		}, nil)
	d := newV1Daemon(t, inst)
	d.start()
	d.pf(t, "submit", wi)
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
		t.Fatalf("operator pause did not set clean_pause: %+v", sess)
	}

	// Finding 2: the record is RETAINED locally. The daemon's status
	// face shows the paused job, still carrying the SAME public
	// session fingerprint (the secret never left state.json). A driver
	// job carries no live agent pid by construction (the handle is the
	// daemon-side driver goroutine) — the retained record is agentless.
	st := d.status(t)
	if len(st.Jobs) != 1 || st.Jobs[0].WorkItemID != wi || st.Jobs[0].Status != "paused" {
		t.Fatalf("the paused job must be retained in the paused state: %+v", st.Jobs)
	}
	if st.Jobs[0].SessionFingerprint != sessBefore.Fingerprint {
		t.Fatalf("the retained record lost the session fingerprint: %+v", st.Jobs)
	}
	if pid := st.Jobs[0].AgentPID; pid != 0 {
		t.Fatalf("the pause close must record no live agent, got pid %d", pid)
	}
	// The retained scene is NOT sealed read-only (no read-only seal on a
	// pause — the later attach must be able to keep working in it).
	cst, err := statPerm(filepath.Join(d.capsuleDir(wi), "capsule.json"))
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
	d.pf(t, "answer", wi, "--text", "continue")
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
	if n := len(spawnJournal(t, d.capsuleDir(wi))); n != 2 {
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
	d2 := &v1Daemon{
		t: t, inst: inst, sock: d.sock, dataDir: d.dataDir, workspace: d.workspace,
		machineID: d.machineID, extraArgs: d.extraArgs,
		logPath: filepath.Join(t.TempDir(), "daemon2.log"),
	}
	t.Cleanup(func() { d2.stop() })
	d2.start()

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
	x := readExecution(t, d2.capsuleDir(wi))
	for _, step := range []string{"fix", "review"} {
		if st := x.Steps[step]; st == nil || st.Status != "done" {
			t.Fatalf("step %s: %+v, want done", step, st)
		}
	}
	spawns := spawnJournal(t, d2.capsuleDir(wi))
	// The whole post-resume workflow rode the SAME session: fix's two
	// resumed dispatches, then the fresh dispatch of review.
	if len(spawns) != 4 || spawns[1]["resume"] != true || spawns[2]["resume"] != true || spawns[3]["resume"] != false {
		t.Fatalf("spawn journal after the cycle: %d entries (want 4: fix, two resumes of fix, then a fresh review): %v", len(spawns), spawns)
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
