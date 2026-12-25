package core

// agents.go: the agent directory — the sessions each host reports, and
// the butlers of the running tickets, which the work items themselves name.

import (
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/secretpat"
)

// agentNameSQL is the name the user ?1 may see of the agent whose address
// is the column addr: a session's given name, or the head of its first
// message when the session is public or the user's own; a butler's ticket.
// Empty when there is none to show.
func agentNameSQL(addr string) string {
	return `COALESCE(
		(SELECT CASE WHEN a.name<>'' THEN a.name WHEN a.public=1 OR am.operator_id=?1 THEN a.auto_name ELSE '' END
			FROM agents a JOIN machines am ON am.id=a.machine_id
			WHERE ` + addr + ` LIKE 'agent:%' AND a.id=substr(` + addr + `,7)),
		(SELECT ap.name || '#' || aw.seq FROM work_items aw JOIN projects ap ON ap.id=aw.project_id
			WHERE ` + addr + ` LIKE 'butler:%' AND aw.id=substr(` + addr + `,8)), '')`
}

// agentMachineSQL is the machine the agent addr is registered on, or whose
// host holds its ticket; NULL when there is none.
func agentMachineSQL(addr string) string {
	return `COALESCE(
		(SELECT ma.machine_id FROM agents ma WHERE ` + addr + ` LIKE 'agent:%' AND ma.id=substr(` + addr + `,7)),
		(SELECT mw.session_machine FROM work_items mw WHERE ` + addr + ` LIKE 'butler:%' AND mw.id=substr(` + addr + `,8)))`
}

// agentHostSQL is the machine that takes letters for the agent addr now: an
// open session's, or the one running the ticket; NULL when none does.
func agentHostSQL(addr string) string {
	return `COALESCE(
		(SELECT ha.machine_id FROM agents ha WHERE ` + addr + ` LIKE 'agent:%' AND ha.id=substr(` + addr + `,7) AND ha.closed_at IS NULL),
		(SELECT hw.session_machine FROM work_items hw WHERE ` + addr + ` LIKE 'butler:%' AND hw.id=substr(` + addr + `,8)
			AND hw.status IN ('running','wrapping')))`
}

// agentGoneSQL is 1 when addr can take no more letters: nobody (NULL), a
// closed or unknown session, a finished or deleted ticket's butler. A ticket
// that only stands still keeps its butler.
func agentGoneSQL(addr string) string {
	return `(CASE WHEN ` + addr + ` LIKE 'agent:%' THEN NOT EXISTS (SELECT 1 FROM agents ga WHERE ga.id=substr(` + addr + `,7) AND ga.closed_at IS NULL)
		WHEN ` + addr + ` LIKE 'butler:%' THEN NOT EXISTS (SELECT 1 FROM work_items gw WHERE gw.id=substr(` + addr + `,8) AND gw.status NOT IN ` + terminalSQL + `)
		ELSE 1 END)`
}

// machineName is a machine's name, its id without the m- prefix. ListAgents
// says the same in SQL, to search by it.
func machineName(id string) string { return strings.TrimPrefix(id, "m-") }

// sharedProjectsSQL selects the ids in the JSON array projects that both
// the users a and b are members of.
func sharedProjectsSQL(projects, a, b string) string {
	return `SELECT sj.value FROM json_each(` + projects + `) sj
		JOIN project_members sa ON sa.project_id=sj.value AND sa.user_id=` + a + `
		JOIN project_members sb ON sb.project_id=sj.value AND sb.user_id=` + b
}

// ReportAgents replaces what the directory holds of machineID's sessions
// with the report: a session missing from it is closed, one registered on
// another machine of the same operator moves here, and one on another
// person's machine is refused by itself. operatorID is the machine's.
func (m *AdminManager) ReportAgents(machineID, operatorID string, req api.AgentsReport) (*api.AgentsReported, error) {
	active := make([]string, len(req.Agents))
	for i, a := range req.Agents {
		if strings.TrimSpace(a.ID) == "" {
			return nil, Fail(api.ErrCoreBadInput, "", "agents[%d]: id required", i)
		}
		at, err := time.Parse(time.RFC3339, a.LastActiveAt)
		if err != nil {
			return nil, Fail(api.ErrCoreBadInput, "", "agent %s: last_active_at %q is not RFC3339", a.ID, a.LastActiveAt)
		}
		// UTC, as the column sorts and pages as text.
		active[i] = at.UTC().Format(time.RFC3339Nano)
	}
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	out := &api.AgentsReported{Refused: []string{}}
	ids := make([]string, len(req.Agents))
	for i, a := range req.Agents {
		ids[i] = a.ID
		var owner string
		err := tx.QueryRow(`SELECT COALESCE(mc.operator_id,'') FROM agents a JOIN machines mc ON mc.id=a.machine_id WHERE a.id=?1`, a.ID).Scan(&owner)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return nil, err
		}
		if err == nil && owner != operatorID {
			out.Refused = append(out.Refused, a.ID)
			continue
		}
		auto := a.AutoName
		if _, hit := secretpat.Scan(auto); hit {
			auto = ""
		}
		names, err := json.Marshal(append([]string{}, a.Projects...))
		if err != nil {
			return nil, err
		}
		if _, err := tx.Exec(`INSERT INTO agents(id, machine_id, project_ids, name, auto_name, public, harness, model, last_active_at)
			VALUES (?1, ?2, (SELECT json_group_array(id) FROM projects WHERE id IN (SELECT value FROM json_each(?3)) OR name IN (SELECT value FROM json_each(?3))),
				?4, ?5, ?6, ?7, ?8, ?9)
			ON CONFLICT(id) DO UPDATE SET machine_id=excluded.machine_id, project_ids=excluded.project_ids, name=excluded.name,
				auto_name=excluded.auto_name, public=excluded.public, harness=excluded.harness, model=excluded.model,
				last_active_at=excluded.last_active_at, closed_at=NULL`,
			a.ID, machineID, string(names), a.Name, auto, a.Public, a.Harness, a.Model, active[i]); err != nil {
			return nil, err
		}
	}
	kept, err := json.Marshal(ids)
	if err != nil {
		return nil, err
	}
	if _, err := tx.Exec(`UPDATE agents SET closed_at=?2 WHERE machine_id=?1 AND closed_at IS NULL
		AND id NOT IN (SELECT value FROM json_each(?3))`, machineID, Now(), string(kept)); err != nil {
		return nil, err
	}
	return out, tx.Commit()
}

