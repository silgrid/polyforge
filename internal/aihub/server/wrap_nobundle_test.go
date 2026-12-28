package server

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

type wrappedWI struct {
	ID       string  `json:"id"`
	Status   string  `json:"status"`
	ClosedAt *string `json:"closed_at"`
}

func createPlainWI(t *testing.T, e *srvEnv, key, goal string) string {
	t.Helper()
	var wi wrappedWI
	if code, raw := e.do(t, "POST", "/api/v1/work-items", key,
		map[string]any{"project": "alpha", "goal": goal}, &wi); code != 201 || wi.ID == "" {
		t.Fatalf("create: %d %s", code, raw)
	}
	return wi.ID
}

// closedEvents puts the event's actor under "_actor".
func closedEvents(t *testing.T, e *srvEnv, id string) []map[string]any {
	t.Helper()
	rows, err := e.db.Query(`SELECT actor, payload FROM wi_events
		WHERE work_item_id=?1 AND event_type='work_item_closed'`, id)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []map[string]any
	for rows.Next() {
		var actor, payload string
		if err := rows.Scan(&actor, &payload); err != nil {
			t.Fatal(err)
		}
		m := map[string]any{}
		if err := json.Unmarshal([]byte(payload), &m); err != nil {
			t.Fatal(err)
		}
		m["_actor"] = actor
		out = append(out, m)
	}
	return out
}

func TestHubWrapNoBundleWorkItem(t *testing.T) {
	e := newSrvEnv(t)
	var rootID string
	if err := e.db.QueryRow(`SELECT id FROM users WHERE email='root@example.com'`).Scan(&rootID); err != nil {
		t.Fatal(err)
	}

	id := createPlainWI(t, e, e.key, "design ticket")
	var got wrappedWI
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+id+"/wrap", e.key,
		map[string]any{"note": "shipped in v2.15"}, &got); code != 200 {
		t.Fatalf("wrap: %d %s", code, raw)
	}
	if got.Status != api.StatusDone || got.ClosedAt == nil || *got.ClosedAt == "" {
		t.Fatalf("wrap answered %+v, want wrapped with closed_at", got)
	}
	ev := closedEvents(t, e, id)
	if len(ev) != 1 || ev[0]["status"] != api.StatusDone || ev[0]["note"] != "shipped in v2.15" || ev[0]["_actor"] != rootID {
		t.Fatalf("work_item_closed events = %v", ev)
	}

	// a paused one is held: its daemon closes it, never the hub door
	pausedWI := createPlainWI(t, e, e.key, "paused registration")
	if _, err := e.db.Exec(`UPDATE work_items SET status='paused' WHERE id=?1`, pausedWI); err != nil {
		t.Fatal(err)
	}
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+pausedWI+"/wrap", e.key, nil, nil); code != 409 {
		t.Fatalf("wrap paused: %d %s", code, raw)
	}
	for _, st := range []string{api.StatusParked, api.StatusReady, api.StatusNeedsOwner} {
		x := createPlainWI(t, e, e.key, "parked "+st)
		if _, err := e.db.Exec(`UPDATE work_items SET status=?1 WHERE id=?2`, st, x); err != nil {
			t.Fatal(err)
		}
		if code, raw := e.do(t, "POST", "/api/v1/work-items/"+x+"/wrap", e.key, nil, &got); code != 200 || got.Status != api.StatusDone {
			t.Fatalf("wrap %s: %d %s", st, code, raw)
		}
		if ev := closedEvents(t, e, x); len(ev) != 1 || ev[0]["note"] != nil {
			t.Fatalf("%s: events = %v", st, ev)
		}
	}

	// the removed failed verdict is refused, never closed done in its place
	f := createPlainWI(t, e, e.key, "decision dropped as wrong")
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+f+"/wrap", e.key,
		map[string]any{"fail": true}, nil); code != 400 {
		t.Fatalf("wrap fail: %d %s", code, raw)
	}
	if ev := closedEvents(t, e, f); len(ev) != 0 {
		t.Fatalf("a refused wrap closed it: %v", ev)
	}

	code, raw := e.do(t, "POST", "/api/v1/work-items/"+id+"/wrap", e.key, map[string]any{}, nil)
	if c, reason := errEnvelope(t, raw); code != 410 || c != api.ErrCoreGone || reason != "TERMINAL_STATE" {
		t.Fatalf("re-wrap: %d %s", code, raw)
	}
	cx := createPlainWI(t, e, e.key, "abandoned")
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+cx+"/cancel", e.key, map[string]any{}, nil); code != 200 {
		t.Fatalf("cancel: %d %s", code, raw)
	}
	code, raw = e.do(t, "POST", "/api/v1/work-items/"+cx+"/wrap", e.key, map[string]any{}, nil)
	if c, _ := errEnvelope(t, raw); code != 410 || c != api.ErrCoreGone {
		t.Fatalf("wrap of canceled: %d %s", code, raw)
	}
	if ev := closedEvents(t, e, cx); len(ev) != 0 {
		t.Fatalf("refused wrap recorded %v", ev)
	}
}

