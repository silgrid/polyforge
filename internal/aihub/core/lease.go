package core

// lease.go: the generic server-side lease base (polyforge#245's lease
// unit, epic #245 · 245-lease). A lease is one holder per (kind, key)
// with a server-clock expiry, a FIFO queue of waiters, a token minted
// per grant and stored only as its SHA-256 digest, and an idempotent
// request id. The key and the holder are opaque strings the caller
// supplies; the landing lock (`kind` "landing") is the first user, and
// polyforge#246 reuses the same base under another kind.
//
// Time semantics: every expiry and liveness decision is the server's
// clock. The request bodies carry no client time. A waiter is evicted
// when it has not polled for the kind's waiter TTL (>=), and a lease
// expires when its TTL has passed (>=): the two boundaries agree.
//
// Reachability: the core layer only. The signed machine face
// (server/landinglock.go) is the one network caller of the lease
// operations; a step or task agent reaches it only through the daemon's
// machine key. CheckFence is read by the work-item PATCH (a key and
// project write), which a step or task agent holds no key for either.

import (
	"database/sql"
	"errors"
	"strconv"
	"strings"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
)

// LeaseConfig is one lease kind's envelope: its times and the three
// switches that tell the kinds apart. The landing kind ships 300 s / 60 s
// (the ticket's decided values).
type LeaseConfig struct {
	// TTL is how long a grant lasts without renewal.
	TTL time.Duration
	// WaiterTTL is how long a queued request may go unpolled before it
	// leaves the queue (unused by an Exclusive kind, which never queues).
	WaiterTTL time.Duration
	// Exclusive refuses every other request while a live holder exists
	// (CORE-409 LEASE_HELD naming the holder) instead of queueing it: the
	// caller learns at once that someone else owns the key.
	Exclusive bool
	// WorkItemKey makes the server key the lease by the ticket's
	// canonical id, so a caller can neither pick another ticket's key nor
	// spell one ticket two ways.
	WorkItemKey bool
	// RequireSession limits the kind to the machine holding the ticket's
	// current session (a claimed ticket's resource); a kind without it
	// serves an unclaimed ticket too.
	RequireSession bool
	// ProjectKey makes the lease a project's, not a ticket's: the request
	// names a project the machine's operator writes, the server keys the
	// lease by that project's id and the caller's name, and the holder
	// records the project in place of a ticket.
	ProjectKey bool
}

// LeaseKindAnalysis is the kind of a ticket's analysis round: one round
// per ticket across every machine sharing this AIHub, whatever the
// ticket's status is called.
const LeaseKindAnalysis = "analysis"

// LeaseKindSchedule is the kind of a schedule's run lock: one host runs a
// locked schedule of a project at a time; the lease is short, renewed
// while the run lasts, and lapses on its own when the host goes away.
const LeaseKindSchedule = "schedule"

// LeaseKindEnv is the kind of a shared environment's lease: one batch
// deploys to and tests against a project's shared environment at a time,
// across every machine; the lease is renewed while the run lasts and
// lapses on its own when the host goes away.
const LeaseKindEnv = "env"

// DefaultLeaseKinds is the built-in kind table: the landing lock's
// decided 300 s lease and 60 s waiter liveness, and the analysis round —
// the same 300 s lease, so a machine that dies holding a round blocks the
// others for at most five minutes.
func DefaultLeaseKinds() map[string]LeaseConfig {
	return map[string]LeaseConfig{
		"landing":         {TTL: 300 * time.Second, WaiterTTL: 60 * time.Second, RequireSession: true},
		LeaseKindAnalysis: {TTL: 300 * time.Second, Exclusive: true, WorkItemKey: true},
		LeaseKindSchedule: {TTL: 120 * time.Second, Exclusive: true, ProjectKey: true},
		LeaseKindEnv:      {TTL: 300 * time.Second, Exclusive: true, ProjectKey: true},
	}
}

// Lease statuses on the wire (the request's answer).
const (
	LeaseStatusGranted  = "granted"  // this answer carries the token
	LeaseStatusHeld     = "held"     // you already hold it; no token again
	LeaseStatusQueued   = "queued"   // waiters ahead of you (position >= 1)
	LeaseStatusReleased = "released" // release answered; the lease is free
)