// AgentFilter narrows ListAgents; the zero value is everything open.
type AgentFilter struct {
	Project    string // name or id
	Machine    string // on this machine
	NotMachine string // on any other machine
	WorkItem   string // id or <project>#<seq>: this ticket's butler alone
	Q          string // one word in the agent's, machine's, owner's or a project's name
	Closed     bool   // closed sessions too
	Scope      string // the project id the caller's key is scoped to: nothing outside it
	Limit      int
	After      string // the previous page's NextCursor
}

// ListAgents answers one page of the directory as userID may see it (the
// rule is api.AgentsList's), the most recently active first.
func (m *AdminManager) ListAgents(userID string, f AgentFilter) (*api.AgentsList, error) {
	limit := pageSize(f.Limit)
	at, address, ok := strings.Cut(f.After, ",")
	if f.After != "" && !ok {
		return nil, Fail(api.ErrCoreBadInput, "", "after must be a next_cursor (got %q)", f.After)
	}
	rows, err := m.db.Query(`WITH dir AS (
			SELECT 'agent:' || id AS address, '' AS work_item, public, project_ids, machine_id, harness, model, last_active_at, COALESCE(closed_at,'') AS closed_at
				FROM agents
			UNION ALL
			SELECT 'butler:' || w.id, p.name || '#' || w.seq, 1, json_array(w.project_id), w.session_machine, '', '', w.updated_at, ''
				FROM work_items w JOIN projects p ON p.id=w.project_id WHERE w.status IN ('running','wrapping')
		), seen AS (
			SELECT dir.*, `+agentNameSQL("dir.address")+` AS name, CASE WHEN dir.machine_id GLOB 'm-*' THEN substr(dir.machine_id,3) ELSE dir.machine_id END AS machine_name,
				u.id AS user_id, u.display_name AS user_name,
				(SELECT json_group_array(name) FROM (SELECT vp.name FROM projects vp
					WHERE vp.id IN (SELECT value FROM json_each(dir.project_ids))
						AND (u.id=?1 OR vp.id IN (`+sharedProjectsSQL("dir.project_ids", "?1", "u.id")+`))
						AND (?11='' OR vp.id=?11)
					ORDER BY vp.name)) AS projects
			FROM dir JOIN machines mc ON mc.id=dir.machine_id JOIN users u ON u.id=mc.operator_id
		)
		SELECT address, name, work_item, public, projects, user_id, user_name, machine_id, machine_name, harness, model, last_active_at, closed_at
		FROM seen
		WHERE ((user_id=?1 AND ?11='') OR ((user_id=?1 OR public=1) AND projects<>'[]'))
			AND (?2='' OR (SELECT name FROM projects WHERE id=?2 OR name=?2) IN (SELECT value FROM json_each(projects)))
			AND (?3='' OR machine_id=?3) AND machine_id<>?4
			AND (?5='' OR work_item=?5 OR address='butler:' || ?5)
			AND (?6='' OR instr(lower(name || char(10) || machine_name || char(10) || user_name || char(10) || projects), lower(?6))>0)
			AND (?7 OR closed_at='')
			AND (?8='' OR last_active_at<?8 OR (last_active_at=?8 AND address>?9))
		ORDER BY last_active_at DESC, address LIMIT ?10`,
		userID, f.Project, f.Machine, f.NotMachine, f.WorkItem, strings.TrimSpace(f.Q), f.Closed, at, address, limit+1, f.Scope)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := &api.AgentsList{Agents: []api.AgentEntry{}}
	for rows.Next() {
		var a api.AgentEntry
		var projects string
		if err := rows.Scan(&a.Address, &a.Name, &a.WorkItem, &a.Public, &projects, &a.UserID, &a.UserName,
			&a.MachineID, &a.MachineName, &a.Harness, &a.Model, &a.LastActiveAt, &a.ClosedAt); err != nil {
			return nil, err
		}
		if err := json.Unmarshal([]byte(projects), &a.Projects); err != nil {
			return nil, err
		}
		out.Agents = append(out.Agents, a)
	}
	if len(out.Agents) > limit {
		out.Agents = out.Agents[:limit]
		last := out.Agents[limit-1]
		out.NextCursor = last.LastActiveAt + "," + last.Address
	}
	return out, rows.Err()
}

// pageSize bounds a caller's ?limit= as Page does.
func pageSize(limit int) int {
	if limit <= 0 {
		return defaultPageSize
	}
	return min(limit, maxPageSize)
}
