package api

const (
	FollowupUnclaimed = "unclaimed"
	FollowupClaimed   = "claimed"
	FollowupDismissed = "dismissed"
)

const FollowupSeverityUnrated = "unrated"

const (
	FollowupTitleMaxBytes    = 200
	FollowupBodyMaxBytes     = 8 << 10
	FollowupAreaMaxBytes     = 64
	FollowupSeverityMaxBytes = 32
	FollowupReasonMaxBytes   = 1024
	FollowupRefMaxBytes      = 64
	FollowupSourcesPerWI     = 200
	FollowupClaimsMax        = 500
	FollowupListMax          = 200
)

type Followup struct {
	ID          string           `json:"id"`
	Project     string           `json:"project"`
	FP          string           `json:"fp"`
	Title       string           `json:"title"`
	Body        string           `json:"body,omitempty"`
	Area        string           `json:"area,omitempty"`
	Severity    string           `json:"severity"`
	State       string           `json:"state"`
	ClaimWI     string           `json:"claim_wi,omitempty"`
	ClaimSlug   string           `json:"claim_slug,omitempty"`
	Reason      string           `json:"reason,omitempty"`
	Occurrences int              `json:"occurrences"`
	Sources     []FollowupSource `json:"sources"`
	CreatedBy   string           `json:"created_by"`
	CreatedAt   string           `json:"created_at"`
	UpdatedAt   string           `json:"updated_at"`
	ResolvedBy  string           `json:"resolved_by,omitempty"`
	ResolvedAt  string           `json:"resolved_at,omitempty"`
}

type FollowupSource struct {
	WorkItemID string `json:"work_item_id"`
	Slug       string `json:"slug"`
	NoteID     string `json:"note_id,omitempty"`
	Step       string `json:"step,omitempty"`
	MachineID  string `json:"machine_id,omitempty"`
	CreatedAt  string `json:"created_at"`
}

type FollowupAdd struct {
	WorkItem string `json:"work_item,omitempty"`
	Title    string `json:"title"`
	Body     string `json:"body,omitempty"`
	Area     string `json:"area,omitempty"`
	Severity string `json:"severity,omitempty"`
	NoteID   string `json:"note_id,omitempty"`
	Step     string `json:"step,omitempty"`
	Recurs   string `json:"recurs,omitempty"`
	// Nonce makes a retry's signed bytes distinct, so it is not refused as a replay.
	Nonce string `json:"nonce,omitempty"`
}

type FollowupAddResult struct {
	Followup Followup `json:"followup"`
	Created  bool     `json:"created"`
	Linked   bool     `json:"linked"`
}

type FollowupsList struct {
	Followups []Followup `json:"followups"`
	Total     int        `json:"total"`
	Next      string     `json:"next,omitempty"`
}

type FollowupClaim struct {
	WorkItem string `json:"work_item"`
}

type FollowupDismiss struct {
	Reason string `json:"reason"`
}