// LeaseRequest is one caller's identity for a lease operation. Kind and
// Key name the lease; RequestID is the caller's idempotency key for one
// acquisition cycle; MachineID/WorkItemID/OperatorID are the holder the
// server authorizes and records.
type LeaseRequest struct {
	Kind       string
	Key        string
	RequestID  string
	MachineID  string
	WorkItemID string
	OperatorID string
}

// LeaseGrant is the wire answer of acquire/renew/release/lookup.
type LeaseGrant struct {
	Kind      string `json:"kind"`
	Key       string `json:"key"`
	RequestID string `json:"request_id"`
	Status    string `json:"status"`
	// Token is the plaintext grant token, answered exactly once: on the
	// poll that granted the lease. Every later answer carries none.
	Token string `json:"token,omitempty"`
	// Position is the 1-based rank among the waiters (head = 1) when
	// queued.
	Position int `json:"position,omitempty"`
	// HeldSince and ExpiresAt are the server-clock stamps of the grant.
	HeldSince string `json:"held_since,omitempty"`
	ExpiresAt string `json:"expires_at,omitempty"`
	// QueuedMS is how long the request waited before this grant.
	QueuedMS int64 `json:"queued_ms,omitempty"`
}

// LeaseManager is the lease store over one Core database.
type LeaseManager struct {
	db    *DB
	now   func() time.Time
	kinds map[string]LeaseConfig
}

// NewLeaseManager assembles the manager with the built-in kinds.
func NewLeaseManager(db *DB) *LeaseManager {
	return &LeaseManager{db: db, now: time.Now, kinds: DefaultLeaseKinds()}
}

// SetClock injects the clock (tests drive every expiry decision; the
// server keeps time.Now).
func (m *LeaseManager) SetClock(now func() time.Time) {
	if now != nil {
		m.now = now
	}
}

// ConfigureKind installs one kind's time envelope. It is setup-time only
// (before the manager serves requests), the daemon and its tests
// included.
func (m *LeaseManager) ConfigureKind(kind string, cfg LeaseConfig) {
	m.kinds[kind] = cfg
}

// config answers one kind's envelope, or CORE-400 for a kind the server
// does not serve.
func (m *LeaseManager) config(kind string) (LeaseConfig, error) {
	cfg, ok := m.kinds[kind]
	if !ok || cfg.TTL <= 0 || (!cfg.Exclusive && cfg.WaiterTTL <= 0) {
		return LeaseConfig{}, Fail(api.ErrCoreBadInput, "LEASE_UNKNOWN_KIND", "lease kind %q is not configured", kind)
	}
	return cfg, nil
}

// KindConfig answers one kind's envelope (CORE-400 LEASE_UNKNOWN_KIND for
// a kind the server does not serve): the machine face reads its switches.
func (m *LeaseManager) KindConfig(kind string) (LeaseConfig, error) {
	return m.config(kind)
}

