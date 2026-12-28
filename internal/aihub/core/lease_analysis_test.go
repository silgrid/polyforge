package core

import (
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
)

func analysisReq(rid, machine, wi string) LeaseRequest {
	return LeaseRequest{Kind: LeaseKindAnalysis, Key: wi, RequestID: rid, MachineID: machine, WorkItemID: wi, OperatorID: "u1"}
}

func leaseHeldExtra(t *testing.T, err error) (machine, rid, expires string) {
	t.Helper()
	leaseWantErr(t, err, api.ErrCoreConflict, "LEASE_HELD")
	var ae *api.Error
	errors.As(err, &ae)
	var x struct {
		MachineID string `json:"machine_id"`
		RequestID string `json:"request_id"`
		ExpiresAt string `json:"expires_at"`
	}
	if err := json.Unmarshal(ae.Extra, &x); err != nil {
		t.Fatalf("LEASE_HELD extra: %v (%s)", err, ae.Extra)
	}
	return x.MachineID, x.RequestID, x.ExpiresAt
}

func TestLeaseAnalysisRegisterIsExclusive(t *testing.T) {
	m, db, _ := newLeaseEnv(t)
	for round := 0; round < 50; round++ {
		wi := fmt.Sprintf("wi_race_%02d", round)
		start := make(chan struct{})
		var wg sync.WaitGroup
		grants := make([]*LeaseGrant, 2)
		errs := make([]error, 2)
		for i := 0; i < 2; i++ {
			wg.Add(1)
			go func(i int) {
				defer wg.Done()
				<-start
				grants[i], errs[i] = m.Acquire(analysisReq(fmt.Sprintf("redo_%02d_%d", round, i), fmt.Sprintf("m%d", i+1), wi))
			}(i)
		}
		close(start)
		wg.Wait()
		won, lost := -1, -1
		for i := 0; i < 2; i++ {
			if errs[i] == nil {
				if grants[i].Status != LeaseStatusGranted || !leaseTokenShape.MatchString(grants[i].Token) {
					t.Fatalf("round %d: caller %d = %+v, want a granted token", round, i, grants[i])
				}
				won = i
			} else {
				lost = i
			}
		}
		if won < 0 || lost < 0 {
			t.Fatalf("round %d: want exactly one winner, errs=%v", round, errs)
		}
		machine, rid, expires := leaseHeldExtra(t, errs[lost])
		if machine != fmt.Sprintf("m%d", won+1) || rid != grants[won].RequestID || expires != grants[won].ExpiresAt {
			t.Fatalf("round %d: loser names %s/%s/%s, want the winner %s/%s/%s",
				round, machine, rid, expires, fmt.Sprintf("m%d", won+1), grants[won].RequestID, grants[won].ExpiresAt)
		}
	}
	var waiters int
	if err := db.QueryRow(`SELECT COUNT(*) FROM lease_waiters WHERE kind=?1`, LeaseKindAnalysis).Scan(&waiters); err != nil {
		t.Fatal(err)
	}
	if waiters != 0 {
		t.Fatalf("an analysis loser must never queue: %d waiter rows", waiters)
	}
	_, err := m.Acquire(analysisReq("redo_again", "m1", "wi_race_00"))
	leaseHeldExtra(t, err)
	for _, wi := range []string{"wi_a", "wi_b"} {
		if g := mustLeaseAcquire(t, m, analysisReq("ana_"+wi, "m2", wi)); g.Status != LeaseStatusGranted {
			t.Fatalf("%s: %+v, want granted", wi, g)
		}
	}
}

func TestLeaseAnalysisExpiry(t *testing.T) {
	m, _, clk := newLeaseEnv(t)
	ttl := DefaultLeaseKinds()[LeaseKindAnalysis].TTL
	if ttl != 300*time.Second {
		t.Fatalf("analysis TTL = %s, want the decided 300 s", ttl)
	}
	r1 := analysisReq("redo_r1", "m1", "wi_x")
	g1 := mustLeaseAcquire(t, m, r1)

	clk.Advance(ttl - time.Nanosecond)
	rn, err := m.Renew(r1, g1.Token)
	if err != nil {
		t.Fatalf("renew before expiry: %v", err)
	}
	if want := stamp(leaseBase.Add(2*ttl - time.Nanosecond).UnixNano()); rn.ExpiresAt != want {
		t.Fatalf("renewed expiry = %s, want %s", rn.ExpiresAt, want)
	}
	clk.Advance(ttl - time.Nanosecond)
	_, err = m.Acquire(analysisReq("redo_r2", "m2", "wi_x"))
	leaseHeldExtra(t, err)
	clk.Advance(time.Nanosecond)
	r2 := analysisReq("redo_r2b", "m2", "wi_x")
	g2 := mustLeaseAcquire(t, m, r2)
	if g2.Status != LeaseStatusGranted || g2.Token == g1.Token {
		t.Fatalf("m2 after expiry = %+v, want a fresh grant", g2)
	}
	if _, err := m.Renew(r1, g1.Token); err == nil {
		t.Fatalf("the superseded round renewed")
	}
	if _, err := m.Release(r1, g1.Token); err == nil {
		t.Fatalf("the superseded round's token released the new round")
	}
	if _, err := m.Release(r1, ""); err == nil {
		t.Fatalf("the superseded round's request id released the new round")
	}
	if _, err := m.Renew(r2, g2.Token); err != nil {
		t.Fatalf("the new round must still hold: %v", err)
	}
}

