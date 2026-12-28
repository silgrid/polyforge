// carries: internal/aihub/server/*, internal/aihub/core/*, internal/common/api/types.go

package server

// w343_holder_operator_e2e_test.go — the operator of the machine holding a
// blocked work item may resume and cancel it: what those events record, and
// what a refused member is told. Which roles may is roles_matrix_test.go's,
// who the holder is core/holder_operator_test.go's.

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

// w343Held files a work item as the admin (so the base bases do not apply to
// the caller under test), claims it on machine with its operator's own key and
// closes it blocked — with head as the blocked seal when it is not empty. The
// machine's current operator is then the blocked work item's only holder.
func w343Held(t *testing.T, e *srvEnv, goal, secret, machine, operator, key, head string) string {
	t.Helper()
	seedSessionMachine(t, e, machine, operator)
	id := createExecWIOverHTTP(t, e, goal)
	var claim api.SessionClaimResponse
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+id+"/claim", key,
		map[string]any{"session_id": secret, "machine_id": machine}, &claim); code != 200 {
		t.Fatalf("fixture %q: claim on %s answered %d %s", goal, machine, code, raw)
	}
	body := map[string]any{"session_id": secret, "status": "parked"}
	if head != "" {
		body["head_sha"] = head
	}
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+id+"/session-end", key, body, nil); code != 200 {
		t.Fatalf("fixture %q: blocked close answered %d %s", goal, code, raw)
	}
	if st := w343Status(t, e, id); st != api.StatusParked {
		t.Fatalf("fixture %q: status %q, want blocked", goal, st)
	}
	return id
}

// w343Status answers the work item's status straight from the store.
func w343Status(t *testing.T, e *srvEnv, id string) string {
	t.Helper()
	var st string
	if err := e.db.QueryRow(`SELECT status FROM work_items WHERE id=?1`, id).Scan(&st); err != nil {
		t.Fatalf("status of %s: %v", id, err)
	}
	return st
}

// w343Event answers the LAST event of typ, read back over HTTP.
func w343Event(t *testing.T, e *srvEnv, id, typ string) map[string]any {
	t.Helper()
	_, events := wiEvents(t, e, id)
	evs := eventsOfType(events, typ)
	if len(evs) == 0 {
		t.Fatalf("%s carries no %s event: %v", id, typ, events)
	}
	return evs[len(evs)-1]
}

// w343Payload answers an event's payload object ({} for a null payload).
func w343Payload(t *testing.T, ev map[string]any) map[string]any {
	t.Helper()
	if ev["payload"] == nil {
		return map[string]any{}
	}
	p, ok := ev["payload"].(map[string]any)
	if !ok {
		t.Fatalf("event payload is not an object: %v", ev)
	}
	return p
}

// w343Refusal decodes a typed refusal body.
func w343Refusal(t *testing.T, raw []byte) api.Error {
	t.Helper()
	var e api.Error
	if err := json.Unmarshal(raw, &e); err != nil {
		t.Fatalf("bad error body: %s", raw)
	}
	return e
}

// w343Resume and w343Cancel drive the two widened doors.
func w343Resume(t *testing.T, e *srvEnv, id, key string, body any) (int, []byte) {
	t.Helper()
	return e.do(t, "POST", "/api/v1/work-items/"+id+"/resume-parked", key, body, nil)
}

func w343Cancel(t *testing.T, e *srvEnv, id, key string) (int, []byte) {
	t.Helper()
	return e.do(t, "POST", "/api/v1/work-items/"+id+"/cancel", key, map[string]any{}, nil)
}