// Acquire asks for the lease and answers the request's state: granted
// (with the one-time token), held (the idempotent retry of a grant), or
// queued (with its position). The grant is made inside this request's own
// transaction, so a release never pushes a grant to another caller.
func (m *LeaseManager) Acquire(req LeaseRequest) (*LeaseGrant, error) {
	cfg, err := m.config(req.Kind)
	if err != nil {
		return nil, err
	}
	if req.Key == "" || req.RequestID == "" || req.MachineID == "" || req.WorkItemID == "" {
		return nil, Fail(api.ErrCoreBadInput, "LEASE_BAD_REQUEST",
			"a lease request carries a key, a request id, a machine and a work item")
	}
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	now := m.now().UnixNano()
	cutoff := now - int64(cfg.WaiterTTL)

	// Evict the waiters that stopped polling: a waiter whose last poll is
	// exactly the TTL old is out (the same >= boundary as the lease).
	if _, err := tx.Exec(`DELETE FROM lease_waiters
		WHERE kind=?1 AND key=?2 AND last_poll_at_ns<=?3`, req.Kind, req.Key, cutoff); err != nil {
		return nil, err
	}

	holder, err := loadLeaseHolder(tx, req.Kind, req.Key)
	if err != nil {
		return nil, err
	}
	if holder != nil && holder.expiresAtNS <= now {
		// The lease expired: the key is free, the superseded holder's
		// renew/release answers lost from here on.
		if _, err := tx.Exec(`DELETE FROM leases WHERE kind=?1 AND key=?2`, req.Kind, req.Key); err != nil {
			return nil, err
		}
		holder = nil
	}
	if holder != nil {
		if holder.requestID == req.RequestID {
			if holder.machineID != req.MachineID || holder.workItem != req.WorkItemID {
				return nil, Fail(api.ErrCoreConflict, "LEASE_REQUEST_CONFLICT",
					"request id %s belongs to another machine and work item", req.RequestID)
			}
			if err := tx.Commit(); err != nil {
				return nil, err
			}
			return heldGrant(holder), nil
		}
		if cfg.Exclusive {
			return nil, leaseHeldError(holder)
		}
		// A live holder: this request only joins (or keeps) its place in
		// the queue. The grant itself waits for the holder's expiry.
		waiter, err := ensureWaiter(tx, req, now)
		if err != nil {
			return nil, err
		}
		pos, err := waiterPosition(tx, req.Kind, req.Key, waiter.seq)
		if err != nil {
			return nil, err
		}
		if err := tx.Commit(); err != nil {
			return nil, err
		}
		return &LeaseGrant{Kind: req.Kind, Key: req.Key, RequestID: req.RequestID,
			Status: LeaseStatusQueued, Position: pos}, nil
	}

	// The key is free. A request id that already holds another key (or
	// the same one, after an expiry race) is the one cycle: answer it
	// instead of queueing it twice.
	granted, err := loadLeaseByRequest(tx, req.RequestID)
	if err != nil {
		return nil, err
	}
	if granted != nil {
		if granted.kind != req.Kind || granted.key != req.Key ||
			granted.machineID != req.MachineID || granted.workItem != req.WorkItemID {
			return nil, Fail(api.ErrCoreConflict, "LEASE_REQUEST_CONFLICT",
				"request id %s already names another lease request", req.RequestID)
		}
		if err := tx.Commit(); err != nil {
			return nil, err
		}
		return heldGrant(granted), nil
	}

	if cfg.Exclusive {
		return m.grant(tx, req, cfg, now, now)
	}
	waiter, err := ensureWaiter(tx, req, now)
	if err != nil {
		return nil, err
	}
	head, err := queueHead(tx, req.Kind, req.Key)
	if err != nil {
		return nil, err
	}
	if head != req.RequestID {
		pos, err := waiterPosition(tx, req.Kind, req.Key, waiter.seq)
		if err != nil {
			return nil, err
		}
		if err := tx.Commit(); err != nil {
			return nil, err
		}
		return &LeaseGrant{Kind: req.Kind, Key: req.Key, RequestID: req.RequestID,
			Status: LeaseStatusQueued, Position: pos}, nil
	}

	return m.grant(tx, req, cfg, now, waiter.requestedAtNS)
}

// grant makes req the key's holder, commits tx and answers the one-time
// token.
func (m *LeaseManager) grant(tx *sql.Tx, req LeaseRequest, cfg LeaseConfig, now, requestedAtNS int64) (*LeaseGrant, error) {
	token, err := NewSecret(32)
	if err != nil {
		return nil, err
	}
	expires := now + int64(cfg.TTL)
	if _, err := tx.Exec(`INSERT INTO leases(
		kind,key,request_id,machine_id,work_item,operator_id,token_hash,acquired_at_ns,expires_at_ns)
		VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)`,
		req.Kind, req.Key, req.RequestID, req.MachineID, req.WorkItemID, req.OperatorID,
		Sha256Hex(token), now, expires); err != nil {
		return nil, err
	}
	if _, err := tx.Exec(`DELETE FROM lease_waiters WHERE request_id=?1`, req.RequestID); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return &LeaseGrant{Kind: req.Kind, Key: req.Key, RequestID: req.RequestID,
		Status: LeaseStatusGranted, Token: token,
		HeldSince: stamp(now), ExpiresAt: stamp(expires),
		QueuedMS: (now - requestedAtNS) / int64(time.Millisecond)}, nil
}

// leaseHeldError is an Exclusive kind's refusal: the live holder's
// machine, request id and expiry ride the error's extra so the caller can
// say who holds the key and until when.
func leaseHeldError(h *leaseHolder) error {
	return FailExtra(api.ErrCoreConflict, "LEASE_HELD", map[string]string{
		"machine_id": h.machineID,
		"request_id": h.requestID,
		"expires_at": stamp(h.expiresAtNS),
	}, "lease %s of %s is held by machine %s (request %s) until %s",
		h.kind, h.workItem, h.machineID, h.requestID, stamp(h.expiresAtNS))
}