func TestHubWrapRefusesExecutionAndHeldWorkItems(t *testing.T) {
	e := newSrvEnv(t)

	// a bound bundle, never claimed: the daemon wraps execution tickets
	ex := createExecWIOverHTTP(t, e, "execution ticket")
	code, raw := e.do(t, "POST", "/api/v1/work-items/"+ex+"/wrap", e.key, map[string]any{}, nil)
	if c, _ := errEnvelope(t, raw); code != 409 || c != api.ErrCoreConflict || !strings.Contains(string(raw), "execution ticket") {
		t.Fatalf("wrap of an execution ticket: %d %s", code, raw)
	}

	held := createExecWIOverHTTP(t, e, "running ticket")
	if code, raw, _ := sessClaim(t, e, held, strings.Repeat("h", 32), "k-held"); code != 200 {
		t.Fatalf("claim: %d %s", code, raw)
	}
	code, raw = e.do(t, "POST", "/api/v1/work-items/"+held+"/wrap", e.key, map[string]any{}, nil)
	if c, _ := errEnvelope(t, raw); code != 409 || c != api.ErrCoreConflict || !strings.Contains(string(raw), "session holds") {
		t.Fatalf("wrap of a held work item: %d %s", code, raw)
	}

	for id, want := range map[string]string{ex: api.StatusReady, held: api.StatusRunning} {
		var st string
		if err := e.db.QueryRow(`SELECT status FROM work_items WHERE id=?1`, id).Scan(&st); err != nil {
			t.Fatal(err)
		}
		if st != want || len(closedEvents(t, e, id)) != 0 {
			t.Fatalf("%s changed by a refused wrap: status %s, want %s", id, st, want)
		}
	}
}

func TestHubWrapClosesAParkedExecutionTicket(t *testing.T) {
	e := newSrvEnv(t)
	var rootID string
	if err := e.db.QueryRow(`SELECT id FROM users WHERE email='root@example.com'`).Scan(&rootID); err != nil {
		t.Fatal(err)
	}
	id := createExecWIOverHTTP(t, e, "work landed, host gone")
	next := createExecWIOverHTTP(t, e, "waits for it")
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+next+"/dependencies", e.key,
		map[string]any{"blocking_wi_id": id, "kind": "blocks"}, nil); code != 201 && code != 200 {
		t.Fatalf("dependency: %d %s", code, raw)
	}
	secret := strings.Repeat("p", 32)
	if code, raw, _ := sessClaim(t, e, id, secret, "k-parked"); code != 200 {
		t.Fatalf("claim: %d %s", code, raw)
	}
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+id+"/session-end", e.key,
		map[string]any{"session_id": secret, "status": api.StatusParked, "note": "parked:env: disk full"}, nil); code != 200 {
		t.Fatalf("park: %d %s", code, raw)
	}
	var got wrappedWI
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+id+"/wrap", e.key,
		map[string]any{"note": "merged by hand"}, &got); code != 200 || got.Status != api.StatusDone || got.ClosedAt == nil || *got.ClosedAt == "" {
		t.Fatalf("wrap of a parked execution ticket: %d %s", code, raw)
	}
	if ev := closedEvents(t, e, id); len(ev) != 1 || ev[0]["note"] != "merged by hand" || ev[0]["_actor"] != rootID {
		t.Fatalf("work_item_closed events = %v", ev)
	}
	var st string
	if err := e.db.QueryRow(`SELECT status FROM work_items WHERE id=?1`, next).Scan(&st); err != nil || st != api.StatusReady {
		t.Fatalf("the ticket waiting for it: %s %v, want ready", st, err)
	}
}

func TestHubWrapEpicWaitsForChildren(t *testing.T) {
	e := newSrvEnv(t)
	epic := createPlainWI(t, e, e.key, "epic")
	var kids [2]string
	for i := range kids {
		var wi wrappedWI
		if code, raw := e.do(t, "POST", "/api/v1/work-items", e.key,
			map[string]any{"project": "alpha", "goal": "child", "parent_id": epic}, &wi); code != 201 {
			t.Fatalf("child: %d %s", code, raw)
		}
		kids[i] = wi.ID
	}
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+kids[0]+"/wrap", e.key, nil, nil); code != 200 {
		t.Fatalf("wrap child: %d %s", code, raw)
	}
	code, raw := e.do(t, "POST", "/api/v1/work-items/"+epic+"/wrap", e.key, nil, nil)
	if c, reason := errEnvelope(t, raw); code != 409 || c != api.ErrCoreConflict || reason != "OPEN_CHILDREN" ||
		!strings.Contains(string(raw), "1 child ticket(s)") {
		t.Fatalf("wrap of an epic with an open child: %d %s", code, raw)
	}
	if ev := closedEvents(t, e, epic); len(ev) != 0 {
		t.Fatalf("refused wrap recorded %v", ev)
	}
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+kids[1]+"/cancel", e.key, map[string]any{}, nil); code != 200 {
		t.Fatalf("cancel child: %d %s", code, raw)
	}
	var got wrappedWI
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+epic+"/wrap", e.key, nil, &got); code != 200 || got.Status != api.StatusDone {
		t.Fatalf("wrap of an epic with terminal children: %d %s", code, raw)
	}
}
