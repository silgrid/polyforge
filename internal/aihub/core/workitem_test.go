package core

import (
	"encoding/json"
	"strings"
	"sync"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

func mustCreateBound(t *testing.T, env *testEnv, goal, bundle string) string {
	t.Helper()
	wi, err := fileWI(env, CreateRequest{
		Project: "alpha", Goal: goal, Reporter: env.UserID,
		BundleName: strPtrTest(bundle),
	})
	if err != nil {
		t.Fatalf("create bound wi (%s): %v", goal, err)
	}
	return wi.ID
}

func mustClaim(t *testing.T, env *testEnv, wiID string) string {
	t.Helper()
	secret := "w140-unit-session-secret"
	m := NewSessionManager(env.DB)
	if _, err := m.Claim(wiID, api.SessionClaimRequest{SessionID: secret}, env.UserID); err != nil {
		t.Fatalf("claim %s: %v", wiID, err)
	}
	return secret
}

func patchBundle(t *testing.T, env *testEnv, id string, name *string) (*WIView, error) {
	t.Helper()
	fields := map[string]json.RawMessage{}
	if name != nil {
		raw, _ := json.Marshal(*name)
		fields["bundle_name"] = raw
	} else {
		fields["bundle_name"] = json.RawMessage("null")
	}
	return env.WIs.PatchJudged(id, fields, env.UserID, "")
}

func TestPatchBundleR2ThreeWay(t *testing.T) {
	env := newEnv(t)

	id := mustCreateWI(t, env, "w140 three-way target", nil, "")
	got, err := patchBundle(t, env, id, strPtrTest("w140-x"))
	if err != nil {
		t.Fatalf("NULL→X refused inside the R2 window: %v", err)
	}
	if got.BundleName == nil || *got.BundleName != "w140-x" {
		t.Fatalf("NULL→X: bundle name = %v, want w140-x", got.BundleName)
	}
	got, err = patchBundle(t, env, id, strPtrTest("w140-y"))
	if err != nil {
		t.Fatalf("X→Y refused inside the R2 window: %v", err)
	}
	if got.BundleName == nil || *got.BundleName != "w140-y" {
		t.Fatalf("X→Y: bundle name = %v, want w140-y", got.BundleName)
	}

	// X→NULL: status stays ready (a plan without a lane).
	got, err = patchBundle(t, env, id, nil)
	if err != nil {
		t.Fatalf("X→NULL (unbind) refused inside the R2 window: %v", err)
	}
	if got.BundleName != nil {
		t.Fatalf("unbind left the reference set: %v", got.BundleName)
	}
	if got.Status != api.StatusDraft {
		t.Fatalf("unbind wrote a status: %s", got.Status)
	}
	if _, err := env.WIs.PatchJudged(id, map[string]json.RawMessage{"bundle_digest": json.RawMessage(`"x"`)}, env.UserID, ""); !IsCode(err, api.ErrCoreBadInput) {
		t.Fatalf("bundle_digest field: want CORE-400 (not patchable), got %v", err)
	}
	if _, err := patchBundle(t, env, id, strPtrTest("")); !IsCode(err, api.ErrCoreBadInput) {
		t.Fatalf("empty bundle_name: want CORE-400, got %v", err)
	}
}

func TestPatchBundleWindowRefusals(t *testing.T) {
	env := newEnv(t)
	m := NewSessionManager(env.DB)

	running := mustCreateBound(t, env, "w140 running refusal", "w140-w-r")
	mustClaim(t, env, running)
	if _, err := patchBundle(t, env, running, strPtrTest("w140-w-r2")); !IsCode(err, api.ErrCoreBadInput) || ErrorReason(err) != "IMMUTABLE" {
		t.Fatalf("running: want CORE-400/IMMUTABLE, got %v", err)
	}

	failed := mustCreateBound(t, env, "w140 failed refusal", "w140-w-f")
	secret := mustClaim(t, env, failed)
	if err := m.End(failed, api.SessionEndRequest{SessionID: secret, Status: api.StatusFailed}, env.UserID); err != nil {
		t.Fatalf("fail %s: %v", failed, err)
	}
	if _, err := patchBundle(t, env, failed, strPtrTest("w140-w-f2")); !IsCode(err, api.ErrCoreGone) || ErrorReason(err) != "TERMINAL_STATE" {
		t.Fatalf("failed: want CORE-410/TERMINAL_STATE, got %v", err)
	}

	canceled := mustCreateBound(t, env, "w140 canceled refusal", "w140-w-c")
	if _, err := env.WIs.Cancel(canceled, env.UserID, api.CancelRequest{}); err != nil {
		t.Fatalf("cancel %s: %v", canceled, err)
	}
	if _, err := patchBundle(t, env, canceled, strPtrTest("w140-w-c2")); !IsCode(err, api.ErrCoreGone) || ErrorReason(err) != "TERMINAL_STATE" {
		t.Fatalf("canceled: want CORE-410/TERMINAL_STATE, got %v", err)
	}

	// The force-end cleared the session row but the claim event remains, and
	// with it the freeze.
	requeued := mustCreateBound(t, env, "w140 force-end refusal", "w140-w-r3")
	mustClaim(t, env, requeued)
	if err := m.ForceEndGuarded(requeued, "w140 unit force-end", env.UserID, ForceEndGuard{}); err != nil {
		t.Fatalf("force-end %s: %v", requeued, err)
	}
	if _, err := patchBundle(t, env, requeued, strPtrTest("w140-w-r4")); !IsCode(err, api.ErrCoreBadInput) || ErrorReason(err) != "IMMUTABLE" {
		t.Fatalf("force-ended (claim event remains): want CORE-400/IMMUTABLE, got %v", err)
	}

	for id, want := range map[string]string{running: "w140-w-r", failed: "w140-w-f", canceled: "w140-w-c", requeued: "w140-w-r3"} {
		wi, err := env.WIs.Get(id, GetOptions{})
		if err != nil {
			t.Fatalf("get %s: %v", id, err)
		}
		if wi.BundleName == nil || *wi.BundleName != want {
			t.Fatalf("refused PATCH wrote on %s: bundle_name = %v, want %s", id, wi.BundleName, want)
		}
	}
}

func TestPatchBundleWaitingOnNotRefused(t *testing.T) {
	env := newEnv(t)
	id := mustCreateWI(t, env, "w140 waiting_on patch", nil, "")
	if _, err := env.WIs.PatchJudged(id, map[string]json.RawMessage{"waiting_on": json.RawMessage(`"owner"`)}, env.UserID, ""); err != nil {
		t.Fatalf("patch waiting_on: %v", err)
	}
	got, err := patchBundle(t, env, id, strPtrTest("w140-wait-b"))
	if err != nil {
		t.Fatalf("bundle PATCH with waiting_on non-empty refused: %v", err)
	}
	if got.WaitingOn == nil || *got.WaitingOn != "owner" {
		t.Fatalf("waiting_on = %v, want owner (untouched)", got.WaitingOn)
	}
	if got.BundleName == nil || *got.BundleName != "w140-wait-b" {
		t.Fatalf("bundle_name = %v, want w140-wait-b", got.BundleName)
	}
}

func TestPatchBundleRepoInventoryUntouched(t *testing.T) {
	env := newEnv(t)
	reposProject(t, env)
	wi, _, err := env.WIs.CreateIdempotent(CreateRequest{
		Project: "bravo", Goal: "w140 inventory untouched", Reporter: env.UserID,
		BundleName:    strPtrTest("w140-inv-a"),
		RepoInventory: names("app"),
	})
	if err != nil {
		t.Fatalf("create with inventory: %v", err)
	}
	before, err := repoInventoryOf(env.DB, wi.ID)
	if err != nil {
		t.Fatalf("inventory read: %v", err)
	}
	if _, err := patchBundle(t, env, wi.ID, strPtrTest("w140-inv-b")); err != nil {
		t.Fatalf("rename: %v", err)
	}
	if _, err := patchBundle(t, env, wi.ID, nil); err != nil {
		t.Fatalf("unbind: %v", err)
	}
	after, err := repoInventoryOf(env.DB, wi.ID)
	if err != nil {
		t.Fatalf("inventory read: %v", err)
	}
	if len(after) != len(before) || len(after) != 1 ||
		after[0] != before[0] {
		t.Fatalf("bundle PATCH mutated the frozen inventory: before %+v after %+v", before, after)
	}
}

func TestBindBundleWithChildrenAllowed(t *testing.T) {
	env2 := newEnv(t)
	p2, _, err := env2.WIs.CreateIdempotent(CreateRequest{
		Project: "alpha", Goal: "w140 parent", Reporter: env2.UserID,
	})
	if err != nil {
		t.Fatalf("create parent: %v", err)
	}
	c2, _, err := env2.WIs.CreateIdempotent(CreateRequest{
		Project: "alpha", Goal: "w140 child", Reporter: env2.UserID, ParentID: strPtrTest(p2.ID),
	})
	if err != nil {
		t.Fatalf("create child: %v", err)
	}
	got, err := patchBundle(t, env2, p2.ID, strPtrTest("w140-sym-p"))
	if err != nil {
		t.Fatalf("bind on parent with children: refused, want accepted: %v", err)
	}
	if got.BundleName == nil || *got.BundleName != "w140-sym-p" {
		t.Fatalf("accepted bind did not land: bundle_name = %v, want w140-sym-p", got.BundleName)
	}
	if _, err := env2.WIs.Cancel(c2.ID, env2.UserID, api.CancelRequest{}); err != nil {
		t.Fatalf("cancel child: %v", err)
	}
	if got, err = patchBundle(t, env2, p2.ID, strPtrTest("w140-sym-p2")); err != nil {
		t.Fatalf("rename on parent whose child is terminal: refused, want accepted: %v", err)
	} else if got.BundleName == nil || *got.BundleName != "w140-sym-p2" {
		t.Fatalf("accepted rename did not land: bundle_name = %v, want w140-sym-p2", got.BundleName)
	}

	q, _, err := env2.WIs.CreateIdempotent(CreateRequest{
		Project: "alpha", Goal: "w140 bound ticket", Reporter: env2.UserID,
		BundleName: strPtrTest("w140-sym-q"),
	})
	if err != nil {
		t.Fatalf("create bound ticket: %v", err)
	}
	qc, _, err := env2.WIs.CreateIdempotent(CreateRequest{
		Project: "alpha", Goal: "w140 child under bound parent", Reporter: env2.UserID,
		ParentID: strPtrTest(q.ID),
	})
	if err != nil {
		t.Fatalf("create child under bound parent: refused, want accepted: %v", err)
	}
	if qc.ParentID == nil || *qc.ParentID != q.ID {
		t.Fatalf("child parent_id = %v, want %s", qc.ParentID, q.ID)
	}

	r, _, err := env2.WIs.CreateIdempotent(CreateRequest{
		Project: "alpha", Goal: "w140 unbound parent", Reporter: env2.UserID,
	})
	if err != nil {
		t.Fatalf("create unbound parent: %v", err)
	}
	rc, _, err := env2.WIs.CreateIdempotent(CreateRequest{
		Project: "alpha", Goal: "w140 child under unbound parent", Reporter: env2.UserID,
		ParentID: strPtrTest(r.ID),
	})
	if err != nil {
		t.Fatalf("create child under unbound parent: %v", err)
	}
	if rc.ParentID == nil || *rc.ParentID != r.ID {
		t.Fatalf("child parent_id = %v, want %s", rc.ParentID, r.ID)
	}

	before, _, err := env2.WIs.List(ListFilters{Project: "alpha"})
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if _, _, err := env2.WIs.CreateIdempotent(CreateRequest{
		Project: "alpha", Goal: "w140 grandchild", Reporter: env2.UserID,
		ParentID: strPtrTest(rc.ID),
	}); !IsCode(err, api.ErrCoreBadInput) || ErrorReason(err) != "PARENT_DEPTH" {
		t.Fatalf("create grandchild: want CORE-400/PARENT_DEPTH, got %v", err)
	}
	after, _, err := env2.WIs.List(ListFilters{Project: "alpha"})
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(after) != len(before) {
		t.Fatalf("refused grandchild create persisted a row: %d before, %d after", len(before), len(after))
	}
}

func TestBindBundleAndNewChildBothLand(t *testing.T) {
	env := newEnv(t)
	for i := 0; i < 10; i++ {
		parent, _, err := env.WIs.CreateIdempotent(CreateRequest{Project: "alpha", Goal: "w140 race2 parent", Reporter: env.UserID})
		if err != nil {
			t.Fatalf("create parent: %v", err)
		}
		var patchErr, createErr error
		var wg sync.WaitGroup
		start := make(chan struct{})
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			_, patchErr = patchBundle(t, env, parent.ID, strPtrTest("w140-race2-bound"))
		}()
		go func() {
			defer wg.Done()
			<-start
			_, _, createErr = env.WIs.CreateIdempotent(CreateRequest{
				Project: "alpha", Goal: "w140 race2 child", Reporter: env.UserID, ParentID: strPtrTest(parent.ID),
			})
		}()
		close(start)
		wg.Wait()

		if patchErr != nil {
			t.Fatalf("round %d: bind on parent with children must succeed: %v", i, patchErr)
		}
		if createErr != nil {
			t.Fatalf("round %d: create child under bound parent must succeed: %v", i, createErr)
		}
		got, err := env.WIs.Get(parent.ID, GetOptions{})
		if err != nil {
			t.Fatalf("get: %v", err)
		}
		if got.BundleName == nil || *got.BundleName != "w140-race2-bound" {
			t.Fatalf("round %d: the bind did not land: bundle_name = %v", i, got.BundleName)
		}
		children := 0
		kids, _, err := env.WIs.List(ListFilters{Project: "alpha"})
		if err != nil {
			t.Fatalf("list: %v", err)
		}
		for _, k := range kids {
			if k.ParentID != nil && *k.ParentID == parent.ID {
				children++
			}
		}
		if children != 1 {
			t.Fatalf("round %d: children = %d, want 1 (children ∧ bundle coexist now)", i, children)
		}
	}
}

