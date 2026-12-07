package server

// force_end_bases_test.go — who may end a held session besides an admin or
// a project maintainer: the holding machine's current operator (a project
// writer), and any project writer who names the holder and its session and
// whose claim that the holder went silent AIHub confirms from its own
// heartbeat record.

import (
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
)

type forceEndCase struct {
	e      *srvEnv
	id     string
	path   string
	fp     string
	holder string // the holding machine's operator key
	writer string // another project writer's key
	reader string // a project viewer's key
}

// newForceEndCase: a work item running on machine "mh", claimed by its
// operator (a project writer), plus another writer and a viewer.
func newForceEndCase(t *testing.T) *forceEndCase {
	t.Helper()
	e := newSrvEnv(t)
	id := createExecWIOverHTTP(t, e, "force-end bases")
	alpha := e.adminProjectID(t, "alpha")
	member := func(name, role string) (string, string) {
		t.Helper()
		u, err := e.admin.CreateUser(name, name+"@example.com", "writer", "human")
		if err != nil {
			t.Fatal(err)
		}
		k, err := e.admin.CreateAPIKey(u.ID, name, "")
		if err != nil {
			t.Fatal(err)
		}
		if code, raw := e.do(t, "PATCH", "/api/v1/projects/"+alpha, e.key,
			map[string]any{"members": []map[string]string{{"user_id": u.ID, "role": role}}}, nil); code != 200 {
			t.Fatalf("membership: %d %s", code, raw)
		}
		return u.ID, k.Plain
	}
	holderID, holderKey := member("feholder", "writer")
	_, writerKey := member("fewriter", "writer")
	_, readerKey := member("fereader", "viewer")
	seedSessionMachine(t, e, "mh", holderID)
	secret := "71717171717171717171717171717171"
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+id+"/claim", holderKey,
		map[string]any{"session_id": secret, "machine_id": "mh"}, nil); code != 200 {
		t.Fatalf("claim: %d %s", code, raw)
	}
	return &forceEndCase{e: e, id: id, path: "/api/v1/work-items/" + id + "/force-end-session",
		fp: api.SessionFingerprint(secret), holder: holderKey, writer: writerKey, reader: readerKey}
}

func (c *forceEndCase) heartbeatAgo(t *testing.T, d time.Duration) {
	t.Helper()
	if _, err := c.e.db.Exec(`UPDATE machines SET last_heartbeat_at=?1 WHERE id='mh'`,
		time.Now().Add(-d).UTC().Format(time.RFC3339Nano)); err != nil {
		t.Fatal(err)
	}
}

func (c *forceEndCase) status(t *testing.T) string {
	t.Helper()
	var wi struct {
		Status string `json:"status"`
	}
	if code, raw := c.e.do(t, "GET", "/api/v1/work-items/"+c.id, c.e.key, nil, &wi); code != 200 {
		t.Fatalf("get: %d %s", code, raw)
	}
	return wi.Status
}

func offlineBody(machine, fp string) map[string]any {
	return map[string]any{"reason": "holder silent",
		"holder_offline": map[string]string{"expect_machine": machine, "session_fingerprint": fp}}
}

func wantRefusal(t *testing.T, code int, raw []byte, wantCode int, wantClass, wantReason string) {
	t.Helper()
	if code != wantCode {
		t.Fatalf("got %d %s, want %d %s %s", code, raw, wantCode, wantClass, wantReason)
	}
	if c, r := errEnvelope(t, raw); c != wantClass || r != wantReason {
		t.Fatalf("refusal %s/%s (%s), want %s/%s", c, r, raw, wantClass, wantReason)
	}
}

func supersededPayload(t *testing.T, e *srvEnv, id string) map[string]any {
	t.Helper()
	evs := eventsOfType(eventsOf(t, e, id), "session_superseded")
	if len(evs) != 1 {
		t.Fatalf("session_superseded events: %d", len(evs))
	}
	p, _ := evs[0]["payload"].(map[string]any)
	return p
}

