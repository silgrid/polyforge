package core

// Who reads a conversation: see conversationAccess and joinedAtSQL.

import (
	"database/sql"
	"errors"

	"github.com/silgrid/polyforge/internal/common/api"
)

func (m *MessageManager) Conversation(callerID, convID string, isAdmin bool) (*api.Conversation, error) {
	if _, err := m.conversationAccess(callerID, convID, isAdmin); err != nil {
		return nil, err
	}
	return m.conversationRow(callerID, convID)
}

func (m *MessageManager) conversationRow(callerID, convID string) (*api.Conversation, error) {
	list, err := m.conversations(callerID, ` WHERE c.id=?2`, convID)
	if err != nil {
		return nil, err
	}
	if len(list) != 1 {
		return nil, Fail(api.ErrCoreNotFound, "", "conversation %q", convID)
	}
	return &list[0], nil
}

// conversationAccess refuses a caller who may not read the conversation, and
// answers its kind. An admin also reads a direct conversation it is not in, but
// a group only as a member; a round of agent letters has no members and is its
// two people's alone.
func (m *MessageManager) conversationAccess(callerID, convID string, isAdmin bool) (string, error) {
	var kind string
	err := m.db.QueryRow(`SELECT kind FROM conversations WHERE id=?1`, convID).Scan(&kind)
	if errors.Is(err, sql.ErrNoRows) {
		return "", Fail(api.ErrCoreNotFound, "", "conversation %q", convID)
	}
	if err != nil {
		return "", err
	}
	if kind == api.ConversationKindAgent {
		in, err := m.inRound(callerID, convID)
		if err == nil && !in {
			err = Fail(api.ErrAuthForbidden, "", "agent letters %s are visible to their two people only (admins included)", convID)
		}
		return kind, err
	}
	if isAdmin && kind == api.ConversationKindDirect {
		return kind, nil
	}
	var n int
	if err := m.db.QueryRow(`SELECT COUNT(*) FROM conversation_members WHERE conversation_id=?1 AND user_id=?2`,
		convID, callerID).Scan(&n); err != nil {
		return "", err
	}
	if n == 0 {
		if kind == api.ConversationKindGroup {
			return "", Fail(api.ErrAuthForbidden, "", "group %s is visible to its members only (admins included)", convID)
		}
		return "", Fail(api.ErrAuthForbidden, "", "conversation %s is visible to its members and admins only", convID)
	}
	return kind, nil
}

// joinedAtSQL is the seq after which the reader ?1 sees the conversation conv:
// a group's newest message when it joined, 0 for the other kinds. It is NULL,
// which no seq is above, for a reader outside the group: one removed between
// the access check and the read sees nothing.
func joinedAtSQL(conv string) string {
	return `(SELECT CASE jc.kind WHEN 'group' THEN jm.delivered_seq ELSE 0 END FROM conversations jc
		LEFT JOIN conversation_members jm ON jm.conversation_id=jc.id AND jm.user_id=?1 WHERE jc.id=` + conv + `)`
}

// messageSQL reads message rows for scanMessage, as the user ?1 may see them.
var messageSQL = `SELECT msg.id, msg.seq, msg.conversation_id, msg.sender_id, msg.text,
	COALESCE(msg.about_wi,''), COALESCE(msg.reply_to,''), msg.created_at, msg.ai_drafted,
	COALESCE(msg.from_agent,''), ` + agentNameSQL("msg.from_agent") + `,
	CASE WHEN msg.from_agent IS NULL THEN '' ELSE su.display_name END,
	msg.from_start, COALESCE(msg.delivered_at,''), COALESCE(msg.undelivered_at,'')
	FROM messages msg JOIN users su ON su.id=msg.sender_id`

func scanMessage(row interface{ Scan(...any) error }) (api.Message, error) {
	var msg api.Message
	err := row.Scan(&msg.ID, &msg.Seq, &msg.ConversationID, &msg.SenderID, &msg.Text,
		&msg.AboutWI, &msg.ReplyTo, &msg.CreatedAt, &msg.AIDrafted,
		&msg.FromAgent, &msg.FromAgentName, &msg.SenderName,
		&msg.FromStart, &msg.DeliveredAt, &msg.UndeliveredAt)
	return msg, err
}

