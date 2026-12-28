package core

// Ready queue: the executable segment (items) the daemon's auto-pull consumes,
// plus running / paused visibility segments. The executable segment's order
// must be conformance/tables/ready-order.json's; the others are ordered by
// priority, then age.

import (
	"database/sql"
	"errors"
	"sort"

	"github.com/silgrid/polyforge/internal/common/api"
)

type ReadyQueue struct {
	Project string   `json:"project"`
	Items   []WIView `json:"items"`
	Running []WIView `json:"running"`
	Paused  []WIView `json:"paused"`
	// waited is the items view's waited_by per executable work item.
	waited map[string]int
	// held is the items view's held_by per executable work item.
	held map[string]string
}

// ReadyQueueViewItems is the ?view= value of the items-only answer, which a
// host's auto-pull asks for every few seconds.
const ReadyQueueViewItems = "items"

// ReadyItems echoes the view: an AIHub that does not know the parameter answers
// the three-segment ReadyQueue with no echo, and the client reads its full rows
// instead.
type ReadyItems struct {
	Project string     `json:"project"`
	View    string     `json:"view"`
	Items   []ReadyRow `json:"items"`
}

// ReadyRow is a WIView with its content and attrs dropped (null on the wire):
// the ticket bodies were nearly all of the answer's bytes. ContentFacts is all
// the auto-pull reads from the content.
type ReadyRow struct {
	WIView
	ContentFacts api.ContentFacts `json:"content_facts"`
	// WaitedBy is how many unfinished work items wait on this one through
	// blocks edges, directly or through others: the ready order's first key.
	WaitedBy int `json:"waited_by"`
	// RequiredCapabilities and ClaimFor carry the two attrs the claiming hosts
	// judge.
	RequiredCapabilities []string `json:"required_capabilities"`
	ClaimFor             string   `json:"claim_for,omitempty"`
	// Components is null when the analysis facts were never written.
	Components   []string `json:"components"`
	Foundational bool     `json:"foundational"`
	// HeldBy says why a claim of it would be refused CLAIM_HELD now; empty when
	// nothing holds it.
	HeldBy string `json:"held_by,omitempty"`
}

// RequiredCapabilitiesKey is the attrs key listing the capabilities a claiming
// host must declare.
const RequiredCapabilitiesKey = "required_capabilities"

// MalformedCapability stands for a required_capabilities value that is not a
// list of strings. No host declares it, so nothing claims the work item until
// the value is fixed.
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

func SlimReadyItems(q *ReadyQueue) *ReadyItems {
	out := &ReadyItems{Project: q.Project, View: ReadyQueueViewItems, Items: make([]ReadyRow, 0, len(q.Items))}
	for _, v := range q.Items {
		content := ""
		if v.Content != nil {
			content = *v.Content
		}
		row := ReadyRow{WIView: v, ContentFacts: api.ContentFactsOf(content), WaitedBy: q.waited[v.ID],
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

// ReadyQueue builds the queue for a project (name or id). A ready work item is
// left out while waiting_on is set, a blocker in waitEdgesSQL is not done, or a
// repo its inventory names is not the project's: its claim would only be
// refused on every drain wave.
func (m *WIManager) ReadyQueue(project string) (*ReadyQueue, error) {
	return m.readyQueue(project, false, nil)
}

// ReadyQueueItems never reads the running and paused rows and their bodies.
func (m *WIManager) ReadyQueueItems(project string) (*ReadyQueue, error) {
	return m.readyQueue(project, true, nil)
}

// ReadyQueueItemsFor is ReadyQueueItems as machine would claim: held_by also
// says when the row waits for its executor's primary machine.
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
	// The claim refuses a deactivated project's work items anyway; answering
	// none keeps the drain wave from meeting that refusal every round.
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
	// One read of every candidate; the EXISTS must be unfinishedBlockers'
	// relation and predicate.
	statuses := `('ready','running','paused','wrapping')`
	if itemsOnly {
		statuses = `('ready')`
	}
	rows, err := m.db.Query(wiSelectCols+`, EXISTS(SELECT 1 FROM (`+waitEdgesSQL+`) e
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
				continue // registration tickets never execute
			}
			if waiting || c.blocked {
				continue
			}
			gone, err := inventoryRepoGone(c.view.inv, inProject)
			if err != nil {
				return nil, err
			}
			if !gone { // a declared repo left the project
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

// waitedBy counts, per work item, the unfinished work items that wait on it
// through blocks edges, directly or through others, each once.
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
