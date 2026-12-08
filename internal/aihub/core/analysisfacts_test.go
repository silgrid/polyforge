package core

// analysisfacts_test.go: the two analysis facts (components, foundational)
// are written by the machine holding the ticket's analysis lease only.
// Every other attrs write path refuses either key; the ready queue's items
// view carries them.

import (
	"encoding/json"
	"fmt"
	"reflect"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
)

func factsEnv(t *testing.T) (*testEnv, *SessionManager, *LeaseManager, *fakeClock) {
	t.Helper()
	env, sm := sessionEnv(t)
	clk := &fakeClock{t: time.Now().UTC()}
	lm := NewLeaseManager(env.DB)
	lm.SetClock(clk.Now)
	env.WIs.SetLeases(lm)
	return env, sm, lm, clk
}

func factsReq(foundational bool, components ...string) AnalysisFactsWrite {
	if components == nil {
		components = []string{}
	}
	return AnalysisFactsWrite{Components: components, Foundational: &foundational}
}

func TestAnalysisFactsKeysRefusedOutsideTheirRoute(t *testing.T) {
	env, sm, _, _ := factsEnv(t)
	for _, key := range []string{AnalysisComponentsKey, AnalysisFoundationalKey} {
		value := map[string]any{AnalysisComponentsKey: []any{"app:core"}, AnalysisFoundationalKey: true}[key]

		_, err := env.WIs.Create(CreateRequest{Project: "alpha", Goal: "planted at create", Attrs: map[string]any{key: value}, Reporter: env.UserID, Priority: api.PriorityNormal})
		leaseWantErr(t, err, api.ErrCoreBadInput, ReasonAnalysisFactsReserved)

		id := mustCreateExecWI(t, env, "attrs "+key, nil, "")
		raw, _ := json.Marshal(value)
		_, err = env.WIs.WriteAttr(id, attrsReq(key, string(raw), nil), env.UserID, "m1")
		leaseWantErr(t, err, api.ErrCoreBadInput, ReasonAnalysisFactsReserved)
		// deleting one is a write of it too
		_, err = env.WIs.WriteAttr(id, attrsReq(key, "null", nil), env.UserID, "m1")
		leaseWantErr(t, err, api.ErrCoreBadInput, ReasonAnalysisFactsReserved)

		secret := fmt.Sprintf("%032x", len(key))
		held := mustCreateExecWI(t, env, "session end "+key, nil, "")
		mustSessionClaim(t, sm, env, held, secret)
		err = endDone(sm, held, api.SessionEndRequest{SessionID: secret, Status: api.StatusDone, Attrs: map[string]any{key: value}}, env.UserID)
		leaseWantErr(t, err, api.ErrCoreBadInput, ReasonAnalysisFactsReserved)
		wi, err := env.WIs.Get(held, GetOptions{})
		if err != nil {
			t.Fatal(err)
		}
		if _, has := wi.Attrs[key]; has {
			t.Fatalf("session end planted %s: %v", key, wi.Attrs)
		}
	}
}

func TestAnalysisFactsOnlyFromTheAnalysisLeaseHolder(t *testing.T) {
	env, _, lm, clk := factsEnv(t)
	id := mustCreateExecWI(t, env, "analysed", nil, "")
	req := factsReq(true, "app:ui", "app:core", "app:ui")

	// no round at all
	_, err := env.WIs.WriteAnalysisFacts(id, req, env.UserID, "m1")
	leaseWantErr(t, err, api.ErrCoreConflict, ReasonAnalysisLeaseNotHeld)

	// another machine holds the round
	if _, err := lm.Acquire(analysisReq("r-m2", "m2", id)); err != nil {
		t.Fatal(err)
	}
	_, err = env.WIs.WriteAnalysisFacts(id, req, env.UserID, "m1")
	leaseWantErr(t, err, api.ErrCoreConflict, ReasonAnalysisLeaseNotHeld)

	// the holder writes; the list is deduplicated and sorted
	wi, err := env.WIs.WriteAnalysisFacts(id, req, env.UserID, "m2")
	if err != nil {
		t.Fatalf("the holder's write: %v", err)
	}
	if got := wi.Attrs[AnalysisComponentsKey]; !reflect.DeepEqual(got, []any{"app:core", "app:ui"}) || wi.Attrs[AnalysisFoundationalKey] != true {
		t.Fatalf("after the write: %v", wi.Attrs)
	}
	events, err := env.WIs.Events(id)
	if err != nil {
		t.Fatal(err)
	}
	var seen bool
	for _, e := range events {
		if e.Type == "analysis_facts_written" {
			seen = true
		}
	}
	if !seen {
		t.Fatalf("no analysis_facts_written event: %+v", events)
	}

	// the round expired: its machine writes no more
	clk.Advance(301 * time.Second)
	_, err = env.WIs.WriteAnalysisFacts(id, factsReq(false), env.UserID, "m2")
	leaseWantErr(t, err, api.ErrCoreConflict, ReasonAnalysisLeaseNotHeld)

	// a lease on another ticket counts for that ticket only
	other := mustCreateExecWI(t, env, "other", nil, "")
	if _, err := lm.Acquire(analysisReq("r-other", "m3", other)); err != nil {
		t.Fatal(err)
	}
	_, err = env.WIs.WriteAnalysisFacts(id, factsReq(false), env.UserID, "m3")
	leaseWantErr(t, err, api.ErrCoreConflict, ReasonAnalysisLeaseNotHeld)
}

