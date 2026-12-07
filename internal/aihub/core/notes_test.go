package core

// notes_test.go — run notes: only the session's machine writes and marks
// them while the session runs; a retried note is stored once; the wrap's
// default marking leaves a mark alone; the unresolved set (pending, or open
// on a work item that settled) and a milestone's deferrals; a person's
// agreement, deferral and disagreement, each once.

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

func TestNoteMarkOnlyOpenAndConclusionsStay(t *testing.T) {
	env := newEnv(t)
	wi := mustCreateWI(t, env, "notes", nil, "")
	noteSession(t, env, wi, api.StatusRunning, "m1")
	a := mustNote(t, env, wi, "m1", noteReq(api.NoteKindDecision, "a", "a"))
	b := mustNote(t, env, wi, "m1", noteReq(api.NoteKindNotice, "b", "b"))
	if _, err := env.WIs.MarkNote(wi, a.ID, "m2", api.RunNoteMark{State: api.NoteHandled}); !IsCode(err, api.ErrAuthForbidden) {
		t.Fatalf("another machine marks: %v", err)
	}
	if _, err := env.WIs.MarkNote(wi, a.ID, "m1", api.RunNoteMark{State: api.NoteAgreed}); !IsCode(err, api.ErrCoreBadInput) {
		t.Fatalf("a conclusion is no mark: %v", err)
	}
	got, err := env.WIs.MarkNote(wi, a.ID, "m1", api.RunNoteMark{State: api.NoteHandled, Reason: "fixed later in the run"})
	if err != nil || got.State != api.NoteHandled || got.MarkReason == "" || got.MarkedAt == "" {
		t.Fatalf("mark: %v %+v", err, got)
	}
	got, err = env.WIs.MarkNote(wi, a.ID, "m1", api.RunNoteMark{State: api.NotePending, OnlyOpen: true})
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
	if _, err := env.WIs.MarkNote(wi, a.ID, "m1", api.RunNoteMark{State: api.NotePending}); err != nil {
		t.Fatal(err)
	}
	if _, err := env.WIs.ResolveNote(a.ID, env.UserID, api.BasisAdmin, api.RunNoteResolve{Decision: api.NoteDecisionAgree}); err != nil {
		t.Fatal(err)
	}
	if _, err := env.WIs.MarkNote(wi, a.ID, "m1", api.RunNoteMark{State: api.NoteDropped}); !IsCode(err, api.ErrCoreConflict) {
		t.Fatalf("marking a concluded note: %v, want CORE-409", err)
	}
}

func noteIDs(l *api.RunNotesList) string {
	var ids []string
	for _, n := range l.Notes {
		ids = append(ids, n.Title)
	}
	return strings.Join(ids, ",")
}

func TestNotesUnresolvedSet(t *testing.T) {
	env := newEnv(t)
	run := mustCreateWI(t, env, "running", nil, "")
	stop := mustCreateWI(t, env, "stopped", nil, "")
	for _, wi := range []string{run, stop} {
		noteSession(t, env, wi, api.StatusRunning, "m1")
	}
	mustNote(t, env, run, "m1", noteReq(api.NoteKindDecision, "run-open", "1"))
	p := mustNote(t, env, run, "m1", noteReq(api.NoteKindQuestion, "run-pending", "2"))
	h := mustNote(t, env, run, "m1", noteReq(api.NoteKindNotice, "run-handled", "3"))
	mustNote(t, env, stop, "m1", noteReq(api.NoteKindRisk, "stop-open", "4"))
	for id, st := range map[string]string{p.ID: api.NotePending, h.ID: api.NoteHandled} {
		if _, err := env.WIs.MarkNote(run, id, "m1", api.RunNoteMark{State: st}); err != nil {
			t.Fatal(err)
		}
	}
	noteSession(t, env, stop, api.StatusCanceled, "")
	got, err := env.WIs.ListNotes(NoteFilter{State: api.NoteUnresolved})
	if err != nil {
		t.Fatal(err)
	}
	if s := noteIDs(got); s != "run-pending,stop-open" {
		t.Fatalf("unresolved = %s, want run-pending,stop-open", s)
	}
	if len(got.Tickets) != 2 || got.Tickets[0].Goal != "running" {
		t.Fatalf("tickets = %+v", got.Tickets)
	}
	// a work item that will run again keeps its open notes for its wrap
	noteSession(t, env, stop, api.StatusReady, "")
	if got, _ = env.WIs.ListNotes(NoteFilter{State: api.NoteUnresolved}); noteIDs(got) != "run-pending" {
		t.Fatalf("unresolved with the stopped item ready again = %s", noteIDs(got))
	}
	if _, err := env.WIs.ListNotes(NoteFilter{State: "nope"}); !IsCode(err, api.ErrCoreBadInput) {
		t.Fatalf("unknown state: %v", err)
	}
}