// S7 — a holder-only resume records the basis and machine id on wi_resumed.
func TestMachineRightsHolderOnlyResumeAudit(t *testing.T) {
	e := newSrvEnv(t)
	op, opKey := memberUser(t, e, "w343-s7-operator", "writer")
	id := w343Held(t, e, "s7 resume audit", strings.Repeat("a1", 16), "m-s7", op, opKey, "")

	if code, raw := w343Resume(t, e, id, opKey, map[string]any{"to": "ready"}); code != 200 {
		t.Fatalf("holder operator resume answered %d %s, want 200", code, raw)
	}
	ev := w343Event(t, e, id, "wi_resumed")
	p := w343Payload(t, ev)
	if p["basis"] != "holder_operator" || p["machine_id"] != "m-s7" {
		t.Errorf("wi_resumed must carry basis and machine_id: %v", p)
	}
	if p["from"] != api.StatusParked || p["to"] != api.StatusReady {
		t.Errorf("wi_resumed must keep from/to: %v", p)
	}
	if ev["actor"] != op {
		t.Errorf("wi_resumed actor is %v, want the caller %s", ev["actor"], op)
	}

	// guard rail: an overlapping reporter basis leaves the payload exactly
	// today's shape — no basis, no machine_id (the holder is not the sole
	// basis).
	overlap := w343Held(t, e, "s7 overlap resume", strings.Repeat("b2", 16), "m-s7-admin", e.adminID, e.key, "")
	if code, raw := w343Resume(t, e, overlap, e.key, map[string]any{"to": "ready"}); code != 200 {
		t.Fatalf("the reporter's own resume answered %d %s, want 200", code, raw)
	}
	opPayload := w343Payload(t, w343Event(t, e, overlap, "wi_resumed"))
	if _, has := opPayload["basis"]; has {
		t.Errorf("an existing basis must not gain basis: %v", opPayload)
	}
	if _, has := opPayload["machine_id"]; has {
		t.Errorf("an existing basis must not gain machine_id: %v", opPayload)
	}
}

// S8 — a holder-only cancel records the basis and machine id on
// work_item_canceled.
func TestMachineRightsHolderOnlyCancelAudit(t *testing.T) {
	e := newSrvEnv(t)
	op, opKey := memberUser(t, e, "w343-s8-operator", "writer")
	id := w343Held(t, e, "s8 cancel audit", strings.Repeat("a1", 16), "m-s8", op, opKey, "")

	if code, raw := w343Cancel(t, e, id, opKey); code != 200 {
		t.Fatalf("holder operator cancel answered %d %s, want 200", code, raw)
	}
	ev := w343Event(t, e, id, "work_item_canceled")
	p := w343Payload(t, ev)
	if p["basis"] != "holder_operator" || p["machine_id"] != "m-s8" {
		t.Errorf("work_item_canceled must carry basis and machine_id: %v", p)
	}
	if ev["actor"] != op {
		t.Errorf("work_item_canceled actor is %v, want the caller %s", ev["actor"], op)
	}
}

// S9 — a refused member is told which machine holds the work item, on both
// doors; the detail names the machine and its operator's right and never the
// holder operator's user id.
func TestMachineRightsRefusalNamesHoldingMachine(t *testing.T) {
	e := newSrvEnv(t)
	op, opKey := memberUser(t, e, "w343-s9-operator", "writer")
	id := w343Held(t, e, "s9 refusal detail", strings.Repeat("a1", 16), "m-s9", op, opKey, "")
	_, wKey := memberUser(t, e, "w343-s9-outsider", "writer")

	doors := []struct {
		name, verb string
		call       func() (int, []byte)
	}{
		{"resume-parked", "resume", func() (int, []byte) { return w343Resume(t, e, id, wKey, map[string]any{"to": "ready"}) }},
		{"cancel", "cancel", func() (int, []byte) { return w343Cancel(t, e, id, wKey) }},
	}
	for _, d := range doors {
		code, raw := d.call()
		if code != 403 {
			t.Fatalf("%s: a non-holder writer answered %d %s, want 403", d.name, code, raw)
		}
		refusal := w343Refusal(t, raw)
		if refusal.Code != api.ErrAuthForbidden {
			t.Errorf("%s: refusal code %q, want %s", d.name, refusal.Code, api.ErrAuthForbidden)
		}
		if !strings.Contains(refusal.Detail, "m-s9") {
			t.Errorf("%s: the detail must name the holding machine: %q", d.name, refusal.Detail)
		}
		low := strings.ToLower(refusal.Detail)
		if !strings.Contains(low, "operator") || !strings.Contains(low, d.verb) {
			t.Errorf("%s: the detail must say its operator may %s: %q", d.name, d.verb, refusal.Detail)
		}
		if strings.Contains(refusal.Detail, op) {
			t.Errorf("%s: the detail must not carry the operator's user id: %q", d.name, refusal.Detail)
		}
	}
	if st := w343Status(t, e, id); st != api.StatusParked {
		t.Errorf("a refused call must leave the work item blocked, got %q", st)
	}
	if _, events := wiEvents(t, e, id); len(eventsOfType(events, "wi_resumed")) != 0 ||
		len(eventsOfType(events, "work_item_canceled")) != 0 {
		t.Errorf("a refused call must write no decision event: %v", events)
	}
}