// LeaseFence is the optional `lease_fence` of a work-item write: the write
// lands only while the named request still holds its lease on that very
// work item.
type LeaseFence struct {
	Kind      string `json:"kind"`
	RequestID string `json:"request_id"`
	Token     string `json:"token"`
}

// CheckFence answers nil when f's request holds a live lease of its kind
// on workItemID with f's token, judged on the server clock inside the
// caller's write transaction — so a lease that expires or is taken over
// before the write commits refuses the write (CORE-409 LEASE_LOST). It
// writes nothing.
func (m *LeaseManager) CheckFence(q leaseStmt, workItemID string, f LeaseFence) error {
	if strings.TrimSpace(f.Kind) == "" || strings.TrimSpace(f.RequestID) == "" || f.Token == "" {
		return Fail(api.ErrCoreBadInput, "LEASE_BAD_REQUEST",
			"lease_fence carries a kind, a request id and a token")
	}
	if _, err := m.config(f.Kind); err != nil {
		return err
	}
	h, err := loadLeaseByRequest(q, f.RequestID)
	if err != nil {
		return err
	}
	if h == nil || h.kind != f.Kind || h.workItem != workItemID || h.expiresAtNS <= m.now().UnixNano() {
		return Fail(api.ErrCoreConflict, "LEASE_LOST",
			"the %s lease of request %s no longer holds %s (expired, released or taken over): the write is refused and the work item is unchanged",
			f.Kind, f.RequestID, workItemID)
	}
	if Sha256Hex(f.Token) != h.tokenHash {
		return Fail(api.ErrAuthForbidden, "LEASE_TOKEN_MISMATCH",
			"the lease_fence token does not match the lease holder")
	}
	return nil
}

// Renew extends the holder's lease by the kind's TTL. A token that does
// not match the current holder is refused; a lease that already expired
// is lost (CORE-409) and frees the key.
func (m *LeaseManager) Renew(req LeaseRequest, token string) (*LeaseGrant, error) {
	cfg, err := m.config(req.Kind)
	if err != nil {
		return nil, err
	}
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	now := m.now().UnixNano()
	holder, err := loadLeaseHolder(tx, req.Kind, req.Key)
	if err != nil {
		return nil, err
	}
	if holder == nil {
		return nil, Fail(api.ErrCoreConflict, "LEASE_LOST", "lease %s/%s is not held", req.Kind, req.Key)
	}
	if holder.expiresAtNS <= now {
		if _, err := tx.Exec(`DELETE FROM leases WHERE kind=?1 AND key=?2`, req.Kind, req.Key); err != nil {
			return nil, err
		}
		if err := tx.Commit(); err != nil {
			return nil, err
		}
		return nil, Fail(api.ErrCoreConflict, "LEASE_LOST", "lease %s/%s expired", req.Kind, req.Key)
	}
	if Sha256Hex(token) != holder.tokenHash {
		return nil, Fail(api.ErrAuthForbidden, "LEASE_TOKEN_MISMATCH",
			"the token does not match the lease holder")
	}
	if holder.requestID != req.RequestID || holder.machineID != req.MachineID ||
		holder.workItem != req.WorkItemID {
		return nil, Fail(api.ErrCoreConflict, "LEASE_REQUEST_CONFLICT",
			"the token belongs to another request")
	}
	expires := now + int64(cfg.TTL)
	if _, err := tx.Exec(`UPDATE leases SET expires_at_ns=?1 WHERE kind=?2 AND key=?3`,
		expires, req.Kind, req.Key); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	holder.expiresAtNS = expires
	return &LeaseGrant{Kind: holder.kind, Key: holder.key, RequestID: holder.requestID,
		Status: LeaseStatusGranted, HeldSince: stamp(holder.acquiredAtNS), ExpiresAt: stamp(expires)}, nil
}

