// carries: internal/aihub/core/workitem.go, internal/aihub/core/owner.go, internal/aihub/core/queue.go, internal/aihub/core/session.go

package test

// w140_wi_kind_contract_acceptance_test.go: the
// (split a: aihub side + design docs) acceptance suite — authored
// against the SPEC (capsule artifacts/spec.md's Requirements /
// Scenario / Acceptance-criteria blocks, mirrored 1:1 in
// artifacts/e2e-scenarios.md) BEFORE the implementation lands. It
// drives the spec'd behavior through the project's real e2e surfaces
// only: the real aihub binary on a loopback port, its HTTP API via the
// real aihubclient, the real `pf` CLI — plus (for the doc scenarios)
// the real design-doc tree. It never references implementation
// internals (no core/ symbols beyond the wire contract already
// exported today).
//
// Suite posture (see artifacts/e2e-scenarios.md for the full mapping):
//   - New-behavior bars are RED on the pre-implementation tree
//     (e2e-author's baseline run): assertion-level reds, never build reds — this
//     file compiles/vets against today's tree, and every failure is
//     an HTTP-status / JSON-shape / typed-error-reason / filesystem
//     assertion. They go green when the change lands the spec.
//   - Kept-face guards are green BOTH before and after the change
//     (NOT_CLAIMABLE claim gate, old queue/CLI shape, race invariants
//     that already hold). The symmetric-rules
//     scenarios state the current shape: the parent/bundle refusal
//     gate is gone — a parent
//     WITH children binds a bundle and a BOUND ticket accepts children —
//     and the bind/create race scenario asserts both sides now land.
//
import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"testing"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
	"github.com/silgrid/polyforge/internal/common/api"
)

// ---------------------------------------------------------------------------
// Small helpers (all w140-prefixed; the shared v1-harness helpers —
// newV1Install, sessionClaimReq, strPtr, w113JSONDocOf — are reused as-is).
// ---------------------------------------------------------------------------

// w140Setup boots the real aihub and one fresh scratch project.
func w140Setup(t *testing.T, name string) *v1Install {
	t.Helper()
	inst := newV1Install(t)
	if _, err := inst.client.CreateProject(aihubclient.ProjectCreateRequest{
		Name: name, Description: "w140 acceptance scratch",
	}); err != nil {
		t.Fatalf("create project %s: %v", name, err)
	}
	return inst
}

// w140Create files one work item (bundle/parent optional) and returns id.
func w140Create(t *testing.T, inst *v1Install, project, goal string, bundle, parent *string) string {
	t.Helper()
	raw, err := inst.client.CreateWorkItem(aihubclient.CreateWorkItemRequest{
		Project:    project,
		Goal:       goal,
		BundleName: bundle,
		ParentID:   parent,
	})
	if err != nil {
		t.Fatalf("create work item (%s): %v", goal, err)
	}
	raw = handOver(t, inst.client, raw)
	var wi struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &wi); err != nil {
		t.Fatalf("create work item answer: %v (%s)", err, raw)
	}
	return wi.ID
}

// w140View fetches the WI detail record as a generic map.
func w140View(t *testing.T, inst *v1Install, id string) map[string]any {
	t.Helper()
	raw, err := inst.client.GetWorkItemRaw(id)
	if err != nil {
		t.Fatalf("get work item %s: %v", id, err)
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatalf("get work item %s answer: %v (%s)", id, err, raw)
	}
	return m
}

// w140Queue fetches the ready queue as a generic map.
func w140Queue(t *testing.T, inst *v1Install, project string) map[string]any {
	t.Helper()
	raw, err := inst.client.ReadyQueueRaw(project)
	if err != nil {
		t.Fatalf("ready queue %s: %v", project, err)
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatalf("ready queue %s answer: %v (%s)", project, err, raw)
	}
	return m
}

// w140ClaimEnd claims the WI with a fresh session and ends it with the
// given terminal status (wrapped|failed).
func w140ClaimEnd(t *testing.T, inst *v1Install, id, status string) {
	t.Helper()
	req := sessionClaimReq(id)
	if _, err := inst.client.SessionClaim(req); err != nil {
		t.Fatalf("claim %s: %v", id, err)
	}
	if status == api.StatusDone {
		if err := inst.client.SessionEnd(id, api.SessionEndRequest{
			SessionID: req.SessionID, Status: api.StatusWrapping,
		}); err != nil {
			t.Fatalf("session-end %s (wrapping): %v", id, err)
		}
	}
	if err := inst.client.SessionEnd(id, api.SessionEndRequest{
		SessionID: req.SessionID, Status: status,
	}); err != nil {
		t.Fatalf("session-end %s (%s): %v", id, status, err)
	}
}

