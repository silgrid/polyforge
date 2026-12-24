package test

// w149_audit_subtraction_acceptance_test.go: the
// acceptance suite (audit subtraction C), driven through the real e2e
// surfaces only — the real aihub binary on a loopback port, its HTTP API
// (raw requests when a header or a route is the subject), the real `pf`
// CLI binary and the aihub sqlite data file. It keeps only what the unit
// suites do not already pin: the terminate-blocked door and the CLI
// `wrap --fail` branch are gone while continue/abandon recover a blocked
// WI, and X-API-Key does not authenticate.

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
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

// w149Raw performs one RAW HTTP request against the install: bearer ""
// sends no Authorization header (the header-contract scenarios), hdr
// adds/overrides request headers. Returns (status, body).
func w149Raw(t *testing.T, inst *v1Install, method, path, bearer string, body any, hdr map[string]string) (int, []byte) {
	t.Helper()
	var rdr io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		rdr = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, inst.url+path, rdr)
	if err != nil {
		t.Fatal(err)
	}
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		t.Fatalf("%s %s: read body: %v", method, path, err)
	}
	return resp.StatusCode, data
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

// ---------------------------------------------------------------------------
// C9 — the terminate-blocked entry is removed whole-chain.
// ---------------------------------------------------------------------------

// TestBlockedTerminationRemoved covers "Aihub refuses no blocked
// terminations" plus the kept recovery doors (continue / abandon).
func TestBlockedTerminationRemoved(t *testing.T) {
	const project = "w149-c9"
	inst := w149Setup(t, project)

	a := w149Create(t, inst, project, "C9 parked ticket a", strPtr(w149Bundle))
	w149Block(t, inst, a)

	status, body := w149Raw(t, inst, "POST", "/api/v1/work-items/"+a+"/terminate-blocked",
		inst.adminKey, map[string]any{}, nil)
	if status != http.StatusNotFound {
		t.Errorf("POST .../terminate-blocked answered %d (%.200s), want 404: the route must be gone", status, body)
	}
	if st := inst.wiStatus(t, a); st != api.StatusParked {
		t.Errorf("the blocked work item is %s after the terminate-blocked attempt, want blocked", st)
	}

	// Kept face: continue (resume-blocked) recovers the parked WI.
	if _, err := inst.client.ResumeParkedWorkItem(a, api.ResumeParkedRequest{To: api.StatusReady}); err != nil {
		t.Fatalf("continue (resume-blocked) of %s: %v", a, err)
	}
	if st := inst.wiStatus(t, a); st != api.StatusReady {
		t.Errorf("after continue, %s is %s, want queued", a, st)
	}

	// Kept face: abandon (cancel) recovers a second parked WI.
	b := w149Create(t, inst, project, "C9 parked ticket b", strPtr(w149Bundle))
	w149Block(t, inst, b)
	if _, err := inst.client.CancelWorkItem(b); err != nil {
		t.Fatalf("abandon (cancel) of %s: %v", b, err)
	}
	if st := inst.wiStatus(t, b); st != api.StatusCanceled {
		t.Errorf("after abandon, %s is %s, want canceled", b, st)
	}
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

// ---------------------------------------------------------------------------
// Dead schema and the dead X-API-Key header.
// ---------------------------------------------------------------------------

// TestXAPIKeyNoLongerAuthenticates covers the dead-header half of
// "Dead endpoints/headers/constants gone": Bearer is the only key face.
func TestXAPIKeyNoLongerAuthenticates(t *testing.T) {
	const project = "w149-dead"
	inst := w149Setup(t, project)

	status, body := w149Raw(t, inst, "GET", "/api/v1/projects/"+project, "", nil,
		map[string]string{"X-API-Key": inst.adminKey})
	if status != http.StatusUnauthorized {
		t.Errorf("a request authenticated ONLY by X-API-Key answered %d (%.200s), want 401", status, body)
	}
	status, body = w149Raw(t, inst, "GET", "/api/v1/projects/"+project, inst.adminKey, nil, nil)
	if status != http.StatusOK {
		t.Fatalf("Bearer-authenticated GET project answered %d (%.200s), want 200", status, body)
	}
}
