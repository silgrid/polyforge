package server

// notes_test.go — the run-note doors: a note is written and marked only by
// a signed request of the machine holding the session (an unsigned one is
// refused before anything is written); the list narrows to the caller's
// projects and, with related=1, to the notes the caller may conclude; a
// conclusion needs the reporter, a maintainer or an admin.

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/machinesign"
)

func TestNoteDoorsWriteMarkListResolve(t *testing.T) {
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
	if code, raw := e.do(t, "POST", path+"/"+n.ID+"/mark", e.key, map[string]any{"state": "pending"}, nil); code != 401 {
		t.Fatalf("an unsigned mark: %d %s", code, raw)
	}
	if code, raw := e.doSigned(t, "POST", path+"/"+n.ID+"/mark", e.key, "m_notes", priv, 0, map[string]any{"state": "pending"}); code != 200 || !strings.Contains(string(raw), `"state":"pending"`) {
		t.Fatalf("the holder's mark: %d %s", code, raw)
	}

	viewerID, viewerKey := memberUser(t, e, "notes-viewer", "viewer")
	_, outsiderKey := memberUser(t, e, "notes-outsider", "")
	var list api.RunNotesList
	if code, raw := e.do(t, "GET", "/api/v1/notes?state=unresolved", viewerKey, nil, &list); code != 200 || len(list.Notes) != 1 || len(list.Tickets) != 1 || list.Tickets[0].Goal != "notes door" {
		t.Fatalf("a member's list: %d %s", code, raw)
	}
	if code, raw := e.do(t, "GET", "/api/v1/notes?state=unresolved&related=1", viewerKey, nil, &list); code != 200 || len(list.Notes) != 0 {
		t.Fatalf("a viewer concludes none of them: %d %s", code, raw)
	}
	if code, raw := e.do(t, "GET", "/api/v1/notes?state=unresolved&related=1&project=alpha", e.key, nil, &list); code != 200 || len(list.Notes) != 1 {
		t.Fatalf("the admin's related list: %d %s", code, raw)
	}
	if code, raw := e.do(t, "GET", "/api/v1/notes", outsiderKey, nil, &list); code != 200 || len(list.Notes) != 0 {
		t.Fatalf("an outsider reads none: %d %s", code, raw)
	}
	if code, raw := e.do(t, "GET", "/api/v1/notes?state=nope", e.key, nil, nil); code != 400 {
		t.Fatalf("an unknown state: %d %s", code, raw)
	}
	if code, raw := e.do(t, "GET", "/api/v1/work-items/"+id+"/notes", outsiderKey, nil, nil); code != 404 {
		t.Fatalf("an outsider's work item notes: %d %s", code, raw)
	}
	if code, raw := e.do(t, "GET", "/api/v1/work-items/"+id+"/notes", viewerKey, nil, &list); code != 200 || len(list.Notes) != 1 {
		t.Fatalf("a member's work item notes: %d %s", code, raw)
	}

	resolve := "/api/v1/notes/" + n.ID + "/resolve"
	agree := map[string]any{"decision": "agree"}
	if code, raw := e.do(t, "POST", resolve, outsiderKey, agree, nil); code != 404 {
		t.Fatalf("an outsider concludes: %d %s", code, raw)
	}
	if code, raw := e.do(t, "POST", resolve, viewerKey, agree, nil); code != 403 {
		t.Fatalf("a viewer concludes: %d %s (viewer %s)", code, raw, viewerID)
	}
	if code, raw := e.do(t, "POST", resolve, e.key, map[string]any{"decision": "disagree"}, nil); code != 400 {
		t.Fatalf("a disagreement here: %d %s", code, raw)
	}
	// the strongest role that holds is recorded: a maintainer, then a writer as the reporter, then an admin
	maintID, maintKey := memberUser(t, e, "notes-maintainer", "maintainer")
	writerID, writerKey := memberUser(t, e, "notes-writer", "writer")
	if _, err := e.db.Exec(`UPDATE work_items SET reporter=?2 WHERE id=?1`, id, writerID); err != nil {
		t.Fatal(err)
	}
	pend := func(title string) string {
		t.Helper()
		body := map[string]any{"kind": "decision", "title": title, "noted_at": "2026-12-07T09:00:00Z", "dedup": title}
		code, raw := e.doSigned(t, "POST", path, e.key, "m_notes", priv, 0, body)
		var got api.RunNote
		if code != 201 || json.Unmarshal(raw, &got) != nil {
			t.Fatalf("note %s: %d %s", title, code, raw)
		}
		if code, raw := e.doSigned(t, "POST", path+"/"+got.ID+"/mark", e.key, "m_notes", priv, 0, map[string]any{"state": "pending"}); code != 200 {
			t.Fatalf("mark %s: %d %s", title, code, raw)
		}
		return got.ID
	}
	for _, c := range []struct{ key, by, basis string }{{maintKey, maintID, "maintainer"}, {writerKey, writerID, "reporter"}, {e.key, e.adminID, "admin"}} {
		var got api.RunNote
		code, raw := e.do(t, "POST", "/api/v1/notes/"+pend("by-"+c.basis)+"/resolve", c.key, agree, &got)
		if code != 200 || got.State != "agreed" || got.ResolvedBy != c.by || got.ResolvedBasis != c.basis {
			t.Fatalf("%s agrees: %d %s", c.basis, code, raw)
		}
	}
	if code, raw := e.do(t, "POST", resolve, e.key, agree, nil); code != 200 || !strings.Contains(string(raw), `"resolved_basis":"admin"`) {
		t.Fatalf("the admin agrees: %d %s", code, raw)
	}
	if code, raw := e.do(t, "POST", "/api/v1/notes/win_none/resolve", e.key, agree, nil); code != 404 {
		t.Fatalf("no such note: %d %s", code, raw)
	}
}

