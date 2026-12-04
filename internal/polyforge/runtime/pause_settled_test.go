package runtime

// pause_settled_test.go (polyforge#286): JobInfo.PauseSettled — the
// upgrade drain's "settled operator pause". A PAUSED record reads settled
// only once its pause close finished: SessionEnd(paused) landed in this
// process, or the hub's verify confirmed the pause (paused, clean_pause)
// after a restart — and no close of the record is pending or parked, and
// the operator's resume has not begun its attach. Every other paused shape
// reads unsettled: the persisted PAUSED record comes FIRST in pauseOp, so
// the state alone cannot tell a finished pause from one still pushing.

import (
	"context"
	"fmt"
	"os"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/protocol"
)

// pauseFace answers wi's state and PauseSettled as List reports them.
func pauseFace(t *testing.T, r *Runtime, wi string) (JobState, bool) {
	t.Helper()
	for _, ji := range r.List() {
		if ji.WorkItem == wi {
			return ji.State, ji.PauseSettled
		}
	}
	t.Fatalf("no job %s in List", wi)
	return "", false
}

func wantPauseFace(t *testing.T, r *Runtime, wi string, settled bool, what string) {
	t.Helper()
	if st, ok := pauseFace(t, r, wi); st != StatePaused || ok != settled {
		t.Fatalf("%s: state %s settled %v, want paused settled %v", what, st, ok, settled)
	}
}

// livePause pauses a live job through the real close path.
func livePause(t *testing.T, wi string) (*Runtime, *fakeHub) {
	t.Helper()
	setGitIdentity(t)
	hub := newFakeHub()
	r, _, _ := newTestRuntime(t, hub, &scriptedSpawner{})
	j := seedJob(r, wi)
	initGitCapsule(t, j)
	hub.hold(wi, j.sessionID, api.StatusRunning)
	return r, hub
}

// TestPauseSettledOnlyOnceSessionEndLanded: while the pause's
// SessionEnd(paused) is on the wire the record is PAUSED but unsettled;
// once it landed the record reads settled.
func TestPauseSettledOnlyOnceSessionEndLanded(t *testing.T) {
	const wi = "wi_settle_live"
	r, hub := livePause(t, wi)
	gate := hub.hangCall(t, "end", wi)
	done := goErr(func() error { return r.Stop(context.Background(), wi, protocol.FinishPaused) })
	gate.waitEntered(t, "the pause's SessionEnd")
	wantPauseFace(t, r, wi, false, "the pause close in flight")
	gate.open()
	if err := <-done; err != nil {
		t.Fatalf("pause: %v", err)
	}
	wantPauseFace(t, r, wi, true, "the landed pause")
}

// TestPauseSettledNotWhenSessionEndFailed: a pause whose SessionEnd never
// reached the hub stays a pending pause (the next start replays it).
func TestPauseSettledNotWhenSessionEndFailed(t *testing.T) {
	const wi = "wi_settle_endfail"
	r, hub := livePause(t, wi)
	hub.mu.Lock()
	hub.end[wi] = fmt.Errorf("connection refused (scripted)")
	hub.mu.Unlock()
	if err := r.Stop(context.Background(), wi, protocol.FinishPaused); err == nil {
		t.Fatal("the pause must surface the scripted SessionEnd failure")
	}
	wantPauseFace(t, r, wi, false, "a pending pause")
}

// TestPauseSettledLostToAPendingClose: a wrap of the settled pause whose
// SessionEnd fails leaves the retained record with its terminal close
// pending — unsettled.
func TestPauseSettledLostToAPendingClose(t *testing.T) {
	const wi = "wi_settle_wrap"
	r, hub := livePause(t, wi)
	if err := r.Stop(context.Background(), wi, protocol.FinishPaused); err != nil {
		t.Fatalf("pause: %v", err)
	}
	wantPauseFace(t, r, wi, true, "the landed pause")
	hub.mu.Lock()
	hub.end[wi] = fmt.Errorf("connection refused (scripted)")
	hub.mu.Unlock()
	if err := r.Stop(context.Background(), wi, protocol.FinishWrapped); err == nil {
		t.Fatal("the wrap must surface the scripted SessionEnd failure")
	}
	wantPauseFace(t, r, wi, false, "a pending terminal close of the paused record")
}