// w140SegIDs lists the WI ids of one queue segment ("" entries skipped).
func w140SegIDs(m map[string]any, key string) []string {
	arr, ok := m[key].([]any)
	if !ok {
		return nil
	}
	var ids []string
	for _, e := range arr {
		if obj, ok := e.(map[string]any); ok {
			if id, ok := obj["id"].(string); ok {
				ids = append(ids, id)
			}
		}
	}
	return ids
}

// w140Pf runs the real pf CLI (no daemon face) and returns output+code.
func w140Pf(t *testing.T, inst *v1Install, args ...string) (string, int) {
	t.Helper()
	// the connection rides the data-plane proxy stand-in (v1BusinessEnv):
	// the CLI refuses --server/--api-key
	env := os.Environ()
	var kept []string
	for i := 0; i < len(args); i++ {
		if (args[i] == "--server" || args[i] == "--api-key") && i+1 < len(args) {
			name := "PF_SERVER="
			if args[i] == "--api-key" {
				name = "PF_API_KEY="
			}
			env = append(env, name+args[i+1])
			i++
			continue
		}
		kept = append(kept, args[i])
	}
	cmd := exec.Command(inst.pfPath, kept...)
	cmd.Env = env
	v1BusinessCmd(t, cmd)
	var out bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &out
	err := cmd.Run()
	if err == nil {
		return out.String(), 0
	}
	if ee, ok := err.(*exec.ExitError); ok {
		return out.String(), ee.ExitCode()
	}
	t.Fatalf("run pf %v: %v", args, err)
	return "", 1
}

// ---------------------------------------------------------------------------
// AC 11 (kept face): the old pf CLI verbs keep working against aihub.
// ---------------------------------------------------------------------------

// TestOldPfVerbsAgainstAihub: the pre-change aihub-facing pf verbs
// (queue list / queue ready / help) run without error against the local
// aihub and keep the old response shapes (additive-only afterwards).
func TestOldPfVerbsAgainstAihub(t *testing.T) {
	inst := w140Setup(t, "w140-cli")
	w140Create(t, inst, "w140-cli", "w140 cli bound ticket", strPtr("w140-cli-b"), nil)
	w140Create(t, inst, "w140-cli", "w140 cli unbound ticket", nil, nil)

	// queue --ready (the ready-queue passthrough).
	out, code := w140Pf(t, inst, "--json", "--server", inst.url, "--api-key", inst.adminKey,
		"queue", "--ready", "--project", "w140-cli")
	if code != 0 {
		t.Fatalf("pf --json queue --ready: exit %d (old verbs must keep working):\n%s", code, out)
	}
	var ready map[string]any
	if err := json.Unmarshal([]byte(w113JSONDocOf(out)), &ready); err != nil {
		t.Fatalf("pf --json queue --ready output is not one JSON doc: %v\n%s", err, out)
	}
	for _, k := range []string{"project", "items", "running", "paused"} {
		if _, ok := ready[k]; !ok {
			t.Fatalf("pf queue --ready lost the old key %q (additive-only):\n%s", k, out)
		}
	}

	// queue list mode.
	out, code = w140Pf(t, inst, "--json", "--server", inst.url, "--api-key", inst.adminKey,
		"queue", "--project", "w140-cli")
	if code != 0 {
		t.Fatalf("pf --json queue: exit %d (old verbs must keep working):\n%s", code, out)
	}
	var list map[string]any
	if err := json.Unmarshal([]byte(w113JSONDocOf(out)), &list); err != nil {
		t.Fatalf("pf --json queue output is not one JSON doc: %v\n%s", err, out)
	}
	for _, k := range []string{"items", "total"} {
		if _, ok := list[k]; !ok {
			t.Fatalf("pf queue list lost the old key %q:\n%s", k, out)
		}
	}

	// help (no wire call).
	if _, code := w140Pf(t, inst, "help"); code != 0 {
		t.Fatalf("pf help: exit %d, want 0", code)
	}
}
