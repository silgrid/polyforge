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
	// Each dispatch of fix holds until released: the pauses interrupt the first two, the third finishes.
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

	// A pause keeps the session.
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
	// A pause does not seal the scene read-only: the resume goes on working in it.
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

	// The CLI submit only enqueues, so the typed refusal is asserted at the claim endpoint.
	refuseClaim(t, inst, wi, "ALREADY_HELD")

	// Resuming clears clean_pause and tells the holder, which goes on in place.
	const answer = "continue, and keep the s03 margin"
	d.pf(t, "answer", wi, "--text", answer)
	sess = inst.sessionOf(t, wi)
	if sess.CleanPause {
		t.Fatalf("resume did not clear clean_pause: %+v", sess)
	}
	if sess.Fingerprint != sessBefore.Fingerprint {
		t.Fatalf("unpause changed the session: %+v", sess)
	}
	// No daemon restart is involved: the holder runs fix again under the same session.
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

	// The holder is down when the flag is cleared, so the clear goes through the hub API: the CLI's business needs a daemon. The
	// restarted daemon then attaches the same way.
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
	sess = inst.sessionOf(t, wi)
	if sess.Fingerprint != sessBefore.Fingerprint {
		t.Fatalf("the attach changed the session: %q, want %q", sess.Fingerprint, sessBefore.Fingerprint)
	}
	waitHeld(t, third, 30*time.Second)
	releaseHold(t, third)
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	sess = inst.sessionOf(t, wi)
	if sess.Fingerprint != "" {
		t.Fatalf("wrapped work item still names session %q", sess.Fingerprint)
	}

	// The hook admits only fast-forward pushes to main.
	if n := inst.bareCommitCount(t, wi); n <= pausedCommits {
		t.Fatalf("chain did not grow past the pause (%d <= %d)", n, pausedCommits)
	}

	// fix's three dispatches, then review.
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

	waitUntil(t, 10*time.Second, "orphan step processes survived the pause/resume cycle", func() bool {
		return len(orphanPIDs(wi)) == 0
	})
}

func statPerm(path string) (os.FileMode, error) {
	st, err := os.Stat(path)
	if err != nil {
		return 0, err
	}
	return st.Mode().Perm(), nil
}
