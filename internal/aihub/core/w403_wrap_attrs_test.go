package core

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

// landedHandoff is the develop lane's record for the integration lane, as the
// wrap carries it.
func landedHandoff(pr string) map[string]any {
	head, merge := strings.Repeat("a", 40), strings.Repeat("c", 40)
	return map[string]any{"state": "landed",
		"repos":         []any{map[string]any{"repo": "app", "pr": pr, "head": head, "light_verified_head": head, "merge_commit": merge}},
		"merge_commits": map[string]any{"app": []any{merge}}}
}

func TestWrappedEndMergesAttrs(t *testing.T) {
	env, m := sessionEnv(t)
	secret := "0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d"
	id := mustCreateExecWI(t, env, "publish goal", map[string]any{"assignee": "u_1"}, "")
	mustSessionClaim(t, m, env, id, secret)
	if err := m.End(id, api.SessionEndRequest{SessionID: secret, Status: api.StatusParked,
		Attrs: map[string]any{"integration": map[string]any{"state": "landed"}}}, env.UserID); !IsCode(err, api.ErrCoreBadInput) {
		t.Fatalf("attrs on a parked end must be refused: %v", err)
	}
	if err := m.End(id, api.SessionEndRequest{SessionID: secret, Status: api.StatusDone,
		Attrs: map[string]any{parkedSealKey: map[string]any{"head": "x"}}}, env.UserID); !IsCode(err, api.ErrCoreBadInput) {
		t.Fatalf("the Core-owned parked_seal key must be refused: %v", err)
	}
	in := landedHandoff("https://github.com/o/r/pull/7")
	if err := endDone(m, id, api.SessionEndRequest{SessionID: secret, Status: api.StatusDone, Attrs: map[string]any{"integration": in}}, env.UserID); err != nil {
		t.Fatalf("wrapped end with attrs: %v", err)
	}
	wi, err := env.WIs.Get(id, GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	got, _ := wi.Attrs["integration"].(map[string]any)
	if wi.Status != api.StatusDone || got["state"] != "landed" || len(got["repos"].([]any)) != 1 || got["merge_commits"] == nil || wi.Attrs["assignee"] != "u_1" {
		t.Fatalf("the wrap must merge integration and keep the other attrs: status %s attrs %v", wi.Status, wi.Attrs)
	}
}

func markedClaim(t *testing.T, env *testEnv, m *SessionManager) (id, secret string) {
	t.Helper()
	secret = strings.Repeat("e7", 16)
	id = mustCreateExecWI(t, env, "one write", map[string]any{"keep": "me", "gone": "x"}, "")
	mustSessionClaim(t, m, env, id, secret)
	tx, err := env.DB.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	if err := updateAttrsTx(tx, id, func(attrs map[string]any) error {
		attrs[parkedSealKey] = map[string]any{"head": "h0", "machine": "m1"}
		attrs[api.CurrentStepKey] = map[string]any{"step": "build"}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	return id, secret
}

func TestParkedEndWithoutAHeadKeepsTheSeal(t *testing.T) {
	env, m := sessionEnv(t)
	id, secret := markedClaim(t, env, m)
	if err := m.End(id, api.SessionEndRequest{SessionID: secret, Status: api.StatusParked}, env.UserID); err != nil {
		t.Fatal(err)
	}
	wi, err := env.WIs.Get(id, GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if got, _ := json.Marshal(wi.Attrs); string(got) != `{"gone":"x","keep":"me","parked_seal":{"head":"h0","machine":"m1"}}` {
		t.Fatalf("attrs after the end: %s", got)
	}
}

func TestWrappedEndClearsTheMarksAndMergesInOneWrite(t *testing.T) {
	env, m := sessionEnv(t)
	id, secret := markedClaim(t, env, m)
	if err := endDone(m, id, api.SessionEndRequest{SessionID: secret, Status: api.StatusDone,
		Attrs: map[string]any{"integration": map[string]any{"state": "landed"}, "gone": nil}}, env.UserID); err != nil {
		t.Fatal(err)
	}
	wi, err := env.WIs.Get(id, GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if got, _ := json.Marshal(wi.Attrs); string(got) != `{"integration":{"state":"landed"},"keep":"me"}` {
		t.Fatalf("attrs after the end: %s", got)
	}
	if keys := payloadOf(t, lastEventOf(t, env, id, "session_ended"))["attrs"]; !reflect.DeepEqual(keys, []any{"gone", "integration"}) {
		t.Fatalf("session_ended names the merged keys: %v", keys)
	}
}
