package core

// Ready queue: the executable segment (items) the daemon's auto-pull
// consumes, plus running / paused visibility segments. The executable
// segment's order is the shared ready order
// (conformance/tables/ready-order.json): the most waited-on first (the
// unfinished work items that wait on it through blocks edges, directly or
// not), then priority, then age; the other segments: priority → age.

import (
	"database/sql"
	"errors"
	"sort"

	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/workflow"
)

// ReadyQueue is the response shape of GET /api/v1/projects/{p}/ready-queue.
type ReadyQueue struct {
	Project string   `json:"project"`
	Items   []WIView `json:"items"` // executable: queued, unblocked, not a registration ticket
	Running []WIView `json:"running"`
	Paused  []WIView `json:"paused"`
	// waited counts, per executable work item, the unfinished work items
	// that wait on it (the items view's waited_by).
	waited map[string]int
	// held is the items view's held_by, per executable work item.
	held map[string]string
}

// ReadyQueueViewItems is the ?view= value of the ready queue's items-only
// answer (polyforge#295): the one a host's auto-pull asks for every few
// seconds, which reads nothing but the executable segment.
const ReadyQueueViewItems = "items"

// ReadyItems is the response shape of GET /api/v1/projects/{p}/ready-queue?view=items:
// the executable segment alone, each row a ReadyRow, the view echoed (an
// AIHub that does not know the parameter answers the three-segment
// ReadyQueue with no echo, and the client reads its full rows instead).
type ReadyItems struct {
	Project string     `json:"project"`
	View    string     `json:"view"`
	Items   []ReadyRow `json:"items"`
}

// ReadyRow is an executable segment row of the items view: the WIView
// with its content and attrs dropped (null on the wire; the ticket body
// was nearly all of the answer's bytes) and content_facts — the same
// facts a summary row carries (workflow.ContentFactsOf), which is all the
// auto-pull's acceptance and analysis checks read from the content.
type ReadyRow struct {
	WIView
	ContentFacts api.ContentFacts `json:"content_facts"`
	// WaitedBy is how many unfinished work items wait on this one through
	// blocks edges, directly or through others: the ready order's first key.
	WaitedBy int `json:"waited_by"`
	// RequiredCapabilities and ClaimFor carry the two attrs the claiming
	// hosts judge (attrs are dropped from the row): the capabilities a host
	// must declare to claim it, and the user whose host claims it first.
	RequiredCapabilities []string `json:"required_capabilities"`
	ClaimFor             string   `json:"claim_for,omitempty"`
	// Components and Foundational carry the analysis facts
	// (analysisfacts.go): components null when never written.
	Components   []string `json:"components"`
	Foundational bool     `json:"foundational"`
	// HeldBy says why a claim of it would be refused CLAIM_HELD now
	// (claimhold.go); empty when nothing holds it.
	HeldBy string `json:"held_by,omitempty"`
}

// RequiredCapabilitiesKey is the attrs key listing the capabilities a
// claiming host must declare (ids of the project's capability
// declaration). A value that is not a list of strings answers
// MalformedCapability, which no host declares.
const RequiredCapabilitiesKey = "required_capabilities"

// MalformedCapability stands for a required_capabilities value that is
// not a list of strings: nothing claims the work item until it is fixed.
const MalformedCapability = "(malformed)"

func capabilitiesOf(attrs map[string]any) []string {
	raw, ok := attrs[RequiredCapabilitiesKey]
	if !ok || raw == nil {
		return []string{}
	}
	list, ok := raw.([]any)
	if !ok {
		return []string{MalformedCapability}
	}
	out := make([]string, 0, len(list))
	for _, v := range list {
		s, ok := v.(string)
		if !ok {
			return []string{MalformedCapability}
		}
		out = append(out, s)
	}
	return out
}

func claimForOf(attrs map[string]any) string {
	obj, _ := attrs[api.ClaimForKey].(map[string]any)
	user, _ := obj["user"].(string)
	return user
}