func TestNotesMilestoneGateAndDeferral(t *testing.T) {
	env := newEnv(t)
	a := mustCreateWI(t, env, "in rc.2", nil, "")
	b := mustCreateWI(t, env, "in rc.3", nil, "")
	if _, err := env.DB.Exec(`UPDATE work_items SET milestone = CASE id WHEN ?1 THEN 'rc.2' ELSE 'rc.3' END WHERE id IN (?1, ?2)`, a, b); err != nil {
		t.Fatal(err)
	}
	var notes []*api.RunNote
	for i, wi := range []string{a, a, b} {
		noteSession(t, env, wi, api.StatusRunning, "m1")
		n := mustNote(t, env, wi, "m1", noteReq(api.NoteKindQuestion, []string{"a1", "a2", "b1"}[i], string(rune('x'+i))))
		if _, err := env.WIs.MarkNote(wi, n.ID, "m1", api.RunNoteMark{State: api.NotePending}); err != nil {
			t.Fatal(err)
		}
		notes = append(notes, n)
	}
	gate := func(ms string) string {
		l, err := env.WIs.ListNotes(NoteFilter{State: api.NoteUnresolved, Milestone: ms})
		if err != nil {
			t.Fatal(err)
		}
		return noteIDs(l)
	}
	if g := gate("rc.2"); g != "a1,a2" {
		t.Fatalf("rc.2 gate = %s", g)
	}
	if _, err := env.WIs.ResolveNote(notes[0].ID, env.UserID, api.BasisMaintainer, api.RunNoteResolve{Decision: api.NoteDecisionDefer}); !IsCode(err, api.ErrCoreBadInput) {
		t.Fatalf("a deferral without a target: %v", err)
	}
	if _, err := env.WIs.ResolveNote(notes[0].ID, env.UserID, api.BasisMaintainer, api.RunNoteResolve{Decision: api.NoteDecisionDefer, DeferMilestone: "rc.3", DeferWI: b}); !IsCode(err, api.ErrCoreBadInput) {
		t.Fatalf("a deferral with two targets: %v", err)
	}
	d, err := env.WIs.ResolveNote(notes[0].ID, env.UserID, api.BasisMaintainer, api.RunNoteResolve{Decision: api.NoteDecisionDefer, DeferMilestone: "rc.3", Reason: "after the release"})
	if err != nil || d.State != api.NoteDeferred || d.ResolvedBy != env.UserID || d.ResolvedAt == "" || d.ResolvedBasis != api.BasisMaintainer {
		t.Fatalf("defer: %v %+v", err, d)
	}
	w, err := env.WIs.ResolveNote(notes[1].ID, env.UserID, api.BasisReporter, api.RunNoteResolve{Decision: api.NoteDecisionDefer, DeferWI: "alpha#2"})
	if err != nil || w.DeferWI != b || w.ResolvedBasis != api.BasisReporter {
		t.Fatalf("defer to a work item: %v %+v", err, w)
	}
	if g := gate("rc.2"); g != "" {
		t.Fatalf("rc.2 gate after the deferrals = %s, want none", g)
	}
	if g := gate("rc.3"); g != "a1,b1" {
		t.Fatalf("rc.3 gate = %s, want the deferral to rc.3 and its own", g)
	}
	// a deferred note is concluded again later; repeating answers it as it is
	if _, err := env.WIs.ResolveNote(notes[0].ID, env.UserID, api.BasisMaintainer, api.RunNoteResolve{Decision: api.NoteDecisionAgree}); err != nil {
		t.Fatal(err)
	}
	if again, err := env.WIs.ResolveNote(notes[0].ID, env.UserID, api.BasisReporter, api.RunNoteResolve{Decision: api.NoteDecisionAgree}); err != nil || again.State != api.NoteAgreed || again.ResolvedBasis != api.BasisMaintainer {
		t.Fatalf("agree twice: %v, want the first conclusion and its basis kept", err)
	}
	if _, err := env.WIs.ResolveNote(notes[0].ID, env.UserID, api.BasisMaintainer, api.RunNoteResolve{Decision: api.NoteDecisionDefer, DeferMilestone: "rc.4"}); !IsCode(err, api.ErrCoreConflict) {
		t.Fatalf("deferring an agreed note: %v, want CORE-409", err)
	}
}

