package api

// A step agent never asks a person while it runs: what it would have asked, chosen
// or noticed it records as a note and goes on. The agent writes a note open and the
// run's wrap marks it; nobody concludes one later, what needs a person goes to a
// work item.

const (
	NoteKindDecision   = "decision"     // a revocable choice the agent made
	NoteKindQuestion   = "question"     // a doubt it went past on the safest default
	NoteKindNotice     = "notice"       // something to watch
	NoteKindOutOfScope = "out_of_scope" // a finding outside the work item, recorded, not fixed
	NoteKindRisk       = "risk"
)

// NoteKinds is in display order.
var NoteKinds = []string{NoteKindDecision, NoteKindQuestion, NoteKindNotice, NoteKindOutOfScope, NoteKindRisk}

const (
	NoteOpen     = "open"
	NoteHandled  = "handled"
	NoteFollowUp = "follow_up"
	NoteDropped  = "dropped"
)

var NoteStates = []string{NoteOpen, NoteHandled, NoteFollowUp, NoteDropped}

// NoteMarks are the states a wrap may mark a note with.
var NoteMarks = []string{NoteHandled, NoteFollowUp, NoteDropped}

// Bounds in UTF-8 bytes: over them is CORE-400, over the count CORE-409.
const (
	NoteTitleMaxBytes    = 200
	NoteBodyMaxBytes     = 8 * 1024
	NoteEvidenceMaxBytes = 8 * 1024
	NoteReasonMaxBytes   = 2 * 1024
	NoteDedupMaxBytes    = 128
	NotesPerWorkItemMax  = 200
)

// RunNote: NotedAt is the host's stamp of the agent's call, CreatedAt the AIHub's. Mark* is the wrap's mark.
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

type RunNoteTicket struct {
	ID        string `json:"id"`
	Slug      string `json:"slug"`
	Goal      string `json:"goal"`
	Status    string `json:"status"`
	Milestone string `json:"milestone,omitempty"`
	Reporter  string `json:"reporter"`
}

// RunNotesList is oldest first; NextCursor is the ?after= of the next page.
type RunNotesList struct {
	Notes      []RunNote       `json:"notes"`
	Tickets    []RunNoteTicket `json:"tickets"`
	NextCursor string          `json:"next_cursor,omitempty"`
}

// RunNoteAdd: the same Dedup within a work item answers the stored note instead of a second one.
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

// RunNoteMark: OnlyOpen leaves a note that already carries a mark as it is, so the wrap's default marking is safe to repeat.
type RunNoteMark struct {
	State    string `json:"state"`
	Reason   string `json:"reason,omitempty"`
	OnlyOpen bool   `json:"only_open,omitempty"`
}
