package api

// Hosts judge the conditions; AIHub keeps at most one open record per key and the
// team-wide settings, so hosts patrolling at the same time open or clear a record,
// and post its team message, exactly once.

// An alert's subject is the machine id (machine_lost) or "<harness>/<model>"
// (rate_limit); its key is "<kind>:<subject>".
const (
	AlertKindMachineLost = "machine_lost"
	AlertKindRateLimit   = "rate_limit"
)

// Bounds in UTF-8 bytes: over them is CORE-400, a team message over its own CORE-413.
const (
	AlertSubjectMaxBytes = 200
	AlertDetailMaxBytes  = 1024
	AlertMessageMaxBytes = 4096
)

// The defaults before an admin wrote any, and the ranges a write may take (0 turns the kind off).
const (
	DefaultMachineLostMinutes = 10
	DefaultRateLimitMinutes   = 5
	MachineLostMinutesMin     = 3
	MachineLostMinutesMax     = 1440
	RateLimitMinutesMin       = 1
	RateLimitMinutesMax       = 120
)

// Alert: a cleared record is kept 30 days.
type Alert struct {
	ID        string `json:"id"`
	Key       string `json:"key"`
	Kind      string `json:"kind"`
	Subject   string `json:"subject"`
	Detail    string `json:"detail"`
	OpenedAt  string `json:"opened_at"`
	OpenedBy  string `json:"opened_by"`
	ClearedAt string `json:"cleared_at,omitempty"`
	ClearedBy string `json:"cleared_by,omitempty"`
}

type AlertsList struct {
	Alerts []Alert `json:"alerts"`
}

// AlertOpen: Message is posted to the settings' group in the same transaction as
// a record it opens, never when the key already has an open record.
type AlertOpen struct {
	Kind    string `json:"kind"`
	Subject string `json:"subject"`
	Detail  string `json:"detail"`
	Message string `json:"message,omitempty"`
}

// AlertClear: Message is posted only when this request cleared the record.
type AlertClear struct {
	Message string `json:"message,omitempty"`
}

// Why a requested team message was not posted.
const (
	AlertMessageNoGroup   = "no_group"
	AlertMessageGroupGone = "group_gone"
	AlertMessageNotMember = "not_member"
	AlertMessageSecret    = "secret"
)

// AlertChange: Changed is false when another host opened or cleared the record first.
type AlertChange struct {
	Alert          Alert  `json:"alert"`
	Changed        bool   `json:"changed"`
	MessageID      string `json:"message_id,omitempty"`
	MessageSkipped string `json:"message_skipped,omitempty"`
}

// AlertSettings: GroupID "" = no team messages, minutes 0 = the kind is off.
// GroupName, UpdatedBy and UpdatedAt are answered, never read from a write.
type AlertSettings struct {
	GroupID            string `json:"group_id"`
	GroupName          string `json:"group_name,omitempty"`
	MachineLostMinutes int    `json:"machine_lost_minutes"`
	RateLimitMinutes   int    `json:"rate_limit_minutes"`
	UpdatedBy          string `json:"updated_by,omitempty"`
	UpdatedAt          string `json:"updated_at,omitempty"`
}
