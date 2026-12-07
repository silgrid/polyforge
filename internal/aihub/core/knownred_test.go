package core

// knownred_test.go: a known red's waiver is written by the maintainer's
// waiver door only. The generic attrs write, a create and the done
// session end's attrs refuse a known_red that carries waived; a generic
// rewrite of the known red (its state moving on) keeps the waiver the door
// wrote.

import (
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
)

func wantWaiverRefused(t *testing.T, what string, err error) {
	t.Helper()
	var ae *api.Error
	if !errors.As(err, &ae) || ae.Code != api.ErrCoreBadInput || !json.Valid(ae.Extra) {
		t.Fatalf("%s: %v, want CORE-400 KNOWN_RED_WAIVER_RESERVED", what, err)
	}
	var extra struct {
		Reason string `json:"reason"`
	}
	_ = json.Unmarshal(ae.Extra, &extra)
	if extra.Reason != "KNOWN_RED_WAIVER_RESERVED" {
		t.Fatalf("%s: reason %q, want KNOWN_RED_WAIVER_RESERVED (%v)", what, extra.Reason, err)
	}
}

func TestKnownRedWaiverOnlyThroughTheWaiverDoor(t *testing.T) {
	env, m := sessionEnv(t)
	forged := `{"branch":"main","state":"open","waived":{"reason":"r","until":"2099-01-01T00:00:00Z","by":"usr_x","at":"2026-12-07T00:00:00Z"}}`

	// the generic attrs write (a step's pf step hub attrs lands here, as does any machine-signed write)
	id := mustCreateExecWI(t, env, "fix a red", map[string]any{"known_red": map[string]any{"branch": "main", "state": "open"}}, "")
	_, err := env.WIs.WriteAttr(id, attrsReq("known_red", forged, nil), env.UserID, "m1")
	wantWaiverRefused(t, "the generic attrs write", err)

	// a create
	var forgedValue map[string]any
	_ = json.Unmarshal([]byte(forged), &forgedValue)
	_, err = env.WIs.Create(CreateRequest{Project: "alpha", Goal: "forged at create", Attrs: map[string]any{"known_red": forgedValue}, Reporter: env.UserID, Priority: api.PriorityNormal})
	wantWaiverRefused(t, "a create", err)

	// the done session end's attrs
	secret := "7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b"
	held := mustCreateExecWI(t, env, "a held one", nil, "")
	if _, err := m.Claim(held, api.SessionClaimRequest{SessionID: secret}, env.UserID); err != nil {
		t.Fatal(err)
	}
	err = endDone(m, held, api.SessionEndRequest{SessionID: secret, Status: api.StatusDone, Attrs: map[string]any{"known_red": forgedValue}}, env.UserID)
	wantWaiverRefused(t, "the session end's attrs", err)

	// the door writes it; a generic rewrite moving the state on keeps it
	until := time.Now().Add(48 * time.Hour).UTC().Format(time.RFC3339)
	if _, err := env.WIs.WaiveKnownRed(id, env.UserID, api.KnownRedWaive{Reason: "one CI host", Until: until}); err != nil {
		t.Fatalf("the waiver door: %v", err)
	}
	wi, err := env.WIs.Get(id, GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	stored, _ := wi.Attrs["known_red"].(map[string]any)
	if stored["state"] != "waived" {
		t.Fatalf("after the waiver: %v, want the state waived", stored)
	}
	// a rewrite carrying the stored waiver as read is the lane's own; a changed one is not
	carried, _ := json.Marshal(map[string]any{"branch": "main", "state": "fixed", "waived": stored["waived"]})
	if _, err := env.WIs.WriteAttr(id, attrsReq("known_red", string(carried), nil), env.UserID, "m1"); err != nil {
		t.Fatalf("a rewrite carrying the stored waiver: %v", err)
	}
	changed := map[string]any{}
	for k, v := range stored["waived"].(map[string]any) {
		changed[k] = v
	}
	changed["until"] = "2099-01-01T00:00:00Z"
	bumped, _ := json.Marshal(map[string]any{"branch": "main", "state": "waived", "waived": changed})
	_, err = env.WIs.WriteAttr(id, attrsReq("known_red", string(bumped), nil), env.UserID, "m1")
	wantWaiverRefused(t, "a rewrite moving the waiver's end", err)
	// a rewrite leaving it out keeps it
	wi, err = env.WIs.WriteAttr(id, attrsReq("known_red", `{"branch":"main","state":"open"}`, nil), env.UserID, "m1")
	if err != nil {
		t.Fatalf("a rewrite of the known red: %v", err)
	}
	kr, _ := wi.Attrs["known_red"].(map[string]any)
	w, _ := kr["waived"].(map[string]any)
	if kr["state"] != "open" || w["reason"] != "one CI host" || w["until"] != until || w["by"] != env.UserID {
		t.Fatalf("after the rewrite: %v, want the state moved and the waiver kept", kr)
	}
}