// Release gives the lease back. A non-empty token releases the holder
// after the token check; an empty token releases by request id — the
// restart-recovery / withdraw path, authorized by the caller's machine
// and work item — and can never free another holder's lease.
func (m *LeaseManager) Release(req LeaseRequest, token string) (*LeaseGrant, error) {
	if _, err := m.config(req.Kind); err != nil {
		return nil, err
	}
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	now := m.now().UnixNano()

	released := &LeaseGrant{Kind: req.Kind, Key: req.Key, RequestID: req.RequestID, Status: LeaseStatusReleased}
	holder, err := loadLeaseHolder(tx, req.Kind, req.Key)
	if err != nil {
		return nil, err
	}
	waiter, err := loadLeaseWaiter(tx, req.RequestID)
	if err != nil {
		return nil, err
	}

	// Withdrawing a queued request needs no token: the request id, the
	// machine and the ticket together are the caller's proof.
	if waiter != nil && (holder == nil || holder.requestID != req.RequestID) {
		if waiter.kind != req.Kind || waiter.key != req.Key ||
			waiter.machineID != req.MachineID || waiter.workItem != req.WorkItemID {
			return nil, Fail(api.ErrAuthForbidden, "LEASE_TOKEN_MISMATCH",
				"the request id belongs to another machine and work item")
		}
		if _, err := tx.Exec(`DELETE FROM lease_waiters WHERE request_id=?1`, req.RequestID); err != nil {
			return nil, err
		}
		if err := tx.Commit(); err != nil {
			return nil, err
		}
		return released, nil
	}

	if holder != nil && holder.expiresAtNS <= now {
		if _, err := tx.Exec(`DELETE FROM leases WHERE kind=?1 AND key=?2`, req.Kind, req.Key); err != nil {
			return nil, err
		}
		holder = nil
	}
	if holder == nil {
		if err := tx.Commit(); err != nil {
			return nil, err
		}
		return released, nil
	}
	if token == "" {
		if holder.requestID != req.RequestID || holder.machineID != req.MachineID ||
			holder.workItem != req.WorkItemID {
			return nil, Fail(api.ErrAuthForbidden, "LEASE_TOKEN_REQUIRED",
				"releasing the holder requires its token")
		}
	} else {
		if Sha256Hex(token) != holder.tokenHash {
			return nil, Fail(api.ErrAuthForbidden, "LEASE_TOKEN_MISMATCH",
				"the token does not match the lease holder")
		}
		if holder.requestID != req.RequestID || holder.machineID != req.MachineID ||
			holder.workItem != req.WorkItemID {
			return nil, Fail(api.ErrCoreConflict, "LEASE_REQUEST_CONFLICT",
				"the token belongs to another request")
		}
	}
	if _, err := tx.Exec(`DELETE FROM leases WHERE kind=?1 AND key=?2`, req.Kind, req.Key); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return released, nil
}

// Lookup answers the grant one request id holds for this machine and work
// item, or CORE-404 when it holds none. The plaintext token is never
// returned: a recovered daemon releases by request id.
func (m *LeaseManager) Lookup(requestID, machineID, workItemID string) (*LeaseGrant, error) {
	holder, err := loadLeaseByRequest(m.db, requestID)
	if err != nil {
		return nil, err
	}
	if holder != nil {
		if holder.machineID != machineID || holder.workItem != workItemID {
			return nil, Fail(api.ErrCoreNotFound, "LEASE_NOT_QUEUED",
				"request %s holds no lease for this machine and work item", requestID)
		}
		if holder.expiresAtNS <= m.now().UnixNano() {
			return nil, Fail(api.ErrCoreConflict, "LEASE_LOST",
				"lease %s/%s expired", holder.kind, holder.key)
		}
		return heldGrant(holder), nil
	}
	waiter, err := loadLeaseWaiter(m.db, requestID)
	if err != nil {
		return nil, err
	}
	if waiter == nil || waiter.machineID != machineID || waiter.workItem != workItemID {
		return nil, Fail(api.ErrCoreNotFound, "LEASE_NOT_QUEUED",
			"request %s is not queued for this machine and work item", requestID)
	}
	pos, err := waiterPosition(m.db, waiter.kind, waiter.key, waiter.seq)
	if err != nil {
		return nil, err
	}
	return &LeaseGrant{Kind: waiter.kind, Key: waiter.key, RequestID: waiter.requestID,
		Status: LeaseStatusQueued, Position: pos}, nil
}

// LookupKind answers the kind of the lease or queued request one request
// id names ("" when it names none).
func (m *LeaseManager) LookupKind(requestID string) (string, error) {
	if h, err := loadLeaseByRequest(m.db, requestID); err != nil || h != nil {
		if h == nil {
			return "", err
		}
		return h.kind, nil
	}
	w, err := loadLeaseWaiter(m.db, requestID)
	if err != nil || w == nil {
		return "", err
	}
	return w.kind, nil
}

