package core

import (
	"database/sql"
	"errors"
	"time"
)

// SlackChat is a conversation somebody wrote in and the person has not seen, oldest message first. Group is its name,
// "" for a direct conversation.
type SlackChat struct {
	ID, Group string
	Messages  []SlackMessage
}

type SlackMessage struct {
	Seq          int64
	Sender, Text string
	Image        bool
	At           time.Time
}

// UntoldChats go by membership, not by what userID may see: an admin sees everybody's direct conversations.
func (m *SlackManager) UntoldChats(userID string) ([]SlackChat, error) {
	rows, err := m.db.Query(`SELECT c.id, COALESCE(c.name,''), msg.seq, su.display_name, msg.text, msg.created_at,
			EXISTS (SELECT 1 FROM message_images WHERE message_id=msg.id)
		FROM conversation_members cm
		JOIN conversations c ON c.id=cm.conversation_id
		JOIN messages msg ON msg.conversation_id=c.id
		JOIN users su ON su.id=msg.sender_id
		WHERE cm.user_id=?1 AND cm.slack_off=0 AND msg.seq>cm.slack_seq
			AND msg.seq>cm.read_seq AND msg.seq>`+joinedAtSQL("c.id")+` AND msg.sender_id<>?1
		ORDER BY c.id, msg.seq`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []SlackChat
	for rows.Next() {
		var c SlackChat
		var msg SlackMessage
		var at string
		if err := rows.Scan(&c.ID, &c.Group, &msg.Seq, &msg.Sender, &msg.Text, &at, &msg.Image); err != nil {
			return nil, err
		}
		if msg.At, err = time.Parse(time.RFC3339Nano, at); err != nil {
			return nil, err
		}
		if len(out) == 0 || out[len(out)-1].ID != c.ID {
			out = append(out, c)
		}
		last := &out[len(out)-1]
		last.Messages = append(last.Messages, msg)
	}
	return out, rows.Err()
}

// Told records that the Slack message ts told userID of the conversation up to seq.
func (m *SlackManager) Told(userID, convID, ts string, seq int64) error {
	tx, err := m.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`INSERT INTO slack_posts(user_id, ts, conversation_id) VALUES (?1,?2,?3)`, userID, ts, convID); err != nil {
		return err
	}
	if _, err := tx.Exec(`UPDATE conversation_members SET slack_seq=?3 WHERE conversation_id=?1 AND user_id=?2`, convID, userID, seq); err != nil {
		return err
	}
	return tx.Commit()
}

// ToldIn is the conversation the Slack message ts told userID of, "" for none. unread is the newest message Slack told
// them of there, 0 once they read it; they may have left and joined anew, which tells them of nothing yet.
func (m *SlackManager) ToldIn(userID, ts string) (convID string, unread int64, err error) {
	err = m.db.QueryRow(`SELECT p.conversation_id, COALESCE(cm.slack_seq,0) FROM slack_posts p
		LEFT JOIN conversation_members cm ON cm.conversation_id=p.conversation_id AND cm.user_id=p.user_id AND cm.slack_seq>cm.read_seq
		WHERE p.user_id=?1 AND p.ts=?2`, userID, ts).Scan(&convID, &unread)
	if errors.Is(err, sql.ErrNoRows) {
		err = nil
	}
	return convID, unread, err
}