func TestPatchWaitingOnValueDomain(t *testing.T) {
	env := newEnv(t)
	id := mustCreateWI(t, env, "waiting_on value domain", nil, "")

	patch := func(v string) (*WIView, error) {
		return env.WIs.PatchJudged(id, map[string]json.RawMessage{
			"waiting_on": json.RawMessage(`"` + v + `"`),
		}, env.UserID, "")
	}
	for _, live := range []string{"owner", "dependency:demo-bundle"} {
		got, err := patch(live)
		if err != nil {
			t.Fatalf("waiting_on=%q: want accepted, got %v", live, err)
		}
		if got.WaitingOn == nil || *got.WaitingOn != live {
			t.Fatalf("waiting_on=%q did not persist (read back %v)", live, got.WaitingOn)
		}
	}
	for _, dead := range []string{"gate", "runtime:spawn", "runtime:anything"} {
		if _, err := patch(dead); !IsCode(err, api.ErrCoreBadInput) {
			t.Fatalf("waiting_on=%q: want CORE-400, got %v", dead, err)
		}
		got, gerr := env.WIs.Get(id, GetOptions{})
		if gerr != nil {
			t.Fatal(gerr)
		}
		if got.WaitingOn == nil || *got.WaitingOn == dead {
			t.Fatalf("the refused waiting_on=%q persisted (%v)", dead, got.WaitingOn)
		}
	}
	got, err := env.WIs.PatchJudged(id, map[string]json.RawMessage{"waiting_on": json.RawMessage("null")}, env.UserID, "")
	if err != nil {
		t.Fatalf("null clear: %v", err)
	}
	if got.WaitingOn != nil {
		t.Fatalf("null clear left waiting_on=%v", *got.WaitingOn)
	}
}

