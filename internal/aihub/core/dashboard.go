package core

import (
	"cmp"
	"encoding/json"
	"maps"
	"slices"
	"strings"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
)

type DashboardWorkItemsFilter struct {
	From             time.Time
	To               time.Time
	Before           *time.Time
	Project          string
	Mine             string
	Me               string
	ReadableProjects []string
}

type DashboardLinksFilter struct {
	CallerID string
	Scope    string
	From     time.Time
	To       time.Time
}

type sqlClause struct {
	where string
	args  []any
}

func (c sqlClause) and(other sqlClause) sqlClause {
	return sqlClause{
		where: c.where + other.where,
		args:  append(append([]any{}, c.args...), other.args...),
	}
}

func (m *WIManager) DashboardWorkItems(f DashboardWorkItemsFilter) (*api.DashboardWorkItems, error) {
	if err := CheckMine(f.Mine); err != nil {
		return nil, err
	}
	out := &api.DashboardWorkItems{
		Me:       f.Me,
		People:   map[string]string{},
		Projects: []string{},
		Items:    []api.DashboardWorkItem{},
		Before:   map[string]int{},
	}
	if f.ReadableProjects != nil && len(f.ReadableProjects) == 0 {
		return out, nil
	}

	projClause := dashboardProjectClause(f.Project, f.ReadableProjects)
	itemClause := projClause.and(dashboardMineClause(f.Mine, f.Me))

	projSet, err := loadActiveProjects(m.db, projClause)
	if err != nil {
		return nil, err
	}
	fromAt := f.From.UTC().Format(time.RFC3339Nano)
	toAt := f.To.UTC().Format(time.RFC3339Nano)
	items, people, err := loadDashboardItems(m.db, fromAt, toAt, itemClause)
	if err != nil {
		return nil, err
	}
	for _, it := range items {
		projSet[it.Project] = true
	}
	out.Items = items
	out.People = people

	if f.Before != nil {
		beforeFrom := f.Before.UTC().Format(time.RFC3339Nano)
		beforeTo := f.Before.Add(f.To.Sub(f.From)).UTC().Format(time.RFC3339Nano)
		before, err := loadBeforeDone(m.db, beforeFrom, beforeTo, itemClause)
		if err != nil {
			return nil, err
		}
		out.Before = before
		for name := range before {
			projSet[name] = true
		}
	}

	out.Projects = slices.Sorted(maps.Keys(projSet))
	return out, nil
}

func dashboardProjectClause(project string, readable []string) sqlClause {
	var q strings.Builder
	var args []any
	if project != "" {
		q.WriteString(` AND (p.name=? OR p.id=?)`)
		args = append(args, project, project)
	}
	if readable != nil {
		q.WriteString(` AND p.id IN (` + placeholders(len(readable)) + `)`)
		for _, id := range readable {
			args = append(args, id)
		}
	}
	return sqlClause{where: q.String(), args: args}
}

func dashboardMineClause(mine, me string) sqlClause {
	switch mine {
	case api.MineReported:
		return sqlClause{where: ` AND w.reporter=?`, args: []any{me}}
	case api.MineAssigned:
		return sqlClause{where: ` AND w.assignee=?`, args: []any{me}}
	case api.MineRan:
		return sqlClause{where: ` AND ` + mineRanSQL, args: []any{me}}
	case api.MineAny:
		return sqlClause{where: ` AND (w.reporter=? OR w.assignee=? OR ` + mineRanSQL + `)`, args: []any{me, me, me}}
	default:
		return sqlClause{}
	}
}

func loadActiveProjects(db *DB, clause sqlClause) (map[string]bool, error) {
	rows, err := db.Query(`SELECT p.name FROM projects p WHERE p.status='active' AND p.deleted_at IS NULL`+clause.where, clause.args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]bool{}
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			return nil, err
		}
		out[name] = true
	}
	return out, rows.Err()
}

