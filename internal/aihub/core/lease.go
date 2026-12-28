package core

// The generic lease base: one holder per (kind, key) and a FIFO queue of
// waiters. Every expiry and liveness decision is the server's clock; request
// bodies carry no client time. A lease expires, and a waiter is evicted, when
// its TTL has passed (>=): the two boundaries agree.
//
// The signed machine routes are the only network callers of the lease
// operations; a step or task agent reaches them only through the daemon.

import (
	"database/sql"
	"errors"
	"strconv"
	"strings"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
)

type LeaseConfig struct {
	TTL time.Duration
	// WaiterTTL is how long a queued request may go unpolled before it leaves
	// the queue (unused by an Exclusive kind, which never queues).
	WaiterTTL time.Duration
	// Exclusive refuses every other request while a live holder exists,
	// naming the holder, instead of queueing it.
	Exclusive bool
	// WorkItemKey makes the server key the lease by the ticket's id, so a
	// caller can neither pick another ticket's key nor spell one ticket two
	// ways.
	WorkItemKey bool
	// RequireSession limits the kind to the machine holding the ticket's
	// current session; a kind without it serves an unclaimed ticket too.
	RequireSession bool
	// ProjectKey makes the lease a project's: the server keys it by the id of
	// a project the machine's operator writes and the caller's name, and the
	// holder records the project in place of a ticket.
	ProjectKey bool
}

// LeaseKindAnalysis is a ticket's analysis round: one per ticket across every
// machine sharing this AIHub, whatever the ticket's status.
const LeaseKindAnalysis = "analysis"

// LeaseKindEnv is a shared environment's lease: one batch at a time deploys to
// and tests against it, across every machine.
const LeaseKindEnv = "env"

// DefaultLeaseKinds: with a 300 s lease a machine that dies holding one blocks
// the others for at most five minutes.
func DefaultLeaseKinds() map[string]LeaseConfig {
	return map[string]LeaseConfig{
		"landing":         {TTL: 300 * time.Second, WaiterTTL: 60 * time.Second, RequireSession: true},
		LeaseKindAnalysis: {TTL: 300 * time.Second, Exclusive: true, WorkItemKey: true},
		LeaseKindEnv:      {TTL: 300 * time.Second, Exclusive: true, ProjectKey: true},
	}
}

const (
	LeaseStatusGranted  = "granted"
	LeaseStatusHeld     = "held"   // you already hold it; no token again
	LeaseStatusQueued   = "queued" // waiters ahead of you (position >= 1)
	LeaseStatusReleased = "released"
)

// LeaseRequest: Kind and Key name the lease, RequestID is the caller's
// idempotency key for one acquisition cycle, and the rest is the holder the
// server authorizes and records.
type LeaseRequest struct {
	Kind       string
	Key        string
	RequestID  string
	MachineID  string
	WorkItemID string
	OperatorID string
}

type LeaseGrant struct {
	Kind      string `json:"kind"`
	Key       string `json:"key"`
	RequestID string `json:"request_id"`
	Status    string `json:"status"`
	// Token is answered exactly once, on the poll that granted the lease.
	Token string `json:"token,omitempty"`
	// Position is the 1-based rank among the waiters when queued.
	Position  int    `json:"position,omitempty"`
	HeldSince string `json:"held_since,omitempty"`
	ExpiresAt string `json:"expires_at,omitempty"`
	QueuedMS  int64  `json:"queued_ms,omitempty"`
}

type LeaseManager struct {
	db    *DB
	now   func() time.Time
	kinds map[string]LeaseConfig
}

func NewLeaseManager(db *DB) *LeaseManager {
	return &LeaseManager{db: db, now: time.Now, kinds: DefaultLeaseKinds()}
}

func (m *LeaseManager) SetClock(now func() time.Time) {
	if now != nil {
		m.now = now
	}
}

// ConfigureKind is setup-time only, before the manager serves requests.
func (m *LeaseManager) ConfigureKind(kind string, cfg LeaseConfig) {
	m.kinds[kind] = cfg
}

