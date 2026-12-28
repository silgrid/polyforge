package api

// The read-only landing-lock projection: a waiting ticket shows only its own queue
// state. The holder, the request id, the machine and the token never cross this
// boundary. It is derived from the lease tables on every read and is never a
// second authority for the lock.

// Waiting: a fresh snapshot with a live queue entry. None: a fresh one that proves
// this ticket queues on no key. Stale: a cached snapshot older than 15 s.
// Unavailable: no evidence at all.
const (
	LeaseWaiting     = "waiting"
	LeaseNone        = "none"
	LeaseStale       = "stale"
	LeaseUnavailable = "unavailable"
)

// LeaseProjection: ObservedAt is when the server observed the queue, AsOf its
// answer time. A consumer takes the age from their difference plus its own
// monotonic time since receipt, never from two machines' wall clocks. AgeMS is
// that age, set only by a caching reader.
type LeaseProjection struct {
	State      string               `json:"state"`
	ObservedAt string               `json:"observed_at,omitempty"`
	AsOf       string               `json:"as_of,omitempty"`
	AgeMS      int64                `json:"age_ms,omitempty"`
	Keys       []LeaseProjectionKey `json:"keys,omitempty"`
}

// LeaseProjectionKey: Position is 1-based among the live waiters, the holder not
// counted. Since is the server's first-seen stamp of the queue entry.
type LeaseProjectionKey struct {
	Repo     string `json:"repo"`
	Branch   string `json:"branch"`
	Position int    `json:"position"`
	Since    string `json:"since,omitempty"`
}

func (l *LeaseProjection) Waiting() bool {
	return l != nil && len(l.Keys) > 0 && (l.State == LeaseWaiting || l.State == LeaseStale)
}