func loadDashboardItems(db *DB, fromAt, toAt string, clause sqlClause) ([]api.DashboardWorkItem, map[string]string, error) {
	q := `SELECT w.id, p.name || '#' || w.seq, w.goal, p.name, w.status,
		w.created_at, w.updated_at,
		COALESCE(
			(SELECT MIN(e.created_at) FROM wi_events e
				WHERE e.work_item_id=w.id AND e.event_type='session_claimed'),
			COALESCE(w.session_started_at, '')
		),
		COALESCE(w.closed_at, ''),
		COALESCE((SELECT MAX(e.created_at) FROM wi_events e WHERE e.work_item_id=w.id), ''),
		w.reporter, COALESCE(ru.display_name, ''),
		COALESCE(w.assignee, ''), COALESCE(au.display_name, ''),
		COALESCE(w.bundle_name, ''),
		COALESCE(json_extract(w.attrs, '$.current_step.step'), '')
		FROM work_items w
		JOIN projects p ON p.id=w.project_id
		LEFT JOIN users ru ON ru.id=w.reporter
		LEFT JOIN users au ON au.id=w.assignee
		WHERE p.deleted_at IS NULL AND (w.status NOT IN ` + terminalSQL + `
			OR (w.created_at>=? AND w.created_at<=?)
			OR (w.closed_at>=? AND w.closed_at<=?))` + clause.where + `
		ORDER BY w.created_at DESC, w.id DESC`
	args := append([]any{fromAt, toAt, fromAt, toAt}, clause.args...)

	rows, err := db.Query(q, args...)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()

	items := []api.DashboardWorkItem{}
	people := map[string]string{}
	for rows.Next() {
		var it api.DashboardWorkItem
		var repName, asgName string
		if err := rows.Scan(&it.ID, &it.Slug, &it.Goal, &it.Project, &it.Status,
			&it.CreatedAt, &it.UpdatedAt, &it.StartedAt, &it.ClosedAt, &it.LastEventAt,
			&it.Reporter, &repName, &it.Assignee, &asgName, &it.BundleName, &it.Step); err != nil {
			return nil, nil, err
		}
		if isTerminal(it.Status) {
			it.Step = ""
		}
		if it.Reporter != "" {
			people[it.Reporter] = repName
		}
		if it.Assignee != "" {
			people[it.Assignee] = asgName
		}
		items = append(items, it)
	}
	return items, people, rows.Err()
}

func loadBeforeDone(db *DB, fromAt, toAt string, clause sqlClause) (map[string]int, error) {
	q := `SELECT p.name, COUNT(*)
		FROM work_items w JOIN projects p ON p.id=w.project_id
		WHERE p.deleted_at IS NULL AND w.status='done' AND w.closed_at>=? AND w.closed_at<?` + clause.where + `
		GROUP BY p.name`
	rows, err := db.Query(q, append([]any{fromAt, toAt}, clause.args...)...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]int{}
	for rows.Next() {
		var project string
		var n int
		if err := rows.Scan(&project, &n); err != nil {
			return nil, err
		}
		out[project] = n
	}
	return out, rows.Err()
}

func bucket15m(at time.Time) string {
	return at.UTC().Truncate(15 * time.Minute).Format(time.RFC3339)
}

type linksScope struct {
	people     []api.DashboardPerson
	names      map[string]string
	since      map[string]time.Time
	myProjects map[string]bool
	shared     map[string]map[string]bool
}

func (m *MessageManager) DashboardLinks(f DashboardLinksFilter) (*api.DashboardLinks, error) {
	sc, err := loadLinksScope(m.db, f.CallerID, f.Scope)
	if err != nil {
		return nil, err
	}
	nodes := map[string]api.DashboardNode{}
	starts, err := loadDashboardStarts(m.db, f, sc, nodes)
	if err != nil {
		return nil, err
	}
	letters, err := loadDashboardLetters(m.db, f, sc, nodes)
	if err != nil {
		return nil, err
	}
	nodeList := make([]api.DashboardNode, 0, len(nodes))
	for _, id := range slices.Sorted(maps.Keys(nodes)) {
		nodeList = append(nodeList, nodes[id])
	}
	return &api.DashboardLinks{People: sc.people, Nodes: nodeList, Starts: starts, Letters: letters}, nil
}

func loadLinksScope(db *DB, callerID, scope string) (*linksScope, error) {
	sc := &linksScope{
		people:     []api.DashboardPerson{},
		names:      map[string]string{},
		since:      map[string]time.Time{},
		myProjects: map[string]bool{},
		shared:     map[string]map[string]bool{},
	}
	if err := loadSharedMemberships(db, callerID, scope, sc); err != nil {
		return nil, err
	}
	ids := map[string]bool{callerID: true}
	for uid := range sc.shared {
		ids[uid] = true
	}
	list := slices.Sorted(maps.Keys(ids))
	args := make([]any, len(list))
	for i, id := range list {
		args[i] = id
	}
	rows, err := db.Query(`SELECT u.id, u.display_name,
		COALESCE((SELECT MIN(s.recorded_at)
			FROM agent_starts s
			JOIN agents a ON a.id=s.agent_id
			JOIN machines m ON m.id=a.machine_id
			WHERE m.operator_id=u.id), '')
		FROM users u
		WHERE u.kind='human' AND u.id IN (`+placeholders(len(list))+`)
		ORDER BY u.display_name, u.id`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id, name, rec string
		if err := rows.Scan(&id, &name, &rec); err != nil {
			return nil, err
		}
		sc.names[id] = name
		sc.people = append(sc.people, api.DashboardPerson{ID: id, Name: name, Since: rec})
		if rec != "" {
			at, err := time.Parse(time.RFC3339Nano, rec)
			if err != nil {
				return nil, err
			}
			sc.since[id] = at
		}
	}
	return sc, rows.Err()
}

