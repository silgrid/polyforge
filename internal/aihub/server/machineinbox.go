package server

// The query relay and the machine inbox. A relayed query is never stored: it exists
// only between its enqueue and its answer or deadline.

import (
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/machinesign"
)

const (
	progressQueryDeadline = 5 * time.Second
	inboxLongPoll         = 25 * time.Second
)

// long-ok: three bounds that must add up to one quota
//
// A relayed query costs its holder one signed inbox wake and one signed answer, at
// most progressQueryDeadline after its admission, so counting admissions over
// TTL + deadline bounds both lanes' entries by relayHolderQuota. The inbox lane has
// one entry per answered poll:
//
// 416 queries (relayHolderQuota) + 25 idle polls (one per 25 s)
//   - 71 letters (inboxMailQuota) = 512 = machinesign.ReplayQuota
//
// relayMemberQuota is above the ≈303 queries one resident `pf watch` (2 s poll)
// sends per window for one remote work item, and leaves 96 for every other member.
const (
	relayHolderQuota = 416
	relayMemberQuota = 320
	relayWindow      = machinesign.ReplayTTL + progressQueryDeadline
	inboxMailQuota   = 71
)

// mailWakes counts, per machine over a sliding window, the inbox polls answered for
// letters alone.
type mailWakes struct {
	mu     sync.Mutex
	quota  int
	window time.Duration
	at     map[string][]time.Time
}

func newMailWakes(quota int, window time.Duration) *mailWakes {
	return &mailWakes{quota: quota, window: window, at: map[string][]time.Time{}}
}

// admit records one more such answer, or answers false over the quota. It also drops
// the machines whose answers all left the window.
func (b *mailWakes) admit(now time.Time, machineID string) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	for id, ts := range b.at {
		if ts = liveSince(ts, now.Add(-b.window)); len(ts) == 0 {
			delete(b.at, id)
		} else {
			b.at[id] = ts
		}
	}
	if len(b.at[machineID]) >= b.quota {
		return false
	}
	b.at[machineID] = append(b.at[machineID], now)
	return true
}

// relayBudget admits relayed queries per holder and per (member, holder) over a
// sliding window. A refused query records nothing, and every admit sweeps every key,
// so memory follows live admissions.
type relayBudget struct {
	mu          sync.Mutex
	holderQuota int
	memberQuota int
	window      time.Duration
	byHolder    map[string][]time.Time
	byMember    map[relayMember][]time.Time
}

type relayMember struct{ user, holder string }

func newRelayBudget(holderQuota, memberQuota int, window time.Duration) *relayBudget {
	return &relayBudget{holderQuota: holderQuota, memberQuota: memberQuota, window: window,
		byHolder: map[string][]time.Time{}, byMember: map[relayMember][]time.Time{}}
}

func liveSince(ts []time.Time, cutoff time.Time) []time.Time {
	kept := ts[:0]
	for _, at := range ts {
		if !at.Before(cutoff) {
			kept = append(kept, at)
		}
	}
	return kept
}

// retryWithin answers the whole seconds (at least 1) until the oldest admission in ts
// leaves the window.
func (b *relayBudget) retryWithin(now time.Time, ts []time.Time) int {
	oldest := ts[0]
	for _, at := range ts[1:] {
		if at.Before(oldest) {
			oldest = at
		}
	}
	secs := int(oldest.Add(b.window).Sub(now)/time.Second) + 1
	if secs < 1 {
		secs = 1
	}
	return secs
}

