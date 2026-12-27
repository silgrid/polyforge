package server

// session_authz_test.go — the session routes behind the
// shared work-item grant. session-verify requires read access and
// session-attach/session-end require writer like claim — before body
// decoding, so a non-member (even holding the correct live session
// secret) gets the missing-work-item answer and no refusal writes
// state. A de-membered holder stays running until a maintainer
// force-end.
//
// The file is self-contained against the pre-change tree, so the
// external oracle can run it red on the base and green on the branch.

import (
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
)

// wibSession reads the raw session columns of a work item.
func wibSession(t *testing.T, e *srvEnv, wiID string) (status, hash, fp, machine string) {
	t.Helper()
	if err := e.db.QueryRow(`SELECT status, COALESCE(session_hash,''), COALESCE(session_fingerprint,''),
		COALESCE(session_machine,'') FROM work_items WHERE id=?1`, wiID).
		Scan(&status, &hash, &fp, &machine); err != nil {
		t.Fatalf("session row of %s: %v", wiID, err)
	}
	return
}

// TestSessionRoutesConcealLeakedSecret: a non-member holding the
// correct live session secret gets the missing-work-item answer on
// verify, attach and end, and nothing changes.
func TestSessionRoutesConcealLeakedSecret(t *testing.T) {
	e := newSrvEnv(t)
	id := createExecWIOverHTTP(t, e, "w74b leaked secret")
	secret := strings.Repeat("f6", 16)
	if code, raw, _ := sessClaim(t, e, id, secret, "w74b-ls"); code != 200 {
		t.Fatalf("claim: %d %s", code, raw)
	}
	st, hash, fp, machine := wibSession(t, e, id)
	events := wiaEventCount(t, e, id)

	_, outKey := memberUser(t, e, "w74b-attacker", "")
	missing := "wi_w74b_missing_secret"
	for _, r := range []struct {
		name, suffix string
		body         any
	}{
		{"session-verify", "/session-verify", map[string]any{"session_id": secret}},
		{"session-attach", "/session-attach", map[string]any{"session_id": secret, "machine_id": "m-w74b"}},
		{"session-end", "/session-end", map[string]any{"session_id": secret, "status": "failed"}},
	} {
		wiaConcealed(t, e, outKey, id, missing, r.name, "POST", r.suffix, r.body)
	}
	if st2, hash2, fp2, machine2 := wibSession(t, e, id); st2 != st || hash2 != hash || fp2 != fp || machine2 != machine {
		t.Fatalf("refused leaked-secret calls changed the session row: %q/%q/%q/%q -> %q/%q/%q/%q",
			st, hash, fp, machine, st2, hash2, fp2, machine2)
	}
	if got := wiaEventCount(t, e, id); got != events {
		t.Fatalf("refused leaked-secret calls wrote events: %d -> %d", events, got)
	}
}