func loadSharedMemberships(db *DB, callerID, scope string, sc *linksScope) error {
	rows, err := db.Query(`SELECT y.user_id, x.project_id, p.status='active'
		FROM project_members x
		JOIN project_members y ON y.project_id=x.project_id
		JOIN projects p ON p.id=x.project_id
		WHERE p.deleted_at IS NULL AND x.user_id=?1 AND (?2='' OR x.project_id=?2)`, callerID, scope)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var uid, pid string
		var active bool
		if err := rows.Scan(&uid, &pid, &active); err != nil {
			return err
		}
		if uid == callerID {
			sc.myProjects[pid] = true
		}
		if active {
			if sc.shared[uid] == nil {
				sc.shared[uid] = map[string]bool{}
			}
			sc.shared[uid][pid] = true
		}
	}
	return rows.Err()
}

type starterInfo struct {
	ref, name, harness, projects string
	exists, public               bool
}

type startRow struct {
	startedAt, agent, projectName, projectID, harness, projects, owner string
	public                                                             bool
	starter                                                            starterInfo
}

type startKey struct{ at, person, from, to, project string }

func projectsVisible(f DashboardLinksFilter, sc *linksScope, owner, projectsJSON string) (bool, error) {
	var pids []string
	if err := json.Unmarshal([]byte(projectsJSON), &pids); err != nil {
		return false, err
	}
	if owner == f.CallerID {
		return f.Scope == "" || slices.Contains(pids, f.Scope), nil
	}
	shared := sc.shared[owner]
	for _, pid := range pids {
		if shared[pid] {
			return true, nil
		}
	}
	return false, nil
}

func startVisible(f DashboardLinksFilter, sc *linksScope, r startRow) (bool, error) {
	if r.projectID != "" {
		if r.owner == f.CallerID {
			return sc.myProjects[r.projectID], nil
		}
		return sc.shared[r.owner][r.projectID], nil
	}
	return projectsVisible(f, sc, r.owner, r.projects)
}

