package test

import (
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// v1_s09: graceful shutdown with a running driver workflow. The shutdown
// sequence latches shutting_down (no per-agent notice or flush wait: the
// driver owns the step state machine and uncommitted state rides the
// recovery engine), stops the observe lane,
// terminates every agent tree (the driver handle's Terminate unwinds Run
// and its live step process with it), and the daemon PROCESS exits. The
// work item is NOT closed: aihub still shows running under the SAME
// session (M3), and a restarted daemon reconciles and resumes through the
// recovery engine. The stop_notice/flush(shutdown) journal-ordering faces
// of the legacy scenario are the WI-Agent RPC control channel — retired
// (the driver-era teardown faces are the process
// exit, the orphan scan and the session record).
func TestV1S09GracefulShutdown(t *testing.T) {
	inst := newV1Install(t)
	wi := inst.newWI(t, "s09: graceful shutdown with a running job",
		[]map[string]any{
			// Ordinal 1 holds mid-step (delayed envelope write) so the
			// shutdown interrupts a live driver with a live step process.
			{"do": "envelope", "id": "fix", "outcome": "completed", "ms": 60000},
			{"do": "envelope", "id": "fix", "outcome": "completed"},
			{"do": "envelope", "id": "review", "outcome": "completed"},
		}, nil)
	d := newV1Daemon(t, inst)
	d.start()
	d.pf(t, "submit", wi)
	waitSpawnCount(t, d, wi, 1, 30*time.Second)
	waitSpawnTranscript(t, d, wi, 1, 30*time.Second)
	capDir := d.capsuleDir(wi)

	// The session fingerprint BEFORE the shutdown (T4's identity pair
	// with the one captured below).
	sessBefore := inst.sessionOf(t, wi)
	if sessBefore.Fingerprint == "" {
		t.Fatal("running work item carries no session")
	}

	// Graceful shutdown: SIGTERM, the engine's graceful path — the one
	// the launcher (and the Go engine's tmux loop) stops it with. The
	// `pf ops shutdown` verb that drove the same sequence over the socket
	// is gone in dev.29 (BRIEF R2: no caller; allowed difference C5-1).
	// The engine runs the bounded sequence and the process exits.
	if err := d.cmd.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatalf("SIGTERM the engine: %v", err)
	}
	if !d.exitedWithin(90 * time.Second) {
		t.Fatalf("daemon process did not exit after shutdown (log tail: %s)", d.logTail())
	}

	// Teardown completed: the driver's live step process was terminated
	// with the handle (no orphan survives the sequence — the env-marker
	// scan), and the driver goroutine unwound with the context.
	if pids := orphanPIDs(wi); len(pids) > 0 {
		t.Fatalf("orphan step processes survived the graceful shutdown: %v", pids)
	}

	// The work item is NOT closed server-side: shutdown leaves the
	// session row in place (status running, clean_pause=false — the
	// M3 marker the next start attaches to).
	if st := inst.wiStatus(t, wi); st != "running" {
		t.Fatalf("work item status after shutdown: %q, want running", st)
	}
	sessShutdown := inst.sessionOf(t, wi)
	if sessShutdown.Fingerprint != sessBefore.Fingerprint {
		t.Fatalf("shutdown changed the session: %q -> %q", sessBefore.Fingerprint, sessShutdown.Fingerprint)
	}
	if sessShutdown.CleanPause {
		t.Fatalf("shutdown must not set the operator-pause flag: %+v", sessShutdown)
	}
	// The interrupted step is durable: fix in_progress on the retained
	// capsule face (the recovery engine's re-dispatch input).
	if x := readExecution(t, capDir); x.Steps["fix"].Status != "in_progress" {
		t.Fatalf("the interrupted step is not in_progress on the retained face: %+v", x.Steps["fix"])
	}

	// A restarted daemon reconciles + resumes, and the workflow finishes.
	d2 := &v1Daemon{
		t: t, inst: inst, sock: d.sock, dataDir: d.dataDir, workspace: d.workspace,
		machineID: d.machineID, extraArgs: d.extraArgs,
		logPath: filepath.Join(t.TempDir(), "daemon2.log"),
	}
	t.Cleanup(func() { d2.stop() })
	d2.start()
	inst.waitWIStatus(t, wi, "wrapped", 180*time.Second)

	// T4: the restart attached to the SAME session the shutdown kept
	// (verify matches → recover-resume), and the wrap cleared it.
	if sess := inst.sessionOf(t, wi); sess.Fingerprint != "" {
		t.Fatalf("wrapped work item still names session %q", sess.Fingerprint)
	}

	// The resume re-dispatched fix in place (a RESUME under the next
	// ordinal), then the tail ran fresh.
	spawns := waitSpawnCount(t, d2, wi, 3, 60*time.Second)
	if spawns[1]["resume"] != true {
		t.Fatalf("post-shutdown restart did not resume: %+v", spawns[1])
	}
	x := readExecution(t, capDir)
	for _, step := range []string{"fix", "review"} {
		if st := x.Steps[step]; st == nil || st.Status != "done" {
			t.Fatalf("step %s: %+v, want done", step, st)
		}
	}
}
