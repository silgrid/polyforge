package core

// claimhold_test.go: the project-wide holds a claim meets — a component
// taken by an in-flight work item, a foundational one going first, the
// project's max_running — refuse the claim CLAIM_HELD inside its
// transaction, and the ready queue's items view answers the same reason as
// held_by.

import (
	"fmt"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

type holdEnv struct {
	t   *testing.T
	env *testEnv
	sm  *SessionManager
	lm  *LeaseManager
	n   int
}

func newHoldEnv(t *testing.T) *holdEnv {
	env, sm, lm, _ := factsEnv(t)
	return &holdEnv{t: t, env: env, sm: sm, lm: lm}
}

// wi files an executable work item; with components, its analysis facts.
func (h *holdEnv) wi(goal string, foundational bool, components ...string) string {
	h.t.Helper()
	id := mustCreateExecWI(h.t, h.env, goal, nil, "")
	if components != nil {
		h.n++
		rid := fmt.Sprintf("hold-%d", h.n)
		g, err := h.lm.Acquire(analysisReq(rid, "m1", id))
		if err != nil {
			h.t.Fatal(err)
		}
		if _, err := h.env.WIs.WriteAnalysisFacts(id, factsReq(foundational, components...), h.env.UserID, "m1"); err != nil {
			h.t.Fatal(err)
		}
		if _, err := h.lm.Release(analysisReq(rid, "m1", id), g.Token); err != nil {
			h.t.Fatal(err)
		}
	}
	return id
}

func (h *holdEnv) claim(id string) error {
	h.n++
	if _, err := h.env.DB.Exec(`INSERT OR IGNORE INTO machines(id, last_heartbeat_at, role, operator_id)
		VALUES ('m1', ?1, 'runner', ?2)`, Now(), h.env.UserID); err != nil {
		h.t.Fatal(err)
	}
	_, err := h.sm.Claim(id, api.SessionClaimRequest{SessionID: fmt.Sprintf("%032x", h.n), MachineID: "m1"}, h.env.UserID)
	return err
}

func (h *holdEnv) heldBy() map[string]string {
	h.t.Helper()
	q, err := h.env.WIs.ReadyQueueItems("alpha")
	if err != nil {
		h.t.Fatal(err)
	}
	out := map[string]string{}
	for _, r := range SlimReadyItems(q).Items {
		out[r.ID] = r.HeldBy
	}
	return out
}

func (h *holdEnv) slug(id string) string {
	h.t.Helper()
	v, err := h.env.WIs.Get(id, GetOptions{})
	if err != nil {
		h.t.Fatal(err)
	}
	return v.Slug
}

func wantHeld(t *testing.T, err error, substr string) {
	t.Helper()
	leaseWantErr(t, err, api.ErrCoreConflict, ReasonClaimHeld)
	if !strings.Contains(err.Error(), substr) {
		t.Fatalf("refusal %v does not name %q", err, substr)
	}
}

func TestClaimHoldComponentTakenByAnInFlightWorkItem(t *testing.T) {
	h := newHoldEnv(t)
	a := h.wi("a", false, "app:core")
	b := h.wi("b", false, "app:core", "app:ui")
	c := h.wi("c", false, "app:docs")
	bare := h.wi("never analysed", false)
	if err := h.claim(a); err != nil {
		t.Fatal(err)
	}
	held := h.heldBy()
	if want := "component app:core is taken by " + h.slug(a) + " (running)"; held[b] != want {
		t.Fatalf("b held_by %q, want %q", held[b], want)
	}
	if held[c] != "" || held[bare] != "" {
		t.Fatalf("disjoint rows held: c %q, bare %q", held[c], held[bare])
	}
	wantHeld(t, h.claim(b), h.slug(a))
	if err := h.claim(c); err != nil {
		t.Fatalf("disjoint claim: %v", err)
	}
	if err := h.claim(bare); err != nil {
		t.Fatalf("a work item without components: %v", err)
	}

	// paused still holds its components; done releases them
	if _, err := h.env.DB.Exec(`UPDATE work_items SET status='paused' WHERE id=?1`, a); err != nil {
		t.Fatal(err)
	}
	wantHeld(t, h.claim(b), "(paused)")
	if _, err := h.env.DB.Exec(`UPDATE work_items SET status='done', session_hash=NULL WHERE id=?1`, a); err != nil {
		t.Fatal(err)
	}
	if held := h.heldBy(); held[b] != "" {
		t.Fatalf("b still held after a is done: %q", held[b])
	}
	if err := h.claim(b); err != nil {
		t.Fatalf("b after a is done: %v", err)
	}
}

func TestClaimHoldFoundationalGoesFirst(t *testing.T) {
	h := newHoldEnv(t)
	f := h.wi("foundational", true, "app:core", "app:api")
	n := h.wi("dependent", false, "app:core")
	m := h.wi("elsewhere", false, "app:ui")
	other := h.wi("another foundational", true, "app:api")
	blocker := h.wi("what f waits on", false, "app:core")
	if err := h.env.WIs.AddDependency(blocker, f, api.KindBlocks); err != nil {
		t.Fatal(err)
	}
	held := h.heldBy()
	if want := "foundational " + h.slug(f) + " goes first on component app:core"; held[n] != want {
		t.Fatalf("n held_by %q, want %q", held[n], want)
	}
	if held[m] != "" || held[other] != "" {
		t.Fatalf("held: m %q, another foundational %q", held[m], held[other])
	}
	if held[blocker] != "" {
		t.Fatalf("what the foundational one waits on is held (a deadlock): %q", held[blocker])
	}
	wantHeld(t, h.claim(n), h.slug(f))
	if err := h.claim(m); err != nil {
		t.Fatalf("disjoint claim: %v", err)
	}
	if err := h.claim(blocker); err != nil {
		t.Fatalf("the foundational one's blocker: %v", err)
	}
	// running, the foundational one keeps holding through its components
	if _, err := h.env.DB.Exec(`DELETE FROM wi_dependencies WHERE blocked_wi_id=?1`, f); err != nil {
		t.Fatal(err)
	}
	if _, err := h.env.DB.Exec(`UPDATE work_items SET status='done', session_hash=NULL WHERE id=?1`, blocker); err != nil {
		t.Fatal(err)
	}
	if err := h.claim(f); err != nil {
		t.Fatalf("the foundational one: %v", err)
	}
	wantHeld(t, h.claim(n), "component app:core is taken by "+h.slug(f))
}

func TestClaimHoldMaxRunning(t *testing.T) {
	h := newHoldEnv(t)
	p, err := h.env.Admin.GetProject("alpha")
	if err != nil || p.MaxRunning != DefaultProjectRunning {
		t.Fatalf("a new project's max_running: %+v %v, want %d", p, err, DefaultProjectRunning)
	}
	for _, bad := range []int{0, MaxProjectRunning + 1} {
		_, err := h.env.Admin.PatchProject("alpha", ProjectPatchRequest{MaxRunning: &bad})
		leaseWantErr(t, err, api.ErrCoreBadInput, "")
	}
	two := 2
	if p, err := h.env.Admin.PatchProject("alpha", ProjectPatchRequest{MaxRunning: &two}); err != nil || p.MaxRunning != 2 {
		t.Fatalf("patch: %+v %v", p, err)
	}
	ids := []string{h.wi("one", false), h.wi("two", false), h.wi("three", false, "app:x")}
	for _, id := range ids[:2] {
		if err := h.claim(id); err != nil {
			t.Fatal(err)
		}
	}
	if held := h.heldBy(); held[ids[2]] != "project alpha runs 2 work items, its max_running" {
		t.Fatalf("held_by at the cap: %q", held[ids[2]])
	}
	wantHeld(t, h.claim(ids[2]), "max_running")
	// wrapping still counts, paused does not
	if _, err := h.env.DB.Exec(`UPDATE work_items SET status='wrapping' WHERE id=?1`, ids[0]); err != nil {
		t.Fatal(err)
	}
	wantHeld(t, h.claim(ids[2]), "max_running")
	if _, err := h.env.DB.Exec(`UPDATE work_items SET status='paused' WHERE id=?1`, ids[1]); err != nil {
		t.Fatal(err)
	}
	if err := h.claim(ids[2]); err != nil {
		t.Fatalf("below the cap: %v", err)
	}
}