func TestNoteResolveWaitsForTheWrap(t *testing.T) {
	env := newEnv(t)
	wi := mustCreateWI(t, env, "notes", nil, "")
	noteSession(t, env, wi, api.StatusRunning, "m1")
	n := mustNote(t, env, wi, "m1", noteReq(api.NoteKindDecision, "a", "a"))
	if _, err := env.WIs.ResolveNote(n.ID, env.UserID, api.BasisAdmin, api.RunNoteResolve{Decision: api.NoteDecisionAgree}); !IsCode(err, api.ErrCoreConflict) {
		t.Fatalf("an open note of a running item: %v, want CORE-409", err)
	}
	if _, err := env.WIs.MarkNote(wi, n.ID, "m1", api.RunNoteMark{State: api.NoteFollowUp}); err != nil {
		t.Fatal(err)
	}
	if _, err := env.WIs.ResolveNote(n.ID, env.UserID, api.BasisAdmin, api.RunNoteResolve{Decision: api.NoteDecisionAgree}); !IsCode(err, api.ErrCoreConflict) {
		t.Fatalf("a follow-up note: %v, want CORE-409", err)
	}
	if _, err := env.WIs.ResolveNote(n.ID, env.UserID, "writer", api.RunNoteResolve{Decision: api.NoteDecisionAgree}); !IsCode(err, api.ErrCoreInternal) {
		t.Fatalf("a basis that is none of the three: %v", err)
	}
	if _, err := env.WIs.ResolveNote("win_nope", env.UserID, api.BasisAdmin, api.RunNoteResolve{Decision: api.NoteDecisionAgree}); !IsCode(err, api.ErrCoreNotFound) {
		t.Fatalf("no such note: %v", err)
	}
}

