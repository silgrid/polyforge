package server

// session_test.go — session-verify over real HTTP (never the secret in
// an answer), the parked seal, and a claim whose bare repo cannot be made.

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
)

// seedSessionMachine ensures a machines row for machine owned by
// operatorID.
func seedSessionMachine(t *testing.T, e *srvEnv, machine, operatorID string) {
	t.Helper()
	if _, err := e.db.Exec(`INSERT OR IGNORE INTO machines(id, last_heartbeat_at, role, operator_id)
		VALUES (?1, ?2, 'runner', ?3)`, machine, time.Now().UTC().Format(time.RFC3339Nano), operatorID); err != nil {
		t.Fatalf("seed machine %s: %v", machine, err)
	}
}

// sessClaim performs a session claim over HTTP and returns the decoded
// envelope plus the raw body. The claim runs as the admin key, so the
// shared "m1" fixture is seeded caller-owned first.
func sessClaim(t *testing.T, e *srvEnv, wiID, secret, key string) (int, []byte, api.SessionClaimResponse) {
	t.Helper()
	seedSessionMachine(t, e, "m1", e.adminID)
	body := map[string]any{}
	if secret != "" {
		body["session_id"] = secret
	}
	if key != "" {
		body["idempotency_key"] = key
	}
	body["machine_id"] = "m1"
	var out api.SessionClaimResponse
	code, raw := e.do(t, "POST", "/api/v1/work-items/"+wiID+"/claim", e.key, body, &out)
	return code, raw, out
}

// errEnvelope decodes the typed error body.
func errEnvelope(t *testing.T, raw []byte) (string, string) {
	t.Helper()
	var envl struct {
		Code  string          `json:"code"`
		Extra json.RawMessage `json:"extra"`
	}
	if err := json.Unmarshal(raw, &envl); err != nil {
		t.Fatalf("bad error envelope: %s", raw)
	}
	var extra struct {
		Reason string `json:"reason"`
	}
	_ = json.Unmarshal(envl.Extra, &extra)
	return envl.Code, extra.Reason
}

// createExecWIOverHTTP creates an execution ticket and returns its id.
func createExecWIOverHTTP(t *testing.T, e *srvEnv, goal string) string {
	t.Helper()
	var wi struct {
		ID string `json:"id"`
	}
	if code, raw := e.do(t, "POST", "/api/v1/work-items", e.key,
		map[string]any{"project": "alpha", "goal": goal, "bundle_name": "demo-bundle"}, &wi); code != 201 || wi.ID == "" {
		t.Fatalf("create: %d %s", code, raw)
	}
	return wi.ID
}

// eventsOf reads the WI timeline over HTTP.
func eventsOf(t *testing.T, e *srvEnv, wiID string) []map[string]any {
	t.Helper()
	var wi struct {
		Attrs struct {
			Events []map[string]any `json:"events"`
		} `json:"attrs"`
	}
	if code, raw := e.do(t, "GET", "/api/v1/work-items/"+wiID+"?include=events", e.key, nil, &wi); code != 200 {
		t.Fatalf("get events: %d %s", code, raw)
	}
	return wi.Attrs.Events
}

func TestSessionVerifyOverHTTP(t *testing.T) {
	e := newSrvEnv(t)
	id := createExecWIOverHTTP(t, e, "verify over http")
	secret := "21212121212121212121212121212121"

	// Unheld: matches=false, no current fingerprint, clean_pause=false.
	var resp api.SessionVerifyResponse
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+id+"/session-verify", e.key,
		map[string]string{"session_id": secret}, &resp); code != 200 {
		t.Fatalf("verify unheld: %d %s", code, raw)
	} else if resp.Matches || resp.CurrentFingerprint != "" || resp.Status != "ready" || resp.CleanPause {
		t.Fatalf("unheld verify wrong: %+v", resp)
	} else if strings.Contains(string(raw), secret) {
		t.Fatalf("verify echoes the secret: %s", raw)
	}
	// Claim, then verify both ways.
	if code, raw, _ := sessClaim(t, e, id, secret, "sv-1"); code != 200 {
		t.Fatalf("claim: %d %s", code, raw)
	}
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+id+"/session-verify", e.key,
		map[string]string{"session_id": secret}, &resp); code != 200 || !resp.Matches ||
		resp.Status != "running" || resp.CurrentFingerprint != api.SessionFingerprint(secret) {
		t.Fatalf("verify match wrong: %d %+v", code, resp)
	} else if strings.Contains(string(raw), secret) {
		t.Fatalf("verify echoes the secret on match: %s", raw)
	}
	if code, _ := e.do(t, "POST", "/api/v1/work-items/"+id+"/session-verify", e.key,
		map[string]string{"session_id": "33333333333333333333333333333333"}, &resp); code != 200 || resp.Matches ||
		resp.CurrentFingerprint != api.SessionFingerprint(secret) {
		t.Fatalf("verify mismatch wrong: %+v", resp)
	}
	// Unknown WI: 404; empty body: 400.
	if code, _ := e.do(t, "POST", "/api/v1/work-items/wi_nosuchthing/session-verify", e.key,
		map[string]string{"session_id": secret}, nil); code != 404 {
		t.Fatalf("unknown WI verify: %d", code)
	}
	if code, _ := e.do(t, "POST", "/api/v1/work-items/"+id+"/session-verify", e.key,
		map[string]string{}, nil); code != 400 {
		t.Fatalf("empty verify body: %d", code)
	}
}

