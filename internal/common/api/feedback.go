package api

// feedback.go: the wire contract of the feedback intake — the one write
// face an AIHub may open to callers without an account. It exists only on
// an AIHub started with --feedback-project (else the router's plain 404).
//
//	POST /api/v1/feedback                  FeedbackSubmit → FeedbackAccepted
//	GET  /api/v1/feedback                  FeedbackStatusList (the caller's install only)
//	GET  /api/v1/feedback/{id}/screenshot  the image bytes (a key that reads the work item)
//
// The first two carry no Bearer key: an install signs them with its own
// Ed25519 feedback key (HeaderInstallKey plus the machine face's
// timestamp, nonce and signature headers, the install id in the canonical
// string's machine slot). A step agent cannot sign: the install key lives
// in the station's data dir, never in a capsule.

// HeaderInstallKey carries the install's Ed25519 public key (standard
// base64, 32 bytes). The install id is derived from it (FeedbackInstallID).
const HeaderInstallKey = "X-PF-Install-Key"

// Feedback kinds.
const (
	FeedbackKindBug        = "bug"
	FeedbackKindSuggestion = "suggestion"
)

// Feedback states a submitter reads: received (not yet worked on), fixing
// (a session works on it), fixed (FixedIn names the release when known),
// wontfix (Reason is the cancel's first line).
const (
	FeedbackStateReceived = "received"
	FeedbackStateFixing   = "fixing"
	FeedbackStateFixed    = "fixed"
	FeedbackStateWontfix  = "wontfix"
)

// FeedbackLabel is the label every work item the intake files carries;
// FeedbackAttrsKey the attrs key holding its install, signature and
// versions; FeedbackReporterID the built-in user filing it.
const (
	FeedbackLabel      = "feedback"
	FeedbackAttrsKey   = "feedback"
	FeedbackReporterID = "usr_feedback"
)

// FeedbackItem is one context item the submitter kept in the preview.
type FeedbackItem struct {
	ID      string `json:"id"`
	Label   string `json:"label"`
	Content string `json:"content"`
}

// FeedbackScreenshot is an optional image (image/png or image/jpeg),
// standard base64.
type FeedbackScreenshot struct {
	Type string `json:"type"`
	Data string `json:"data"`
}

// FeedbackSubmit is the POST /api/v1/feedback body. ID is the install's
// own report id: a resend of the same id answers the first acceptance and
// writes nothing. ErrorCode with Versions["pf"] is the report's
// signature: an open report of the same signature takes a later one as a
// comment.
type FeedbackSubmit struct {
	ID         string              `json:"id"`
	Kind       string              `json:"kind,omitempty"`
	Summary    string              `json:"summary"`
	Expected   string              `json:"expected,omitempty"`
	ErrorCode  string              `json:"error_code,omitempty"`
	Versions   map[string]string   `json:"versions,omitempty"`
	Context    []FeedbackItem      `json:"context,omitempty"`
	Screenshot *FeedbackScreenshot `json:"screenshot,omitempty"`
}

// FeedbackAccepted answers an accepted report: Merged when it became a
// comment on an earlier report's work item.
type FeedbackAccepted struct {
	FeedbackID   string `json:"feedback_id"`
	WorkItemSlug string `json:"work_item_slug"`
	Merged       bool   `json:"merged"`
}

// FeedbackStatus is one report of the caller's install, without its
// content.
type FeedbackStatus struct {
	FeedbackID string `json:"feedback_id"`
	ClientID   string `json:"client_id"`
	CreatedAt  string `json:"created_at"`
	State      string `json:"state"`
	FixedIn    string `json:"fixed_in,omitempty"`
	Reason     string `json:"reason,omitempty"`
}

// FeedbackStatusList is GET /api/v1/feedback: the install's reports,
// newest first, at most 200.
type FeedbackStatusList struct {
	Reports []FeedbackStatus `json:"reports"`
}
