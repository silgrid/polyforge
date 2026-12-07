package server

// carries: internal/aihub/server/landinglock.go, internal/aihub/core/lease.go, internal/aihub/core/workitem.go

// lease_analysis_test.go: the analysis round over the signed lease face
// and the fenced work-item PATCH. A queued (unclaimed) ticket takes a
// round with no session; the round is keyed by the ticket, whatever key
// the body names; a second machine is refused at once and hears the
// holder's machine and round; a machine without write access hears no
// holder; a PATCH fenced by a round that is no longer current changes
// nothing.

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

const analysisKindPath = "/api/v1/leases/analysis"

// leaseErrExtra decodes a refusal's code and extra fields.
func leaseErrExtra(t *testing.T, raw []byte) (string, map[string]string) {
	t.Helper()
	var envl api.Error
	if err := json.Unmarshal(raw, &envl); err != nil {
		t.Fatalf("decode refusal: %v (%s)", err, raw)
	}
	extra := map[string]string{}
	_ = json.Unmarshal(envl.Extra, &extra)
	return envl.Code, extra
}

func TestLeaseAnalysisRoundOverHTTP(t *testing.T) {
	e := newSrvEnv(t)
	pubA, privA := machineKey(t)
	e.registerSigned(t, e.key, "m-a", pubA, privA)

	// m-b speaks for a project writer, m-r for a project viewer
	writerID, keyB := memberUser(t, e, "round-b", "")
	readerID, keyR := memberUser(t, e, "round-r", "")
	projectID := e.adminProjectID(t, "alpha")
	if code, raw := e.do(t, "PATCH", "/api/v1/projects/"+projectID, e.key, map[string]any{"members": []map[string]string{
		{"user_id": writerID, "role": "writer"}, {"user_id": readerID, "role": "viewer"}}}, nil); code != http.StatusOK {
		t.Fatalf("memberships: %d %s", code, raw)
	}
	pubB, privB := machineKey(t)
	e.registerSigned(t, keyB, "m-b", pubB, privB)
	pubR, privR := machineKey(t)
	e.registerSigned(t, keyR, "m-r", pubR, privR)

	wi := createExecWIOverHTTP(t, e, "analysis round") // queued, nobody's session

	// ① no session needed; the key is the ticket's id, not the body's
	code, g, raw := leasePost(t, e, analysisKindPath+"/acquire", e.key, "m-a", privA, 0,
		map[string]any{"key": "someone-elses-key", "request_id": "redo_http_a", "work_item": wi})
	if code != http.StatusOK || g.Status != "granted" || g.Token == "" || g.Key != wi {
		t.Fatalf("acquire on a queued ticket = %d %+v %s, want granted keyed %s", code, g, raw, wi)
	}

	// ② a second machine: refused at once, naming the holder
	code, _, raw = leasePost(t, e, analysisKindPath+"/acquire", keyB, "m-b", privB, 0,
		map[string]any{"request_id": "redo_http_b", "work_item": wi})
	errCode, extra := leaseErrExtra(t, raw)
	if code != http.StatusConflict || errCode != api.ErrCoreConflict || extra["reason"] != "LEASE_HELD" ||
		extra["machine_id"] != "m-a" || extra["request_id"] != "redo_http_a" || extra["expires_at"] != g.ExpiresAt {
		t.Fatalf("second machine = %d %s, want CORE-409 LEASE_HELD naming m-a/redo_http_a", code, raw)
	}

	// ③ no write access: refused before any holder detail
	code, _, raw = leasePost(t, e, analysisKindPath+"/acquire", keyR, "m-r", privR, 0,
		map[string]any{"request_id": "redo_http_r", "work_item": wi})
	if code != http.StatusForbidden || strings.Contains(string(raw), "m-a") || strings.Contains(string(raw), "redo_http_a") {
		t.Fatalf("reader machine = %d %s, want AUTH-403 without the holder", code, raw)
	}

	// ④ renew with any key renews the ticket's round
	code, rn, raw := leasePost(t, e, analysisKindPath+"/renew", e.key, "m-a", privA, 0,
		map[string]any{"key": "ignored", "request_id": "redo_http_a", "work_item": wi, "token": g.Token})
	if code != http.StatusOK || rn.Key != wi {
		t.Fatalf("renew = %d %s", code, raw)
	}

	// ⑤ the fenced PATCH: lands while the round is current …
	fence := map[string]any{"kind": "analysis", "request_id": "redo_http_a", "token": g.Token}
	if code, raw := e.do(t, "PATCH", "/api/v1/work-items/"+wi, e.key,
		map[string]any{"content": "round a draft", "lease_fence": fence}, nil); code != http.StatusOK {
		t.Fatalf("fenced write of the current round: %d %s", code, raw)
	}
	// … and after the release changes nothing
	if code, _, raw := leasePost(t, e, analysisKindPath+"/release", e.key, "m-a", privA, 0,
		map[string]any{"request_id": "redo_http_a", "work_item": wi, "token": g.Token}); code != http.StatusOK {
		t.Fatalf("release = %d %s", code, raw)
	}
	before, content := w72Get(t, e, wi)
	code, raw = e.do(t, "PATCH", "/api/v1/work-items/"+wi, e.key,
		map[string]any{"content": "late draft", "lease_fence": fence}, nil)
	if errCode, extra := leaseErrExtra(t, raw); code != http.StatusConflict || errCode != api.ErrCoreConflict || extra["reason"] != "LEASE_LOST" {
		t.Fatalf("fenced write after release = %d %s, want CORE-409 LEASE_LOST", code, raw)
	}
	if after, c := w72Get(t, e, wi); after != before || c != content {
		t.Fatalf("the refused write changed the ticket: %s %q → %s %q", before, content, after, c)
	}

	// ⑥ the round is free again: the second machine takes it
	if code, g2, raw := leasePost(t, e, analysisKindPath+"/acquire", keyB, "m-b", privB, 0,
		map[string]any{"request_id": "redo_http_b2", "work_item": wi}); code != http.StatusOK || g2.Status != "granted" {
		t.Fatalf("after the release = %d %s", code, raw)
	}
}