func loadDashboardStarts(db *DB, f DashboardLinksFilter, sc *linksScope, nodes map[string]api.DashboardNode) ([]api.DashboardStart, error) {
	fromAt := f.From.UTC().Format(time.RFC3339Nano)
	toAt := f.To.UTC().Format(time.RFC3339Nano)
	rows, err := db.Query(`SELECT s.started_at, s.starter, s.agent,
		COALESCE(p.name, ''), COALESCE(s.project_id, ''),
		a.public, a.harness, a.project_ids, m.operator_id,
		COALESCE(st.public, 0), COALESCE(st.name, ''), COALESCE(st.harness, ''),
		COALESCE(st.project_ids, '[]'), st.id IS NOT NULL
		FROM agent_starts s
		JOIN agents a ON a.id=s.agent_id
		JOIN machines m ON m.id=a.machine_id
		LEFT JOIN projects p ON p.id=s.project_id
		LEFT JOIN agents st ON s.starter LIKE 'agent:%' AND st.id=substr(s.starter, 7)
		WHERE s.started_at>=?1 AND s.started_at<=?2 AND (s.project_id IS NULL OR p.deleted_at IS NULL)`, fromAt, toAt)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	counts := map[startKey]int{}
	for rows.Next() {
		var r startRow
		if err := rows.Scan(&r.startedAt, &r.starter.ref, &r.agent, &r.projectName, &r.projectID,
			&r.public, &r.harness, &r.projects, &r.owner,
			&r.starter.public, &r.starter.name, &r.starter.harness,
			&r.starter.projects, &r.starter.exists); err != nil {
			return nil, err
		}
		if _, ok := sc.names[r.owner]; !ok {
			continue
		}
		startedAt, err := time.Parse(time.RFC3339Nano, r.startedAt)
		if err != nil {
			return nil, err
		}
		sinceAt, hasSince := sc.since[r.owner]
		if !hasSince || startedAt.Before(sinceAt) {
			continue
		}
		visible, err := startVisible(f, sc, r)
		if err != nil || !visible {
			if err != nil {
				return nil, err
			}
			continue
		}
		fromNode, ok, err := startFromNode(f, sc, r.owner, r.starter)
		if err != nil {
			return nil, err
		}
		if !ok {
			continue
		}
		toNode := startToNode(f.CallerID, r)
		nodes[fromNode.ID] = fromNode
		nodes[toNode.ID] = toNode
		counts[startKey{bucket15m(startedAt), r.owner, fromNode.ID, toNode.ID, r.projectName}]++
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := make([]api.DashboardStart, 0, len(counts))
	for k, n := range counts {
		out = append(out, api.DashboardStart{At: k.at, Person: k.person, From: k.from, To: k.to, Project: k.project, Count: n})
	}
	slices.SortFunc(out, func(a, b api.DashboardStart) int {
		return cmp.Or(strings.Compare(a.At, b.At), strings.Compare(a.Person, b.Person),
			strings.Compare(a.From, b.From), strings.Compare(a.To, b.To), strings.Compare(a.Project, b.Project))
	})
	return out, nil
}

func startFromNode(f DashboardLinksFilter, sc *linksScope, owner string, st starterInfo) (api.DashboardNode, bool, error) {
	if st.ref == "user" {
		return api.DashboardNode{ID: "p:" + owner, Kind: "person", Name: sc.names[owner]}, true, nil
	}
	if st.ref == "timer" {
		return api.DashboardNode{ID: "t:timer", Kind: "timer", Name: "定时器"}, true, nil
	}
	sid, ok := strings.CutPrefix(st.ref, api.AgentAddress)
	if !ok || sid == "" {
		return api.DashboardNode{}, false, nil
	}
	visible, err := projectsVisible(f, sc, owner, st.projects)
	if err != nil {
		return api.DashboardNode{}, false, err
	}
	hidden := (owner != f.CallerID && (!st.exists || !st.public || !visible)) ||
		(owner == f.CallerID && st.exists && !visible)
	if hidden {
		return api.DashboardNode{ID: "s:priv:" + owner, Kind: "session", Name: "没公开的会话"}, true, nil
	}
	name := st.name
	if name == "" {
		name = "会话"
	}
	return api.DashboardNode{ID: "s:" + sid, Kind: "session", Name: name, Harness: st.harness}, true, nil
}

func startToNode(caller string, r startRow) api.DashboardNode {
	if r.owner != caller && !r.public {
		return api.DashboardNode{ID: "a:priv:" + r.owner, Kind: "agent", Name: "没公开的会话"}
	}
	if r.agent != "" {
		return api.DashboardNode{ID: "a:" + r.agent, Kind: "agent", Name: r.agent, Harness: r.harness}
	}
	return api.DashboardNode{ID: "a:adhoc:" + r.harness, Kind: "agent", Name: adhocAgentName(r.harness), Harness: r.harness}
}

func adhocAgentName(harness string) string {
	if harness == "" {
		return "临时开的"
	}
	names := map[string]string{"claude": "Claude", "codex": "Codex", "pi": "Pi", "antigravity": "Antigravity"}
	if label := names[harness]; label != "" {
		return "临时开的 " + label
	}
	return "临时开的 " + harness
}

type letterKey struct{ at, a, b string }

func loadDashboardLetters(db *DB, f DashboardLinksFilter, sc *linksScope, nodes map[string]api.DashboardNode) ([]api.DashboardLetter, error) {
	fromAt := f.From.UTC().Format(time.RFC3339Nano)
	toAt := f.To.UTC().Format(time.RFC3339Nano)
	rows, err := db.Query(`SELECT msg.created_at,
		`+roundPersonSQL("c.from_agent", "c.created_by")+`,
		`+roundPersonSQL("c.to_agent", "c.to_user")+`
		FROM messages msg
		JOIN conversations c ON c.id=msg.conversation_id
		WHERE c.kind='agent' AND msg.from_agent IS NOT NULL
			AND msg.id NOT LIKE ?3 AND msg.created_at>=?1 AND msg.created_at<=?2`,
		fromAt, toAt, api.StoppedLetterPrefix+"%")
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	counts := map[letterKey]int{}
	for rows.Next() {
		var createdRaw, fromPerson, toPerson string
		if err := rows.Scan(&createdRaw, &fromPerson, &toPerson); err != nil {
			return nil, err
		}
		fromName, okFrom := sc.names[fromPerson]
		toName, okTo := sc.names[toPerson]
		if fromPerson == toPerson || !okFrom || !okTo {
			continue
		}
		createdAt, err := time.Parse(time.RFC3339Nano, createdRaw)
		if err != nil {
			return nil, err
		}
		a, b := fromPerson, toPerson
		if a > b {
			a, b = b, a
		}
		nodes["p:"+fromPerson] = api.DashboardNode{ID: "p:" + fromPerson, Kind: "person", Name: fromName}
		nodes["p:"+toPerson] = api.DashboardNode{ID: "p:" + toPerson, Kind: "person", Name: toName}
		counts[letterKey{bucket15m(createdAt), a, b}]++
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := make([]api.DashboardLetter, 0, len(counts))
	for k, n := range counts {
		out = append(out, api.DashboardLetter{At: k.at, A: k.a, B: k.b, Count: n})
	}
	slices.SortFunc(out, func(x, y api.DashboardLetter) int {
		return cmp.Or(strings.Compare(x.At, y.At), strings.Compare(x.A, y.A), strings.Compare(x.B, y.B))
	})
	return out, nil
}
