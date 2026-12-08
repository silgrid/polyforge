package test

import (
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/stepcall"
)

// v1_s10_spawn_fence_test.go: the spawn fence, step-call ledger edition.
//
// RETIRED SUB-ASSERTIONS (Phase-4 ticket polyforge#106): the legacy
// scenario's core was the agent→daemon flush(wrap) STALE_SPAWN fence — a
// zombie survivor (or a stale flush body) carrying an old/absent
// derivation counter answered DAEMON-409 STALE_SPAWN and never reached
// the monitor. That fence lives on the WI-Agent RPC flush proxy, a
// legacy-only face with no driver counterpart, and both the route and
// protocol.FlushRequest are deleted; its sub-assertions are retired with
// this comment, not silently dropped.
//
// LIVE REMAINDER, re-expressed on the driver's step-call ledger
// contract: a dispatch settles only its OWN hand-off. HandoffOf keys an
// accepted hand-off by its dispatch — the step AND the ordinal — so a
// hand-off recorded under another ordinal never settles the live one
// (pinned at the unit layer beside this by
// TestStepRunWaitIgnoresAnotherDispatchsHandoff and
// TestLedgerAppendReadSkipsATornLine; this scenario is the one layer
// that goes through the real daemon and driver). The scenario forges an
// accepted `done` hand-off of the SAME step under ANOTHER ordinal
// (spawn 999 — no dispatch of this work item ever holds it) directly
// into the call ledger while the step holds its dispatch open (one long
// tool call), and pins: the forged hand-off is fenced out (the durable
// state is undisturbed while the live dispatch keeps working toward its
// own), and the hand-off finally accepted for fix's dispatch 1 is the
// dispatch's own — never the forged line.
func TestV1S10LedgerSpawnFence(t *testing.T) {
	inst := newV1Install(t)
	hold := t.TempDir()
	wi := inst.newWI(t, "s10: the ledger spawn fence",
		[]map[string]any{holdAction("fix", hold), {"do": "envelope", "id": "review", "outcome": "completed"}}, nil)
	d := newV1Daemon(t, inst)
	d.start()
	d.pf(t, "submit", wi)
	// While the step holds, it makes no step call: the ledger is quiet, so
	// the forged lines below (appended from THIS test process, which holds
	// no step-call lock) and the daemon's next append cannot pick the same
	// seq.
	waitHeld(t, hold, 30*time.Second)
	capDir := d.capsuleDir(wi)

	// The fence target: an accepted hand-off of the SAME step under
	// ANOTHER ordinal, staged the way the daemon records one — a call
	// line, then its ok result line (corpus_test.go). forgedSeq is the
	// forged call line's seq, the one its result line names.
	forgedSeq := appendCorpusLedger(t, capDir, "fix-handoff-done-spawn999")

	// The forged hand-off is fenced out: HandoffOf keys by (step, spawn),
	// so the line under spawn 999 never settles fix's live dispatch, and
	// the driver keeps waiting for the dispatch's own hand-off — the
	// durable state is undisturbed (the window below is the driver's own
	// poll interval plus margin: a driver that DID settle the forged line
	// would have disturbed it long before the check).
	time.Sleep(1500 * time.Millisecond)
	x := readExecution(t, capDir)
	if x.WorkflowStatus != "running" || x.Steps["fix"].Status != "in_progress" {
		t.Fatalf("the forged ledger hand-off disturbed the durable state: %+v", x)
	}

	// The fence held while the live dispatch answered for itself: once
	// released, its own hand-off is the one the dispatch settles on.
	releaseHold(t, hold)
	waitWorkflowStatus(t, d, wi, "completed", 120*time.Second)
	inst.waitWIStatus(t, wi, "done", 60*time.Second)

	// The accepted hand-off is the real one, exactly once: fix's dispatch
	// 1 settled on its OWN call — never the forged line — and the
	// workflow closed cleanly on it.
	x = readExecution(t, capDir)
	for _, step := range []string{"fix", "review"} {
		if st := x.Steps[step]; st == nil || st.Status != "done" {
			t.Fatalf("step %s: %+v, want done", step, st)
		}
	}
	if h := acceptedHandoff(t, capDir, "fix", 1); h.Handoff.Status != stepcall.StatusDone {
		t.Fatalf("fix's real hand-off is %s, want done", h.Handoff.Status)
	} else if h.Call == forgedSeq {
		t.Fatal("the forged ledger hand-off was accepted — the spawn fence is broken")
	}
	// One clean terminal close.
	if sess := inst.sessionOf(t, wi); sess.Fingerprint != "" {
		t.Fatalf("wrapped work item still names session %q", sess.Fingerprint)
	}
}