func TestNoteDisagreeThroughTheCreateDoor(t *testing.T) {
	e := newSrvEnv(t)
	id := createExecWIOverHTTP(t, e, "notes disagree")
	if _, err := e.db.Exec(`UPDATE work_items SET status='running', session_machine='m_d' WHERE id=?1`, id); err != nil {
		t.Fatal(err)
	}
	n, _, err := e.srv.WIs.AddNote(id, "m_d", api.RunNoteAdd{Kind: api.NoteKindRisk, Title: "r", NotedAt: "2026-12-07T09:00:00Z", Dedup: "d"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := e.srv.WIs.MarkNote(id, n.ID, "m_d", api.RunNoteMark{State: api.NotePending}); err != nil {
		t.Fatal(err)
	}
	_, viewerKey := memberUser(t, e, "notes-d-viewer", "viewer")
	_, writerKey := memberUser(t, e, "notes-d-writer", "writer")
	if code, raw := e.do(t, "GET", "/api/v1/notes/"+n.ID, viewerKey, nil, nil); code != 200 || !strings.Contains(string(raw), `"state":"pending"`) {
		t.Fatalf("a member reads the note: %d %s", code, raw)
	}
	body := map[string]any{"project": "alpha", "goal": "follow-up", "relations": []map[string]any{{"kind": "follows_up", "from": id}},
		"resolves_note": map[string]any{"id": n.ID, "reason": "not a risk"}}
	if code, raw := e.do(t, "POST", "/api/v1/work-items", writerKey, body, nil); code != 403 {
		t.Fatalf("a writer who neither filed nor maintains: %d %s", code, raw)
	}
	var f struct {
		ID string `json:"id"`
	}
	if code, raw := e.do(t, "POST", "/api/v1/work-items", e.key, body, &f); code != 201 || f.ID == "" {
		t.Fatalf("the reporter's follow-up: %d %s", code, raw)
	}
	var got api.RunNote
	if code, raw := e.do(t, "GET", "/api/v1/notes/"+n.ID, e.key, nil, &got); code != 200 || got.State != "disagreed" || got.FollowupWI != f.ID || got.ResolvedBasis != "admin" {
		t.Fatalf("the note: %d %s", code, raw)
	}
	if code, raw := e.do(t, "POST", "/api/v1/work-items", e.key, body, nil); code != 409 || !strings.Contains(string(raw), f.ID) {
		t.Fatalf("a retried follow-up: %d %s", code, raw)
	}
}
