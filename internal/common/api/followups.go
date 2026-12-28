package api

// A follow-up is an item a delivered work item leaves for later. One row stands
// for one item per project: items with the same fingerprint are the same item, so
// a recurrence is a second source, never a second row.

// A claimed item whose claiming work item was canceled or failed reads as
// unclaimed again: the claim never became work.
const (
	FollowupUnclaimed = "unclaimed"
	FollowupClaimed   = "claimed"
	FollowupDismissed = "dismissed"
)

// FollowupSeverityUnrated: its source gave no severity.
const FollowupSeverityUnrated = "unrated"

// Bounds in UTF-8 bytes: over them is CORE-400.
const (
	FollowupTitleMaxBytes    = 200
	FollowupBodyMaxBytes     = 8 << 10
	FollowupAreaMaxBytes     = 64
	FollowupSeverityMaxBytes = 32
	FollowupReasonMaxBytes   = 1024
	FollowupRefMaxBytes      = 64
	FollowupSourcesPerWI     = 200
	// FollowupClaimsMax bounds the items one work item's creation claims.
	FollowupClaimsMax = 500
	FollowupListMax   = 200
)

// Followup's State is the effective one; ClaimWI and ClaimSlug are set only while it is claimed.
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

// FollowupSource: Step and Machine are set only on a workflow step's report.
type FollowupSource struct {
	WorkItemID string `json:"work_item_id"`
	Slug       string `json:"slug"`
	NoteID     string `json:"note_id,omitempty"`
	Step       string `json:"step,omitempty"`
	MachineID  string `json:"machine_id,omitempty"`
	CreatedAt  string `json:"created_at"`
}

// FollowupAdd reports one item. WorkItem is empty on the machine face, whose
// path names it; Step is stamped by the station there. Recurs names the existing
// item this one is judged the same as; without it the title's fingerprint decides.
type FollowupAdd struct {
	WorkItem string `json:"work_item,omitempty"`
	Title    string `json:"title"`
	Body     string `json:"body,omitempty"`
	Area     string `json:"area,omitempty"`
	Severity string `json:"severity,omitempty"`
	NoteID   string `json:"note_id,omitempty"`
	Step     string `json:"step,omitempty"`
	Recurs   string `json:"recurs,omitempty"`
	// Nonce makes a retry's signed bytes distinct, so it is not refused as a
	// replay; it is not stored.
	Nonce string `json:"nonce,omitempty"`
}

// FollowupAddResult: both false = the same report was made before.
type FollowupAddResult struct {
	Followup Followup `json:"followup"`
	Created  bool     `json:"created"`
	Linked   bool     `json:"linked"`
}

// FollowupsList is one page, oldest first: Total counts every match, Next is the next page's cursor ("" = the last page).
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
