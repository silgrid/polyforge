// carries: internal/aihub/core/settle.go, internal/aihub/core/workitem.go, internal/aihub/core/session.go

package core

// cascade_tx_test.go — a ready work item whose `blocks` blocker failed or
// was canceled can never start: the hub moves it to needs_owner, with a
// comment naming the ways on, in the transaction that closed the blocker
// (or that moved the dependent into ready). Only ready dependents move; a
// done blocker releases; racing closes move a dependent once.

import (
	"encoding/json"
	"strings"
	"sync"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

func ctStatus(t *testing.T, env *testEnv, id string) string {
	t.Helper()
	wi, err := env.WIs.Get(id, GetOptions{})
	if err != nil {
		t.Fatalf("get %s: %v", id, err)
	}
	return wi.Status
}

// ctMoves answers the status_changed ready→needs_owner events of id.
func ctMoves(t *testing.T, env *testEnv, id string) []Event {
	t.Helper()
	evs, err := env.WIs.Events(id)
	if err != nil {
		t.Fatal(err)
	}
	var out []Event
	for _, e := range evs {
		if e.Type != "status_changed" {
			continue
		}
		var p map[string]any
		if err := json.Unmarshal(e.Payload, &p); err != nil {
			t.Fatal(err)
		}
		if p["from"] == api.StatusReady && p["to"] == api.StatusNeedsOwner {
			out = append(out, e)
		}
	}
	return out
}

func ctDep(t *testing.T, env *testEnv, blocker, blocked string) {
	t.Helper()
	if err := env.WIs.AddDependency(blocker, blocked, api.KindBlocks); err != nil {
		t.Fatalf("dep %s→%s: %v", blocker, blocked, err)
	}
}

func TestCascadeMovesReadyDependentsInTheClosingTransaction(t *testing.T) {
	env, m := sessionEnv(t)
	blocker := mustCreateExecWI(t, env, "blocker", nil, "")
	ready := mustCreateExecWI(t, env, "ready dependent", nil, "")
	draft, err := env.WIs.Create(CreateRequest{Project: "alpha", Goal: "draft dependent", Reporter: env.UserID, BundleName: strPtrTest("demo-bundle")})
	if err != nil {
		t.Fatal(err)
	}
	ctDep(t, env, blocker, ready)
	ctDep(t, env, blocker, draft.ID)
	if _, err := env.WIs.Cancel(blocker, env.UserIDB, api.CancelRequest{}); err != nil {
		t.Fatalf("cancel blocker: %v", err)
	}
	if got := ctStatus(t, env, ready); got != api.StatusNeedsOwner {
		t.Fatalf("ready dependent of a canceled blocker: status %s, want needs_owner", got)
	}
	wi, _ := env.WIs.Get(ready, GetOptions{})
	if wi.WaitingOn == nil || *wi.WaitingOn != "owner" {
		t.Fatalf("a cascaded work item waits on the owner, got %v", wi.WaitingOn)
	}
	if got := ctStatus(t, env, draft.ID); got != api.StatusDraft {
		t.Fatalf("a draft dependent is not moved, got %s", got)
	}
	moves := ctMoves(t, env, ready)
	if len(moves) != 1 || moves[0].Actor != "" || !strings.Contains(string(moves[0].Payload), "前置票取消或失败") {
		t.Fatalf("one system move carrying the trigger, got %+v", moves)
	}
	cs, err := env.WIs.Comments(ready)
	if err != nil {
		t.Fatal(err)
	}
	bslug, dslug := pwSlug(t, env, blocker), pwSlug(t, env, ready)
	if len(cs) != 1 || cs[0].Author != env.UserIDB ||
		!strings.Contains(cs[0].Body, bslug+"（已取消）") || !strings.Contains(cs[0].Body, "pf cancel "+dslug) ||
		!strings.Contains(cs[0].Body, "pf file dep rm <前置> "+dslug) {
		t.Fatalf("one comment by the closer naming the blocker and the ways on, got %+v", cs)
	}
	if !strings.Contains(cs[0].Body, "等你确认") || !strings.Contains(cs[0].Body, "pf file review "+dslug+" --content") ||
		strings.Contains(cs[0].Body, "analysis answer") {
		t.Fatalf("the comment must send a changed plan to pf file review, got %q", cs[0].Body)
	}

	// A failed session end cascades the same way.
	b2 := mustCreateExecWI(t, env, "blocker two", nil, "")
	d2 := mustCreateExecWI(t, env, "dependent two", nil, "")
	ctDep(t, env, b2, d2)
	pwEnd(t, m, env, b2, "c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1", api.StatusFailed)
	if got := ctStatus(t, env, d2); got != api.StatusNeedsOwner {
		t.Fatalf("dependent of a failed blocker: status %s, want needs_owner", got)
	}
	cs, _ = env.WIs.Comments(d2)
	if len(cs) != 1 || !strings.Contains(cs[0].Body, pwSlug(t, env, b2)+"（失败）") {
		t.Fatalf("the comment names the failed blocker, got %+v", cs)
	}

	// A done blocker releases: nothing moves.
	b3 := mustCreateExecWI(t, env, "blocker three", nil, "")
	d3 := mustCreateExecWI(t, env, "dependent three", nil, "")
	ctDep(t, env, b3, d3)
	pwEnd(t, m, env, b3, "c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2", api.StatusDone)
	if got := ctStatus(t, env, d3); got != api.StatusReady {
		t.Fatalf("dependent of a done blocker: status %s, want ready", got)
	}
}

// A work item moved into ready while a blocker cannot finish goes
// straight back to needs_owner; removing the edge first lets it stay.
func TestCascadeOnEnteringReady(t *testing.T) {
	env := newEnv(t)
	blocker := mustCreateExecWI(t, env, "blocker", nil, "")
	dep := mustCreateExecWI(t, env, "dependent", nil, "")
	ctDep(t, env, blocker, dep)
	if _, err := env.WIs.Cancel(blocker, env.UserID, api.CancelRequest{}); err != nil {
		t.Fatal(err)
	}
	if got := ctStatus(t, env, dep); got != api.StatusNeedsOwner {
		t.Fatalf("status %s, want needs_owner", got)
	}
	wi, err := env.WIs.Transition(dep, env.UserID, api.TransitionRequest{From: api.StatusNeedsOwner, To: api.StatusReady})
	if err != nil {
		t.Fatalf("confirm: %v", err)
	}
	if wi.Status != api.StatusNeedsOwner || len(ctMoves(t, env, dep)) != 2 {
		t.Fatalf("a confirm past a dead blocker moves back at once: status %s, moves %d", wi.Status, len(ctMoves(t, env, dep)))
	}
	if err := env.WIs.RemoveDependency(blocker, dep, api.KindBlocks); err != nil {
		t.Fatal(err)
	}
	wi, err = env.WIs.Transition(dep, env.UserID, api.TransitionRequest{From: api.StatusNeedsOwner, To: api.StatusReady})
	if err != nil || wi.Status != api.StatusReady {
		t.Fatalf("with the edge removed the confirm holds: %v %v", err, wi)
	}
}

// Two hosts closing two blockers of one dependent at once move it once,
// with one comment.
func TestCascadeRacingClosesMoveOnce(t *testing.T) {
	env, m := sessionEnv(t)
	b1 := mustCreateExecWI(t, env, "blocker one", nil, "")
	b2 := mustCreateExecWI(t, env, "blocker two", nil, "")
	dep := mustCreateExecWI(t, env, "dependent", nil, "")
	ctDep(t, env, b1, dep)
	ctDep(t, env, b2, dep)
	secret := "d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1"
	mustSessionClaim(t, m, env, b2, secret)
	var wg sync.WaitGroup
	errs := make([]error, 2)
	wg.Add(2)
	go func() {
		defer wg.Done()
		_, errs[0] = env.WIs.Cancel(b1, env.UserID, api.CancelRequest{})
	}()
	go func() {
		defer wg.Done()
		errs[1] = m.End(b2, api.SessionEndRequest{SessionID: secret, Status: api.StatusFailed}, env.UserIDB)
	}()
	wg.Wait()
	if errs[0] != nil || errs[1] != nil {
		t.Fatalf("closes: %v", errs)
	}
	cs, _ := env.WIs.Comments(dep)
	if got := ctStatus(t, env, dep); got != api.StatusNeedsOwner || len(ctMoves(t, env, dep)) != 1 || len(cs) != 1 {
		t.Fatalf("one move and one comment: status %s, moves %d, comments %d", got, len(ctMoves(t, env, dep)), len(cs))
	}
}
