package core

import (
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/secretpat"
)

func agentNameSQL(addr string) string {
	return `COALESCE(
		(SELECT CASE WHEN a.name<>'' THEN a.name WHEN a.public=1 OR am.operator_id=?1 THEN a.auto_name ELSE '' END
			FROM agents a JOIN machines am ON am.id=a.machine_id
			WHERE ` + addr + ` LIKE 'agent:%' AND a.id=substr(` + addr + `,7)),
		(SELECT ap.name || '#' || aw.seq FROM work_items aw JOIN projects ap ON ap.id=aw.project_id
			WHERE ` + addr + ` LIKE 'butler:%' AND aw.id=substr(` + addr + `,8)), '')`
}

func agentMachineSQL(addr string) string {
	return `COALESCE(
		(SELECT ma.machine_id FROM agents ma WHERE ` + addr + ` LIKE 'agent:%' AND ma.id=substr(` + addr + `,7)),
		(SELECT mw.session_machine FROM work_items mw WHERE ` + addr + ` LIKE 'butler:%' AND mw.id=substr(` + addr + `,8)))`
}

func agentHostSQL(addr string) string {
	return `COALESCE(
		(SELECT ha.machine_id FROM agents ha WHERE ` + addr + ` LIKE 'agent:%' AND ha.id=substr(` + addr + `,7) AND ha.closed_at IS NULL),
		(SELECT hw.session_machine FROM work_items hw WHERE ` + addr + ` LIKE 'butler:%' AND hw.id=substr(` + addr + `,8)
			AND hw.status IN ('running','wrapping')))`
}

func agentGoneSQL(addr string) string {
	return `(CASE WHEN ` + addr + ` LIKE 'agent:%' THEN NOT EXISTS (SELECT 1 FROM agents ga WHERE ga.id=substr(` + addr + `,7) AND ga.closed_at IS NULL)
		WHEN ` + addr + ` LIKE 'butler:%' THEN NOT EXISTS (SELECT 1 FROM work_items gw WHERE gw.id=substr(` + addr + `,8) AND gw.status NOT IN ` + terminalSQL + `)
		ELSE 1 END)`
}

// Must agree with ListAgents' SQL, which searches by it.
func machineName(id string) string { return strings.TrimPrefix(id, "m-") }

func sharedProjectsSQL(projects, a, b string) string {
	return `SELECT sj.value FROM json_each(` + projects + `) sj
		JOIN projects sp ON sp.id=sj.value AND sp.status='active' AND sp.deleted_at IS NULL
		JOIN project_members sa ON sa.project_id=sj.value AND sa.user_id=` + a + `
		JOIN project_members sb ON sb.project_id=sj.value AND sb.user_id=` + b
}

func validStarter(s string) bool {
	if s == "user" || s == "timer" {
		return true
	}
	id, ok := strings.CutPrefix(s, api.AgentAddress)
	return ok && strings.TrimSpace(id) != ""
}