func (m *LeaseManager) config(kind string) (LeaseConfig, error) {
	cfg, ok := m.kinds[kind]
	if !ok || cfg.TTL <= 0 || (!cfg.Exclusive && cfg.WaiterTTL <= 0) {
		return LeaseConfig{}, Fail(api.ErrCoreBadInput, "LEASE_UNKNOWN_KIND", "lease kind %q is not configured", kind)
	}
	return cfg, nil
}

func (m *LeaseManager) KindConfig(kind string) (LeaseConfig, error) {
	return m.config(kind)
}

// Acquire answers granted (with the one-time token), held (the retry of a
// grant) or queued. The grant is made inside this request's own transaction,
// so a release never pushes a grant to another caller.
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

	// Evict the waiters that stopped polling.
	if _, err := tx.Exec(`DELETE FROM lease_waiters
		WHERE kind=?1 AND key=?2 AND last_poll_at_ns<=?3`, req.Kind, req.Key, cutoff); err != nil {
		return nil, err
	}

	holder, err := loadLeaseHolder(tx, req.Kind, req.Key)
	if err != nil {
		return nil, err
	}
	if holder != nil && holder.expiresAtNS <= now {
		// Expired: the superseded holder's renew and release answer lost from
		// here on.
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

	// The key is free. A request id that already holds a lease (an expiry
	// race) is answered instead of being queued a second time.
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

// leaseHeldError tells the caller who holds the key and until when.
func leaseHeldError(h *leaseHolder) error {
	return FailExtra(api.ErrCoreConflict, "LEASE_HELD", map[string]string{
		"machine_id": h.machineID,
		"request_id": h.requestID,
		"expires_at": stamp(h.expiresAtNS),
	}, "lease %s of %s is held by machine %s (request %s) until %s",
		h.kind, h.workItem, h.machineID, h.requestID, stamp(h.expiresAtNS))
}

// LeaseFence: a work item write lands only while the named request still holds
// its lease on that very work item.
type LeaseFence struct {
	Kind      string `json:"kind"`
	RequestID string `json:"request_id"`
	Token     string `json:"token"`
}

// CheckFence judges f inside the caller's write transaction, so a lease that
// expires or is taken over before the write commits refuses the write.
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

// Renew extends the lease by the kind's TTL; an expired one is lost and frees
// the key.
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

// Release takes the grant's token, or an empty one after a restart lost it:
// that releases by request id, machine and work item, and can never free
// another holder's lease.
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

	// A queued request has no token: the request id, the machine and the
	// ticket together are the caller's proof.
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

// Lookup never returns the plaintext token: a recovered daemon releases by
// request id.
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

// ensureWaiter inserts the request's queue row or refreshes its poll stamp.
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

func queueHead(q leaseStmt, kind, key string) (string, error) {
	var id string
	err := q.QueryRow(`SELECT request_id FROM lease_waiters WHERE kind=?1 AND key=?2
		ORDER BY seq LIMIT 1`, kind, key).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return id, err
}

func waiterPosition(q leaseStmt, kind, key string, seq int64) (int, error) {
	var n int
	err := q.QueryRow(`SELECT COUNT(*) FROM lease_waiters
		WHERE kind=?1 AND key=?2 AND seq<=?3`, kind, key, seq).Scan(&n)
	return n, err
}

// heldGrant never carries the plaintext token.
func heldGrant(h *leaseHolder) *LeaseGrant {
	return &LeaseGrant{Kind: h.kind, Key: h.key, RequestID: h.requestID,
		Status: LeaseStatusHeld, HeldSince: stamp(h.acquiredAtNS), ExpiresAt: stamp(h.expiresAtNS)}
}

func stamp(ns int64) string {
	return time.Unix(0, ns).UTC().Format(time.RFC3339Nano)
}

// leaseStmt is *DB or *sql.Tx.
type leaseStmt interface {
	Exec(query string, args ...any) (sql.Result, error)
	Query(query string, args ...any) (*sql.Rows, error)
	QueryRow(query string, args ...any) *sql.Row
}

// LandingSnapshots answers each ticket's live queue entries, for a whole list
// page in one query. It only SELECTs: a GET never cleans an expired waiter,
// grants a lease or changes the queue.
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
