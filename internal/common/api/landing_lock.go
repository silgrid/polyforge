package api

const (
	LeaseWaiting     = "waiting"
	LeaseNone        = "none"
	LeaseStale       = "stale"
	LeaseUnavailable = "unavailable"
)

type LeaseProjection struct {
	State      string               `json:"state"`
	ObservedAt string               `json:"observed_at,omitempty"`
	AsOf       string               `json:"as_of,omitempty"`
	AgeMS      int64                `json:"age_ms,omitempty"`
	Keys       []LeaseProjectionKey `json:"keys,omitempty"`
}

type LeaseProjectionKey struct {
	Repo     string `json:"repo"`
	Branch   string `json:"branch"`
	Position int    `json:"position"`
	Since    string `json:"since,omitempty"`
}

func (l *LeaseProjection) Waiting() bool {
	return l != nil && len(l.Keys) > 0 && (l.State == LeaseWaiting || l.State == LeaseStale)
}
