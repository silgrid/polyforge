package api

// followups.go: the follow-up ledger's wire contract. A follow-up is an
// item a delivered work item leaves for later. One row stands for one item
// per project — items with the same fingerprint are the same item — and
// every work item that reported it is one of its sources, so a recurrence
// is a second source, never a second row.

// Follow-up states. A claimed item whose claiming work item was canceled
// or failed reads as unclaimed again: the claim never became work.
const (
	FollowupUnclaimed = "unclaimed"
	FollowupClaimed   = "claimed"
	FollowupDismissed = "dismissed"
)

// FollowupSeverityUnrated is the severity of an item its source rated not.
const FollowupSeverityUnrated = "unrated"

// Follow-up bounds (bytes, UTF-8): over them is CORE-400.
const (
	FollowupTitleMaxBytes    = 200
	FollowupBodyMaxBytes     = 8 << 10
	FollowupAreaMaxBytes     = 64
	FollowupSeverityMaxBytes = 32
	FollowupReasonMaxBytes   = 1024
	FollowupRefMaxBytes      = 64
	// FollowupSourcesPerWI bounds the items one work item may report.
	FollowupSourcesPerWI = 200
	// FollowupClaimsMax bounds the items one work item creation claims.
	FollowupClaimsMax = 500
	// FollowupListMax bounds one list page.
	FollowupListMax = 200
)

// Followup is one ledger item. State is the effective state (see the
// constants); ClaimWI and ClaimSlug are set only while it is claimed.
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

// FollowupSource is one work item that reported the item: the run note it
// came from and, for a workflow step's report, the step and the machine.
type FollowupSource struct {
	WorkItemID string `json:"work_item_id"`
	Slug       string `json:"slug"`
	NoteID     string `json:"note_id,omitempty"`
	Step       string `json:"step,omitempty"`
	MachineID  string `json:"machine_id,omitempty"`
	CreatedAt  string `json:"created_at"`
}

// FollowupAdd reports one item. On POST /api/v1/followups WorkItem names
// the reporting work item; on the machine face's POST
// /api/v1/work-items/{id}/followups the path names it and WorkItem stays
// empty. Step is stamped by the station on the machine face only. Recurs
// names an existing item of the project this report is judged the same
// as; without it the title's fingerprint decides.
type FollowupAdd struct {
	WorkItem string `json:"work_item,omitempty"`
	Title    string `json:"title"`
	Body     string `json:"body,omitempty"`
	Area     string `json:"area,omitempty"`
	Severity string `json:"severity,omitempty"`
	NoteID   string `json:"note_id,omitempty"`
	Step     string `json:"step,omitempty"`
	Recurs   string `json:"recurs,omitempty"`
	// Nonce makes a repeated machine-face report's signed bytes distinct,
	// so a retry is not refused as a replay; it is not stored.
	Nonce string `json:"nonce,omitempty"`
}

// FollowupAddResult answers a report: the item as it now stands, whether
// this report created it and whether it added the reporting work item as
// a new source (both false: the same report was made before).
type FollowupAddResult struct {
	Followup Followup `json:"followup"`
	Created  bool     `json:"created"`
	Linked   bool     `json:"linked"`
}

// FollowupsList is the GET /api/v1/followups answer: one page, oldest
// first, Total counting every item the filters match and Next the cursor
// of the next page ("" = the last page).
type FollowupsList struct {
	Followups []Followup `json:"followups"`
	Total     int        `json:"total"`
	Next      string     `json:"next,omitempty"`
}

// FollowupClaim is the POST /api/v1/followups/{id}/claim body.
type FollowupClaim struct {
	WorkItem string `json:"work_item"`
}

// FollowupDismiss is the POST /api/v1/followups/{id}/dismiss body.
type FollowupDismiss struct {
	Reason string `json:"reason"`
}
