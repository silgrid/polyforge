package daemon

// upgradedrain_paused_test.go (polyforge#286): the upgrade drain counts a
// SETTLED operator pause (runtime JobInfo.PauseSettled) as idle — the
// online upgrade's "pause, upgrade, resume" path — while a pause whose
// close is still running, and every other job, keeps the Host busy. GET
// /status names the settled pause (`pause_settled`), and the
// connection-rotation idle gate (safeIdle) still counts every record.

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/polyforge/cli"
	"github.com/silgrid/polyforge/internal/polyforge/runtime"
)

// waitHostJob polls the Host's aggregate status until wi's row meets cond
// (a nil cond waits for the row to be gone) and answers that row.
func waitHostJob(t *testing.T, client *cli.DaemonClient, wi string, cond func(cli.StatusJob) bool, what string) cli.StatusJob {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		raw, err := client.Status()
		if err == nil {
			var st cli.StatusResponse
			if json.Unmarshal(raw, &st) == nil {
				var row *cli.StatusJob
				for i := range st.Jobs {
					if st.Jobs[i].WorkItemID == wi {
						row = &st.Jobs[i]
					}
				}
				switch {
				case cond == nil && row == nil:
					return cli.StatusJob{}
				case cond != nil && row != nil && cond(*row):
					return *row
				}
			}
		}
		if time.Now().After(deadline) {
			t.Fatalf("%s: %s never got there", wi, what)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// TestUpgradeDrainLetsASettledPauseThrough: a running job and a pause
// whose SessionEnd(paused) is still on the wire refuse the upgrade (409);
// once the pause landed it reads `pause_settled` and only the running job
// still refuses; with that one wrapped, the Host holding just the settled
// pause answers idle.
func TestUpgradeDrainLetsASettledPauseThrough(t *testing.T) {
	th := newTestHost(t, hostCell{profile: "default", machineID: "m-def"})
	def := th.cell("default").d
	hub := th.hubs["default"]
	client := cli.NewDaemonClient(th.sock)
	const paused, running = "wi_up_pause", "wi_up_run"
	for _, wi := range []string{paused, running} {
		mkBare(t, def.cfg.GitRemoteBase, wi)
		if _, err := client.ClaimWithModels(wi, "normal", nil); err != nil {
			t.Fatalf("claim %s: %v", wi, err)
		}
		waitHostJob(t, client, wi, func(j cli.StatusJob) bool { return j.Status != string(runtime.StateClaiming) }, "live")
	}

	// the pause persisted PAUSED first; its SessionEnd(paused) is parked
	release := make(chan struct{})
	hub.mu.Lock()
	hub.blockEnd = release
	hub.mu.Unlock()
	pauseDone := make(chan error, 1)
	go func() { _, err := client.Pause(paused); pauseDone <- err }()
	row := waitHostJob(t, client, paused, func(j cli.StatusJob) bool { return j.Status == "paused" }, "paused")
	if row.PauseSettled {
		t.Fatalf("a pause whose SessionEnd is on the wire must not read settled: %+v", row)
	}
	if code, raw := upgradeDrainPost(t, th.sock, `{"upgrade":true}`, nil); code != http.StatusConflict || !strings.Contains(raw, "default") {
		t.Fatalf("an unfinished pause and a running job must refuse the upgrade (409), got %d %s", code, raw)
	}

	hub.mu.Lock()
	hub.blockEnd = nil
	hub.mu.Unlock()
	close(release)
	if err := <-pauseDone; err != nil {
		t.Fatalf("pause: %v", err)
	}
	waitHostJob(t, client, paused, func(j cli.StatusJob) bool { return j.Status == "paused" && j.PauseSettled }, "settled pause")
	if code, raw := upgradeDrainPost(t, th.sock, `{"upgrade":true}`, nil); code != http.StatusConflict {
		t.Fatalf("the running job must still refuse the upgrade (409), got %d %s", code, raw)
	}

	if _, err := client.Wrap(running, "wrap"); err != nil {
		t.Fatalf("wrap %s: %v", running, err)
	}
	waitHostJob(t, client, running, nil, "gone after its wrap")
	if code, raw := upgradeDrainPost(t, th.sock, `{"upgrade":true}`, nil); code != http.StatusOK || !strings.Contains(raw, "idle") {
		t.Fatalf("a Host holding only a settled pause must answer idle (200), got %d %s", code, raw)
	}
	def.drainGate.Lock()
	rotationIdle := def.safeIdle()
	def.drainGate.Unlock()
	if rotationIdle {
		t.Fatal("the connection-rotation gate (safeIdle) must still count the retained paused record")
	}
}
