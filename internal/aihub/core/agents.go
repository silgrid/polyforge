package core

// agents.go: the agent directory.

// agentNameSQL is the name the user ?1 may see of the agent whose address
// is the column addr: a session's given name, else the head of its first
// message when the session is public or the user's own, else ”; a butler's
// is its ticket.
func agentNameSQL(addr string) string {
	return `COALESCE(
		(SELECT CASE WHEN a.name<>'' THEN a.name WHEN a.public=1 OR am.operator_id=?1 THEN a.auto_name ELSE '' END
			FROM agents a JOIN machines am ON am.id=a.machine_id
			WHERE ` + addr + ` LIKE 'agent:%' AND a.id=substr(` + addr + `,7)),
		(SELECT ap.name || '#' || aw.seq FROM work_items aw JOIN projects ap ON ap.id=aw.project_id
			WHERE ` + addr + ` LIKE 'butler:%' AND aw.id=substr(` + addr + `,8)), '')`
}
