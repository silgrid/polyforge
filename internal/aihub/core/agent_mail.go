package core

// agent_mail.go: what a machine's inbox takes from the messages table and
// the cursor that says how far it was delivered.

import (
	"github.com/silgrid/polyforge/internal/common/api"
)

// MarkDelivered advances the caller's own delivery cursor (max-advance,
// idempotent). Machine delivery is not read: read_seq and unread do not move.
// The caller's Bearer credential decides the row; no body-supplied user id.
func (m *AdminManager) MarkDelivered(callerID string, req api.AckMessage) error {
	if req.Seq <= 0 {
		return Fail(api.ErrCoreBadInput, "", "seq must be a positive message sequence")
	}
	if err := m.conversationAccess(callerID, req.ConversationID, false); err != nil {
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
