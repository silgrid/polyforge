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
	"strings"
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

// w140CreateRaw files one work item from a raw body map (for fields the
// typed client request lacks today, e.g. an explicit bundle_digest).
func w140CreateRaw(t *testing.T, inst *v1Install, body map[string]any) string {
	t.Helper()
	var raw json.RawMessage
	if err := inst.client.Do("POST", "/api/v1/work-items", body, &raw); err != nil {
		t.Fatalf("create work item (raw): %v", err)
	}
	raw = handOver(t, inst.client, raw)
	var wi struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &wi); err != nil {
		t.Fatalf("create work item (raw) answer: %v (%s)", err, raw)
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

// w140Patch attempts a PATCH and returns the wire error (nil = accepted).
func w140Patch(inst *v1Install, id string, fields map[string]any) error {
	_, err := inst.client.PatchWorkItem(id, fields)
	return err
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
// AC 1 + 2 (create/PATCH share the bundle persist path; R2 three-way).
// ---------------------------------------------------------------------------

// TestBundlePersistSharedPath: the bundle reference is the NAME only
// (the digest chain is deleted) on BOTH create and PATCH
// (shared path ⇒ same observable rule); a payload or PATCH body carrying
// a digest field is simply not persisted / refused unpatchable; the R2
// window allows NULL→X, X→Y and X→NULL (unbind clears the reference).
func TestBundlePersistSharedPath(t *testing.T) {
	inst := w140Setup(t, "w140-persist")

	// create with a name only → the name is the reference.
	a := w140Create(t, inst, "w140-persist", "w140 named reference at create", strPtr("w140-alpha"), nil)
	va := w140View(t, inst, a)
	if got := va["bundle_name"]; got != "w140-alpha" {
		t.Fatalf("create: bundle_name = %v, want w140-alpha", got)
	}
	if got, ok := va["bundle_digest"]; ok {
		t.Fatalf("create: bundle_digest = %v (ok=%v), want the key gone", got, ok)
	}
	// create with a digest field in the payload → not persisted, never
	// served back (the field does not exist).
	b := w140CreateRaw(t, inst, map[string]any{
		"project": "w140-persist", "goal": "w140 digest field in the payload",
		"bundle_name": "w140-beta", "bundle_digest": strings.Repeat("ab", 32),
	})
	vb := w140View(t, inst, b)
	if got := vb["bundle_name"]; got != "w140-beta" {
		t.Fatalf("create with digest field: bundle_name = %v, want w140-beta", got)
	}
	if got, ok := vb["bundle_digest"]; ok {
		t.Fatalf("create with digest field: bundle_digest = %v (ok=%v), want the key gone", got, ok)
	}

	// PATCH X→Y inside the R2 window → the rename.
	if err := w140Patch(inst, a, map[string]any{"bundle_name": "w140-gamma"}); err != nil {
		t.Fatalf("PATCH bundle_name X→Y in R2 window (queued, never claimed, no children): %v", err)
	}
	va = w140View(t, inst, a)
	if got := va["bundle_name"]; got != "w140-gamma" {
		t.Fatalf("PATCH X→Y: bundle_name = %v, want w140-gamma", got)
	}
	// PATCH carrying a digest field → refused CORE-400 (unpatchable key),
	// nothing bound.
	if err := w140Patch(inst, a, map[string]any{
		"bundle_name": "w140-delta", "bundle_digest": strings.Repeat("cd", 32),
	}); err == nil {
		t.Fatalf("PATCH with bundle_digest: want the unpatchable-field refusal")
	} else if ae, ok := err.(*api.Error); !ok || ae.Code != api.ErrCoreBadInput {
		t.Fatalf("PATCH with bundle_digest: want CORE-400, got %v", err)
	}
	va = w140View(t, inst, a)
	if got := va["bundle_name"]; got != "w140-gamma" {
		t.Fatalf("refused PATCH changed bundle_name = %v, want w140-gamma", got)
	}

	// PATCH X→NULL (unbind) → the reference clears.
	if err := w140Patch(inst, a, map[string]any{"bundle_name": nil}); err != nil {
		t.Fatalf("PATCH bundle_name X→NULL (unbind) in R2 window: %v", err)
	}
	va = w140View(t, inst, a)
	if got, ok := va["bundle_name"]; !ok || got != nil {
		t.Fatalf("unbind: bundle_name = %v (ok=%v), want JSON null", got, ok)
	}
	if got := va["status"]; got != "ready" {
		t.Fatalf("unbind: status = %v, want ready (no state written)", got)
	}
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