// SlimReadyItems cuts q's executable segment to the items view's rows.
func SlimReadyItems(q *ReadyQueue) *ReadyItems {
	out := &ReadyItems{Project: q.Project, View: ReadyQueueViewItems, Items: make([]ReadyRow, 0, len(q.Items))}
	for _, v := range q.Items {
		content := ""
		if v.Content != nil {
			content = *v.Content
		}
		row := ReadyRow{WIView: v, ContentFacts: workflow.ContentFactsOf(content), WaitedBy: q.waited[v.ID],
			RequiredCapabilities: capabilitiesOf(v.Attrs), ClaimFor: claimForOf(v.Attrs)}
		row.Components, row.Foundational = analysisFactsOf(v.Attrs)
		row.HeldBy = q.held[v.ID]
		row.Content = nil
		row.Attrs = nil
		out.Items = append(out.Items, row)
	}
	return out
}

var priorityRank = map[string]int{
	api.PriorityUrgent: 0, api.PriorityHigh: 1, api.PriorityNormal: 2, api.PriorityLow: 3,
}

// readyLess is the ready order: waited-on count (more first), then
// queueLess.
func readyLess(a, b *WIView, waited map[string]int) bool {
	if wa, wb := waited[a.ID], waited[b.ID]; wa != wb {
		return wa > wb
	}
	return queueLess(a, b)
}

func queueLess(a, b *WIView) bool {
	ra, rb := priorityRank[a.Priority], priorityRank[b.Priority]
	if ra != rb {
		return ra < rb
	}
	return a.CreatedAt < b.CreatedAt
}

// ReadyQueue builds the queue for a project (name or id). A WI is
// executable when: status queued, waiting_on empty, no unfinished
// blocker in waitEdgesSQL — a `blocks` dependency edge, or a child of a
// bundle-bound parent (polyforge#77); only a wrapped blocker releases,
// #161 — and every repo its inventory names is still
// one of the project's repos (reference.md §2.1; else its claim would be refused
// INVENTORY_REPO_GONE on every drain wave).
func (m *WIManager) ReadyQueue(project string) (*ReadyQueue, error) {
	return m.readyQueue(project, false, nil)
}

// ReadyQueueItems is ReadyQueue with only its executable segment filled:
// the running and paused rows (and their ticket bodies) are never read
// (the items view, polyforge#295).
func (m *WIManager) ReadyQueueItems(project string) (*ReadyQueue, error) {
	return m.readyQueue(project, true, nil)
}

// ReadyQueueItemsFor is ReadyQueueItems as machine would claim: held_by
// also says when the row waits for its executor's primary machine.
func (m *WIManager) ReadyQueueItemsFor(project, machine string) (*ReadyQueue, error) {
	return m.readyQueue(project, true, &machine)
}

