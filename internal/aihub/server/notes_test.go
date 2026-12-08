package server

// notes_test.go — the run-note doors: a note is written and marked only by
// a signed request of the machine holding the session (an unsigned one is
// refused before anything is written); the list narrows to the caller's
// projects; nobody concludes a note (the resolve door is gone, a create's
// resolves_note is an unknown field it ignores).

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/machinesign"
)

func TestNoteDoorsWriteMarkList(t *testing.T) {
	e := newSrvEnv(t)
	id := createExecWIOverHTTP(t, e, "notes door")
	priv, _ := signedMachineFor(t, e, "m_notes", e.adminID)
	otherPriv, _ := signedMachineFor(t, e, "m_other", e.adminID)
	if _, err := e.db.Exec(`UPDATE work_items SET status='running', session_machine='m_notes' WHERE id=?1`, id); err != nil {
		t.Fatal(err)
	}
	path := "/api/v1/work-items/" + id + "/notes"
	note := map[string]any{"kind": "question", "title": "which default", "body": "took the safe one",
		"step": "build", "round": 1, "spawn": 1, "noted_at": "2026-12-07T09:00:00Z", "dedup": "d1"}
	if code, raw := e.do(t, "POST", path, e.key, note, nil); code != 401 {
		t.Fatalf("an unsigned note: %d %s", code, raw)
	}
	if code, raw := e.doSigned(t, "POST", path, e.key, "m_other", otherPriv, 0, note); code != 403 || !strings.Contains(string(raw), "SESSION_NOT_HELD") {
		t.Fatalf("a machine without the session: %d %s", code, raw)
	}
	var n api.RunNote
	code, raw := e.doSigned(t, "POST", path, e.key, "m_notes", priv, 0, note)
	if code != 201 {
		t.Fatalf("the holder's note: %d %s", code, raw)
	}
	if err := json.Unmarshal(raw, &n); err != nil || n.State != "open" || n.MachineID != "m_notes" {
		t.Fatalf("stored: %v %s", err, raw)
	}
	// a host's retry carries a fresh nonce, so it signs new bytes even
	// within the same second
	if code, raw := e.doSignedNonce(t, "POST", path, e.key, "m_notes", priv, 0, machinesign.NewNonce(), note); code != 200 || !strings.Contains(string(raw), n.ID) {
		t.Fatalf("the same dedup again: %d %s", code, raw)
	}
	if code, raw := e.do(t, "POST", path+"/"+n.ID+"/mark", e.key, map[string]any{"state": "follow_up"}, nil); code != 401 {
		t.Fatalf("an unsigned mark: %d %s", code, raw)
	}
	if code, raw := e.doSigned(t, "POST", path+"/"+n.ID+"/mark", e.key, "m_notes", priv, 0, map[string]any{"state": "pending"}); code != 400 {
		t.Fatalf("the pending mark is gone: %d %s", code, raw)
	}
	if code, raw := e.doSigned(t, "POST", path+"/"+n.ID+"/mark", e.key, "m_notes", priv, 0, map[string]any{"state": "follow_up"}); code != 200 || !strings.Contains(string(raw), `"state":"follow_up"`) {
		t.Fatalf("the holder's mark: %d %s", code, raw)
	}

	_, viewerKey := memberUser(t, e, "notes-viewer", "viewer")
	_, outsiderKey := memberUser(t, e, "notes-outsider", "")
	var list api.RunNotesList
	if code, raw := e.do(t, "GET", "/api/v1/notes?state=follow_up", viewerKey, nil, &list); code != 200 || len(list.Notes) != 1 || len(list.Tickets) != 1 || list.Tickets[0].Goal != "notes door" {
		t.Fatalf("a member's list: %d %s", code, raw)
	}
	if code, raw := e.do(t, "GET", "/api/v1/notes?project=alpha", e.key, nil, &list); code != 200 || len(list.Notes) != 1 {
		t.Fatalf("the admin's project list: %d %s", code, raw)
	}
	if code, raw := e.do(t, "GET", "/api/v1/notes/"+n.ID, viewerKey, nil, nil); code != 200 || !strings.Contains(string(raw), `"state":"follow_up"`) {
		t.Fatalf("a member reads the note: %d %s", code, raw)
	}
	if code, raw := e.do(t, "GET", "/api/v1/notes", outsiderKey, nil, &list); code != 200 || len(list.Notes) != 0 {
		t.Fatalf("an outsider reads none: %d %s", code, raw)
	}
	for _, q := range []string{"state=nope", "state=unresolved", "state=pending"} {
		if code, raw := e.do(t, "GET", "/api/v1/notes?"+q, e.key, nil, nil); code != 400 {
			t.Fatalf("%s: %d %s", q, code, raw)
		}
	}
	if code, raw := e.do(t, "GET", "/api/v1/work-items/"+id+"/notes", outsiderKey, nil, nil); code != 404 {
		t.Fatalf("an outsider's work item notes: %d %s", code, raw)
	}
	if code, raw := e.do(t, "GET", "/api/v1/work-items/"+id+"/notes", viewerKey, nil, &list); code != 200 || len(list.Notes) != 1 {
		t.Fatalf("a member's work item notes: %d %s", code, raw)
	}

	if code, raw := e.do(t, "POST", "/api/v1/notes/"+n.ID+"/resolve", e.key, map[string]any{"decision": "agree"}, nil); code != 404 && code != 405 {
		t.Fatalf("the resolve door is gone: %d %s", code, raw)
	}
	body := map[string]any{"project": "alpha", "goal": "follow-up", "relations": []map[string]any{{"kind": "follows_up", "from": id}},
		"resolves_note": map[string]any{"id": n.ID, "reason": "not a risk"}}
	if code, raw := e.do(t, "POST", "/api/v1/work-items", e.key, body, nil); code != 201 {
		t.Fatalf("a create carrying resolves_note: %d %s", code, raw)
	}
	var after api.RunNote
	if code, raw := e.do(t, "GET", "/api/v1/notes/"+n.ID, e.key, nil, &after); code != 200 || after.State != "follow_up" {
		t.Fatalf("a create's resolves_note concludes nothing: %d %s", code, raw)
	}
}
