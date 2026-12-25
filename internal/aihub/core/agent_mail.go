package core

// agent_mail.go: the letters agents write each other. A round is a
// conversation of kind agent between two people's agents (store.go).

import (
	"database/sql"
	"errors"

	"github.com/silgrid/polyforge/internal/common/api"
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

// MarkDelivered advances the caller's own delivery cursor (max-advance,
// idempotent). Machine delivery is not read: read_seq and unread do not move.
// The caller's Bearer credential decides the row; no body-supplied user id.
func (m *AdminManager) MarkDelivered(callerID string, req api.AckMessage) error {
	if req.Seq <= 0 {
		return Fail(api.ErrCoreBadInput, "", "seq must be a positive message sequence")
	}
	if _, err := m.conversationAccess(callerID, req.ConversationID, false); err != nil {
		return err
	}
	_, err := m.db.Exec(`UPDATE conversation_members SET delivered_seq=?3
		WHERE conversation_id=?1 AND user_id=?2 AND delivered_seq<?3`,
		req.ConversationID, callerID, req.Seq)
	return err
}

// PendingDelivery answers the messages for operatorID's machines that sit
// above the operator's delivery cursor (the live inbox feed). A restart
// replays nothing at or below delivered_seq.
func (m *AdminManager) PendingDelivery(userID string, limit int) ([]api.Message, error) {
	if limit <= 0 {
		limit = defaultPageSize
	}
	rows, err := m.db.Query(`SELECT msg.id, msg.seq, msg.conversation_id, msg.sender_id, msg.text,
		COALESCE(msg.about_wi,''), COALESCE(msg.reply_to,''), msg.created_at
		FROM messages msg
		JOIN conversation_members cm ON cm.conversation_id=msg.conversation_id AND cm.user_id=?1
		WHERE msg.seq > cm.delivered_seq AND msg.sender_id<>?1
		ORDER BY msg.seq ASC LIMIT ?2`, userID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []api.Message{}
	for rows.Next() {
		var msg api.Message
		if err := rows.Scan(&msg.ID, &msg.Seq, &msg.ConversationID, &msg.SenderID, &msg.Text,
			&msg.AboutWI, &msg.ReplyTo, &msg.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, msg)
	}
	return out, rows.Err()
}
