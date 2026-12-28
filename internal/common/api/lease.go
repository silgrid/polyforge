package api

// The three signed lease routes and the request lookup all answer LeaseGrant.
// work_item is the ticket whose current session the signing machine must hold;
// key is opaque (the landing lock's is the normalized repository plus branch).

// LeaseAcquire: a retry with the same request_id is idempotent; a new one for
// the same machine and ticket is a new queue entry.
type LeaseAcquire struct {
	// Repo and Branch are the landing kind's inputs. The server normalizes
	// them into the key, so two daemons spelling one repository differently
	// share one lock. A kind with its own opaque key sets Key instead.
	Repo      string `json:"repo,omitempty"`
	Branch    string `json:"branch,omitempty"`
	Key       string `json:"key,omitempty"`
	RequestID string `json:"request_id"`
	WorkItem  string `json:"work_item"`
	// Project (name or id) is for a project-keyed kind, a shared
	// environment's lease, which names no work item.
	Project string `json:"project,omitempty"`
	// Nonce makes every call's signed bytes distinct, so a poll or a retry
	// is never refused as a replay; the server ignores its value.
	Nonce string `json:"nonce,omitempty"`
}

// LeaseRenew's token is the plaintext the granting poll answered; the server never stores it.
type LeaseRenew struct {
	Key       string `json:"key"`
	RequestID string `json:"request_id"`
	WorkItem  string `json:"work_item"`
	Project   string `json:"project,omitempty"`
	Token     string `json:"token"`
	Nonce     string `json:"nonce,omitempty"`
}

// LeaseRelease with an empty token releases by request id (a restarted daemon,
// a waiter withdrawing), limited to the same machine, ticket and request id.
type LeaseRelease struct {
	Key       string `json:"key"`
	RequestID string `json:"request_id"`
	WorkItem  string `json:"work_item"`
	Project   string `json:"project,omitempty"`
	Token     string `json:"token,omitempty"`
	Nonce     string `json:"nonce,omitempty"`
}

// LeaseGrant: Token is present exactly once, on the poll that granted the lease.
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