func TestGoalLimitCountedInRunes(t *testing.T) {
	env := newEnv(t)
	cjk := strings.Repeat("目", 500) // 1500 bytes
	wi, _, err := env.WIs.CreateIdempotent(CreateRequest{
		Project: "alpha", Goal: cjk, Reporter: env.UserID,
	})
	if err != nil {
		t.Fatalf("create with a 500-character (1500-byte) goal refused: %v", err)
	}
	id := wi.ID
	if _, err := env.WIs.PatchJudged(id, map[string]json.RawMessage{"goal": json.RawMessage(`"` + cjk + `"`)}, env.UserID, ""); err != nil {
		t.Fatalf("PATCH with a 500-character goal refused: %v", err)
	}
	long := strings.Repeat("目", 501)
	if _, _, err := env.WIs.CreateIdempotent(CreateRequest{
		Project: "alpha", Goal: long, Reporter: env.UserID,
	}); !IsCode(err, api.ErrCoreBadInput) {
		t.Fatalf("create with a 501-character goal: want CORE-400, got %v", err)
	}
	if _, err := env.WIs.PatchJudged(id, map[string]json.RawMessage{"goal": json.RawMessage(`"` + long + `"`)}, env.UserID, ""); !IsCode(err, api.ErrCoreBadInput) {
		t.Fatalf("PATCH with a 501-character goal: want CORE-400, got %v", err)
	}
}