func TestForceEndHolderOfflineNeedsTheHubsOwnHeartbeatPastTheFloor(t *testing.T) {
	c := newForceEndCase(t)
	// without evidence a writer is still refused
	code, raw := c.e.do(t, "POST", c.path, c.writer, map[string]string{"reason": "x"}, nil)
	wantRefusal(t, code, raw, 403, "AUTH-403", "")
	// a viewer is refused even with evidence
	code, raw = c.e.do(t, "POST", c.path, c.reader, offlineBody("mh", c.fp), nil)
	wantRefusal(t, code, raw, 403, "AUTH-403", "")
	// a heartbeat 4 minutes old is under the 5-minute floor
	c.heartbeatAgo(t, 4*time.Minute)
	code, raw = c.e.do(t, "POST", c.path, c.writer, offlineBody("mh", c.fp), nil)
	wantRefusal(t, code, raw, 409, "CORE-409", "HOLDER_NOT_OFFLINE")
	// a session or machine other than the one named
	c.heartbeatAgo(t, 6*time.Minute)
	code, raw = c.e.do(t, "POST", c.path, c.writer, offlineBody("mh", "fp_other"), nil)
	wantRefusal(t, code, raw, 409, "CORE-409", "SESSION_CHANGED")
	code, raw = c.e.do(t, "POST", c.path, c.writer, offlineBody("m-other", c.fp), nil)
	wantRefusal(t, code, raw, 409, "CORE-409", "SESSION_CHANGED")
	if s := c.status(t); s != "running" {
		t.Fatalf("a refused force-end changed the work item: %s", s)
	}
	// 6 minutes of silence: admitted, the event names the basis and the evidence
	if code, raw := c.e.do(t, "POST", c.path, c.writer, offlineBody("mh", c.fp), nil); code != 200 {
		t.Fatalf("holder-offline force-end: %d %s", code, raw)
	}
	if s := c.status(t); s != "ready" {
		t.Fatalf("status %s, want ready", s)
	}
	p := supersededPayload(t, c.e, c.id)
	ev, _ := p["evidence"].(map[string]any)
	if p["basis"] != api.BasisHolderOffline || p["reason"] != "holder silent" || ev == nil ||
		ev["machine_id"] != "mh" || ev["last_heartbeat_at"] == "" || ev["floor_seconds"] != float64(300) {
		t.Fatalf("event payload %v", p)
	}
}

func TestForceEndByTheHoldingMachinesOperator(t *testing.T) {
	c := newForceEndCase(t)
	// the holder's own operator needs no evidence: its host ends its own session
	if code, raw := c.e.do(t, "POST", c.path, c.holder, map[string]string{"reason": "stalled here"}, nil); code != 200 {
		t.Fatalf("holder operator force-end: %d %s", code, raw)
	}
	if s := c.status(t); s != "ready" {
		t.Fatalf("status %s, want ready", s)
	}
	p := supersededPayload(t, c.e, c.id)
	if p["basis"] != api.BasisHolderOperator || p["old_machine_id"] != "mh" {
		t.Fatalf("event payload %v", p)
	}
}

func TestForceEndEvidenceIsCheckedForAMaintainerToo(t *testing.T) {
	c := newForceEndCase(t)
	c.heartbeatAgo(t, 6*time.Minute)
	code, raw := c.e.do(t, "POST", c.path, c.e.key, offlineBody("mh", "fp_other"), nil)
	wantRefusal(t, code, raw, 409, "CORE-409", "SESSION_CHANGED")
	if code, raw := c.e.do(t, "POST", c.path, c.e.key, map[string]string{"reason": "admin"}, nil); code != 200 {
		t.Fatalf("admin force-end: %d %s", code, raw)
	}
	if p := supersededPayload(t, c.e, c.id); p["basis"] != api.BasisAdmin {
		t.Fatalf("event payload %v", p)
	}
}