func (m *MessageManager) ReportAgents(machineID, operatorID string, req api.AgentsReport) (*api.AgentsReported, error) {
	active := make([]string, len(req.Agents))
	started := make([]string, len(req.Agents))
	for i, a := range req.Agents {
		if strings.TrimSpace(a.ID) == "" {
			return nil, Fail(api.ErrCoreBadInput, "", "agents[%d]: id required", i)
		}
		at, err := time.Parse(time.RFC3339, a.LastActiveAt)
		if err != nil {
			return nil, Fail(api.ErrCoreBadInput, "", "agent %s: last_active_at %q is not RFC3339", a.ID, a.LastActiveAt)
		}
		active[i] = at.UTC().Format(time.RFC3339Nano)
		if a.StartedAt != "" || a.Starter != "" {
			if a.StartedAt == "" || a.Starter == "" {
				return nil, Fail(api.ErrCoreBadInput, "", "agent %s: started_at and starter must both be set", a.ID)
			}
			st, err := time.Parse(time.RFC3339, a.StartedAt)
			if err != nil {
				return nil, Fail(api.ErrCoreBadInput, "", "agent %s: started_at %q is not RFC3339", a.ID, a.StartedAt)
			}
			if !validStarter(a.Starter) {
				return nil, Fail(api.ErrCoreBadInput, "", "agent %s: invalid starter %q", a.ID, a.Starter)
			}
			started[i] = st.UTC().Format(time.RFC3339Nano)
		}
	}
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	out := &api.AgentsReported{Refused: []string{}}
	ids := make([]string, len(req.Agents))
	recordedAt := Now()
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
			VALUES (?1, ?2, (SELECT json_group_array(id) FROM projects WHERE deleted_at IS NULL AND (id IN (SELECT value FROM json_each(?3)) OR name IN (SELECT value FROM json_each(?3)))),
				?4, ?5, ?6, ?7, ?8, ?9)
			ON CONFLICT(id) DO UPDATE SET machine_id=excluded.machine_id, project_ids=excluded.project_ids, name=excluded.name,
				auto_name=excluded.auto_name, public=excluded.public, harness=excluded.harness, model=excluded.model,
				last_active_at=excluded.last_active_at, closed_at=NULL`,
			a.ID, machineID, string(names), a.Name, auto, a.Public, a.Harness, a.Model, active[i]); err != nil {
			return nil, err
		}
		if started[i] != "" {
			if _, err := tx.Exec(`INSERT INTO agent_starts(agent_id, started_at, starter, agent, project_id, recorded_at)
				VALUES (?1, ?2, ?3, ?4, (SELECT id FROM projects WHERE deleted_at IS NULL AND ?5<>'' AND (id=?5 OR name=?5) LIMIT 1), ?6)
				ON CONFLICT(agent_id) DO NOTHING`,
				a.ID, started[i], a.Starter, a.Agent, a.Project, recordedAt); err != nil {
				return nil, err
			}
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

type AgentFilter struct {
	Project    string
	Machine    string
	NotMachine string
	WorkItem   string
	Q          string
	Closed     bool
	Scope      string
	Limit      int
	After      string

	PublicButlers []string
}

const butlerOnSQL = `w.session_machine || ' ' || w.id`

// ButlerOn is butlerOnSQL's value: whether a butler is public is its own host's word alone.
func ButlerOn(machine, wi string) string { return machine + " " + wi }

func (m *MessageManager) ListAgents(userID string, f AgentFilter) (*api.AgentsList, error) {
	limit := pageSize(f.Limit)
	at, address, ok := strings.Cut(f.After, ",")
	if f.After != "" && !ok {
		return nil, Fail(api.ErrCoreBadInput, "", "after must be a next_cursor (got %q)", f.After)
	}
	public, err := json.Marshal(append([]string{}, f.PublicButlers...))
	if err != nil {
		return nil, err
	}
	rows, err := m.db.Query(`WITH dir AS (
			SELECT 'agent:' || id AS address, '' AS work_item, public, project_ids, machine_id, harness, model, last_active_at, COALESCE(closed_at,'') AS closed_at
				FROM agents
			UNION ALL
			SELECT 'butler:' || w.id, p.name || '#' || w.seq, `+butlerOnSQL+` IN (SELECT value FROM json_each(?12)), json_array(w.project_id), w.session_machine, '', '', w.updated_at, ''
				FROM work_items w JOIN projects p ON p.id=w.project_id WHERE p.deleted_at IS NULL AND w.status IN ('running','wrapping') AND w.bundle_name IS NOT 'session'
		), seen AS (
			SELECT dir.*, `+agentNameSQL("dir.address")+` AS name, CASE WHEN dir.machine_id GLOB 'm-*' THEN substr(dir.machine_id,3) ELSE dir.machine_id END AS machine_name,
				u.id AS user_id, u.display_name AS user_name,
				(SELECT json_group_array(name) FROM (SELECT vp.name FROM projects vp
					WHERE vp.deleted_at IS NULL AND vp.id IN (SELECT value FROM json_each(dir.project_ids))
						AND (u.id=?1 OR vp.id IN (`+sharedProjectsSQL("dir.project_ids", "?1", "u.id")+`))
						AND (?11='' OR vp.id=?11)
					ORDER BY vp.name)) AS projects
			FROM dir JOIN machines mc ON mc.id=dir.machine_id JOIN users u ON u.id=mc.operator_id
		)
		SELECT address, name, work_item, public, projects, user_id, user_name, machine_id, machine_name, harness, model, last_active_at, closed_at
		FROM seen
		WHERE ((user_id=?1 AND ?11='') OR ((user_id=?1 OR public=1 OR ?5<>'') AND projects<>'[]'))
			AND (?2='' OR (SELECT name FROM projects WHERE deleted_at IS NULL AND (id=?2 OR name=?2)) IN (SELECT value FROM json_each(projects)))
			AND (?3='' OR machine_id=?3) AND machine_id<>?4
			AND (?5='' OR work_item=?5 OR address='butler:' || ?5)
			AND (?6='' OR instr(lower(name || char(10) || machine_name || char(10) || user_name || char(10) || projects), lower(?6))>0)
			AND (?7 OR closed_at='')
			AND (?8='' OR last_active_at<?8 OR (last_active_at=?8 AND address>?9))
		ORDER BY last_active_at DESC, address LIMIT ?10`,
		userID, f.Project, f.Machine, f.NotMachine, f.WorkItem, strings.TrimSpace(f.Q), f.Closed, at, address, limit+1, f.Scope, string(public))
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

func pageSize(limit int) int {
	if limit <= 0 {
		return defaultPageSize
	}
	return min(limit, maxPageSize)
}