func TestAnalysisFactsBodyShape(t *testing.T) {
	env, _, lm, _ := factsEnv(t)
	id := mustCreateExecWI(t, env, "shapes", nil, "")
	if _, err := lm.Acquire(analysisReq("r-1", "m1", id)); err != nil {
		t.Fatal(err)
	}
	many := make([]string, 0, MaxAnalysisComponents+1)
	for i := 0; i <= MaxAnalysisComponents; i++ {
		many = append(many, fmt.Sprintf("app:c%02d", i))
	}
	for name, req := range map[string]AnalysisFactsWrite{
		"no foundational":     {Components: []string{"app:core"}},
		"no components":       {Foundational: factsReq(true).Foundational},
		"no colon":            factsReq(false, "core"),
		"empty component":     factsReq(false, "app:"),
		"two colons":          factsReq(false, "app:core:x"),
		"a space":             factsReq(false, "app:co re"),
		"too many components": factsReq(false, many...),
		"a control character": factsReq(false, "app:co\x01re"),
		"an overlong one":     factsReq(false, "app:"+string(make([]byte, 200))),
	} {
		if _, err := env.WIs.WriteAnalysisFacts(id, req, env.UserID, "m1"); err == nil {
			t.Fatalf("%s: accepted", name)
		} else {
			leaseWantErr(t, err, api.ErrCoreBadInput, "")
		}
	}
	// 32 distinct after deduplication is within the cap; an empty list is a fact too
	dup := append(append([]string{}, many[:MaxAnalysisComponents]...), many[0])
	if _, err := env.WIs.WriteAnalysisFacts(id, factsReq(false, dup...), env.UserID, "m1"); err != nil {
		t.Fatalf("32 distinct: %v", err)
	}
	wi, err := env.WIs.WriteAnalysisFacts(id, factsReq(false), env.UserID, "m1")
	if err != nil {
		t.Fatalf("empty list: %v", err)
	}
	if got := wi.Attrs[AnalysisComponentsKey]; !reflect.DeepEqual(got, []any{}) || wi.Attrs[AnalysisFoundationalKey] != false {
		t.Fatalf("after an empty write: %v", wi.Attrs)
	}
}

func TestAnalysisFactsRideTheReadyRow(t *testing.T) {
	env, _, lm, _ := factsEnv(t)
	analysed := mustCreateExecWI(t, env, "analysed", nil, "")
	bare := mustCreateExecWI(t, env, "bare", nil, "")
	if _, err := lm.Acquire(analysisReq("r-1", "m1", analysed)); err != nil {
		t.Fatal(err)
	}
	if _, err := env.WIs.WriteAnalysisFacts(analysed, factsReq(true, "app:core"), env.UserID, "m1"); err != nil {
		t.Fatal(err)
	}
	q, err := env.WIs.ReadyQueueItems("alpha")
	if err != nil {
		t.Fatal(err)
	}
	rows := map[string]ReadyRow{}
	for _, r := range SlimReadyItems(q).Items {
		rows[r.ID] = r
	}
	if r := rows[analysed]; !reflect.DeepEqual(r.Components, []string{"app:core"}) || !r.Foundational {
		t.Fatalf("analysed row: components %v foundational %v", r.Components, r.Foundational)
	}
	if r, ok := rows[bare]; !ok || r.Components != nil || r.Foundational {
		t.Fatalf("bare row: %+v (present %v)", r, ok)
	}
	b, _ := json.Marshal(rows[bare])
	var wire map[string]any
	_ = json.Unmarshal(b, &wire)
	if c, has := wire["components"]; !has || c != nil || wire["foundational"] != false {
		t.Fatalf("bare row on the wire: components %v foundational %v", wire["components"], wire["foundational"])
	}
}
