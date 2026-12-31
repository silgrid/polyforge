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

func (m *WIManager) DashboardWorkItems(f DashboardWorkItemsFilter) (*api.DashboardWorkItems, error) {
	if err := CheckMine(f.Mine); err != nil {
		return nil, err
	}
	out := &api.DashboardWorkItems{
		People:   map[string]string{},
		Projects: []string{},
		Items:    []api.DashboardWorkItem{},
		Before:   map[string]int{},
	}
	if f.ReadableProjects != nil && len(f.ReadableProjects) == 0 {
		return out, nil
	}

	projSQL, projArgs := dashboardProjectScope(f.Project, f.ReadableProjects)
	mineSQL, mineArgs := dashboardMineScope(f.Mine, f.Me)

	projSet, err := loadActiveProjects(m.db, projSQL, projArgs)
	if err != nil {
		return nil, err
	}
	items, userIDs, err := loadDashboardItems(m.db, f, projSQL, projArgs, mineSQL, mineArgs)
	if err != nil {
		return nil, err
	}
	for _, it := range items {
		projSet[it.Project] = true
	}
	out.Items = items

	if f.Before != nil {
		before, err := loadBeforeDone(m.db, f, projSQL, projArgs, mineSQL, mineArgs)
		if err != nil {
			return nil, err
		}
		out.Before = before
		for name := range before {
			projSet[name] = true
		}
	}

	out.People, err = loadUserNames(m.db, userIDs)
	if err != nil {
		return nil, err
	}
	out.Projects = slices.Sorted(maps.Keys(projSet))
	return out, nil
}

func dashboardProjectScope(project string, readable []string) (string, []any) {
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
	return q.String(), args
}

func dashboardMineScope(mine, me string) (string, []any) {
	switch mine {
	case api.MineReported:
		return ` AND w.reporter=?`, []any{me}
	case api.MineAssigned:
		return ` AND w.assignee=?`, []any{me}
	case api.MineRan:
		return ` AND ` + mineRanSQL, []any{me}
	case api.MineAny:
		return ` AND (w.reporter=? OR w.assignee=? OR ` + mineRanSQL + `)`, []any{me, me, me}
	default:
		return "", nil
	}
}