func (m *MessageManager) Page(callerID, convID string, isAdmin bool, after, before int64, limit int) (*api.MessagePage, error) {
	if _, err := m.conversationAccess(callerID, convID, isAdmin); err != nil {
		return nil, err
	}
	if limit <= 0 {
		limit = defaultPageSize
	}
	if limit > maxPageSize {
		limit = maxPageSize
	}
	q := messageSQL + ` WHERE msg.conversation_id=?2 AND msg.seq>` + joinedAtSQL("?2")
	args := []any{callerID, convID}
	if after > 0 {
		q += ` AND msg.seq>?3`
		args = append(args, after)
	} else if before > 0 {
		q += ` AND msg.seq<?3`
		args = append(args, before)
	}
	// Backwards paging takes the messages immediately below the cursor, so it
	// selects downwards; the page is reversed to ascending below.
	order := "ASC"
	if before > 0 && after <= 0 {
		order = "DESC"
	}
	q += ` ORDER BY msg.seq ` + order + ` LIMIT ?`
	args = append(args, limit)
	rows, err := m.db.Query(q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	page := &api.MessagePage{Messages: []api.Message{}, AfterSeq: after}
	for rows.Next() {
		msg, err := scanMessage(rows)
		if err != nil {
			return nil, err
		}
		page.Messages = append(page.Messages, msg)
		if msg.Seq > page.LastSeq {
			page.LastSeq = msg.Seq
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	rows.Close() // addImages asks again on the one connection
	if order == "DESC" {
		for i, j := 0, len(page.Messages)-1; i < j; i, j = i+1, j-1 {
			page.Messages[i], page.Messages[j] = page.Messages[j], page.Messages[i]
		}
	}
	return page, m.addImages(page.Messages)
}

// Get: a group's message from before the caller joined is CORE-404, as an
// unknown one.
func (m *MessageManager) Get(callerID, messageID string, isAdmin bool) (*api.Message, error) {
	var convID string
	var msg api.Message
	err := m.db.QueryRow(`SELECT conversation_id FROM messages WHERE id=?1`, messageID).Scan(&convID)
	if err == nil {
		if _, err := m.conversationAccess(callerID, convID, isAdmin); err != nil {
			return nil, err
		}
		msg, err = scanMessage(m.db.QueryRow(messageSQL+` WHERE msg.id=?2 AND msg.seq>`+joinedAtSQL("msg.conversation_id"),
			callerID, messageID))
	}
	if errors.Is(err, sql.ErrNoRows) {
		return nil, Fail(api.ErrCoreNotFound, "", "message %q", messageID)
	}
	if err != nil {
		return nil, err
	}
	one := []api.Message{msg}
	return &one[0], m.addImages(one)
}

// ListConversations answers the caller's own conversations; to an admin also
// every direct one, never a group it is not in. The unread count leaves out the
// caller's own messages, and a group's from before the caller joined.
func (m *MessageManager) ListConversations(callerID string, isAdmin bool) ([]api.Conversation, error) {
	// A row without the caller's own member row is another pair's direct
	// conversation or a group the caller is not in.
	where := ` WHERE cm.user_id IS NOT NULL`
	if isAdmin {
		where += ` OR c.kind='direct'`
	}
	return m.conversations(callerID, where)
}

// conversations answers the rows the where clause selects; ?1 is the caller,
// later placeholders are args.
func (m *MessageManager) conversations(callerID, where string, args ...any) ([]api.Conversation, error) {
	q := `SELECT c.id, c.kind, COALESCE(c.name,''), COALESCE(c.created_by,''), c.created_at,
		COALESCE(MAX(msg.seq),0), COALESCE(cm.read_seq,0)
		FROM conversations c
		LEFT JOIN messages msg ON msg.conversation_id=c.id AND msg.seq>` + joinedAtSQL("c.id") + `
		LEFT JOIN conversation_members cm ON cm.conversation_id=c.id AND cm.user_id=?1` + where +
		` GROUP BY c.id, c.kind, c.name, c.created_by, c.created_at, cm.read_seq ORDER BY c.created_at ASC`
	rows, err := m.db.Query(q, append([]any{callerID}, args...)...)
	if err != nil {
		return nil, err
	}
	out := []api.Conversation{}
	reads := []int64{}
	for rows.Next() {
		var c api.Conversation
		var read int64
		if err := rows.Scan(&c.ID, &c.Kind, &c.Name, &c.CreatedBy, &c.CreatedAt, &c.LastSeq, &read); err != nil {
			rows.Close()
			return nil, err
		}
		out = append(out, c)
		reads = append(reads, read)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, err
	}
	rows.Close()
	// Enrich after the cursor is closed: the single connection must not be
	// held while another statement runs.
	for i := range out {
		c := &out[i]
		c.Members, c.MemberNames, err = m.conversationMembers(c.ID)
		if err != nil {
			return nil, err
		}
		if c.LastSeq > reads[i] && c.Kind != api.ConversationKindAgent {
			if err := m.db.QueryRow(`SELECT COUNT(*) FROM messages
				WHERE conversation_id=?2 AND seq>?3 AND seq>`+joinedAtSQL("?2")+` AND sender_id<>?1`,
				callerID, c.ID, reads[i]).Scan(&c.Unread); err != nil {
				return nil, err
			}
		}
	}
	return out, nil
}

func (m *MessageManager) conversationMembers(convID string) ([]string, map[string]string, error) {
	// The map is always non-nil (JSON {}, never null), and an empty display
	// name keeps its key.
	rows, err := m.db.Query(`SELECT cm.user_id, COALESCE(u.display_name,'')
		FROM conversation_members cm LEFT JOIN users u ON u.id=cm.user_id
		WHERE cm.conversation_id=?1 ORDER BY cm.user_id`, convID)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	ids := []string{}
	names := map[string]string{}
	for rows.Next() {
		var id, name string
		if err := rows.Scan(&id, &name); err != nil {
			return nil, nil, err
		}
		ids = append(ids, id)
		names[id] = name
	}
	return ids, names, rows.Err()
}

// Acknowledge only ever moves the caller's read cursor forward. A round of
// agent letters keeps no read cursor.
func (m *MessageManager) Acknowledge(callerID string, req api.AckMessage) error {
	if req.Seq <= 0 {
		return Fail(api.ErrCoreBadInput, "", "seq must be a positive message sequence")
	}
	kind, err := m.conversationAccess(callerID, req.ConversationID, false)
	if err != nil {
		return err
	}
	if kind == api.ConversationKindAgent {
		return Fail(api.ErrCoreBadInput, "", "conversation %s is a round of agent letters: it is not marked read", req.ConversationID)
	}
	var last int64
	if err := m.db.QueryRow(`SELECT COALESCE(MAX(seq),0) FROM messages WHERE conversation_id=?1`,
		req.ConversationID).Scan(&last); err != nil {
		return err
	}
	if req.Seq > last {
		return Fail(api.ErrCoreBadInput, "", "seq %d is past the newest message %d", req.Seq, last)
	}
	_, err = m.db.Exec(`UPDATE conversation_members SET read_seq=?3
		WHERE conversation_id=?1 AND user_id=?2 AND read_seq<?3`,
		req.ConversationID, callerID, req.Seq)
	return err
}
