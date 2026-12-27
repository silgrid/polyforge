// carries: internal/aihub/core/settle.go, internal/aihub/core/workitem.go, internal/aihub/core/session.go

package core

// parent_close_tx_test.go — a ready parent with no lane whose children
// all finished, none failed, is closed done by the hub in the transaction
// that closed its last child (or detached its last open or failed one, or
// moved it into ready), its note one line per child. A failed child, a
// parent not ready or a lane-bound parent stays for a person or its daemon;
// racing closes close the parent once.

import (
	"encoding/json"
	"strings"
	"sync"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

// pcParent files an unbound parent and moves it to ready.
func pcParent(t *testing.T, env *testEnv, goal string) string {
	t.Helper()
	wi, err := env.WIs.Create(CreateRequest{Project: "alpha", Goal: goal, Reporter: env.UserID})
	if err != nil {
		t.Fatalf("create parent: %v", err)
	}
	mustReady(t, env, wi.ID)
	return wi.ID
}

// pcCloses answers the work_item_closed events of id.
func pcCloses(t *testing.T, env *testEnv, id string) []Event {
	t.Helper()
	evs, err := env.WIs.Events(id)
	if err != nil {
		t.Fatal(err)
	}
	var out []Event
	for _, e := range evs {
		if e.Type == "work_item_closed" {
			out = append(out, e)
		}
	}
	return out
}

func pcNote(t *testing.T, e Event) string {
	t.Helper()
	var p map[string]any
	if err := json.Unmarshal(e.Payload, &p); err != nil {
		t.Fatal(err)
	}
	if p["status"] != api.StatusDone {
		t.Fatalf("close payload %s", e.Payload)
	}
	s, _ := p["note"].(string)
	return s
}

func TestParentClosesWithItsLastChild(t *testing.T) {
	env, m := sessionEnv(t)
	p := pcParent(t, env, "plan")
	c1 := pwChild(t, env, p, "child one")
	c2 := pwChild(t, env, p, "child two")
	mustSessionClaim(t, m, env, c1, "e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1")
	if err := endDone(m, c1, api.SessionEndRequest{SessionID: "e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1", Status: api.StatusDone,
		Attrs: map[string]any{"wrap_report": map[string]any{"conclusion": "landed the first half\nmore detail"}}}, env.UserID); err != nil {
		t.Fatalf("end c1: %v", err)
	}
	if got := ctStatus(t, env, p); got != api.StatusReady {
		t.Fatalf("a parent with an open child stays ready, got %s", got)
	}
	if _, err := env.WIs.Cancel(c2, env.UserIDB, api.CancelRequest{}); err != nil {
		t.Fatal(err)
	}
	if got := ctStatus(t, env, p); got != api.StatusDone {
		t.Fatalf("all children finished, none failed: parent %s, want done", got)
	}
	closes := pcCloses(t, env, p)
	if len(closes) != 1 || closes[0].Actor != "" {
		t.Fatalf("one system close, got %+v", closes)
	}
	note := pcNote(t, closes[0])
	s1, s2 := pwSlug(t, env, c1), pwSlug(t, env, c2)
	if !strings.Contains(note, "2 张子票都已结束（canceled 1、done 1）") ||
		!strings.Contains(note, "- "+s1+" child one（done）：landed the first half\n") ||
		!strings.HasSuffix(note, "- "+s2+" child two（canceled）") || strings.Contains(note, "定时任务") {
		t.Fatalf("note sums the children up, got %q", note)
	}
	wi, _ := env.WIs.Get(p, GetOptions{})
	if wi.ClosedAt == nil {
		t.Fatalf("closed_at is set")
	}
}

func TestParentLeftAloneWhenItMustNotClose(t *testing.T) {
	env, m := sessionEnv(t)
	// A failed child leaves the parent to a person.
	p := pcParent(t, env, "plan")
	c1 := pwChild(t, env, p, "fails")
	c2 := pwChild(t, env, p, "done")
	pwEnd(t, m, env, c1, "f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1", api.StatusFailed)
	pwEnd(t, m, env, c2, "f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2", api.StatusDone)
	if got := ctStatus(t, env, p); got != api.StatusReady {
		t.Fatalf("a failed child keeps the parent ready, got %s", got)
	}
	// A parent not ready stays where it is.
	d, err := env.WIs.Create(CreateRequest{Project: "alpha", Goal: "draft plan", Reporter: env.UserID})
	if err != nil {
		t.Fatal(err)
	}
	dc := pwChild(t, env, d.ID, "child of draft")
	if _, err := env.WIs.Cancel(dc, env.UserID, api.CancelRequest{}); err != nil {
		t.Fatal(err)
	}
	if got := ctStatus(t, env, d.ID); got != api.StatusDraft {
		t.Fatalf("a draft parent stays draft, got %s", got)
	}
	// Moving it to ready with every child finished closes it.
	wi, err := env.WIs.Transition(d.ID, env.UserID, api.TransitionRequest{From: api.StatusDraft, To: api.StatusReady})
	if err != nil || wi.Status != api.StatusDone {
		t.Fatalf("a parent entering ready with its children finished closes: %v %+v", err, wi)
	}
	// A lane-bound parent runs its own workflow: never closed here.
	b := mustCreateExecWI(t, env, "bound plan", nil, "")
	bc := pwChild(t, env, b, "child of bound")
	if _, err := env.WIs.Cancel(bc, env.UserID, api.CancelRequest{}); err != nil {
		t.Fatal(err)
	}
	if got := ctStatus(t, env, b); got != api.StatusReady {
		t.Fatalf("a bound parent stays ready, got %s", got)
	}
}

// Detaching the child that held an unbound ready parent back closes it, as
// that child finishing would have.
func TestParentClosesWhenItsLastOpenChildIsDetached(t *testing.T) {
	env, m := sessionEnv(t)
	unbound := func() string { return pcParent(t, env, "plan") }
	bound := func() string { return mustCreateExecWI(t, env, "bound plan", nil, "") }
	draft := func(p string) string {
		wi, err := env.WIs.Create(CreateRequest{Project: "alpha", Goal: "draft child", Reporter: env.UserID, ParentID: strPtrTest(p)})
		if err != nil {
			t.Fatalf("create draft child: %v", err)
		}
		return wi.ID
	}
	ended := func(secret, status string) func(p string) string {
		return func(p string) string {
			id := pwChild(t, env, p, status+" child")
			pwEnd(t, m, env, id, strings.Repeat(secret, 16), status)
			return id
		}
	}
	for _, tc := range []struct {
		name     string
		parent   func() string
		detached func(p string) string
		siblings []func(p string) string
		want     string
	}{
		{"a draft child", unbound, draft, []func(string) string{ended("a1", api.StatusDone)}, api.StatusDone},
		{"a failed child", unbound, ended("b1", api.StatusFailed), []func(string) string{ended("b2", api.StatusDone)}, api.StatusDone},
		{"another child still open", unbound, draft, []func(string) string{ended("c1", api.StatusDone), draft}, api.StatusReady},
		{"a bound parent", bound, draft, []func(string) string{ended("d1", api.StatusDone)}, api.StatusReady},
		{"the only child", unbound, draft, nil, api.StatusReady},
	} {
		p := tc.parent()
		child := tc.detached(p)
		for _, sibling := range tc.siblings {
			sibling(p)
		}
		if got := ctStatus(t, env, p); got != api.StatusReady {
			t.Fatalf("%s: the parent is %s before the detach, want ready", tc.name, got)
		}
		if _, err := pwPatchParent(env, child, `null`); err != nil {
			t.Fatalf("%s: detach: %v", tc.name, err)
		}
		if got := ctStatus(t, env, p); got != tc.want {
			t.Errorf("%s detached: the parent is %s, want %s", tc.name, got, tc.want)
		}
	}
}

// Two hosts closing the last two children at once close the parent once.
func TestParentRacingClosesCloseOnce(t *testing.T) {
	env, m := sessionEnv(t)
	p := pcParent(t, env, "plan")
	c1 := pwChild(t, env, p, "one")
	c2 := pwChild(t, env, p, "two")
	secret := "a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9"
	mustSessionClaim(t, m, env, c2, secret)
	if err := m.End(c2, api.SessionEndRequest{SessionID: secret, Status: api.StatusWrapping}, env.UserID); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	errs := make([]error, 2)
	wg.Add(2)
	go func() {
		defer wg.Done()
		_, errs[0] = env.WIs.Cancel(c1, env.UserID, api.CancelRequest{})
	}()
	go func() {
		defer wg.Done()
		errs[1] = m.End(c2, api.SessionEndRequest{SessionID: secret, Status: api.StatusDone}, env.UserIDB)
	}()
	wg.Wait()
	if errs[0] != nil || errs[1] != nil {
		t.Fatalf("closes: %v", errs)
	}
	if got := ctStatus(t, env, p); got != api.StatusDone || len(pcCloses(t, env, p)) != 1 {
		t.Fatalf("one close: status %s, closes %d", got, len(pcCloses(t, env, p)))
	}
}
