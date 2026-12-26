package core

// messaging_read.go: who reads a conversation, its pages, its rows and the
// caller's own read cursor. Members read, a group's from their joining on;
// an admin also reads a direct conversation it is not in, never such a
// group. A round of agent letters
// has no members: its two people read it, and nobody else.

import (
	"database/sql"
	"errors"

	"github.com/silgrid/polyforge/internal/common/api"
)

// Conversation answers one conversation row the caller may read
// (conversationAccess): CORE-404 for an unknown id, AUTH-403 for anyone
// else.
func (m *AdminManager) Conversation(callerID, convID string, isAdmin bool) (*api.Conversation, error) {
	if _, err := m.conversationAccess(callerID, convID, isAdmin); err != nil {
		return nil, err
	}
	return m.conversationRow(callerID, convID)
}

func (m *AdminManager) conversationRow(callerID, convID string) (*api.Conversation, error) {
	list, err := m.conversations(callerID, ` WHERE c.id=?2`, convID)
	if err != nil {
		return nil, err
	}
	if len(list) != 1 {
		return nil, Fail(api.ErrCoreNotFound, "", "conversation %q", convID)
	}
	return &list[0], nil
}

// conversationAccess refuses an unknown conversation (CORE-404) and a
// caller who may not read it (AUTH-403), and answers its kind. A member
// reads; an admin also reads a direct conversation it is not in, but a
// group only as a member; a round of agent letters is its two people's,
// whoever else asks (inRound).
func (m *AdminManager) conversationAccess(callerID, convID string, isAdmin bool) (string, error) {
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

// joinedAtSQL is the seq after which the reader ?1 sees the conversation
// conv: a group's newest message when it joined, 0 for the other kinds. It
// is NULL, which no seq is above, for a reader outside the group: one
// removed between the access check and the read sees nothing.
func joinedAtSQL(conv string) string {
	return `(SELECT CASE jc.kind WHEN 'group' THEN jm.delivered_seq ELSE 0 END FROM conversations jc
		LEFT JOIN conversation_members jm ON jm.conversation_id=jc.id AND jm.user_id=?1 WHERE jc.id=` + conv + `)`
}

// messageSQL reads message rows for scanMessage, as the user ?1 may see
// them; a where clause on msg follows it.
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

// Page answers one stable page of the history the caller may see (seq
// cursor, default 50/max 200).
func (m *AdminManager) Page(callerID, convID string, isAdmin bool, after, before int64, limit int) (*api.MessagePage, error) {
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
	// Backwards paging must take the n messages immediately below the
	// cursor, so it selects from the cursor downwards and is reversed into
	// the ascending page order the caller reads.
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

// Get reads one message the caller may see; a group's message from before
// the caller joined is CORE-404, as an unknown one.
func (m *AdminManager) Get(callerID, messageID string, isAdmin bool) (*api.Message, error) {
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

// ListConversations answers the conversations the caller may see (its
// own; an admin also every direct conversation, never a group it is not
// in; nobody a round of agent letters) with member ids, the members'
// display names (member_names, exactly the members' scope), a group's name
// and creator, last seq and unread count. Unread counts only the other
// members' messages above the caller's read cursor; the caller's own
// messages never count. Both leave out a group's messages from before the
// caller joined.
// Member-only filtering for the pi-web Messages surface happens in the
// pi-web server.
func (m *AdminManager) ListConversations(callerID string, isAdmin bool) ([]api.Conversation, error) {
	// The join pairs each row with the caller's own member row; a row
	// without one is another pair's direct conversation (admin only) or a
	// group the caller is not in (nobody).
	where := ` WHERE cm.user_id IS NOT NULL`
	if isAdmin {
		where += ` OR c.kind='direct'`
	}
	return m.conversations(callerID, where)
}

// conversations answers the conversation rows the where clause selects
// (?1 is the caller, later placeholders are args), enriched as
// ListConversations describes.
func (m *AdminManager) conversations(callerID, where string, args ...any) ([]api.Conversation, error) {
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
	// Enrich after the cursor is closed: the single-writer connection must
	// not be held while another statement runs (no nested queries on rows).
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

func (m *AdminManager) conversationMembers(convID string) ([]string, map[string]string, error) {
	// One statement joins the member ids and their display names, so the
	// member_names scope is exactly the members by construction. The map is
	// always non-nil (an empty conversation reads as {}, never null), and an
	// empty display name keeps its key with an empty value.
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

// Acknowledge advances the caller's own read cursor (max-advance, idempotent).
// It refuses a non-positive sequence and a sequence past the conversation's
// newest message with CORE-400 before any write; an unknown conversation is
// CORE-404 and a non-member (admin included) is AUTH-403. A round of agent
// letters keeps no read cursor: CORE-400.
func (m *AdminManager) Acknowledge(callerID string, req api.AckMessage) error {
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