func fenceEnv(t *testing.T) (*testEnv, *LeaseManager, *fakeClock, string) {
	t.Helper()
	env := newEnv(t)
	clk := &fakeClock{t: leaseBase}
	lm := NewLeaseManager(env.DB)
	lm.SetClock(clk.Now)
	env.WIs.SetLeases(lm)
	wi := mustCreateExecWI(t, env, "fence", nil, "")
	return env, lm, clk, wi
}

func fencedPatch(env *testEnv, wi, content string, fence LeaseFence, expected string) error {
	fields := map[string]json.RawMessage{}
	fields["content"], _ = json.Marshal(content)
	fields["lease_fence"], _ = json.Marshal(fence)
	if expected != "" {
		fields["expected_updated_at"], _ = json.Marshal(expected)
	}
	_, err := env.WIs.PatchJudged(wi, fields, env.UserID, "")
	return err
}

func wiBytes(t *testing.T, env *testEnv, wi string) (string, string) {
	t.Helper()
	var content *string
	var updated string
	if err := env.DB.QueryRow(`SELECT content, updated_at FROM work_items WHERE id=?1`, wi).Scan(&content, &updated); err != nil {
		t.Fatal(err)
	}
	if content == nil {
		return "", updated
	}
	return *content, updated
}

func TestLeaseFenceRefusesStaleRound(t *testing.T) {
	env, lm, clk, wi := fenceEnv(t)
	g1, err := lm.Acquire(analysisReq("redo_f1", "m1", wi))
	if err != nil {
		t.Fatal(err)
	}
	f1 := LeaseFence{Kind: LeaseKindAnalysis, RequestID: "redo_f1", Token: g1.Token}
	_, read := wiBytes(t, env, wi)
	if err := fencedPatch(env, wi, "draft one", f1, read); err != nil {
		t.Fatalf("the current round's write: %v", err)
	}
	if c, _ := wiBytes(t, env, wi); c != "draft one" {
		t.Fatalf("content = %q, want draft one", c)
	}
	leaseWantErr(t, fencedPatch(env, wi, "stale read", f1, read), api.ErrCoreConflict, "CONTENT_STALE")
	leaseWantErr(t, fencedPatch(env, wi, "forged", LeaseFence{Kind: LeaseKindAnalysis, RequestID: "redo_f1", Token: "00"}, ""),
		api.ErrAuthForbidden, "LEASE_TOKEN_MISMATCH")

	refused := func(label string, f LeaseFence) {
		t.Helper()
		before, stampBefore := wiBytes(t, env, wi)
		_, read := wiBytes(t, env, wi)
		leaseWantErr(t, fencedPatch(env, wi, "late write: "+label, f, read), api.ErrCoreConflict, "LEASE_LOST")
		after, stampAfter := wiBytes(t, env, wi)
		if after != before || stampAfter != stampBefore {
			t.Fatalf("%s: the refused write changed the ticket (%q/%s → %q/%s)", label, before, stampBefore, after, stampAfter)
		}
	}

	clk.Advance(300 * time.Second)
	refused("expired", f1)
	g2, err := lm.Acquire(analysisReq("redo_f2", "m2", wi))
	if err != nil {
		t.Fatal(err)
	}
	f2 := LeaseFence{Kind: LeaseKindAnalysis, RequestID: "redo_f2", Token: g2.Token}
	refused("superseded", f1)
	if err := fencedPatch(env, wi, "draft two", f2, ""); err != nil {
		t.Fatalf("the new round's write: %v", err)
	}
	if _, err := lm.Release(analysisReq("redo_f2", "m2", wi), g2.Token); err != nil {
		t.Fatal(err)
	}
	refused("released", f2)
	other := mustCreateExecWI(t, env, "other", nil, "")
	g3, err := lm.Acquire(analysisReq("redo_f3", "m1", other))
	if err != nil {
		t.Fatal(err)
	}
	refused("another ticket's round", LeaseFence{Kind: LeaseKindAnalysis, RequestID: "redo_f3", Token: g3.Token})
	fields := map[string]json.RawMessage{"content": json.RawMessage(`"owner edit"`)}
	if _, err := env.WIs.PatchJudged(wi, fields, env.UserID, ""); err != nil {
		t.Fatalf("an unfenced write: %v", err)
	}
	leaseWantErr(t, fencedPatch(env, wi, "x", LeaseFence{Kind: LeaseKindAnalysis}, ""), api.ErrCoreBadInput, "LEASE_BAD_REQUEST")
}

// The analysis round sits in the same leases table the landing kind reads, as
// an older AIHub does after a rollback.
func TestLeaseAnalysisInvisibleToLanding(t *testing.T) {
	m, _, _ := newLeaseEnv(t)
	mustLeaseAcquire(t, m, analysisReq("redo_side", "m1", "alpha#1"))
	g := mustLeaseAcquire(t, m, leaseReq("r-land", "github.com/o/app\nmain", "m2", "alpha#1"))
	if g.Status != LeaseStatusGranted {
		t.Fatalf("landing beside an analysis round = %+v, want granted", g)
	}
	p, err := m.LandingSnapshots([]string{"alpha#1"})
	if err != nil || p["alpha#1"].State != api.LeaseNone {
		t.Fatalf("landing projection = %+v %v, want none", p["alpha#1"], err)
	}
}
