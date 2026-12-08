package server

// actors_test.go — a server env with several actors for the identity
// gates: alice and bob (human project writers, unscoped keys), alice's
// key scoped to alpha, a machine user, carol (a human viewer of alpha)
// and maint (alpha's maintainer).

import (
	"encoding/json"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

type actorEnv struct {
	*srvEnv
	alice, bob, aliceScoped, machine, carol string
	// maint maintains alpha.
	maint, maintID string
	aliceID, bobID string
}

func newActorEnv(t *testing.T) *actorEnv {
	t.Helper()
	e := newSrvEnv(t)
	r := &actorEnv{srvEnv: e}
	alphaID := e.adminProjectID(t, "alpha")
	mk := func(name, kind, role, scope string) (string, string) {
		u, err := e.admin.CreateUser(name, name+"@example.com", "writer", kind)
		if err != nil {
			t.Fatal(err)
		}
		k, err := e.admin.CreateAPIKey(u.ID, name, scope)
		if err != nil {
			t.Fatal(err)
		}
		if role != "" {
			if err := e.admin.AddMember(alphaID, u.ID, role); err != nil {
				t.Fatal(err)
			}
		}
		return u.ID, k.Plain
	}
	r.aliceID, r.alice = mk("alice", "human", "writer", "")
	r.bobID, r.bob = mk("bob", "human", "writer", "")
	_, r.machine = mk("mach", "machine", "writer", "")
	_, r.carol = mk("carol", "human", "viewer", "")
	r.maintID, r.maint = mk("maint", "human", "maintainer", "")
	k, err := e.admin.CreateAPIKey(r.aliceID, "alice-alpha", alphaID)
	if err != nil {
		t.Fatal(err)
	}
	r.aliceScoped = k.Plain
	return r
}

// reasonOf answers an error envelope's code and extra.reason.
func reasonOf(body []byte) (string, string) {
	var ae api.Error
	_ = json.Unmarshal(body, &ae)
	var extra struct {
		Reason string `json:"reason"`
	}
	_ = json.Unmarshal(ae.Extra, &extra)
	return ae.Code, extra.Reason
}

func (r *actorEnv) wantErr(t *testing.T, what string, status int, body []byte, code, reason string, want int) {
	t.Helper()
	gotCode, gotReason := reasonOf(body)
	if status != want || gotCode != code || gotReason != reason {
		t.Fatalf("%s: %d %s %q, want %d %s %q\n%s", what, status, gotCode, gotReason, want, code, reason, body)
	}
}
