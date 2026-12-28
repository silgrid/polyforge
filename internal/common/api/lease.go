package api

type LeaseAcquire struct {
	Repo      string `json:"repo,omitempty"`
	Branch    string `json:"branch,omitempty"`
	Key       string `json:"key,omitempty"`
	RequestID string `json:"request_id"`
	WorkItem  string `json:"work_item"`
	Project   string `json:"project,omitempty"`
	// Nonce makes a poll's or retry's signed bytes distinct, so it is not refused as a replay.
	Nonce string `json:"nonce,omitempty"`
}

type LeaseRenew struct {
	Key       string `json:"key"`
	RequestID string `json:"request_id"`
	WorkItem  string `json:"work_item"`
	Project   string `json:"project,omitempty"`
	Token     string `json:"token"`
	Nonce     string `json:"nonce,omitempty"`
}

type LeaseRelease struct {
	Key       string `json:"key"`
	RequestID string `json:"request_id"`
	WorkItem  string `json:"work_item"`
	Project   string `json:"project,omitempty"`
	Token     string `json:"token,omitempty"`
	Nonce     string `json:"nonce,omitempty"`
}

type LeaseGrant struct {
	Kind      string `json:"kind"`
	Key       string `json:"key"`
	RequestID string `json:"request_id"`
	Status    string `json:"status"`
	Token     string `json:"token,omitempty"`
	Position  int    `json:"position,omitempty"`
	HeldSince string `json:"held_since,omitempty"`
	ExpiresAt string `json:"expires_at,omitempty"`
	QueuedMS  int64  `json:"queued_ms,omitempty"`
}