// TestBlockedSealHeadRoundTrip (v2-converge §7): the blocked verdict's
// head_sha is recorded with the sealing machine and answered on the next
// claim; a non-blocked close clears it (no stale seal on later claims); a
// blocked verdict without a head (an abandoned claim) keeps the standing
// seal.
func TestBlockedSealHeadRoundTrip(t *testing.T) {
	e := newSrvEnv(t)
	// a create cannot plant the seal: only the blocked close writes it
	if code, raw := e.do(t, "POST", "/api/v1/work-items", e.key, map[string]any{
		"project": "alpha", "goal": "fake seal", "bundle_name": "demo-bundle",
		"attrs": map[string]any{"parked_seal": map[string]any{"head": "abc123", "machine": "m9"}},
	}, nil); code != 400 || !strings.Contains(string(raw), "EXECUTION_STATE_REJECTED") {
		t.Fatalf("create with attrs.parked_seal: %d %s, want 400 EXECUTION_STATE_REJECTED", code, raw)
	}
	id := createExecWIOverHTTP(t, e, "sealed head")
	end := func(secret string, body map[string]string) {
		t.Helper()
		body["session_id"] = secret
		if code, raw := e.do(t, "POST", "/api/v1/work-items/"+id+"/session-end", e.key, body, nil); code != 200 {
			t.Fatalf("session-end %v: %d %s", body, code, raw)
		}
	}
	unblock := func() {
		t.Helper()
		if code, raw := e.do(t, "POST", "/api/v1/work-items/"+id+"/resume-parked", e.key, map[string]any{"to": "ready"}, nil); code != 200 {
			t.Fatalf("resume-parked: %d %s", code, raw)
		}
	}
	s1, s2, s3 := strings.Repeat("a1", 16), strings.Repeat("b2", 16), strings.Repeat("c3", 16)

	_, _, first := sessClaim(t, e, id, s1, "seal-1")
	if first.Claim.SealedHead != "" {
		t.Fatalf("a fresh WI has no seal: %+v", first.Claim)
	}
	end(s1, map[string]string{"status": "parked", "head_sha": "abc123"})
	unblock()
	code, raw, second := sessClaim(t, e, id, s2, "seal-2")
	if code != 200 || second.Claim.SealedHead != "abc123" || second.Claim.SealedMachine != "m1" {
		t.Fatalf("the claim must answer the sealed head + machine: %d %s", code, raw)
	}
	// an abandoned claim (blocked, no head) keeps the standing seal
	end(s2, map[string]string{"status": "parked", "note": "refused"})
	unblock()
	_, _, third := sessClaim(t, e, id, s3, "seal-3")
	if third.Claim.SealedHead != "abc123" {
		t.Fatalf("a head-less blocked verdict must keep the seal: %+v", third.Claim)
	}
	// a pause clears it
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+id+"/session-end", e.key,
		map[string]any{"session_id": s3, "status": "paused", "clean_pause": true}, nil); code != 200 {
		t.Fatalf("pause: %d %s", code, raw)
	}
	var wi struct {
		Attrs map[string]any `json:"attrs"`
	}
	if code, raw := e.do(t, "GET", "/api/v1/work-items/"+id, e.key, nil, &wi); code != 200 {
		t.Fatalf("get: %d %s", code, raw)
	}
	if _, has := wi.Attrs["parked_seal"]; has {
		t.Fatalf("a pause must clear the seal: %v", wi.Attrs)
	}
}

// TestClaimRefusedWithoutChainCommitsNothing (CR-8): the bare repo is
// created before the claim transaction, so a hub that cannot create it
// refuses the claim with nothing committed — the work item stays queued
// for the retry, no claim waits on an idempotency-cache replay.
func TestClaimRefusedWithoutChainCommitsNothing(t *testing.T) {
	e := newSrvEnv(t)
	id := createExecWIOverHTTP(t, e, "no chain")
	// a file where the bare repo must go: git init fails
	if err := os.MkdirAll(e.srv.Git.Root, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(e.srv.Git.RepoDir(id), []byte("in the way"), 0o644); err != nil {
		t.Fatal(err)
	}
	if code, raw, _ := sessClaim(t, e, id, "81818181818181818181818181818181", "cr8"); code != 500 {
		t.Fatalf("claim without a chain: %d %s", code, raw)
	}
	var wi struct {
		Status string `json:"status"`
	}
	if code, raw := e.do(t, "GET", "/api/v1/work-items/"+id, e.key, nil, &wi); code != 200 {
		t.Fatalf("get: %d %s", code, raw)
	}
	if wi.Status != api.StatusReady {
		t.Fatalf("a refused claim must commit nothing: status %q", wi.Status)
	}
	if err := os.Remove(e.srv.Git.RepoDir(id)); err != nil {
		t.Fatal(err)
	}
	if code, raw, _ := sessClaim(t, e, id, "81818181818181818181818181818181", "cr8"); code != 200 {
		t.Fatalf("the retry must claim: %d %s", code, raw)
	}
}