// TestSessionRoleGatesAndNormalFlows: a reader verifies but is AUTH-403
// on attach and end with no state change; a writer member and an admin
// keep the existing verify/attach/end behaviour.
func TestSessionRoleGatesAndNormalFlows(t *testing.T) {
	e := newSrvEnv(t)
	id := createExecWIOverHTTP(t, e, "w74b role gates")
	secret := strings.Repeat("17", 16)
	if code, raw, _ := sessClaim(t, e, id, secret, "w74b-rg"); code != 200 {
		t.Fatalf("claim: %d %s", code, raw)
	}
	events := wiaEventCount(t, e, id)
	_, readerKey := memberUser(t, e, "w74b-reader", "viewer")
	_, writerKey := memberUser(t, e, "w74b-writer", "writer")

	// A reader verifies normally (the normal verify answer, no leak of
	// anything a non-reader could not see — the reader is a member).
	var resp api.SessionVerifyResponse
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+id+"/session-verify", readerKey,
		map[string]string{"session_id": secret}, &resp); code != 200 || !resp.Matches ||
		resp.Status != api.StatusRunning || resp.CurrentFingerprint != api.SessionFingerprint(secret) {
		t.Fatalf("reader verify: %d %s %+v", code, raw, resp)
	}
	// A reader cannot attach or end: the route's AUTH-403, before any
	// core diagnosis, with no state change.
	for _, r := range []struct {
		name, suffix string
		body         any
	}{
		{"session-attach", "/session-attach", map[string]any{"session_id": secret, "machine_id": "m-w74b"}},
		{"session-end", "/session-end", map[string]any{"session_id": secret, "status": "done"}},
	} {
		code, raw := e.do(t, "POST", "/api/v1/work-items/"+id+r.suffix, readerKey, r.body, nil)
		if code != 403 {
			t.Fatalf("reader %s: %d %s, want the route's 403", r.name, code, raw)
		}
		if c, _ := errEnvelope(t, raw); c != api.ErrAuthForbidden {
			t.Fatalf("reader %s code: %s", r.name, raw)
		}
	}
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+id+"/session-verify", readerKey,
		map[string]string{"session_id": secret}, &resp); code != 200 || !resp.Matches {
		t.Fatalf("reader verify after refusals: %d %s %+v", code, raw, resp)
	}
	if got := wiaEventCount(t, e, id); got != events {
		t.Fatalf("refused reader session writes wrote events: %d -> %d", events, got)
	}
	var wi struct {
		Status string `json:"status"`
	}
	if code, raw := e.do(t, "GET", "/api/v1/work-items/"+id, e.key, nil, &wi); code != 200 || wi.Status != api.StatusRunning {
		t.Fatalf("refused reader session writes changed the WI: %d %s %+v", code, raw, wi)
	}

	// A writer member keeps the existing session flow: pause, attach back
	// under the same secret, then end wrapped.
	paused := createExecWIOverHTTP(t, e, "w74b writer flow")
	psecret := strings.Repeat("28", 16)
	if code, raw, _ := sessClaim(t, e, paused, psecret, "w74b-wf"); code != 200 {
		t.Fatalf("claim: %d %s", code, raw)
	}
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+paused+"/session-end", writerKey,
		map[string]any{"session_id": psecret, "status": "paused", "clean_pause": false}, nil); code != 200 {
		t.Fatalf("writer pause: %d %s", code, raw)
	}
	var att api.SessionClaimResponse
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+paused+"/session-attach", writerKey,
		map[string]string{"session_id": psecret, "machine_id": "m-w74b"}, &att); code != 200 || att.WorkItem.Status != api.StatusRunning ||
		att.Claim.SessionFingerprint != api.SessionFingerprint(psecret) {
		t.Fatalf("writer attach: %d %s", code, raw)
	}
	refused := func(name, door string, body map[string]any, wantCode int, wantErr, wantReason string) {
		t.Helper()
		code, raw := e.do(t, "POST", "/api/v1/work-items/"+paused+door, writerKey, body, nil)
		if c, r := errEnvelope(t, raw); code != wantCode || c != wantErr || r != wantReason {
			t.Fatalf("%s: %d %s, want %d %s %s", name, code, raw, wantCode, wantErr, wantReason)
		}
	}
	stale := strings.Repeat("42", 16)
	refused("a stale end", "/session-end", map[string]any{"session_id": stale, "status": "failed"}, 403, api.ErrCoreForbidden, "STALE_SESSION")
	refused("a bad status", "/session-end", map[string]any{"session_id": psecret, "status": "queued"}, 400, api.ErrCoreBadInput, "")
	var ended struct {
		Status             string `json:"status"`
		SessionFingerprint string `json:"session_fingerprint"`
		ClosedAt           string `json:"closed_at"`
	}
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+paused+"/session-end", writerKey,
		map[string]string{"session_id": psecret, "status": "done", "note": "done"}, &ended); code != 200 ||
		ended.Status != api.StatusDone || ended.SessionFingerprint != "" || ended.ClosedAt == "" {
		t.Fatalf("writer end: %d %s", code, raw)
	}

	// An operator's pause (clean_pause) shows on the work item and refuses
	// every attach.
	paused = createExecWIOverHTTP(t, e, "w74b operator pause")
	if code, raw, _ := sessClaim(t, e, paused, psecret, "w74b-op"); code != 200 {
		t.Fatalf("claim: %d %s", code, raw)
	}
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+paused+"/session-end", writerKey,
		map[string]any{"session_id": psecret, "status": "paused", "clean_pause": true}, nil); code != 200 {
		t.Fatalf("operator pause: %d %s", code, raw)
	}
	var view struct {
		CleanPause bool `json:"clean_pause"`
	}
	if code, raw := e.do(t, "GET", "/api/v1/work-items/"+paused, e.key, nil, &view); code != 200 || !view.CleanPause {
		t.Fatalf("clean_pause not visible on the work item: %d %s", code, raw)
	}
	refused("an attach after an operator's pause", "/session-attach", map[string]any{"session_id": psecret}, 409, api.ErrCoreConflict, "NOT_ATTACHABLE")
	refused("a stale attach", "/session-attach", map[string]any{"session_id": stale}, 403, api.ErrCoreForbidden, "STALE_SESSION")

	// A global admin outside the project is admitted by the admin role as
	// before (verify on the first WI).
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+id+"/session-verify", e.key,
		map[string]string{"session_id": secret}, &resp); code != 200 || !resp.Matches {
		t.Fatalf("admin verify: %d %s %+v", code, raw, resp)
	}
}

