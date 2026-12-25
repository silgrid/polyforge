package core

// agent_mail.go: the letters agents write each other. A round is a
// conversation of kind agent between two people's agents (store.go).

import (
	"database/sql"
	"errors"
)

// roundPersonSQL is the person one side of a round is: the column person,
// or, when the column agent is the butler of a running ticket, whoever
// operates the machine that runs it now.
func roundPersonSQL(agent, person string) string {
	return `COALESCE((SELECT pm.operator_id FROM work_items pw JOIN machines pm ON pm.id=pw.session_machine
		WHERE ` + agent + ` LIKE 'butler:%' AND pw.id=substr(` + agent + `,8) AND pw.status IN ('running','wrapping')), ` + person + `)`
}

// inRound answers whether userID is one of the two people of the round
// convID.
func (m *AdminManager) inRound(userID, convID string) (bool, error) {
	var in bool
	err := m.db.QueryRow(`SELECT ?1 IN (`+roundPersonSQL("c.from_agent", "c.created_by")+`, `+roundPersonSQL("c.to_agent", "c.to_user")+`)
		FROM conversations c WHERE c.id=?2 AND c.kind='agent'`, userID, convID).Scan(&in)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return in, err
}