// leaseHolder is one row of the leases table.
type leaseHolder struct {
	kind         string
	key          string
	requestID    string
	machineID    string
	workItem     string
	operatorID   string
	tokenHash    string
	acquiredAtNS int64
	expiresAtNS  int64
}

// leaseWaiter is one row of the lease_waiters table.
type leaseWaiter struct {
	seq           int64
	requestID     string
	kind          string
	key           string
	machineID     string
	workItem      string
	operatorID    string
	requestedAtNS int64
	lastPollAtNS  int64
}

// loadLeaseHolder answers the (kind, key) holder, or nil when free.
func loadLeaseHolder(q leaseStmt, kind, key string) (*leaseHolder, error) {
	var h leaseHolder
	err := q.QueryRow(`SELECT kind,key,request_id,machine_id,work_item,operator_id,token_hash,acquired_at_ns,expires_at_ns
		FROM leases WHERE kind=?1 AND key=?2`, kind, key).
		Scan(&h.kind, &h.key, &h.requestID, &h.machineID, &h.workItem, &h.operatorID,
			&h.tokenHash, &h.acquiredAtNS, &h.expiresAtNS)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &h, nil
}

// loadLeaseByRequest answers the grant one request id holds, or nil.
func loadLeaseByRequest(q leaseStmt, requestID string) (*leaseHolder, error) {
	var h leaseHolder
	err := q.QueryRow(`SELECT kind,key,request_id,machine_id,work_item,operator_id,token_hash,acquired_at_ns,expires_at_ns
		FROM leases WHERE request_id=?1`, requestID).
		Scan(&h.kind, &h.key, &h.requestID, &h.machineID, &h.workItem, &h.operatorID,
			&h.tokenHash, &h.acquiredAtNS, &h.expiresAtNS)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &h, nil
}

// loadLeaseWaiter answers one queued request, or nil.
func loadLeaseWaiter(q leaseStmt, requestID string) (*leaseWaiter, error) {
	var w leaseWaiter
	err := q.QueryRow(`SELECT seq,request_id,kind,key,machine_id,work_item,operator_id,requested_at_ns,last_poll_at_ns
		FROM lease_waiters WHERE request_id=?1`, requestID).
		Scan(&w.seq, &w.requestID, &w.kind, &w.key, &w.machineID, &w.workItem,
			&w.operatorID, &w.requestedAtNS, &w.lastPollAtNS)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &w, nil
}

// ensureWaiter inserts the request's queue row or refreshes its poll
// stamp, answering the row as it now stands. A request id already used
// for another key, machine or ticket is refused.
func ensureWaiter(tx *sql.Tx, req LeaseRequest, now int64) (*leaseWaiter, error) {
	w, err := loadLeaseWaiter(tx, req.RequestID)
	if err != nil {
		return nil, err
	}
	if w != nil {
		if w.kind != req.Kind || w.key != req.Key || w.machineID != req.MachineID ||
			w.workItem != req.WorkItemID {
			return nil, Fail(api.ErrCoreConflict, "LEASE_REQUEST_CONFLICT",
				"request id %s already names another lease request", req.RequestID)
		}
		if _, err := tx.Exec(`UPDATE lease_waiters SET last_poll_at_ns=?1 WHERE request_id=?2`,
			now, req.RequestID); err != nil {
			return nil, err
		}
		w.lastPollAtNS = now
		return w, nil
	}
	res, err := tx.Exec(`INSERT INTO lease_waiters(
		request_id,kind,key,machine_id,work_item,operator_id,requested_at_ns,last_poll_at_ns)
		VALUES (?1,?2,?3,?4,?5,?6,?7,?7)`,
		req.RequestID, req.Kind, req.Key, req.MachineID, req.WorkItemID, req.OperatorID, now)
	if err != nil {
		return nil, err
	}
	seq, err := res.LastInsertId()
	if err != nil {
		return nil, err
	}
	return &leaseWaiter{seq: seq, requestID: req.RequestID, kind: req.Kind, key: req.Key,
		machineID: req.MachineID, workItem: req.WorkItemID, operatorID: req.OperatorID,
		requestedAtNS: now, lastPollAtNS: now}, nil
}

