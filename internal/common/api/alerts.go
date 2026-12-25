package api

// alerts.go: the alert records' wire contract. Hosts judge the conditions
// (a machine silent with work in hand, a model rate-limiting for minutes);
// AIHub keeps at most one open record per key and the team-wide alert
// settings, so hosts patrolling at the same time open or clear a record —
// and post its team message — exactly once.

// Alert kinds: the condition a record stands for. Its subject is the
// machine id (machine_lost) or "<harness>/<model>" (rate_limit); its key
// is "<kind>:<subject>".
const (
	AlertKindMachineLost = "machine_lost"
	AlertKindRateLimit   = "rate_limit"
)

// Alert bounds (bytes, UTF-8): over them is CORE-400, a team message over
// its own CORE-413.
const (
	AlertSubjectMaxBytes = 200
	AlertDetailMaxBytes  = 1024
	AlertMessageMaxBytes = 4096
)

// Alert settings: the defaults AIHub answers before an admin wrote any,
// and the ranges a write may take (0 turns the kind off).
const (
	DefaultMachineLostMinutes = 10
	DefaultRateLimitMinutes   = 5
	MachineLostMinutesMin     = 3
	MachineLostMinutesMax     = 1440
	RateLimitMinutesMin       = 1
	RateLimitMinutesMax       = 120
)

// Alert is one alert record. ClearedAt and ClearedBy are set once the
// condition cleared; a cleared record is kept 30 days.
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

// AlertsList is the GET /api/v1/alerts answer, newest first.
type AlertsList struct {
	Alerts []Alert `json:"alerts"`
}

// AlertOpen is the POST /api/v1/alerts body. Message, when set, is the
// team message AIHub posts to the settings' group in the same transaction
// as a record it opens (none when the key already has an open record).
type AlertOpen struct {
	Kind    string `json:"kind"`
	Subject string `json:"subject"`
	Detail  string `json:"detail"`
	Message string `json:"message,omitempty"`
}

// AlertClear is the POST /api/v1/alerts/{id}/clear body: Message as in
// AlertOpen, posted only when this request cleared the record.
type AlertClear struct {
	Message string `json:"message,omitempty"`
}

// Why a requested team message was not posted (AlertChange.MessageSkipped).
const (
	AlertMessageNoGroup   = "no_group"
	AlertMessageGroupGone = "group_gone"
	AlertMessageNotMember = "not_member"
	AlertMessageSecret    = "secret"
)

// AlertChange answers an open or a clear: the record as it now stands and
// whether this request changed it (false: another host opened or cleared
// it first). MessageID is the posted team message; MessageSkipped says why
// a requested one was not posted.
type AlertChange struct {
	Alert          Alert  `json:"alert"`
	Changed        bool   `json:"changed"`
	MessageID      string `json:"message_id,omitempty"`
	MessageSkipped string `json:"message_skipped,omitempty"`
}

// AlertSettings is the team-wide alert configuration (GET and PUT
// /api/v1/alerts/settings): the group conversation the team messages go
// to ("" = none) and each kind's minutes (0 = off). GroupName, UpdatedBy
// and UpdatedAt are answered, never read from a write.
type AlertSettings struct {
	GroupID            string `json:"group_id"`
	GroupName          string `json:"group_name,omitempty"`
	MachineLostMinutes int    `json:"machine_lost_minutes"`
	RateLimitMinutes   int    `json:"rate_limit_minutes"`
	UpdatedBy          string `json:"updated_by,omitempty"`
	UpdatedAt          string `json:"updated_at,omitempty"`
}