func loadActiveProjects(db *DB, projSQL string, projArgs []any) (map[string]bool, error) {
	rows, err := db.Query(`SELECT p.name FROM projects p WHERE p.status='active'`+projSQL, projArgs...)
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

func loadDashboardItems(db *DB, f DashboardWorkItemsFilter, projSQL string, projArgs []any, mineSQL string, mineArgs []any) ([]api.DashboardWorkItem, map[string]bool, error) {
	fromFloor := f.From.Add(-time.Second).UTC().Format(time.RFC3339Nano)
	toCeil := f.To.Add(time.Second).UTC().Format(time.RFC3339Nano)
	q := `SELECT w.id, p.name || '#' || w.seq, w.goal, p.name, w.status,
		w.created_at, w.updated_at,
		COALESCE((SELECT MIN(e.created_at) FROM wi_events e WHERE e.work_item_id=w.id AND e.event_type='session_claimed'), COALESCE(w.session_started_at, '')),
		COALESCE(w.closed_at, ''),
		COALESCE((SELECT MAX(e.created_at) FROM wi_events e WHERE e.work_item_id=w.id), ''),
		w.reporter, COALESCE(w.assignee, ''), COALESCE(w.bundle_name, ''),
		COALESCE(json_extract(w.attrs, '$.current_step.step'), '')
		FROM work_items w JOIN projects p ON p.id=w.project_id
		WHERE (w.status NOT IN ` + terminalSQL + `
			OR (w.created_at>=? AND w.created_at<=?)
			OR (w.closed_at IS NOT NULL AND w.closed_at>=? AND w.closed_at<=?))` + projSQL + mineSQL + `
		ORDER BY w.created_at DESC, w.id DESC`
	args := []any{fromFloor, toCeil, fromFloor, toCeil}
	args = append(args, projArgs...)
	args = append(args, mineArgs...)

	rows, err := db.Query(q, args...)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()

	items := []api.DashboardWorkItem{}
	users := map[string]bool{}
	for rows.Next() {
		var it api.DashboardWorkItem
		if err := rows.Scan(&it.ID, &it.Slug, &it.Goal, &it.Project, &it.Status,
			&it.CreatedAt, &it.UpdatedAt, &it.StartedAt, &it.ClosedAt, &it.LastEventAt,
			&it.Reporter, &it.Assignee, &it.BundleName, &it.Step); err != nil {
			return nil, nil, err
		}
		if isTerminal(it.Status) {
			if !inTimeRange(it.CreatedAt, f.From, f.To, true) && !inTimeRange(it.ClosedAt, f.From, f.To, true) {
				continue
			}
			it.Step = ""
		}
		if it.Reporter != "" {
			users[it.Reporter] = true
		}
		if it.Assignee != "" {
			users[it.Assignee] = true
		}
		items = append(items, it)
	}
	return items, users, rows.Err()
}

func loadBeforeDone(db *DB, f DashboardWorkItemsFilter, projSQL string, projArgs []any, mineSQL string, mineArgs []any) (map[string]int, error) {
	start := *f.Before
	end := start.Add(f.To.Sub(f.From))
	floor := start.Add(-time.Second).UTC().Format(time.RFC3339Nano)
	ceil := end.Add(time.Second).UTC().Format(time.RFC3339Nano)
	q := `SELECT p.name, w.closed_at
		FROM work_items w JOIN projects p ON p.id=w.project_id
		WHERE w.status='done' AND w.closed_at IS NOT NULL
			AND w.closed_at>=? AND w.closed_at<=?` + projSQL + mineSQL
	args := []any{floor, ceil}
	args = append(args, projArgs...)
	args = append(args, mineArgs...)

	rows, err := db.Query(q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := map[string]int{}
	for rows.Next() {
		var project, closedAt string
		if err := rows.Scan(&project, &closedAt); err != nil {
			return nil, err
		}
		if inTimeRange(closedAt, start, end, false) {
			out[project]++
		}
	}
	return out, rows.Err()
}

func loadUserNames(db *DB, ids map[string]bool) (map[string]string, error) {
	out := map[string]string{}
	if len(ids) == 0 {
		return out, nil
	}
	list := slices.Sorted(maps.Keys(ids))
	args := make([]any, len(list))
	for i, id := range list {
		args[i] = id
	}
	rows, err := db.Query(`SELECT id, display_name FROM users WHERE id IN (`+placeholders(len(list))+`)`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id, name string
		if err := rows.Scan(&id, &name); err != nil {
			return nil, err
		}
		out[id] = name
	}
	return out, rows.Err()
}

func inTimeRange(raw string, from, to time.Time, includeEnd bool) bool {
	if raw == "" {
		return false
	}
	at, err := time.Parse(time.RFC3339Nano, raw)
	if err != nil || at.Before(from) {
		return false
	}
	if includeEnd {
		return !at.After(to)
	}
	return at.Before(to)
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
	return &api.DashboardLinks{
		People:  sc.people,
		Nodes:   nodeList,
		Starts:  starts,
		Letters: letters,
	}, nil
}

func loadLinksScope(db *DB, callerID, scope string) (*linksScope, error) {
	sc := &linksScope{
		people:     []api.DashboardPerson{},
		names:      map[string]string{},
		since:      map[string]time.Time{},
		myProjects: map[string]bool{},
		shared:     map[string]map[string]bool{},
	}

	shRows, err := db.Query(`SELECT y.user_id, x.project_id, p.status='active'
		FROM project_members x
		JOIN project_members y ON y.project_id=x.project_id
		JOIN projects p ON p.id=x.project_id
		WHERE x.user_id=?1 AND (?2='' OR x.project_id=?2)`, callerID, scope)
	if err != nil {
		return nil, err
	}
	for shRows.Next() {
		var uid, pid string
		var active bool
		if err := shRows.Scan(&uid, &pid, &active); err != nil {
			shRows.Close()
			return nil, err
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
	if err := shRows.Err(); err != nil {
		shRows.Close()
		return nil, err
	}
	shRows.Close()

	uRows, err := db.Query(`SELECT u.id, u.display_name,
		COALESCE((SELECT MIN(s.recorded_at)
			FROM agent_starts s
			JOIN agents a ON a.id=s.agent_id
			JOIN machines m ON m.id=a.machine_id
			WHERE m.operator_id=u.id), '')
		FROM users u
		WHERE u.kind='human' AND (u.id=?1 OR EXISTS (
			SELECT 1 FROM project_members x
			JOIN project_members y ON y.project_id=x.project_id
			JOIN projects p ON p.id=x.project_id AND p.status='active'
			WHERE x.user_id=?1 AND y.user_id=u.id AND (?2='' OR x.project_id=?2)
		))
		ORDER BY u.display_name, u.id`, callerID, scope)
	if err != nil {
		return nil, err
	}
	defer uRows.Close()
	for uRows.Next() {
		var id, name, rec string
		if err := uRows.Scan(&id, &name, &rec); err != nil {
			return nil, err
		}
		sc.names[id] = name
		sc.people = append(sc.people, api.DashboardPerson{ID: id, Name: name, Since: rec})
		if rec != "" {
			if at, perr := time.Parse(time.RFC3339Nano, rec); perr == nil {
				sc.since[id] = at
			}
		}
	}
	return sc, uRows.Err()
}

type startKey struct {
	at, person, from, to, project string
}

func startVisible(f DashboardLinksFilter, sc *linksScope, owner, projectID, agentProjectsJSON string) bool {
	if projectID != "" {
		if owner == f.CallerID {
			return sc.myProjects[projectID]
		}
		return sc.shared[owner][projectID]
	}
	var pids []string
	_ = json.Unmarshal([]byte(agentProjectsJSON), &pids)
	if owner == f.CallerID {
		return f.Scope == "" || slices.Contains(pids, f.Scope)
	}
	shared := sc.shared[owner]
	for _, pid := range pids {
		if shared[pid] {
			return true
		}
	}
	return false
}

func loadDashboardStarts(db *DB, f DashboardLinksFilter, sc *linksScope, nodes map[string]api.DashboardNode) ([]api.DashboardStart, error) {
	fromFloor := f.From.Add(-time.Second).UTC().Format(time.RFC3339Nano)
	toCeil := f.To.Add(time.Second).UTC().Format(time.RFC3339Nano)
	rows, err := db.Query(`SELECT s.started_at, s.starter, s.agent,
		COALESCE(p.name, ''), COALESCE(s.project_id, ''),
		a.public, a.harness, a.project_ids,
		m.operator_id,
		COALESCE(st.public, 0), COALESCE(st.name, ''), COALESCE(st.harness, ''),
		st.id IS NOT NULL
		FROM agent_starts s
		JOIN agents a ON a.id=s.agent_id
		JOIN machines m ON m.id=a.machine_id
		LEFT JOIN projects p ON p.id=s.project_id
		LEFT JOIN agents st ON s.starter LIKE 'agent:%' AND st.id=substr(s.starter, 7)
		WHERE s.started_at>=?1 AND s.started_at<=?2`, fromFloor, toCeil)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	counts := map[startKey]int{}
	for rows.Next() {
		var startedRaw, starter, agentName, projectName, projectID, agentHarness, agentProjects, owner, starterName, starterHarness string
		var agentPublic, starterPublic, starterExists bool
		if err := rows.Scan(&startedRaw, &starter, &agentName, &projectName, &projectID,
			&agentPublic, &agentHarness, &agentProjects, &owner,
			&starterPublic, &starterName, &starterHarness, &starterExists); err != nil {
			return nil, err
		}
		if _, ok := sc.names[owner]; !ok {
			continue
		}
		startedAt, err := time.Parse(time.RFC3339Nano, startedRaw)
		if err != nil || startedAt.Before(f.From) || startedAt.After(f.To) {
			continue
		}
		sinceAt, hasSince := sc.since[owner]
		if !hasSince || startedAt.Before(sinceAt) {
			continue
		}
		if !startVisible(f, sc, owner, projectID, agentProjects) {
			continue
		}
		fromNode, ok := startFromNode(f.CallerID, owner, sc.names[owner], starter, starterExists, starterPublic, starterName, starterHarness)
		if !ok {
			continue
		}
		toNode := startToNode(f.CallerID, owner, agentPublic, agentName, agentHarness)
		nodes[fromNode.ID] = fromNode
		nodes[toNode.ID] = toNode
		key := startKey{at: bucket15m(startedAt), person: owner, from: fromNode.ID, to: toNode.ID, project: projectName}
		counts[key]++
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	out := make([]api.DashboardStart, 0, len(counts))
	for k, n := range counts {
		out = append(out, api.DashboardStart{
			At: k.at, Person: k.person, From: k.from, To: k.to, Project: k.project, Count: n,
		})
	}
	slices.SortFunc(out, func(a, b api.DashboardStart) int {
		return cmp.Or(
			strings.Compare(a.At, b.At),
			strings.Compare(a.Person, b.Person),
			strings.Compare(a.From, b.From),
			strings.Compare(a.To, b.To),
			strings.Compare(a.Project, b.Project),
		)
	})
	return out, nil
}

func startFromNode(caller, owner, ownerName, starter string, exists, public bool, name, harness string) (api.DashboardNode, bool) {
	if starter == "user" {
		return api.DashboardNode{ID: "p:" + owner, Kind: "person", Name: ownerName}, true
	}
	if starter == "timer" {
		return api.DashboardNode{ID: "t:timer", Kind: "timer", Name: "定时器"}, true
	}
	sid, ok := strings.CutPrefix(starter, api.AgentAddress)
	if !ok || sid == "" {
		return api.DashboardNode{}, false
	}
	if owner != caller && (!exists || !public) {
		return api.DashboardNode{ID: "s:priv:" + owner, Kind: "session", Name: "没公开的会话"}, true
	}
	if name == "" {
		name = "会话"
	}
	return api.DashboardNode{ID: "s:" + sid, Kind: "session", Name: name, Harness: harness}, true
}

func startToNode(caller, owner string, public bool, agent, harness string) api.DashboardNode {
	if owner != caller && !public {
		return api.DashboardNode{ID: "a:priv:" + owner, Kind: "agent", Name: "没公开的会话"}
	}
	if agent != "" {
		return api.DashboardNode{ID: "a:" + agent, Kind: "agent", Name: agent, Harness: harness}
	}
	return api.DashboardNode{ID: "a:adhoc:" + harness, Kind: "agent", Name: adhocAgentName(harness), Harness: harness}
}

var adhocHarnessNames = map[string]string{
	"claude":      "临时开的 Claude",
	"codex":       "临时开的 Codex",
	"pi":          "临时开的 Pi",
	"antigravity": "临时开的 Antigravity",
	"":            "临时开的",
}

func adhocAgentName(harness string) string {
	if label, ok := adhocHarnessNames[harness]; ok {
		return label
	}
	return "临时开的 " + harness
}

type letterKey struct {
	at, a, b string
}

func loadDashboardLetters(db *DB, f DashboardLinksFilter, sc *linksScope, nodes map[string]api.DashboardNode) ([]api.DashboardLetter, error) {
	fromFloor := f.From.Add(-time.Second).UTC().Format(time.RFC3339Nano)
	toCeil := f.To.Add(time.Second).UTC().Format(time.RFC3339Nano)
	rows, err := db.Query(`SELECT msg.created_at,
		`+roundPersonSQL("c.from_agent", "c.created_by")+`,
		`+roundPersonSQL("c.to_agent", "c.to_user")+`
		FROM messages msg
		JOIN conversations c ON c.id=msg.conversation_id
		WHERE c.kind='agent'
			AND msg.from_agent IS NOT NULL
			AND msg.id NOT LIKE ?3
			AND msg.created_at>=?1 AND msg.created_at<=?2`,
		fromFloor, toCeil, api.StoppedLetterPrefix+"%")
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
		if fromPerson == toPerson {
			continue
		}
		fromName, okFrom := sc.names[fromPerson]
		toName, okTo := sc.names[toPerson]
		if !okFrom || !okTo {
			continue
		}
		createdAt, err := time.Parse(time.RFC3339Nano, createdRaw)
		if err != nil || createdAt.Before(f.From) || createdAt.After(f.To) {
			continue
		}
		a, b := fromPerson, toPerson
		if a > b {
			a, b = b, a
		}
		nodes["p:"+fromPerson] = api.DashboardNode{ID: "p:" + fromPerson, Kind: "person", Name: fromName}
		nodes["p:"+toPerson] = api.DashboardNode{ID: "p:" + toPerson, Kind: "person", Name: toName}
		counts[letterKey{at: bucket15m(createdAt), a: a, b: b}]++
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