// queueHead answers the request id at the head of one key's queue ("" when
// empty).
func queueHead(q leaseStmt, kind, key string) (string, error) {
	var id string
	err := q.QueryRow(`SELECT request_id FROM lease_waiters WHERE kind=?1 AND key=?2
		ORDER BY seq LIMIT 1`, kind, key).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return id, err
}

// waiterPosition answers a queue row's 1-based rank.
func waiterPosition(q leaseStmt, kind, key string, seq int64) (int, error) {
	var n int
	err := q.QueryRow(`SELECT COUNT(*) FROM lease_waiters
		WHERE kind=?1 AND key=?2 AND seq<=?3`, kind, key, seq).Scan(&n)
	return n, err
}

// heldGrant is the answer of a request that already holds the lease: the
// state and the stamps, never the plaintext token.
func heldGrant(h *leaseHolder) *LeaseGrant {
	return &LeaseGrant{Kind: h.kind, Key: h.key, RequestID: h.requestID,
		Status: LeaseStatusHeld, HeldSince: stamp(h.acquiredAtNS), ExpiresAt: stamp(h.expiresAtNS)}
}

// stamp formats one server-clock nanosecond stamp.
func stamp(ns int64) string {
	return time.Unix(0, ns).UTC().Format(time.RFC3339Nano)
}

// leaseStmt is a small alias so the transaction helpers below read the
// same whether they run on the database or a transaction.
type leaseStmt interface {
	Exec(query string, args ...any) (sql.Result, error)
	Query(query string, args ...any) (*sql.Rows, error)
	QueryRow(query string, args ...any) *sql.Row
}

// LandingSnapshot answers one ticket's read-only landing-lock projection
// (polyforge#245 epic 3/3, Q11). See LandingSnapshots for the batch read.
func (m *LeaseManager) LandingSnapshot(workItemID string) (*api.LeaseProjection, error) {
	out, err := m.LandingSnapshots([]string{workItemID})
	if err != nil {
		return nil, err
	}
	if p := out[workItemID]; p != nil {
		return p, nil
	}
	return &api.LeaseProjection{State: api.LeaseNone}, nil
}

// LandingSnapshots answers many tickets' read-only projections in one
// query (a list page never costs one query per row, polyforge#249): each
// ticket's live queue entries, each with its 1-based position among the
// live waiters of that key. The holder is not a position and other tickets
// never appear. The read only SELECTs: GET never cleans an expired waiter,
// grants a lease or changes the queue. A ticket with no live entry answers
// State none.
func (m *LeaseManager) LandingSnapshots(workItemIDs []string) (map[string]*api.LeaseProjection, error) {
	out := map[string]*api.LeaseProjection{}
	if len(workItemIDs) == 0 {
		return out, nil
	}
	cfg, err := m.config("landing")
	if err != nil {
		return nil, err
	}
	now := m.now().UnixNano()
	cutoff := now - int64(cfg.WaiterTTL)
	placeholders := make([]string, 0, len(workItemIDs))
	args := make([]any, 0, len(workItemIDs)+1)
	args = append(args, cutoff)
	for i, id := range workItemIDs {
		placeholders = append(placeholders, "?"+strconv.Itoa(i+2))
		args = append(args, id)
		out[id] = &api.LeaseProjection{State: api.LeaseNone, ObservedAt: stamp(now), AsOf: stamp(now)}
	}
	rows, err := m.db.Query(`SELECT w.work_item, w.key, w.requested_at_ns,
		(SELECT COUNT(*) FROM lease_waiters p
		 WHERE p.kind='landing' AND p.key=w.key AND p.seq<=w.seq AND p.last_poll_at_ns>?1)
		FROM lease_waiters w
		WHERE w.kind='landing' AND w.work_item IN (`+strings.Join(placeholders, ",")+`) AND w.last_poll_at_ns>?1
		ORDER BY w.work_item, w.key, w.seq`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var wi, key string
		var requested, position int64
		if err := rows.Scan(&wi, &key, &requested, &position); err != nil {
			return nil, err
		}
		repo, branch, _ := strings.Cut(key, "\n")
		p := out[wi]
		if p == nil {
			p = &api.LeaseProjection{State: api.LeaseNone, ObservedAt: stamp(now), AsOf: stamp(now)}
			out[wi] = p
		}
		p.State = api.LeaseWaiting
		p.Keys = append(p.Keys, api.LeaseProjectionKey{Repo: repo, Branch: branch, Position: int(position), Since: stamp(requested)})
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}
