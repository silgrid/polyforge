//go:build gobox

// carries: internal/polyforge/runtime/cleanup.go

package test

// pi_subagent_lifecycle_gobox_test.go: the in-process half of
// pi_subagent_lifecycle_test.go — it calls the runtime's own Cleanup, so it
// carries the gobox tag (engine_host_test.go) and dies with the Go engine.

import (
	"os"
	"os/exec"
	"runtime"
	"testing"
	"time"

	pfruntime "github.com/silgrid/polyforge/internal/polyforge/runtime"
)

// TestPiSubagentProductionForeignProcessesSurvive is the negative control
// on its own: a live process carrying THIS daemon's but ANOTHER work
// item's marker (and vice versa) is never touched by any sweep the
// daemon runs — the run above proves the positive face; this one pins
// the sweep's scoping without driving a whole work item.
func TestPiSubagentProductionForeignProcessesSurvive(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("the owner's Q7 ruling: the production lifecycle proof must run on Linux; macOS is not required in the same round")
	}
	const wi = "wi-pf200-foreign"
	const daemon = "dm-pf200-foreign"
	foreignWI := exec.Command("sleep", "300")
	foreignWI.Env = append(os.Environ(), "PF_WI_ID=wi-pf200-other", "PF_DAEMON_ID="+daemon)
	if err := foreignWI.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = foreignWI.Process.Kill(); _ = foreignWI.Wait() }()
	foreignDaemon := exec.Command("sleep", "300")
	foreignDaemon.Env = append(os.Environ(), "PF_WI_ID="+wi, "PF_DAEMON_ID=dm-pf200-other")
	if err := foreignDaemon.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = foreignDaemon.Process.Kill(); _ = foreignDaemon.Wait() }()

	// the layer the daemon's step-end and recovery sweeps share: a
	// double-marker match. Neither control matches both halves, so both
	// survive an actual Cleanup of this WI's tree.
	if got := lifecycleMarkedProcs(t, wi, daemon); len(got) != 0 {
		t.Fatalf("no live process may match both markers before the sweep, got %v", got)
	}
	// the sweep the daemon runs (the same Cleanup the runtime wires into
	// the step-end hook): it must leave both foreign processes alive.
	rep, err := pfruntime.Cleanup(pfruntime.CleanupTarget{WIID: wi, DaemonID: daemon}, 5*time.Second)
	if err != nil {
		t.Fatalf("cleanup errored: %v (report %+v)", err, rep)
	}
	if !lifecycleProcLive(foreignWI.Process.Pid) {
		t.Fatal("a process of another work item under this daemon must survive the sweep")
	}
	if !lifecycleProcLive(foreignDaemon.Process.Pid) {
		t.Fatal("a process of this work item under another daemon must survive the sweep")
	}
}
