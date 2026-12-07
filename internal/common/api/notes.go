package api

// notes.go: a work item's run notes. A step agent never asks a person
// while it runs; what it would have asked, chosen or noticed it records
// as a note and goes on. A note carries three stages in one state: the
// agent writes it (open), the run's wrap marks it (handled, pending,
// follow_up, dropped), and a person concludes a pending one (agreed,
// disagreed with a follow-up work item, deferred to a milestone or a work
// item). The pending count, and what blocks a release, are read from the
// notes when asked, never stored on the work item.

// Note kinds: what the agent records.
const (
	NoteKindDecision   = "decision"     // a revocable choice the agent made
	NoteKindQuestion   = "question"     // a doubt it went past on the safest default
	NoteKindNotice     = "notice"       // something to watch
	NoteKindOutOfScope = "out_of_scope" // a finding outside the work item, recorded, not fixed
	NoteKindRisk       = "risk"
)

// NoteKinds lists the kinds in their display order.
var NoteKinds = []string{NoteKindDecision, NoteKindQuestion, NoteKindNotice, NoteKindOutOfScope, NoteKindRisk}

// Note states.
const (
	NoteOpen      = "open"
	NoteHandled   = "handled"
	NotePending   = "pending"
	NoteFollowUp  = "follow_up"
	NoteDropped   = "dropped"
	NoteAgreed    = "agreed"
	NoteDisagreed = "disagreed"
	NoteDeferred  = "deferred"
)

// NoteStates lists every state: open, the wrap's marks, a person's
// conclusions.
var NoteStates = []string{NoteOpen, NoteHandled, NotePending, NoteFollowUp, NoteDropped, NoteAgreed, NoteDisagreed, NoteDeferred}

// NoteMarks are the states a wrap may mark a note with.
var NoteMarks = []string{NoteHandled, NotePending, NoteFollowUp, NoteDropped}

// NoteUnresolved is the list filter's derived state: a pending note, or an
// open one whose work item stopped without its wrap marking it.
const NoteUnresolved = "unresolved"

// Note resolution decisions (a disagreement is made by the follow-up work
// item's create request, which carries resolves_note).
const (
	NoteDecisionAgree = "agree"
	NoteDecisionDefer = "defer"
)

// Note resolution bases: the role a person concluded a note in, the
// strongest that holds (admin, then project maintainer, then the work
// item's reporter). A sign-off that only a maintainer may give reads it.
const (
	NoteBasisReporter   = "reporter"
	NoteBasisMaintainer = "maintainer"
	NoteBasisAdmin      = "admin"
)

// Note bounds (bytes, UTF-8): over them is CORE-400 (CORE-409 for the
// count).
const (
	NoteTitleMaxBytes    = 200
	NoteBodyMaxBytes     = 8 * 1024
	NoteEvidenceMaxBytes = 8 * 1024
	NoteReasonMaxBytes   = 2 * 1024
	NoteDedupMaxBytes    = 128
	NotesPerWorkItemMax  = 200
)

// RunNote is one stored note. NotedAt is the host's stamp of the agent's
// call; CreatedAt the AIHub's. Mark* is the wrap's mark, Resolution* /
// Resolved* a person's conclusion of a pending note, ResolvedBasis the role
// it was made in.
type RunNote struct {
	ID               string `json:"id"`
	WorkItemID       string `json:"work_item_id"`
	Slug             string `json:"slug"`
	Kind             string `json:"kind"`
	Title            string `json:"title"`
	Body             string `json:"body"`
	Evidence         string `json:"evidence"`
	Step             string `json:"step"`
	Round            int    `json:"round"`
	Spawn            int    `json:"spawn"`
	MachineID        string `json:"machine_id"`
	NotedAt          string `json:"noted_at"`
	CreatedAt        string `json:"created_at"`
	State            string `json:"state"`
	MarkReason       string `json:"mark_reason,omitempty"`
	MarkedAt         string `json:"marked_at,omitempty"`
	ResolutionReason string `json:"resolution_reason,omitempty"`
	ResolvedBy       string `json:"resolved_by,omitempty"`
	ResolvedAt       string `json:"resolved_at,omitempty"`
	ResolvedBasis    string `json:"resolved_basis,omitempty"`
	FollowupWI       string `json:"followup_wi,omitempty"`
	DeferMilestone   string `json:"defer_milestone,omitempty"`
	DeferWI          string `json:"defer_wi,omitempty"`
}

// RunNoteTicket is the work item a listed note belongs to, as the list
// groups notes by it.
type RunNoteTicket struct {
	ID        string `json:"id"`
	Slug      string `json:"slug"`
	Goal      string `json:"goal"`
	Status    string `json:"status"`
	Milestone string `json:"milestone,omitempty"`
	Reporter  string `json:"reporter"`
}

// RunNotesList answers GET /api/v1/notes and GET
// /api/v1/work-items/{id}/notes: notes oldest first, and the work items
// they belong to. NextCursor, when set, is the ?after= of the next page.
type RunNotesList struct {
	Notes      []RunNote       `json:"notes"`
	Tickets    []RunNoteTicket `json:"tickets"`
	NextCursor string          `json:"next_cursor,omitempty"`
}

// RunNoteAdd is the signed POST /api/v1/work-items/{id}/notes body: the
// host that holds the work item's session forwards its step's note.
// Dedup names the note within the work item: the same dedup answers the
// stored note instead of a second one.
type RunNoteAdd struct {
	Kind     string `json:"kind"`
	Title    string `json:"title"`
	Body     string `json:"body,omitempty"`
	Evidence string `json:"evidence,omitempty"`
	Step     string `json:"step,omitempty"`
	Round    int    `json:"round,omitempty"`
	Spawn    int    `json:"spawn,omitempty"`
	NotedAt  string `json:"noted_at"`
	Dedup    string `json:"dedup"`
}

// RunNoteMark is the signed POST /api/v1/work-items/{id}/notes/{nid}/mark
// body. OnlyOpen leaves a note that already carries a mark as it is (the
// wrap's default marking, safe to repeat).
type RunNoteMark struct {
	State    string `json:"state"`
	Reason   string `json:"reason,omitempty"`
	OnlyOpen bool   `json:"only_open,omitempty"`
}

// RunNoteResolve is the POST /api/v1/notes/{nid}/resolve body: agree, or
// defer to exactly one of a milestone and a work item (id or slug).
type RunNoteResolve struct {
	Decision       string `json:"decision"`
	Reason         string `json:"reason,omitempty"`
	DeferMilestone string `json:"defer_milestone,omitempty"`
	DeferWI        string `json:"defer_wi,omitempty"`
}

// RunNoteDisagree is a work item create request's resolves_note: the new
// work item is the follow-up of a person's disagreement with the note,
// written in the create's transaction.
type RunNoteDisagree struct {
	ID     string `json:"id"`
	Reason string `json:"reason"`
}
