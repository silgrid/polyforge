package protocol

const (
	TranscriptDefaultLimit    = 200
	TranscriptMaxLimit        = 1000
	TranscriptDefaultMaxChars = 4000
	TranscriptMaxMaxChars     = 65536
)

type TranscriptAnswer struct {
	WorkItem   string               `json:"work_item"`
	Slug       string               `json:"slug,omitempty"`
	Dispatches []TranscriptDispatch `json:"dispatches"`
	Selection  TranscriptSelection  `json:"selection"`
	Entries    []TranscriptEntry    `json:"entries"`
	Total      int64                `json:"total"`
	After      int64                `json:"after"`
	NextAfter  int64                `json:"next_after"`
	More       bool                 `json:"more"`
}

type TranscriptDispatch struct {
	Spawn     int64  `json:"spawn"`
	Step      string `json:"step"`
	Round     int64  `json:"round,omitempty"`
	Harness   string `json:"harness"`
	Resume    bool   `json:"resume,omitempty"`
	StartedAt string `json:"started_at,omitempty"`
	Running   bool   `json:"running,omitempty"`
	Missing   bool   `json:"missing,omitempty"`
}

type TranscriptSelection struct {
	Step   string  `json:"step,omitempty"`
	Round  int64   `json:"round,omitempty"`
	Spawn  int64   `json:"spawn,omitempty"`
	Spawns []int64 `json:"spawns"`
}

const (
	TranscriptRoleUser      = "user"
	TranscriptRoleAssistant = "assistant"
	TranscriptRoleTool      = "tool"
	TranscriptRoleSystem    = "system"
)

const (
	TranscriptKindText       = "text"
	TranscriptKindThinking   = "thinking"
	TranscriptKindToolCall   = "tool_call"
	TranscriptKindToolResult = "tool_result"
	TranscriptKindError      = "error"
	TranscriptKindCompaction = "compaction"
)

type TranscriptEntry struct {
	Seq        int64  `json:"seq"`
	Spawn      int64  `json:"spawn"`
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