// TestDeMemberedHolderStaysRunningUntilForceEnd: a holder whose
// membership is revoked sees a missing work item on verify and end; the
// work item stays running with its session and events unchanged until a
// maintainer force-ends it.
func TestDeMemberedHolderStaysRunningUntilForceEnd(t *testing.T) {
	e := newSrvEnv(t)
	id := createExecWIOverHTTP(t, e, "w74b de-membered holder")
	holderID, holderKey := memberUser(t, e, "w74b-holder", "writer")
	_, maintKey := memberUser(t, e, "w74b-maintainer", "maintainer")
	secret := strings.Repeat("39", 16)
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+id+"/claim", holderKey,
		map[string]string{"session_id": secret, "machine_id": "m-w74b-hold"}, nil); code != 200 {
		t.Fatalf("holder claim: %d %s", code, raw)
	}
	st, hash, fp, machine := wibSession(t, e, id)
	events := wiaEventCount(t, e, id)

	if _, err := e.admin.PatchProject("alpha", core.ProjectPatchRequest{
		RemoveMembers: &[]string{holderID},
	}); err != nil {
		t.Fatalf("remove membership: %v", err)
	}
	missing := "wi_w74b_missing_holder"
	for _, r := range []struct {
		name, suffix string
		body         any
	}{
		{"session-verify", "/session-verify", map[string]any{"session_id": secret}},
		{"session-end", "/session-end", map[string]any{"session_id": secret, "status": "failed"}},
	} {
		wiaConcealed(t, e, holderKey, id, missing, "de-membered "+r.name, "POST", r.suffix, r.body)
	}
	if st2, hash2, fp2, machine2 := wibSession(t, e, id); st2 != api.StatusRunning || hash2 != hash || fp2 != fp || machine2 != machine {
		t.Fatalf("de-membered holder calls changed the WI: %q/%q/%q/%q -> %q/%q/%q/%q",
			st, hash, fp, machine, st2, hash2, fp2, machine2)
	}
	if got := wiaEventCount(t, e, id); got != events {
		t.Fatalf("de-membered holder calls wrote events: %d -> %d", events, got)
	}

	// The accepted recovery: a maintainer force-end returns it to queued.
	var view struct {
		Status string `json:"status"`
	}
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+id+"/force-end-session", maintKey,
		map[string]string{"reason": "operator left the project"}, &view); code != 200 || view.Status != api.StatusReady {
		t.Fatalf("maintainer force-end: %d %s %+v", code, raw, view)
	}
	if st3, hash3, _, _ := wibSession(t, e, id); st3 != api.StatusReady || hash3 != "" {
		t.Fatalf("force-end left status %q session %q", st3, hash3)
	}
}
