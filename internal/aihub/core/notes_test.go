package core

// notes_test.go — run notes: only the session's machine writes and marks
// them while the session runs; a retried note is stored once; the wrap's
// default marking leaves a mark alone; the list's state and milestone
// filters.

import (
	"strconv"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

// noteSession puts a work item in status with machine holding its session.
func noteSession(t *testing.T, env *testEnv, wi, status, machine string) {
	t.Helper()
	if _, err := env.DB.Exec(`UPDATE work_items SET status=?2, session_machine=?3 WHERE id=?1`, wi, status, nullableText(machine)); err != nil {
		t.Fatal(err)
	}
}

func noteReq(kind, title, dedup string) api.RunNoteAdd {
	return api.RunNoteAdd{Kind: kind, Title: title, Body: "why", Evidence: "go test ./x → exit 0", Step: "build", Round: 1, Spawn: 1,
		NotedAt: "2026-12-07T09:00:00Z", Dedup: dedup}
}

func mustNote(t *testing.T, env *testEnv, wi, machine string, req api.RunNoteAdd) *api.RunNote {
	t.Helper()
	n, _, err := env.WIs.AddNote(wi, machine, req)
	if err != nil {
		t.Fatalf("add note: %v", err)
	}
	return n
}

func TestNoteOnlyTheSessionMachineWritesWhileTheSessionRuns(t *testing.T) {
	env := newEnv(t)
	wi := mustCreateWI(t, env, "notes", nil, "")
	if _, _, err := env.WIs.AddNote(wi, "m1", noteReq(api.NoteKindDecision, "chose A", "d1")); !IsCode(err, api.ErrAuthForbidden) {
		t.Fatalf("no session: %v, want AUTH-403", err)
	}
	noteSession(t, env, wi, api.StatusRunning, "m1")
	if _, _, err := env.WIs.AddNote(wi, "m2", noteReq(api.NoteKindDecision, "chose A", "d1")); !IsCode(err, api.ErrAuthForbidden) {
		t.Fatalf("another machine: %v, want AUTH-403", err)
	}
	n, created, err := env.WIs.AddNote(wi, "m1", noteReq(api.NoteKindDecision, "chose A", "d1"))
	if err != nil || !created {
		t.Fatalf("holder: %v created=%v", err, created)
	}
	if n.State != api.NoteOpen || n.MachineID != "m1" || n.NotedAt != "2026-12-07T09:00:00Z" || n.CreatedAt == "" || n.Slug != "alpha#1" {
		t.Fatalf("stored note %+v", n)
	}
	again, created, err := env.WIs.AddNote(wi, "m1", noteReq(api.NoteKindDecision, "chose A", "d1"))
	if err != nil || created || again.ID != n.ID {
		t.Fatalf("the same dedup again: %v created=%v id=%s, want the stored note", err, created, again.ID)
	}
	noteSession(t, env, wi, api.StatusParked, "m1")
	if _, _, err := env.WIs.AddNote(wi, "m1", noteReq(api.NoteKindRisk, "late", "d2")); !IsCode(err, api.ErrCoreConflict) {
		t.Fatalf("session ended: %v, want CORE-409", err)
	}
}

func TestNoteAddRefusesBadInput(t *testing.T) {
	env := newEnv(t)
	wi := mustCreateWI(t, env, "notes", nil, "")
	noteSession(t, env, wi, api.StatusRunning, "m1")
	long := strings.Repeat("x", api.NoteBodyMaxBytes+1)
	for name, c := range map[string]struct {
		mut  func(*api.RunNoteAdd)
		code string
	}{
		"kind":      {func(r *api.RunNoteAdd) { r.Kind = "自行决定" }, api.ErrCoreBadInput},
		"no title":  {func(r *api.RunNoteAdd) { r.Title = " " }, api.ErrCoreBadInput},
		"two lines": {func(r *api.RunNoteAdd) { r.Title = "a\nb" }, api.ErrCoreBadInput},
		"body":      {func(r *api.RunNoteAdd) { r.Body = long }, api.ErrCoreBadInput},
		"time":      {func(r *api.RunNoteAdd) { r.NotedAt = "yesterday" }, api.ErrCoreBadInput},
		"dedup":     {func(r *api.RunNoteAdd) { r.Dedup = "" }, api.ErrCoreBadInput},
		"secret":    {func(r *api.RunNoteAdd) { r.Evidence = "key pf_k1_ABCDEFGHIJKLMNOP" }, api.ErrCoreSecret},
	} {
		r := noteReq(api.NoteKindQuestion, "q", "x-"+name)
		c.mut(&r)
		if _, _, err := env.WIs.AddNote(wi, "m1", r); !IsCode(err, c.code) {
			t.Errorf("%s: %v, want %s", name, err, c.code)
		}
	}
	list, err := env.WIs.WorkItemNotes(wi)
	if err != nil || len(list.Notes) != 0 {
		t.Fatalf("refused notes were stored: %v %+v", err, list)
	}
}

func TestNotesPerWorkItemBound(t *testing.T) {
	env := newEnv(t)
	wi := mustCreateWI(t, env, "notes", nil, "")
	noteSession(t, env, wi, api.StatusRunning, "m1")
	for i := 0; i < api.NotesPerWorkItemMax; i++ {
		mustNote(t, env, wi, "m1", noteReq(api.NoteKindNotice, "n", "d"+strconv.Itoa(i+1)))
	}
	if _, _, err := env.WIs.AddNote(wi, "m1", noteReq(api.NoteKindNotice, "n", "over")); !IsCode(err, api.ErrCoreConflict) {
		t.Fatalf("over the bound: %v, want CORE-409", err)
	}
	if _, created, err := env.WIs.AddNote(wi, "m1", noteReq(api.NoteKindNotice, "n", "d1")); err != nil || created {
		t.Fatalf("a stored dedup at the bound: %v created=%v, want the stored note", err, created)
	}
}

func TestNoteMarkOnlyOpen(t *testing.T) {
	env := newEnv(t)
	wi := mustCreateWI(t, env, "notes", nil, "")
	noteSession(t, env, wi, api.StatusRunning, "m1")
	a := mustNote(t, env, wi, "m1", noteReq(api.NoteKindDecision, "a", "a"))
	b := mustNote(t, env, wi, "m1", noteReq(api.NoteKindNotice, "b", "b"))
	if _, err := env.WIs.MarkNote(wi, a.ID, "m2", api.RunNoteMark{State: api.NoteHandled}); !IsCode(err, api.ErrAuthForbidden) {
		t.Fatalf("another machine marks: %v", err)
	}
	for _, gone := range []string{"pending", "agreed", api.NoteOpen} {
		if _, err := env.WIs.MarkNote(wi, a.ID, "m1", api.RunNoteMark{State: gone}); !IsCode(err, api.ErrCoreBadInput) {
			t.Fatalf("%s is no mark: %v", gone, err)
		}
	}
	got, err := env.WIs.MarkNote(wi, a.ID, "m1", api.RunNoteMark{State: api.NoteHandled, Reason: "fixed later in the run"})
	if err != nil || got.State != api.NoteHandled || got.MarkReason == "" || got.MarkedAt == "" {
		t.Fatalf("mark: %v %+v", err, got)
	}
	got, err = env.WIs.MarkNote(wi, a.ID, "m1", api.RunNoteMark{State: api.NoteDropped, OnlyOpen: true})
	if err != nil || got.State != api.NoteHandled {
		t.Fatalf("only_open on a marked note: %v %+v, want it unchanged", err, got)
	}
	got, err = env.WIs.MarkNote(wi, b.ID, "m1", api.RunNoteMark{State: api.NoteFollowUp, OnlyOpen: true})
	if err != nil || got.State != api.NoteFollowUp {
		t.Fatalf("only_open on an open note: %v %+v", err, got)
	}
	other := mustCreateWI(t, env, "other", nil, "")
	noteSession(t, env, other, api.StatusRunning, "m1")
	if _, err := env.WIs.MarkNote(other, a.ID, "m1", api.RunNoteMark{State: api.NoteDropped}); !IsCode(err, api.ErrCoreNotFound) {
		t.Fatalf("a note of another work item: %v, want CORE-404", err)
	}
	if got, err = env.WIs.MarkNote(wi, a.ID, "m1", api.RunNoteMark{State: api.NoteDropped}); err != nil || got.State != api.NoteDropped {
		t.Fatalf("a mark changed again: %v %+v", err, got)
	}
}

func noteIDs(l *api.RunNotesList) string {
	var ids []string
	for _, n := range l.Notes {
		ids = append(ids, n.Title)
	}
	return strings.Join(ids, ",")
}

func TestNotesListFilters(t *testing.T) {
	env := newEnv(t)
	a := mustCreateWI(t, env, "in rc.2", nil, "")
	b := mustCreateWI(t, env, "in rc.3", nil, "")
	if _, err := env.DB.Exec(`UPDATE work_items SET milestone = CASE id WHEN ?1 THEN 'rc.2' ELSE 'rc.3' END WHERE id IN (?1, ?2)`, a, b); err != nil {
		t.Fatal(err)
	}
	for i, wi := range []string{a, a, b} {
		noteSession(t, env, wi, api.StatusRunning, "m1")
		n := mustNote(t, env, wi, "m1", noteReq(api.NoteKindQuestion, []string{"a1", "a2", "b1"}[i], string(rune('x'+i))))
		if i == 1 {
			if _, err := env.WIs.MarkNote(wi, n.ID, "m1", api.RunNoteMark{State: api.NoteFollowUp}); err != nil {
				t.Fatal(err)
			}
		}
	}
	list := func(f NoteFilter) string {
		l, err := env.WIs.ListNotes(f)
		if err != nil {
			t.Fatal(err)
		}
		return noteIDs(l)
	}
	if g := list(NoteFilter{Milestone: "rc.2"}); g != "a1,a2" {
		t.Fatalf("rc.2 = %s", g)
	}
	if g := list(NoteFilter{State: api.NoteOpen}); g != "a1,b1" {
		t.Fatalf("open = %s", g)
	}
	if g := list(NoteFilter{State: api.NoteFollowUp, Milestone: "rc.2"}); g != "a2" {
		t.Fatalf("rc.2 follow-ups = %s", g)
	}
	got, err := env.WIs.ListNotes(NoteFilter{})
	if err != nil || len(got.Tickets) != 2 || got.Tickets[0].Goal != "in rc.2" {
		t.Fatalf("tickets = %v %+v", err, got)
	}
	for _, gone := range []string{"unresolved", "pending", "nope"} {
		if _, err := env.WIs.ListNotes(NoteFilter{State: gone}); !IsCode(err, api.ErrCoreBadInput) {
			t.Fatalf("state %s: %v, want CORE-400", gone, err)
		}
	}
}

func TestProjectDeleteTakesItsNotes(t *testing.T) {
	env := newEnv(t)
	wi := mustCreateWI(t, env, "notes", nil, "")
	noteSession(t, env, wi, api.StatusRunning, "m1")
	mustNote(t, env, wi, "m1", noteReq(api.NoteKindDecision, "a", "a"))
	noteSession(t, env, wi, api.StatusCanceled, "")
	if _, _, err := env.Admin.DeleteProject(env.Project, env.UserID, false); err != nil {
		t.Fatalf("delete project: %v", err)
	}
	var n int
	if err := env.DB.QueryRow(`SELECT COUNT(*) FROM wi_notes`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("notes left: %d %v", n, err)
	}
}

func TestNotesListPages(t *testing.T) {
	env := newEnv(t)
	saved := noteListMax
	noteListMax = 2
	t.Cleanup(func() { noteListMax = saved })
	wi := mustCreateWI(t, env, "notes", nil, "")
	noteSession(t, env, wi, api.StatusRunning, "m1")
	for _, title := range []string{"a", "b", "c"} {
		mustNote(t, env, wi, "m1", noteReq(api.NoteKindNotice, title, title))
	}
	first, err := env.WIs.ListNotes(NoteFilter{})
	if err != nil || noteIDs(first) != "a,b" || first.NextCursor == "" {
		t.Fatalf("first page: %v %s %q", err, noteIDs(first), first.NextCursor)
	}
	second, err := env.WIs.ListNotes(NoteFilter{After: first.NextCursor})
	if err != nil || noteIDs(second) != "c" || second.NextCursor != "" {
		t.Fatalf("second page: %v %s %q", err, noteIDs(second), second.NextCursor)
	}
	if second.Notes[0].NotedAt == "" || second.Notes[0].CreatedAt == "" {
		t.Fatalf("a listed note carries its stamps: %+v", second.Notes[0])
	}
}