func (m *WIManager) readyQueue(project string, itemsOnly bool, forMachine *string) (*ReadyQueue, error) {
	var projectID, projectName, status string
	err := m.db.QueryRow(`SELECT id, name, status FROM projects WHERE name=?1 OR id=?1`, project).
		Scan(&projectID, &projectName, &status)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, Fail(api.ErrCoreNotFound, "", "project %q", project)
		}
		return nil, err
	}
	q := &ReadyQueue{
		Project: projectName,
		Items:   []WIView{},
		Running: []WIView{},
		Paused:  []WIView{},
	}
	// polyforge#30 (AC8): a deactivated project contributes NOTHING to
	// the auto-claim's source — the executable segment never proposes its
	// work items, so the daemon's drain wave cannot pull one (the claim
	// door answers the typed PROJECT_DEACTIVATED refusal in any case;
	// this early read keeps the wave from re-meeting it every round).
	// The rule that a deactivated project holds no queued, running,
	// paused or blocked work item (the deactivation 409) leaves the
	// visibility segments empty here by construction; the reads the
	// console and the CLI use (the list and detail doors) are untouched.
	if status == api.ProjectStatusDeactivated {
		return q, nil
	}
	projectRepos, err := projectReposTx(m.db, projectID)
	if err != nil {
		return nil, err
	}
	inProject := map[string]bool{}
	for _, pr := range projectRepos {
		inProject[pr.Name] = true
	}
	// One read of every candidate: the WorkItem, its public session block
	// (m4), the unfinished blockers flag (#161, #77: unfinishedBlockers'
	// relation and predicate) and the frozen inventory (reference.md §2.1).
	statuses := `('ready','running','paused','wrapping')`
	if itemsOnly {
		statuses = `('ready')`
	}
	rows, err := m.db.Query(m.db.wiSelect()+`, EXISTS(SELECT 1 FROM (`+waitEdgesSQL+`) e
		JOIN work_items b ON b.id=e.blocker_id
		WHERE e.blocked_id=w.id AND b.status <> 'done')`+wiFrom+`
		WHERE w.project_id=? AND w.status IN `+statuses+` ORDER BY w.rowid`, projectID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	type cand struct {
		view    WIView
		blocked bool
	}
	var cands []cand
	for rows.Next() {
		var c cand
		v, err := scanWorkItem(rows.Scan, &c.blocked)
		if err != nil {
			return nil, err
		}
		c.view = *v
		cands = append(cands, c)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	rows.Close()
	for _, c := range cands {
		waiting := c.view.WaitingOn != nil && *c.view.WaitingOn != ""
		switch c.view.Status {
		case api.StatusRunning, api.StatusWrapping:
			q.Running = append(q.Running, c.view)
		case api.StatusPaused:
			q.Paused = append(q.Paused, c.view)
		case api.StatusReady:
			if c.view.BundleName == nil || *c.view.BundleName == "" {
				continue // registration tickets never execute (#17)
			}
			if waiting || c.blocked {
				continue // blocked-visible: not executable
			}
			gone, err := inventoryRepoGone(c.view.inv, inProject)
			if err != nil {
				return nil, err
			}
			if !gone { // reference.md §2.1: a declared repo left the project
				q.Items = append(q.Items, c.view)
			}
		}
	}
	if q.waited, err = waitedBy(m.db, projectID); err != nil {
		return nil, err
	}
	if len(q.Items) > 0 {
		hv, err := loadHoldView(m.db, projectID)
		if err != nil {
			return nil, err
		}
		q.held = make(map[string]string, len(q.Items))
		for _, v := range q.Items {
			if forMachine != nil {
				if q.held[v.ID], err = executorHold(m.db, executorOf(v.Reporter, v.Assignee, v.Attrs), *forMachine); err != nil {
					return nil, err
				}
				if q.held[v.ID] != "" {
					continue
				}
			}
			if q.held[v.ID], err = hv.heldBy(m.db, v.ID); err != nil {
				return nil, err
			}
		}
	}
	sort.SliceStable(q.Items, func(i, j int) bool { return readyLess(&q.Items[i], &q.Items[j], q.waited) })
	for _, list := range [][]WIView{q.Running, q.Paused} {
		sort.SliceStable(list, func(i, j int) bool { return queueLess(&list[i], &list[j]) })
	}
	return q, nil
}

// waitedBy counts, for every work item of the project some unfinished
// work item waits on through blocks edges, how many unfinished work items
// wait on it, directly or through others (each counted once).
func waitedBy(db *DB, projectID string) (map[string]int, error) {
	rows, err := db.Query(`SELECT d.blocking_wi_id, d.blocked_wi_id FROM wi_dependencies d
		JOIN work_items b ON b.id = d.blocked_wi_id
		WHERE d.kind = 'blocks' AND b.project_id = ?1 AND b.status NOT IN (?2, ?3, ?4)`,
		projectID, api.StatusDone, api.StatusCanceled, api.StatusFailed)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	waiters := map[string][]string{}
	for rows.Next() {
		var blocker, blocked string
		if err := rows.Scan(&blocker, &blocked); err != nil {
			return nil, err
		}
		waiters[blocker] = append(waiters[blocker], blocked)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := make(map[string]int, len(waiters))
	for root := range waiters {
		seen := map[string]bool{root: true}
		stack := append([]string(nil), waiters[root]...)
		n := 0
		for len(stack) > 0 {
			x := stack[len(stack)-1]
			stack = stack[:len(stack)-1]
			if seen[x] {
				continue
			}
			seen[x] = true
			n++
			stack = append(stack, waiters[x]...)
		}
		out[root] = n
	}
	return out, nil
}
