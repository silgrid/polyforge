package core

// notes.go: a work item's run notes (api/notes.go). AIHub judges nothing
// about a note's content: the host holding the work item's session writes
// and marks notes, a person concludes them. Every write is one
// transaction that reads the note's work item and the note it changes,
// so a mark racing a person's conclusion leaves exactly one of them.

import (
	"database/sql"
	"errors"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/secretpat"
)

// noteSessionStatuses are the statuses in which the work item's session
// holder may write and mark notes: wrapping keeps the session, and the
// wrap's marking runs in it.
var noteSessionStatuses = []string{api.StatusRunning, api.StatusPaused, api.StatusWrapping}

// noteSettledStatuses are the statuses whose open notes count as
// unresolved: the work item stopped where no wrap will mark them. A work
// item that will run again (in preparation, or one a session holds) is
// not in it.
var noteSettledStatuses = []string{api.StatusParked, api.StatusDone, api.StatusFailed, api.StatusCanceled}

// noteListMax bounds one list answer (a page; next_cursor names the next).
var noteListMax = 500

const noteColumns = `n.id, n.work_item_id, p.name || '#' || w.seq, n.kind, n.title, n.body, n.evidence,
	n.step, n.round, n.spawn, n.machine_id, n.noted_at, n.created_at, n.state,
	COALESCE(n.mark_reason,''), COALESCE(n.marked_at,''), COALESCE(n.resolution_reason,''),
	COALESCE(n.resolved_by,''), COALESCE(n.resolved_at,''), COALESCE(n.resolved_basis,''), COALESCE(n.followup_wi_id,''),
	COALESCE(n.defer_milestone,''), COALESCE(n.defer_wi_id,'')`

const noteFrom = ` FROM wi_notes n JOIN work_items w ON w.id = n.work_item_id JOIN projects p ON p.id = w.project_id`

func scanNote(row interface{ Scan(...any) error }) (api.RunNote, error) {
	var n api.RunNote
	err := row.Scan(&n.ID, &n.WorkItemID, &n.Slug, &n.Kind, &n.Title, &n.Body, &n.Evidence,
		&n.Step, &n.Round, &n.Spawn, &n.MachineID, &n.NotedAt, &n.CreatedAt, &n.State,
		&n.MarkReason, &n.MarkedAt, &n.ResolutionReason, &n.ResolvedBy, &n.ResolvedAt, &n.ResolvedBasis, &n.FollowupWI,
		&n.DeferMilestone, &n.DeferWI)
	return n, err
}

