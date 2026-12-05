package protocol

// transcript.go: the wire shape of a step agent's conversation read from
// a capsule on this machine (`pf watch <wi> --transcript`; polyforge#287).
// The daemon serves it over its UDS face:
//
//	GET  /jobs/{wi}/transcript?step=&round=&spawn=&after=&limit=&max_chars=
//	     -> TranscriptAnswer

// The transcript page bounds: entries per page (limit) and the cut of
// each text or tool input (max_chars, code points). The daemon applies the
// defaults to a request that names none and refuses a value outside the
// range; the CLI checks the same range before it asks.
const (
	TranscriptDefaultLimit    = 200
	TranscriptMaxLimit        = 1000
	TranscriptDefaultMaxChars = 4000
	TranscriptMaxMaxChars     = 65536
)

// TranscriptAnswer is one selection of a work item's step conversation:
// the dispatch index of the whole capsule, the selection the request
// resolved to, and one page of its entries.
type TranscriptAnswer struct {
	WorkItem string `json:"work_item"`
	// Slug is the WI's "<project>#<seq>" display name when the daemon
	// knows it.
	Slug string `json:"slug,omitempty"`
	// Dispatches is every dispatch the capsule's spawn journal records,
	// in dispatch order — the step/round picker's index. Empty (never
	// absent) when nothing has run.
	Dispatches []TranscriptDispatch `json:"dispatches"`
	// Selection is what the request selected after its defaults.
	Selection TranscriptSelection `json:"selection"`
	// Entries is the page: the selection's entries with seq above After,
	// at most the request's limit.
	Entries []TranscriptEntry `json:"entries"`
	// Total is the number of entries the whole selection holds.
	Total int64 `json:"total"`
	// After echoes the request's cursor; NextAfter is the seq of the
	// page's last entry (After when the page is empty) — the cursor of
	// the next page, and of the next poll of a running dispatch.
	After     int64 `json:"after"`
	NextAfter int64 `json:"next_after"`
	// More is true when entries above NextAfter exist now.
	More bool `json:"more"`
}

// TranscriptDispatch is one dispatch (one step process) of the capsule.
type TranscriptDispatch struct {
	Spawn int64  `json:"spawn"`
	Step  string `json:"step"`
	// Round is the step round the dispatch ran in; absent (0) on a
	// journal line written before the round was recorded.
	Round   int64  `json:"round,omitempty"`
	Harness string `json:"harness"`
	// Resume marks a dispatch that continued an earlier conversation.
	Resume    bool   `json:"resume,omitempty"`
	StartedAt string `json:"started_at,omitempty"`
	// Running marks the work item's current dispatch while its step
	// process is alive: its entries are read from the harness's live
	// session file and grow between two reads.
	Running bool `json:"running,omitempty"`
	// Missing marks a dispatch whose transcript is not readable on this
	// machine (never written, or removed).
	Missing bool `json:"missing,omitempty"`
}

// TranscriptSelection is the resolved selection: one step's round (every
// dispatch of that step with that round), or the one dispatch a spawn
// names.
type TranscriptSelection struct {
	Step   string  `json:"step,omitempty"`
	Round  int64   `json:"round,omitempty"`
	Spawn  int64   `json:"spawn,omitempty"`
	Spawns []int64 `json:"spawns"`
}

// The entry roles.
const (
	TranscriptRoleUser      = "user"
	TranscriptRoleAssistant = "assistant"
	TranscriptRoleTool      = "tool"
	TranscriptRoleSystem    = "system"
)

// The entry kinds.
const (
	TranscriptKindText       = "text"
	TranscriptKindThinking   = "thinking"
	TranscriptKindToolCall   = "tool_call"
	TranscriptKindToolResult = "tool_result"
	TranscriptKindError      = "error"
	TranscriptKindCompaction = "compaction"
)

// TranscriptEntry is one timeline item: a message block, a tool call, a
// tool result, a model error or a context compaction. Text carries the
// text of every kind but tool_call, whose arguments are Input (compact
// JSON text). A field over the request's max_chars is cut to that many
// code points, Truncated set and FullChars the field's whole length.
type TranscriptEntry struct {
	// Seq is the entry's 1-based ordinal in the selection: stable across
	// reads while the transcript only grows.
	Seq   int64 `json:"seq"`
	Spawn int64 `json:"spawn"`
	// At is the transcript record's own timestamp, verbatim; "" when it
	// carries none.
	At         string `json:"at,omitempty"`
	Role       string `json:"role"`
	Kind       string `json:"kind"`
	Text       string `json:"text,omitempty"`
	Tool       string `json:"tool,omitempty"`
	ToolCallID string `json:"tool_call_id,omitempty"`
	Input      string `json:"input,omitempty"`
	IsError    bool   `json:"is_error,omitempty"`
	Truncated  bool   `json:"truncated,omitempty"`
	FullChars  int    `json:"full_chars,omitempty"`
}