// TestPauseSettledNotWhileParked: a pause parked on a driver Run that
// outlived its teardown is unsettled until the Run exits and the pause
// finishes.
func TestPauseSettledNotWhileParked(t *testing.T) {
	k := newCloseParkRig(t, "wi_settle_park")
	assertParked409(t, k.r.Stop(context.Background(), k.j.wi, protocol.FinishPaused), "the pause of a live Run")
	wantPauseFace(t, k.r, k.j.wi, false, "the parked pause")
	k.old.release()
	waitRT(t, k.toOB, protocol.FinishPaused)
	wantPauseFace(t, k.r, k.j.wi, true, "the pause finished after the Run exited")
}

// TestPauseSettledNotDuringAResume: the operator's resume clears the local
// clean_pause before its attach reaches the hub — from then on the record
// is no longer a settled pause.
func TestPauseSettledNotDuringAResume(t *testing.T) {
	const wi = "wi_settle_resume"
	r, hub := livePause(t, wi)
	if err := r.Stop(context.Background(), wi, protocol.FinishPaused); err != nil {
		t.Fatalf("pause: %v", err)
	}
	wantPauseFace(t, r, wi, true, "the landed pause")
	// the fake hub answers clean_pause=false: the operator's resume PATCH
	gate := hub.hangCall(t, "attach", wi)
	done := goErr(func() error { _, err := r.ResumePaused(context.Background(), wi); return err })
	gate.waitEntered(t, "the resume's attach")
	wantPauseFace(t, r, wi, false, "the attach in flight")
	gate.open()
	if err := <-done; err != nil {
		t.Fatalf("resume: %v", err)
	}
	terminateJobAgent(r, wi)
}

// pausedRecordOnDisk writes a retained operator-pause record for a restart.
func pausedRecordOnDisk(t *testing.T, r *Runtime, hub *fakeHub, wi, hubStatus string) {
	t.Helper()
	rec := matrixRecord(r, wi, 0, "")
	rec.State = string(StatePaused)
	rec.StopReason = protocol.FinishPaused
	rec.CleanPause = true
	hub.hold(wi, rec.SessionID, hubStatus)
	if err := os.MkdirAll(rec.CapsuleDir, 0o755); err != nil {
		t.Fatal(err)
	}
	writeStateFile(t, r, []*jobRecord{rec})
}

// TestPauseSettledAfterRestartOnlyOnceTheHubConfirms: a restored paused
// record is unsettled until the reconcile's verify finds the hub paused
// with clean_pause set; then it is settled.
func TestPauseSettledAfterRestartOnlyOnceTheHubConfirms(t *testing.T) {
	const wi = "wi_settle_restart"
	hub := newFakeHub()
	r, _, _ := newTestRuntime(t, hub, &scriptedSpawner{})
	pausedRecordOnDisk(t, r, hub, wi, api.StatusPaused)
	hub.mu.Lock()
	hub.cleanPause[wi] = true
	hub.mu.Unlock()
	gate := hub.hangCall(t, "verify", wi)
	t.Cleanup(r.Close)
	if err := r.Restart(context.Background()); err != nil {
		t.Fatalf("Restart: %v", err)
	}
	gate.waitEntered(t, "the reconcile's verify")
	wantPauseFace(t, r, wi, false, "a restored record before its verify")
	gate.open()
	settleOps(t, r, 20*time.Second)
	wantPauseFace(t, r, wi, true, "the hub-confirmed pause")
}

// TestPauseSettledAfterRestartReplaysThePendingPause: a pending pause
// (the hub still says running) settles once the restart's replay of its
// SessionEnd(paused) landed.
func TestPauseSettledAfterRestartReplaysThePendingPause(t *testing.T) {
	const wi = "wi_settle_replay"
	hub := newFakeHub()
	r, _, _ := newTestRuntime(t, hub, &scriptedSpawner{})
	pausedRecordOnDisk(t, r, hub, wi, api.StatusRunning)
	if err := restartSettled(t, r); err != nil {
		t.Fatalf("Restart: %v", err)
	}
	if hub.endCount() != 1 || hub.lastEnd().Status != api.StatusPaused {
		t.Fatalf("premise: the pending pause must be replayed: %d ends, last %+v", hub.endCount(), hub.lastEnd())
	}
	wantPauseFace(t, r, wi, true, "the replayed pause")
}