func (b *relayBudget) admit(now time.Time, userID, holder string) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	cutoff := now.Add(-b.window)
	for k, ts := range b.byHolder {
		if ts = liveSince(ts, cutoff); len(ts) == 0 {
			delete(b.byHolder, k)
		} else {
			b.byHolder[k] = ts
		}
	}
	for k, ts := range b.byMember {
		if ts = liveSince(ts, cutoff); len(ts) == 0 {
			delete(b.byMember, k)
		} else {
			b.byMember[k] = ts
		}
	}
	window := int(b.window / time.Second)
	key := relayMember{user: userID, holder: holder}
	if ts := b.byMember[key]; len(ts) >= b.memberQuota {
		return core.Fail(api.ErrCoreTooMany, "",
			"relay refused: you already sent %d relayed queries to holder machine %s in the last %d s (at most %d per member per holder); retry within %d s",
			len(ts), holder, window, b.memberQuota, b.retryWithin(now, ts))
	}
	if ts := b.byHolder[holder]; len(ts) >= b.holderQuota {
		return core.Fail(api.ErrCoreTooMany, "",
			"relay refused: holder machine %s already received %d relayed queries in the last %d s (at most %d per holder); retry within %d s",
			holder, len(ts), window, b.holderQuota, b.retryWithin(now, ts))
	}
	b.byMember[key] = append(b.byMember[key], now)
	b.byHolder[holder] = append(b.byHolder[holder], now)
	return nil
}

type pendingQuery struct {
	ID           string
	Kind         string // progress|artifact
	WorkItem     string
	ArtifactPath string
	Holder       string
	Deadline     time.Time
	Delivered    bool
	Waiter       chan *queryResult

	// resMu and resSent let only the first result reach Waiter, the expiry
	// notice or the holder's answer; the other is dropped.
	resMu   sync.Mutex
	resSent bool
}

// deliver never blocks: the gate allows one send per query, and the select's default
// arm covers a full buffer. Call it without holding the registry's lock.
func (p *pendingQuery) deliver(res *queryResult) {
	if p == nil || p.Waiter == nil {
		return
	}
	p.resMu.Lock()
	defer p.resMu.Unlock()
	if p.resSent {
		return
	}
	p.resSent = true
	select {
	case p.Waiter <- res:
	default:
	}
}

type queryResult struct {
	Body *api.QueryAnswerBody
	Err  *api.Error
}

type queryRegistry struct {
	mu    sync.Mutex
	items map[string]*pendingQuery
	wake  chan struct{}
}

func newQueryRegistry() *queryRegistry {
	return &queryRegistry{items: map[string]*pendingQuery{}, wake: make(chan struct{})}
}

// signal wakes every current long-poll waiter: a one-slot channel would hand the
// item to one arbitrary machine's poll and leave the addressed holder asleep.
func (q *queryRegistry) signal() {
	q.mu.Lock()
	ch := q.wake
	q.wake = make(chan struct{})
	q.mu.Unlock()
	close(ch)
}

// waitCh must be called before taking items: anything added after it closes this
// channel, so no wakeup is lost between the check and the wait.
func (q *queryRegistry) waitCh() <-chan struct{} {
	q.mu.Lock()
	defer q.mu.Unlock()
	return q.wake
}

func (q *queryRegistry) add(p *pendingQuery) {
	q.mu.Lock()
	q.items[p.ID] = p
	ch := q.wake
	q.wake = make(chan struct{})
	q.mu.Unlock()
	close(ch)
}

func (q *queryRegistry) take(machineID string) []api.MachineQuery {
	now := time.Now()
	var expired []*pendingQuery
	q.mu.Lock()
	out := []api.MachineQuery{}
	for id, p := range q.items {
		if now.After(p.Deadline) {
			delete(q.items, id)
			expired = append(expired, p)
			continue
		}
		if p.Holder != machineID || p.Delivered {
			continue
		}
		p.Delivered = true
		out = append(out, api.MachineQuery{ID: p.ID, Kind: p.Kind, WorkItem: p.WorkItem, ArtifactPath: p.ArtifactPath})
	}
	q.mu.Unlock()
	// Only after q.mu is released.
	for _, p := range expired {
		p.deliver(&queryResult{Err: &api.Error{Code: api.ErrCoreUpstream, Detail: "holder did not answer within the deadline"}})
	}
	return out
}

func (q *queryRegistry) get(id string) *pendingQuery {
	q.mu.Lock()
	p := q.items[id]
	if p != nil && time.Now().After(p.Deadline) {
		delete(q.items, id)
		q.mu.Unlock()
		p.deliver(&queryResult{Err: &api.Error{Code: api.ErrCoreUpstream, Detail: "holder did not answer within the deadline"}})
		return nil
	}
	q.mu.Unlock()
	return p
}

func (q *queryRegistry) remove(id string) {
	q.mu.Lock()
	delete(q.items, id)
	q.mu.Unlock()
}

