package core

// Ready queue: the executable segment (items) the daemon's auto-pull
// consumes, plus running / paused visibility segments. Ordering inside
// every segment: priority → created_at.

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
}

// SlimReadyItems cuts q's executable segment to the items view's rows.
func SlimReadyItems(q *ReadyQueue) *ReadyItems {
	out := &ReadyItems{Project: q.Project, View: ReadyQueueViewItems, Items: make([]ReadyRow, 0, len(q.Items))}
	for _, v := range q.Items {
		content := ""
		if v.Content != nil {
			content = *v.Content
		}
		row := ReadyRow{WIView: v, ContentFacts: workflow.ContentFactsOf(content)}
		row.Content = nil
		row.Attrs = nil
		out.Items = append(out.Items, row)
	}
	return out
}

var priorityRank = map[string]int{
	api.PriorityUrgent: 0, api.PriorityHigh: 1, api.PriorityNormal: 2, api.PriorityLow: 3,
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
	return m.readyQueue(project, false)
}

// ReadyQueueItems is ReadyQueue with only its executable segment filled:
// the running and paused rows (and their ticket bodies) are never read
// (the items view, polyforge#295).
func (m *WIManager) ReadyQueueItems(project string) (*ReadyQueue, error) {
	return m.readyQueue(project, true)
}

func (m *WIManager) readyQueue(project string, itemsOnly bool) (*ReadyQueue, error) {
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
	for _, list := range [][]WIView{q.Items, q.Running, q.Paused} {
		sort.SliceStable(list, func(i, j int) bool { return queueLess(&list[i], &list[j]) })
	}
	return q, nil
}
