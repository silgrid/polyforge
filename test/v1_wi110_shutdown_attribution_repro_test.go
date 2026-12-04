package test

// v1_wi110_shutdown_attribution_repro_test.go: the polyforge#110 REPRO
// artifact, authored by the repro step of work item wi_C3cH6eRg6OEv
// (unattributed graceful shutdown of the production daemon during the
// 2026-10-09 unattended run).
//
// The reported failure: the daemon exited through its graceful shutdown
// sequence with NO operator action and no attributable caller. main.go
// wires SIGTERM/SIGINT to the same bounded graceful sequence the
// POST /shutdown route triggers, so the log signature does NOT
// distinguish `pf ops shutdown` from a signal — the exit leaves no
// cause record (route vs signal, signal number, or the UDS peer
// credential for route-originated shutdowns).
//
// This test encodes the work item's fix ask #1 (attribution first) as
// executable assertions. At authoring time (base commit a8a616e) every
// assertion FAILS for the reported reason: neither shutdown trigger
// writes any cause attribution, and the two log signatures are the
// same.
//
// After the shutdown-cause logging lands, the assertion must pass: a
// SIGTERM delivered to the daemon pid runs the graceful sequence, and the
// daemon log carries a line that names BOTH the shutdown and the signal
// cause (SIGTERM / signal 15) — the signal number per the fix ask. The
// route-originated case (POST /shutdown, attributed by the UDS peer
// credential) left with the route: the TS station has none (BRIEF R2,
// allowed difference C5-1), so a signal is its one shutdown.
//
// The case runs with a live mid-step driver WI (delayed envelope
// write), mirroring the production incident shape: two driver WIs were
// mid-flight when the daemon exited. The attribution line is written
// at sequence ENTRY, before the latch. On failure the test prints every
// shutdown-related log line as the observed evidence.

import (
	"os"
	"regexp"
	"strings"
	"syscall"
	"testing"
	"time"
)

// wi110SignalCauseRe accepts a line that attributes a shutdown to its
// signal cause: it must mention the shutdown AND the signal, naming
// SIGTERM or "signal 15" (the signal number per the fix ask).
var wi110SignalCauseRe = regexp.MustCompile(`(?i)shutdown[^\n]*(sigterm|signal[^\n]*15)`)

func TestV1WI110ShutdownAttributionRepro(t *testing.T) {
	inst := newV1Install(t)

	// bootWithLiveWI mirrors the production incident shape: a daemon
	// with one driver WI mid-step (delayed envelope write) when the
	// shutdown lands. The flush(shutdown) window is shortened (1s) via
	// the real daemon flag: the driver WI has no flush face, so the
	// wait still degrades on timeout (the production degrade path,
	// reached in 1s instead of 60s) and the incident shape — a live
	// step process interrupted mid-flight — is unchanged. The
	// attribution under assertion happens at sequence entry, before
	// any flush waiting.
	bootWithLiveWI := func(label string) (*v1Daemon, string) {
		t.Helper()
		wi := inst.newWI(t, label, []map[string]any{
			{"do": "envelope", "id": "fix", "outcome": "completed", "ms": 60000},
			{"do": "envelope", "id": "review", "outcome": "completed"},
		}, nil)
		d := newV1Daemon(t, inst)
		d.start()
		d.pf(t, "submit", wi)
		waitSpawnCount(t, d, wi, 1, 30*time.Second)
		return d, wi
	}

	// wi110Scrub removes the test-name noise: the harness temp dirs embed
	// the test name (which contains "Shutdown") in every drop= path inside
	// the driver's alive lines — a false-positive vector for every match
	// below, so both the assertions and the evidence dump run on scrubbed
	// text.
	wi110Scrub := strings.ToLower("TestV1WI110ShutdownAttributionRepro")
	wi110Clean := func(log string) string {
		return strings.ReplaceAll(strings.ToLower(log), wi110Scrub, "")
	}

	// wi110ReadLog returns the FULL daemon log (logTail caps at 4KB).
	wi110ReadLog := func(d *v1Daemon) string {
		raw, err := os.ReadFile(d.logPath)
		if err != nil {
			t.Fatalf("read daemon log: %v", err)
		}
		return string(raw)
	}

	// wi110ShutdownLines extracts every log line mentioning a shutdown —
	// the log signature a post-mortem has to attribute from (on scrubbed
	// text; the printed line stays verbatim).
	wi110ShutdownLines := func(log string) []string {
		var out []string
		for i, line := range strings.Split(log, "\n") {
			if strings.Contains(strings.Split(wi110Clean(log), "\n")[i], "shutdown") {
				out = append(out, line)
			}
		}
		return out
	}

	// ---------------- The signal-originated shutdown ----------------
	dA, _ := bootWithLiveWI("wi110 repro A: signal-originated graceful shutdown")
	if err := dA.cmd.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatalf("SIGTERM the daemon: %v", err)
	}
	if !dA.exitedWithin(90 * time.Second) {
		t.Fatalf("daemon did not exit gracefully after SIGTERM (log tail: %s)", dA.logTail())
	}
	logA := wi110ReadLog(dA)
	cleanA := wi110Clean(logA)

	// ---------------- The attribution assertions ----------------
	//
	// The reported failure, stated as the contract: after ANY graceful
	// shutdown the daemon log must carry the shutdown CAUSE — enough to
	// attribute the exit in one read, with no other evidence.

	if line := wi110SignalCauseRe.FindString(cleanA); line == "" {
		t.Logf("SIGTERM shutdown-related log lines:\n%s", strings.Join(wi110ShutdownLines(logA), "\n"))
		t.Errorf("SIGTERM (signal 15): the daemon log carries no shutdown-cause attribution naming the signal — the post-mortem cannot distinguish a signal-originated graceful exit from an operator shutdown (polyforge#110)")
	} else {
		t.Logf("attribution line: %s", line)
	}
}