func TestNoteDisagreeOnceInTheCreateTransaction(t *testing.T) {
	env := newEnv(t)
	wi := mustCreateWI(t, env, "notes", nil, "")
	followup := mustCreateWI(t, env, "follow-up", nil, "")
	noteSession(t, env, wi, api.StatusRunning, "m1")
	n := mustNote(t, env, wi, "m1", noteReq(api.NoteKindDecision, "a", "a"))
	if _, err := env.WIs.MarkNote(wi, n.ID, "m1", api.RunNoteMark{State: api.NotePending}); err != nil {
		t.Fatal(err)
	}
	disagree := func(reason string) error {
		tx, err := env.DB.Begin()
		if err != nil {
			t.Fatal(err)
		}
		defer tx.Rollback()
		if err := disagreeNote(tx, api.RunNoteDisagree{ID: n.ID, Reason: reason}, followup, env.UserID, api.BasisMaintainer); err != nil {
			return err
		}
		return tx.Commit()
	}
	if err := disagree(" "); !IsCode(err, api.ErrCoreBadInput) {
		t.Fatalf("no reason: %v", err)
	}
	if err := disagree("B is right"); err != nil {
		t.Fatal(err)
	}
	got, _ := noteByID(env.DB, n.ID)
	if got.State != api.NoteDisagreed || got.FollowupWI != followup || got.ResolutionReason != "B is right" || got.ResolvedBasis != api.BasisMaintainer {
		t.Fatalf("disagreed note %+v", got)
	}
	err := disagree("again")
	if !IsCode(err, api.ErrCoreConflict) || !strings.Contains(err.Error(), followup) {
		t.Fatalf("disagree twice: %v, want CORE-409 naming %s", err, followup)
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

func TestNoteDisagreeFilesTheFollowUpInOneCreate(t *testing.T) {
	env := newEnv(t)
	wi := mustCreateWI(t, env, "notes", nil, "")
	other := mustCreateWI(t, env, "other", nil, "")
	noteSession(t, env, wi, api.StatusRunning, "m1")
	n := mustNote(t, env, wi, "m1", noteReq(api.NoteKindDecision, "a", "a"))
	if _, err := env.WIs.MarkNote(wi, n.ID, "m1", api.RunNoteMark{State: api.NotePending}); err != nil {
		t.Fatal(err)
	}
	count := func() int {
		var c int
		if err := env.DB.QueryRow(`SELECT COUNT(*) FROM work_items`).Scan(&c); err != nil {
			t.Fatal(err)
		}
		return c
	}
	before := count()
	req := func(from string) CreateRequest {
		return CreateRequest{Project: "alpha", Goal: "follow-up", Reporter: env.UserID, ResolvesNoteBasis: api.BasisReporter,
			Relations:    []Relation{{Kind: api.KindFollowsUp, From: from}},
			ResolvesNote: &api.RunNoteDisagree{ID: n.ID, Reason: "B is right"}}
	}
	if _, err := env.WIs.Create(req(other)); !IsCode(err, api.ErrCoreBadInput) || !strings.Contains(err.Error(), "follows_up") {
		t.Fatalf("a follows_up of another work item: %v, want CORE-400", err)
	}
	bad := req(wi)
	bad.ResolvesNote = &api.RunNoteDisagree{ID: n.ID, Reason: " "}
	if _, err := env.WIs.Create(bad); !IsCode(err, api.ErrCoreBadInput) {
		t.Fatalf("no reason: %v, want CORE-400", err)
	}
	if count() != before {
		t.Fatal("a refused create filed a work item")
	}
	f, err := env.WIs.Create(req(wi))
	if err != nil {
		t.Fatal(err)
	}
	got, _ := noteByID(env.DB, n.ID)
	if got.State != api.NoteDisagreed || got.FollowupWI != f.ID || got.ResolvedBasis != api.BasisReporter || got.ResolvedBy != env.UserID {
		t.Fatalf("the note after the follow-up's create: %+v", got)
	}
	var kind string
	if err := env.DB.QueryRow(`SELECT kind FROM wi_dependencies WHERE blocking_wi_id=?1 AND blocked_wi_id=?2`, wi, f.ID).Scan(&kind); err != nil || kind != api.KindFollowsUp {
		t.Fatalf("the relation: %q %v", kind, err)
	}
	if _, err := env.WIs.Create(req(wi)); !IsCode(err, api.ErrCoreConflict) || !strings.Contains(err.Error(), f.ID) {
		t.Fatalf("a second follow-up: %v, want CORE-409 naming %s", err, f.ID)
	}
	if count() != before+1 {
		t.Fatal("the retried create filed a second follow-up")
	}
}
