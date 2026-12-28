package api

const (
	NoteKindDecision   = "decision"
	NoteKindQuestion   = "question"
	NoteKindNotice     = "notice"
	NoteKindOutOfScope = "out_of_scope"
	NoteKindRisk       = "risk"
)

// In display order.
var NoteKinds = []string{NoteKindDecision, NoteKindQuestion, NoteKindNotice, NoteKindOutOfScope, NoteKindRisk}

const (
	NoteOpen     = "open"
	NoteHandled  = "handled"
	NoteFollowUp = "follow_up"
	NoteDropped  = "dropped"
)

var NoteStates = []string{NoteOpen, NoteHandled, NoteFollowUp, NoteDropped}

var NoteMarks = []string{NoteHandled, NoteFollowUp, NoteDropped}

const (
	NoteTitleMaxBytes    = 200
	NoteBodyMaxBytes     = 8 * 1024
	NoteEvidenceMaxBytes = 8 * 1024
	NoteReasonMaxBytes   = 2 * 1024
	NoteDedupMaxBytes    = 128
	NotesPerWorkItemMax  = 200
)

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

type RunNotesList struct {
	Notes      []RunNote       `json:"notes"`
	Tickets    []RunNoteTicket `json:"tickets"`
	NextCursor string          `json:"next_cursor,omitempty"`
}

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

type RunNoteMark struct {
	State    string `json:"state"`
	Reason   string `json:"reason,omitempty"`
	OnlyOpen bool   `json:"only_open,omitempty"`
}