// hMachineInbox returns at once on a new item and otherwise holds up to `wait` (cap
// 25 s); letters past the machine's quota ride the next answer.
func (s *Server) hMachineInbox(w http.ResponseWriter, r *http.Request, idn *identity, m machineAuth) error {
	faces := r.URL.Query().Get("faces")
	if faces == "" {
		faces = "queries"
	}
	wait := inboxLongPoll
	if raw := r.URL.Query().Get("wait"); raw != "" {
		if d, err := time.ParseDuration(raw); err == nil && d > 0 && d <= inboxLongPoll {
			wait = d
		}
	}
	wantQueries := strings.Contains(","+faces+",", ",queries,")
	wantMail := strings.Contains(","+faces+",", ",messages,")
	deadline := time.Now().Add(wait)
	for {
		wake := s.pending.waitCh()
		inbox := api.MachineInbox{Queries: []api.MachineQuery{}, Messages: []api.AgentMail{}}
		// The mail first: a query taken is handed out once, so nothing may
		// fail after it.
		if wantMail {
			var err error
			if inbox.Messages, inbox.Undelivered, err = s.Admin.MachineMail(m.MachineID, m.OperatorID); err != nil {
				return err
			}
		}
		if wantQueries {
			inbox.Queries = s.pending.take(m.MachineID)
		}
		if len(inbox.Queries) > 0 || !time.Now().Before(deadline) {
			return reply(w, http.StatusOK, inbox)
		}
		if len(inbox.Messages)+len(inbox.Undelivered) > 0 && s.mail.admit(time.Now(), m.MachineID) {
			return reply(w, http.StatusOK, inbox)
		}
		remaining := time.Until(deadline)
		if remaining <= 0 {
			return reply(w, http.StatusOK, inbox)
		}
		timer := time.NewTimer(remaining)
		select {
		case <-r.Context().Done():
			timer.Stop()
			return nil
		case <-wake:
			timer.Stop()
		case <-timer.C:
		}
	}
}

// hQueryAnswer lets only the addressed machine answer.
func (s *Server) hQueryAnswer(w http.ResponseWriter, r *http.Request, idn *identity, m machineAuth) error {
	var body api.QueryAnswerBody
	if err := decodeBody(r, &body); err != nil {
		return err
	}
	qid := r.PathValue("qid")
	p := s.pending.get(qid)
	if p == nil {
		return core.Fail(api.ErrCoreNotFound, "", "query %q is unknown or expired", qid)
	}
	if p.Holder != m.MachineID {
		return core.Fail(api.ErrAuthForbidden, "", "query %s is addressed to machine %s", qid, p.Holder)
	}
	s.pending.remove(qid)
	// If the expiry notice already reached the waiter this answer is dropped, and
	// the holder still gets its 200.
	if body.Error != nil {
		p.deliver(&queryResult{Err: body.Error})
	} else {
		p.deliver(&queryResult{Body: &body})
	}
	return reply(w, http.StatusOK, map[string]any{"ok": true})
}

func waitQueryResult(p *pendingQuery) (*api.QueryAnswerBody, error) {
	timer := time.NewTimer(progressQueryDeadline)
	defer timer.Stop()
	select {
	case res := <-p.Waiter:
		if res.Err != nil {
			return nil, res.Err
		}
		return res.Body, nil
	case <-timer.C:
		return nil, core.Fail(api.ErrCoreUpstream, "", "holder %s did not answer within %s", p.Holder, progressQueryDeadline)
	}
}

func (s *Server) enqueueQuery(holder, kind, wi, artifactPath string) (*api.QueryAnswerBody, error) {
	qid, err := core.NewID("q_")
	if err != nil {
		return nil, err
	}
	p := &pendingQuery{
		ID: qid, Kind: kind, WorkItem: wi, ArtifactPath: artifactPath, Holder: holder,
		Deadline: time.Now().Add(progressQueryDeadline),
		Waiter:   make(chan *queryResult, 1),
	}
	s.pending.add(p)
	body, err := waitQueryResult(p)
	s.pending.remove(qid)
	if err != nil {
		return nil, err
	}
	return body, nil
}
