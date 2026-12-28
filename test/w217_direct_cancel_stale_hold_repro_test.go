package test

import (
	"os/exec"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/pfstatus"
)

// A cancel that settles at AIHub must also release the record the holder keeps, without a restart: otherwise
// `pf ops status` goes on showing the ticket paused.
func TestDirectCancelStaleDaemonHold(t *testing.T) {
	inst := newV1Install(t)
	hold := t.TempDir()
	wi := inst.newWI(t, "w217: direct cancel vs the daemon hold (retained paused record)",
		[]map[string]any{
			holdAction("fix", hold),
			{"do": "envelope", "id": "fix", "outcome": "completed"},
			{"do": "envelope", "id": "review", "outcome": "completed"},
		}, nil)
	d := newSessionDaemon(t, inst)
	t.Cleanup(func() { killOrphans(wi) })
	dir := submitSessionPlan(t, d, wi)
	waitHeld(t, hold, 30*time.Second)

	d.pf(t, "pause", wi)
	inst.waitWIStatus(t, wi, "paused", 30*time.Second)
	if run := lifecycleState(t, dir); run.Status != "needs_owner" || run.Awaiting != "owner" || inst.sessionOf(t, wi).Fingerprint == "" {
		t.Fatalf("paused hold never engaged: %+v", run)
	}
	if h := w217Hold(t, d, wi); h == nil || h.Status != "paused" {
		t.Errorf("missing paused hold on status face: %+v", h)
	}

	d.pf(t, "cancel", wi)
	inst.waitWIStatus(t, wi, "canceled", 30*time.Second)
	if inst.sessionOf(t, wi).Fingerprint != "" {
		t.Error("hub retained the canceled session")
	}

	// A cancel routed through the station settles at once; a holder that reconciles with AIHub needs its next sweep.
	deadline := time.Now().Add(90 * time.Second)
	for w217Hold(t, d, wi) != nil && time.Now().Before(deadline) {
		time.Sleep(250 * time.Millisecond)
	}
	if h := w217Hold(t, d, wi); h != nil {
		// Not released by itself: try the operator's doors. What they answer is only reported; the contract is that the
		// hold goes.
		resumeExit, resumeOut, resumeErr := w217CLI(d, "answer", wi, "--text", "continue")
		endExit, endOut, endErr := w217CLI(d, "ops", "end-session", wi,
			"--reason", "w217: release the stale terminal-held record")
		deadline = time.Now().Add(30 * time.Second)
		for w217Hold(t, d, wi) != nil && time.Now().Before(deadline) {
			time.Sleep(250 * time.Millisecond)
		}
		if h := w217Hold(t, d, wi); h != nil {
			t.Fatalf("w217: pf cancel (direct to aihub) canceled %s, but the daemon job table still holds it %q — ops shows paused while the hub says canceled; no operator path released the stale hold without a daemon restart"+w217Door("pf answer", resumeExit, resumeOut, resumeErr)+w217Door("pf ops end-session", endExit, endOut, endErr),
				wiSlug(t, inst, wi), h.Status)
		}
	}
	if run := lifecycleState(t, dir); run.Status != "fail" || run.Awaiting != "" || run.Session != "" {
		t.Fatalf("cancel has not closed the guard run: %+v", run)
	}
}

// nil once the hold is released: a released record is dropped, not re-stated.
func w217Hold(t *testing.T, d *v1Daemon, wi string) *pfstatus.StatusJob {
	t.Helper()
	st := d.status(t)
	for i := range st.Jobs {
		if st.Jobs[i].WorkItemID == wi {
			return &st.Jobs[i]
		}
	}
	return nil
}

// Any exit is allowed: the callers do not judge how a door refuses.
func w217CLI(d *v1Daemon, args ...string) (int, string, string) {
	cmd := pfCommand(d.t, d.inst, d.inst.adminKey, d.sock, args...)
	var stdout, stderr strings.Builder
	v1BusinessCmd(d.t, cmd)
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	code := 0
	if err := cmd.Run(); err != nil {
		if ee, ok := err.(*exec.ExitError); ok {
			code = ee.ExitCode()
		} else {
			code = -1
		}
	}
	return code, stdout.String(), stderr.String()
}

func w217Door(name string, code int, stdout, stderr string) string {
	out := strings.TrimSpace(strings.Join(strings.Fields(stdout), " "))
	err := strings.TrimSpace(strings.Join(strings.Fields(stderr), " "))
	if err != "" {
		out += " " + err
	}
	return "; " + name + " answered exit " + strconv.Itoa(code) + ": " + out
}
