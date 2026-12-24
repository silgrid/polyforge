package test

import (
	"regexp"
	"syscall"
	"testing"
	"time"
)

// Graceful shutdown must stop local processes without surrendering the hub session.
func TestGracefulShutdown(t *testing.T) {
	inst := newV1Install(t)
	wi := inst.newWI(t, "s09: graceful shutdown with a running job",
		[]map[string]any{
			{"do": "envelope", "id": "fix", "outcome": "completed", "ms": 60000},
			{"do": "envelope", "id": "fix", "outcome": "completed"},
			{"do": "envelope", "id": "review", "outcome": "completed"},
		}, nil)
	d := newSessionDaemon(t, inst)
	capDir := submitSessionPlan(t, d, wi)
	recoverySpawns(t, capDir, 1, 30*time.Second)

	// The session fingerprint BEFORE the shutdown (T4's identity pair
	// with the one captured below).
	sessBefore := inst.sessionOf(t, wi)
	if sessBefore.Fingerprint == "" {
		t.Fatal("running work item carries no session")
	}

	if err := d.cmd.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatalf("SIGTERM the engine: %v", err)
	}
	if !d.exitedWithin(90 * time.Second) {
		t.Fatalf("daemon process did not exit after shutdown (log tail: %s)", d.logTail())
	}
	// One read of the log attributes the exit to its cause.
	if log := string(w22Read(t, d.logPath)); !regexp.MustCompile(`(?i)shutdown[^/\n]*(sigterm|signal[^\n]*15)`).MatchString(log) {
		t.Fatalf("the log names no signal as the shutdown's cause (log tail: %s)", d.logTail())
	}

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
	checkLiveRound(t, capDir, "fix", 1)
	restartSameDaemon(t, d, "daemon2.log")
	inst.waitWIStatus(t, wi, "done", 180*time.Second)

	// T4: the restart attached to the SAME session the shutdown kept
	// (verify matches → recover-resume), and the wrap cleared it.
	if sess := inst.sessionOf(t, wi); sess.Fingerprint != "" {
		t.Fatalf("wrapped work item still names session %q", sess.Fingerprint)
	}
	checkRecoveryRounds(t, capDir, "fix", "station_restart")
}