func noteByID(q queryRower, id string) (api.RunNote, error) {
	n, err := scanNote(q.QueryRow(`SELECT `+noteColumns+noteFrom+` WHERE n.id=?1`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return n, Fail(api.ErrCoreNotFound, "", "run note %s", id)
	}
	return n, err
}

// noteText refuses a field that is not valid UTF-8, over its bound or
// secret-shaped.
func noteText(field, v string, max int) error {
	if !utf8.ValidString(v) {
		return Fail(api.ErrCoreBadInput, "", "%s is not valid UTF-8", field)
	}
	if len(v) > max {
		return Fail(api.ErrCoreBadInput, "", "%s is %d bytes, over the %d-byte bound", field, len(v), max)
	}
	if name, hit := secretpat.Scan(v); hit {
		return Fail(api.ErrCoreSecret, "", "run note refused: %s carries secret-shaped content (%s), which is never stored", field, name)
	}
	return nil
}

// noteHolder refuses a machine that does not hold the work item's current
// session, or a work item whose session cannot write notes now; it answers
// the work item's project.
func noteHolder(tx *sql.Tx, wiID, machine string) (string, error) {
	var status, holder, project string
	err := tx.QueryRow(`SELECT status, COALESCE(session_machine,''), project_id FROM work_items WHERE id=?1`, wiID).
		Scan(&status, &holder, &project)
	if errors.Is(err, sql.ErrNoRows) {
		return "", Fail(api.ErrCoreNotFound, "", "work item %s", wiID)
	}
	if err != nil {
		return "", err
	}
	if holder == "" || holder != machine {
		return "", Fail(api.ErrAuthForbidden, "SESSION_NOT_HELD", "machine %s does not hold the current session of %s", machine, wiID)
	}
	if !slices.Contains(noteSessionStatuses, status) {
		return "", Fail(api.ErrCoreConflict, "NOTE_SESSION_ENDED", "work item %s is %s: notes are written and marked while its session runs", wiID, status)
	}
	return project, nil
}

// AddNote stores one note the work item's session holder forwards; an
// earlier note of the same dedup is answered instead (created false).
func (m *WIManager) AddNote(wiID, machine string, req api.RunNoteAdd) (*api.RunNote, bool, error) {
	if !slices.Contains(api.NoteKinds, req.Kind) {
		return nil, false, Fail(api.ErrCoreBadInput, "", "kind %q is not one of %s", req.Kind, strings.Join(api.NoteKinds, ", "))
	}
	req.Title = strings.TrimSpace(req.Title)
	if req.Title == "" || strings.ContainsAny(req.Title, "\r\n") {
		return nil, false, Fail(api.ErrCoreBadInput, "", "title must be one non-empty line")
	}
	for _, f := range []struct {
		name, v string
		max     int
	}{{"title", req.Title, api.NoteTitleMaxBytes}, {"body", req.Body, api.NoteBodyMaxBytes},
		{"evidence", req.Evidence, api.NoteEvidenceMaxBytes}, {"step", req.Step, 64}} {
		if err := noteText(f.name, f.v, f.max); err != nil {
			return nil, false, err
		}
	}
	if req.Dedup == "" || len(req.Dedup) > api.NoteDedupMaxBytes {
		return nil, false, Fail(api.ErrCoreBadInput, "", "dedup must be 1..%d bytes", api.NoteDedupMaxBytes)
	}
	if req.Round < 0 || req.Spawn < 0 {
		return nil, false, Fail(api.ErrCoreBadInput, "", "round and spawn are not negative")
	}
	noted, err := time.Parse(time.RFC3339Nano, req.NotedAt)
	if err != nil {
		return nil, false, Fail(api.ErrCoreBadInput, "", "noted_at %q is not an RFC 3339 time", req.NotedAt)
	}
	tx, err := m.db.Begin()
	if err != nil {
		return nil, false, err
	}
	defer tx.Rollback()
	if _, err := noteHolder(tx, wiID, machine); err != nil {
		return nil, false, err
	}
	var existing string
	err = tx.QueryRow(`SELECT id FROM wi_notes WHERE work_item_id=?1 AND dedup=?2`, wiID, req.Dedup).Scan(&existing)
	if err == nil {
		n, err := noteByID(tx, existing)
		if err != nil {
			return nil, false, err
		}
		return &n, false, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return nil, false, err
	}
	var count int
	if err := tx.QueryRow(`SELECT COUNT(*) FROM wi_notes WHERE work_item_id=?1`, wiID).Scan(&count); err != nil {
		return nil, false, err
	}
	if count >= api.NotesPerWorkItemMax {
		return nil, false, Fail(api.ErrCoreConflict, "NOTES_FULL", "work item %s already carries %d run notes, the bound", wiID, api.NotesPerWorkItemMax)
	}
	id, err := NewID("win_")
	if err != nil {
		return nil, false, err
	}
	if _, err := tx.Exec(`INSERT INTO wi_notes(id, work_item_id, kind, title, body, evidence, step, round, spawn,
		machine_id, dedup, noted_at, created_at, state) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,'open')`,
		id, wiID, req.Kind, req.Title, req.Body, req.Evidence, req.Step, req.Round, req.Spawn,
		machine, req.Dedup, noted.UTC().Format(time.RFC3339Nano), Now()); err != nil {
		return nil, false, err
	}
	n, err := noteByID(tx, id)
	if err != nil {
		return nil, false, err
	}
	if err := tx.Commit(); err != nil {
		return nil, false, err
	}
	return &n, true, nil
}

// MarkNote sets the wrap's mark on a note of the work item. A note a
// person concluded keeps its conclusion (CORE-409); with OnlyOpen a note
// that already carries a mark is answered as it is.
func (m *WIManager) MarkNote(wiID, noteID, machine string, req api.RunNoteMark) (*api.RunNote, error) {
	if !slices.Contains(api.NoteMarks, req.State) {
		return nil, Fail(api.ErrCoreBadInput, "", "state %q is not one of %s", req.State, strings.Join(api.NoteMarks, ", "))
	}
	if err := noteText("reason", req.Reason, api.NoteReasonMaxBytes); err != nil {
		return nil, err
	}
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	if _, err := noteHolder(tx, wiID, machine); err != nil {
		return nil, err
	}
	n, err := noteByID(tx, noteID)
	if err != nil {
		return nil, err
	}
	if n.WorkItemID != wiID {
		return nil, Fail(api.ErrCoreNotFound, "", "run note %s", noteID)
	}
	if !slices.Contains(api.NoteMarks, n.State) && n.State != api.NoteOpen {
		return nil, Fail(api.ErrCoreConflict, "NOTE_RESOLVED", "run note %s is %s: a person concluded it", noteID, n.State)
	}
	if req.OnlyOpen && n.State != api.NoteOpen {
		return &n, nil
	}
	if _, err := tx.Exec(`UPDATE wi_notes SET state=?2, mark_reason=?3, marked_at=?4 WHERE id=?1`,
		noteID, req.State, nullableText(req.Reason), Now()); err != nil {
		return nil, err
	}
	if n, err = noteByID(tx, noteID); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return &n, nil
}

// NoteWorkItem answers the work item a note belongs to (CORE-404 for no
// such note): the server authorizes a conclusion against it.
func (m *WIManager) NoteWorkItem(noteID string) (string, error) {
	return noteWorkItemTx(m.db, noteID)
}

// Note reads one note.
func (m *WIManager) Note(noteID string) (*api.RunNote, error) {
	n, err := noteByID(m.db, noteID)
	if err != nil {
		return nil, err
	}
	return &n, nil
}

func noteWorkItemTx(q queryRower, noteID string) (string, error) {
	var wi string
	err := q.QueryRow(`SELECT work_item_id FROM wi_notes WHERE id=?1`, noteID).Scan(&wi)
	if errors.Is(err, sql.ErrNoRows) {
		return "", Fail(api.ErrCoreNotFound, "", "run note %s", noteID)
	}
	return wi, err
}

// noteConcludable refuses a conclusion the note cannot take now: a note
// still open on a work item that will run (its wrap marks it), or one a
// person already agreed or disagreed with.
func noteConcludable(tx *sql.Tx, n api.RunNote) error {
	switch n.State {
	case api.NotePending, api.NoteDeferred:
		return nil
	case api.NoteOpen:
		var status string
		if err := tx.QueryRow(`SELECT status FROM work_items WHERE id=?1`, n.WorkItemID).Scan(&status); err != nil {
			return err
		}
		if slices.Contains(noteSettledStatuses, status) {
			return nil
		}
		return Fail(api.ErrCoreConflict, "NOTE_NOT_READY", "run note %s is still open on %s, which is %s: its wrap marks it first", n.ID, n.Slug, status)
	case api.NoteAgreed, api.NoteDisagreed:
		return Fail(api.ErrCoreConflict, "NOTE_RESOLVED", "run note %s is already %s", n.ID, n.State)
	}
	return Fail(api.ErrCoreConflict, "NOTE_NOT_PENDING", "run note %s is %s: only a pending note waits for a person", n.ID, n.State)
}

// noteBasis refuses a resolution basis that is not one of the three.
func noteBasis(basis string) error {
	switch basis {
	case api.BasisReporter, api.BasisMaintainer, api.BasisAdmin:
		return nil
	}
	return Fail(api.ErrCoreInternal, "", "run note resolution basis %q", basis)
}

// ResolveNote records a person's agreement with, or deferral of, a note,
// and the role (basis) the caller was authorized in against the note's
// work item. Repeating the conclusion the note carries answers it
// unchanged.
func (m *WIManager) ResolveNote(noteID, actor, basis string, req api.RunNoteResolve) (*api.RunNote, error) {
	if err := noteBasis(basis); err != nil {
		return nil, err
	}
	if err := noteText("reason", req.Reason, api.NoteReasonMaxBytes); err != nil {
		return nil, err
	}
	switch req.Decision {
	case api.NoteDecisionAgree:
		if req.DeferMilestone != "" || req.DeferWI != "" {
			return nil, Fail(api.ErrCoreBadInput, "", "an agreement names no deferral target")
		}
	case api.NoteDecisionDefer:
		req.DeferMilestone = strings.TrimSpace(req.DeferMilestone)
		req.DeferWI = strings.TrimSpace(req.DeferWI)
		if (req.DeferMilestone == "") == (req.DeferWI == "") {
			return nil, Fail(api.ErrCoreBadInput, "", "a deferral names exactly one of defer_milestone and defer_wi: where the note is handled later")
		}
		if err := noteText("defer_milestone", req.DeferMilestone, 200); err != nil {
			return nil, err
		}
	default:
		return nil, Fail(api.ErrCoreBadInput, "", "decision %q is not agree or defer (a disagreement files its follow-up work item with resolves_note)", req.Decision)
	}
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	n, err := noteByID(tx, noteID)
	if err != nil {
		return nil, err
	}
	deferWI := ""
	if req.DeferWI != "" {
		if deferWI, err = resolveWith(tx, req.DeferWI); err != nil {
			return nil, err
		}
		var same int
		if err := tx.QueryRow(`SELECT COUNT(*) FROM work_items a JOIN work_items b ON a.project_id=b.project_id
			WHERE a.id=?1 AND b.id=?2`, deferWI, n.WorkItemID).Scan(&same); err != nil {
			return nil, err
		}
		if same == 0 {
			return nil, Fail(api.ErrCoreNotFound, "", "work item %s in the note's project", req.DeferWI)
		}
	}
	state := api.NoteAgreed
	if req.Decision == api.NoteDecisionDefer {
		state = api.NoteDeferred
	}
	if n.State == state && state == api.NoteAgreed ||
		n.State == state && n.DeferMilestone == req.DeferMilestone && n.DeferWI == deferWI {
		return &n, nil
	}
	if err := noteConcludable(tx, n); err != nil {
		return nil, err
	}
	if _, err := tx.Exec(`UPDATE wi_notes SET state=?2, resolution_reason=?3, resolved_by=?4, resolved_at=?5,
		defer_milestone=?6, defer_wi_id=?7, followup_wi_id=NULL, resolved_basis=?8 WHERE id=?1`,
		noteID, state, nullableText(req.Reason), actor, Now(), nullableText(req.DeferMilestone), nullableText(deferWI), basis); err != nil {
		return nil, err
	}
	if n, err = noteByID(tx, noteID); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return &n, nil
}

// disagreeNote records, inside a work item create's transaction, a
// person's disagreement with a note: followup is the work item being
// created. A note already disagreed with answers CORE-409 naming its
// follow-up, so a retried create files nothing twice.
func disagreeNote(tx *sql.Tx, req api.RunNoteDisagree, followup, actor, basis string) error {
	if err := noteBasis(basis); err != nil {
		return err
	}
	req.Reason = strings.TrimSpace(req.Reason)
	if req.Reason == "" {
		return Fail(api.ErrCoreBadInput, "", "a disagreement says why in one sentence (resolves_note.reason)")
	}
	if err := noteText("resolves_note.reason", req.Reason, api.NoteReasonMaxBytes); err != nil {
		return err
	}
	n, err := noteByID(tx, req.ID)
	if err != nil {
		return err
	}
	if n.State == api.NoteDisagreed {
		return FailExtra(api.ErrCoreConflict, "NOTE_RESOLVED", map[string]string{"followup_wi": n.FollowupWI},
			"run note %s is already disagreed with; its follow-up is %s", n.ID, n.FollowupWI)
	}
	if err := noteConcludable(tx, n); err != nil {
		return err
	}
	_, err = tx.Exec(`UPDATE wi_notes SET state='disagreed', resolution_reason=?2, resolved_by=?3, resolved_at=?4,
		followup_wi_id=?5, defer_milestone=NULL, defer_wi_id=NULL, resolved_basis=?6 WHERE id=?1`, n.ID, req.Reason, actor, Now(), followup, basis)
	return err
}

// WorkItemNotes reads one work item's notes, oldest first.
func (m *WIManager) WorkItemNotes(wiID string) (*api.RunNotesList, error) {
	return m.listNotes(` WHERE n.work_item_id=?1`, []any{wiID})
}

// NoteFilter narrows GET /api/v1/notes.
type NoteFilter struct {
	// ReadableProjects: nil = every project (an unscoped admin), else the
	// project ids the caller reads.
	ReadableProjects []string
	Project          string // project id
	Milestone        string
	// State: "" = every note, api.NoteUnresolved, or one state.
	State string
	// Related keeps the notes the caller may conclude: reporter,
	// project maintainer, admin.
	Related bool
	Admin   bool
	Me      string
	// After is the previous page's next_cursor: the id of its last note.
	After string
}

// ListNotes reads the notes a filter selects, oldest first, at most
// noteListMax. Unresolved is a pending note, or an open one whose work item
// settled where no wrap marks it; with a milestone it also takes the notes
// deferred to that milestone, wherever their work item is.
func (m *WIManager) ListNotes(f NoteFilter) (*api.RunNotesList, error) {
	var where []string
	var args []any
	arg := func(v any) string {
		args = append(args, v)
		return "?" + strconv.Itoa(len(args))
	}
	in := func(vs []string) string {
		ps := make([]string, len(vs))
		for i, v := range vs {
			ps[i] = arg(v)
		}
		return "(" + strings.Join(ps, ",") + ")"
	}
	if f.ReadableProjects != nil {
		if len(f.ReadableProjects) == 0 {
			return &api.RunNotesList{Notes: []api.RunNote{}, Tickets: []api.RunNoteTicket{}}, nil
		}
		where = append(where, "w.project_id IN "+in(f.ReadableProjects))
	}
	if f.Project != "" {
		where = append(where, "w.project_id = "+arg(f.Project))
	}
	unresolved := "(n.state = 'pending' OR (n.state = 'open' AND w.status IN " + in(noteSettledStatuses) + "))"
	switch {
	case f.State == api.NoteUnresolved && f.Milestone != "":
		ms := arg(f.Milestone)
		where = append(where, "((w.milestone = "+ms+" AND "+unresolved+") OR (n.state = 'deferred' AND n.defer_milestone = "+ms+"))")
	case f.State == api.NoteUnresolved:
		where = append(where, unresolved)
	case f.State != "":
		if !slices.Contains(api.NoteStates, f.State) {
			return nil, Fail(api.ErrCoreBadInput, "", "state %q is not %s or one of %s", f.State, api.NoteUnresolved, strings.Join(api.NoteStates, ", "))
		}
		where = append(where, "n.state = "+arg(f.State))
	}
	if f.Milestone != "" && f.State != api.NoteUnresolved {
		where = append(where, "w.milestone = "+arg(f.Milestone))
	}
	if f.Related && !f.Admin {
		me := arg(f.Me)
		where = append(where, "(w.reporter = "+me+" OR w.project_id IN (SELECT project_id FROM project_members WHERE user_id = "+me+" AND role = 'maintainer'))")
	}
	if f.After != "" {
		where = append(where, "(n.created_at, n.id) > (SELECT created_at, id FROM wi_notes WHERE id = "+arg(f.After)+")")
	}
	clause := ""
	if len(where) > 0 {
		clause = " WHERE " + strings.Join(where, " AND ")
	}
	return m.listNotes(clause, args)
}

func (m *WIManager) listNotes(clause string, args []any) (*api.RunNotesList, error) {
	rows, err := m.db.Query(`SELECT `+noteColumns+noteFrom+clause+` ORDER BY n.created_at, n.id LIMIT `+strconv.Itoa(noteListMax), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := &api.RunNotesList{Notes: []api.RunNote{}, Tickets: []api.RunNoteTicket{}}
	var ids []string
	for rows.Next() {
		n, err := scanNote(rows)
		if err != nil {
			return nil, err
		}
		out.Notes = append(out.Notes, n)
		if !slices.Contains(ids, n.WorkItemID) {
			ids = append(ids, n.WorkItemID)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(out.Notes) == noteListMax {
		out.NextCursor = out.Notes[len(out.Notes)-1].ID
	}
	for _, id := range ids {
		var t api.RunNoteTicket
		if err := m.db.QueryRow(`SELECT w.id, p.name || '#' || w.seq, w.goal, w.status, COALESCE(w.milestone,''), w.reporter
			FROM work_items w JOIN projects p ON p.id = w.project_id WHERE w.id=?1`, id).
			Scan(&t.ID, &t.Slug, &t.Goal, &t.Status, &t.Milestone, &t.Reporter); err != nil {
			return nil, err
		}
		out.Tickets = append(out.Tickets, t)
	}
	return out, nil
}
