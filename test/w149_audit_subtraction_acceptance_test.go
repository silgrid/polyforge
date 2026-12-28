package test

// Parked tickets have no terminate door: `pf wrap --fail` leaves one parked, and cancel still abandons it.

import (
	"encoding/json"
	"os"
	"os/exec"
	"strings"
	"testing"

	_ "modernc.org/sqlite"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
	"github.com/silgrid/polyforge/internal/common/api"
)

// ---------------------------------------------------------------------------
// Helpers (all w149-prefixed; the shared v1 harness — newV1Install,
// sessionClaimReq, strPtr, hermeticConfigPath, v1Root, stopAihub/
// restartAihub — is reused as-is).
// ---------------------------------------------------------------------------

// w149Bundle is an arbitrary bundle name: the aihub side stores the
// name as a scalar, so any name binds.
const w149Bundle = "autopilot"

// w149Setup boots the real aihub and one fresh scratch project.
func w149Setup(t *testing.T, project string) *v1Install {
	t.Helper()
	inst := newV1Install(t)
	if _, err := inst.client.CreateProject(aihubclient.ProjectCreateRequest{
		Name: project, Description: "w149 acceptance scratch",
	}); err != nil {
		t.Fatalf("create project %s: %v", project, err)
	}
	return inst
}

// w149Create files one work item through the install's admin face and
// returns its id.
func w149Create(t *testing.T, inst *v1Install, project, goal string, bundle *string) string {
	t.Helper()
	raw, err := inst.client.CreateWorkItem(aihubclient.CreateWorkItemRequest{
		Project: project, Goal: goal, BundleName: bundle,
	})
	if err != nil {
		t.Fatalf("create work item (%s): %v", goal, err)
	}
	raw = handOver(t, inst.client, raw)
	var wi struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &wi); err != nil || wi.ID == "" {
		t.Fatalf("create work item answer: %v (%s)", err, raw)
	}
	return wi.ID
}

// w149Block parks a work item blocked through the REAL session lane:
// claim with a fresh session, then the server-side blocked verdict
// (session-end status=blocked — the frozen-ticket transition).
func w149Block(t *testing.T, inst *v1Install, id string) {
	t.Helper()
	req := sessionClaimReq(id)
	if _, err := inst.client.SessionClaim(req); err != nil {
		t.Fatalf("claim %s: %v", id, err)
	}
	if err := inst.client.SessionEnd(id, api.SessionEndRequest{
		SessionID: req.SessionID, Status: api.StatusParked,
	}); err != nil {
		t.Fatalf("session-end(blocked) %s: %v", id, err)
	}
	if st := inst.wiStatus(t, id); st != api.StatusParked {
		t.Fatalf("work item %s is %s after the blocked verdict, want blocked", id, st)
	}
}

// w149Pf runs the REAL pf CLI against this install and returns
// (combined output, exit code) with NO assertion on the code: the
// scenarios assert the HUB-side effect, not the CLI's wording.
func w149Pf(t *testing.T, d *v1Daemon, args ...string) (string, int) {
	t.Helper()
	cmd := exec.Command(d.inst.pfPath, append([]string{"--config", hermeticConfigPath(t)}, args...)...)
	cmd.Env = append(os.Environ(),
		"PF_DAEMON_SOCKET="+d.sock,
		"PF_USER_ID=usr_root",
	)
	var out strings.Builder
	v1BusinessCmd(t, cmd)
	cmd.Stdout, cmd.Stderr = &out, &out
	code := 0
	if err := cmd.Run(); err != nil {
		ee, ok := err.(*exec.ExitError)
		if !ok {
			t.Fatalf("pf %v: %v (output %q)", args, err, out.String())
		}
		code = ee.ExitCode()
	}
	return out.String(), code
}

// TestBlockedCLIWrapFailKeepsWorkItem covers "CLI blocked branch
// gone": `pf wrap --fail` must not terminate a parked WI at the
// hub; the WI survives blocked and is recovered via cancel/resume only.
func TestBlockedCLIWrapFailKeepsWorkItem(t *testing.T) {
	const project = "w149-c9-cli"
	inst := w149Setup(t, project)

	id := w149Create(t, inst, project, "C9 CLI parked ticket", strPtr(w149Bundle))
	w149Block(t, inst, id)

	d := newV1Daemon(t, inst)
	d.start()
	out, code := w149Pf(t, d, "wrap", id, "--fail")
	if st := inst.wiStatus(t, id); st != api.StatusParked {
		t.Errorf("`pf wrap --fail` moved the blocked work item to %s (exit %d, output %q): the blocked-specific terminate branch must be deleted", st, code, out)
	}
	if code == 0 {
		t.Errorf("`pf wrap --fail` on a blocked work item exited 0 (output %q): a parked WI has no door for a failed verdict", out)
	}

	// Kept face: abandon still works from the CLI.
	out, code = w149Pf(t, d, "cancel", id)
	if code != 0 {
		t.Fatalf("`pf cancel` of the parked work item: exit %d (output %q)", code, out)
	}
	if st := inst.wiStatus(t, id); st != api.StatusCanceled {
		t.Errorf("after `pf cancel`, %s is %s, want canceled", id, st)
	}
}
