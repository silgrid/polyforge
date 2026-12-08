package api

// notes.go: a work item's run notes. A step agent never asks a person
// while it runs; what it would have asked, chosen or noticed it records
// as a note and goes on. A note carries two stages in one state: the
// agent writes it (open) and the run's wrap marks it (handled, follow_up,
// dropped). Nobody concludes a note afterwards: what needs a person goes
// to a work item.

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
	NoteOpen     = "open"
	NoteHandled  = "handled"
	NoteFollowUp = "follow_up"
	NoteDropped  = "dropped"
)

// NoteStates lists every state: open, then the wrap's marks.
var NoteStates = []string{NoteOpen, NoteHandled, NoteFollowUp, NoteDropped}

// NoteMarks are the states a wrap may mark a note with.
var NoteMarks = []string{NoteHandled, NoteFollowUp, NoteDropped}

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
// call; CreatedAt the AIHub's. Mark* is the wrap's mark.
type RunNote struct {
	ID         string `json:"id"`
	WorkItemID string `json:"work_item_id"`
	Slug       string `json:"slug"`
	Kind       string `json:"kind"`
	Title      string `json:"title"`
	Body       string `json:"body"`
	Evidence   string `json:"evidence"`
	Step       string `json:"step"`
	Round      int    `json:"round"`
	Spawn      int    `json:"spawn"`
	MachineID  string `json:"machine_id"`
	NotedAt    string `json:"noted_at"`
	CreatedAt  string `json:"created_at"`
	State      string `json:"state"`
	MarkReason string `json:"mark_reason,omitempty"`
	MarkedAt   string `json:"marked_at,omitempty"`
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
