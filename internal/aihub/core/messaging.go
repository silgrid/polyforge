package core

// messaging.go: user-to-user conversations with append-only history (no
// message is edited or removed; a direct conversation is permanent, a
// group lives until its creator deletes it) and per-member read cursors. One direct 1:1 conversation per
// sorted user pair, created by the pair's first message, and named group
// conversations: the creator creates one with its first members, only the
// creator adds more, any member may leave, and the creator alone deletes
// it (its messages and member rows with it). Only members write (send,
// acknowledge, add, leave, delete). Members read; an admin also reads a
// direct conversation it is not in, never such a group. Text is bounded, secret-shaped
// content is refused BEFORE any conversation or message write, and the
// anti-flood cap is per sender per process.

import (
	"database/sql"
	"errors"
	"sort"
	"strings"
	"time"
	"unicode"

	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/secretpat"
)

const (
	sendWindow      = 60 * time.Second
	sendCap         = 60
	defaultPageSize = 50
	maxPageSize     = 200
	aboutWIMaxBytes = 200
)

// Send stores one message after the secret scan, address/bound checks and
// the flood cap; it answers the stored row. The address is exactly one of
// req.To (the pair's direct conversation, created by its first message)
// and req.ConversationID (a conversation the sender is a member of).
func (m *AdminManager) Send(senderID string, req api.SendMessage) (*api.Message, error) {
	if strings.TrimSpace(senderID) == "" {
		return nil, Fail(api.ErrAuthUnauthorized, "", "sender required")
	}
	byID := strings.TrimSpace(req.ConversationID) != ""
	if byID && strings.TrimSpace(req.To) != "" {
		return nil, Fail(api.ErrCoreBadInput, "", "to and conversation_id are exclusive: name one address")
	}
	if !byID && strings.TrimSpace(req.To) == "" {
		return nil, Fail(api.ErrCoreBadInput, "", "to (a human user id) or conversation_id is required")
	}
	if len([]byte(req.Text)) > api.MessageTextMaxBytes {
		return nil, Fail(api.ErrCoreTooLarge, "", "message text is %d bytes; the bound is %d", len([]byte(req.Text)), api.MessageTextMaxBytes)
	}
	if strings.TrimSpace(req.Text) == "" {
		return nil, Fail(api.ErrCoreBadInput, "", "text is required")
	}
	if len([]byte(req.AboutWI)) > aboutWIMaxBytes {
		return nil, Fail(api.ErrCoreTooLarge, "", "about_wi is %d bytes; the anchor bound is %d", len([]byte(req.AboutWI)), aboutWIMaxBytes)
	}
	// Secret scan FIRST: a refused secret leaves no conversation and no row.
	if name, hit := secretpat.Scan(req.Text); hit {
		return nil, Fail(api.ErrCoreSecret, "", "message refused: secret-shaped content (%s) is never stored or sent", name)
	}
	if name, hit := secretpat.Scan(req.AboutWI); hit {
		return nil, Fail(api.ErrCoreSecret, "", "message refused: secret-shaped content (%s) is never stored or sent", name)
	}
	if !byID {
		// The recipient must be a human user (machines are not addresses).
		if err := requireHumans(m.db, []string{req.To}, "to"); err != nil {
			return nil, err
		}
		if req.To == senderID {
			return nil, Fail(api.ErrCoreBadInput, "", "a direct message needs a different recipient")
		}
	}
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	// The address resolves inside the transaction, so a send racing the
	// group's deletion (CORE-404) or the sender's leaving (AUTH-403) is
	// refused, never stored.
	var convID string
	if byID {
		convID = req.ConversationID
		if err := memberTx(tx, convID, senderID, "sends to"); err != nil {
			return nil, err
		}
	} else if convID, err = findOrCreateDirectTx(tx, senderID, req.To); err != nil {
		return nil, err
	}
	if !m.allowSend(senderID, time.Now()) {
		return nil, Fail(api.ErrCoreTooMany, "", "message refused: %d messages per sender per %s", sendCap, sendWindow)
	}
	if req.ReplyTo != "" {
		var n int
		if err := tx.QueryRow(`SELECT COUNT(*) FROM messages WHERE id=?1 AND conversation_id=?2`,
			req.ReplyTo, convID).Scan(&n); err != nil {
			return nil, err
		}
		if n == 0 {
			return nil, Fail(api.ErrCoreNotFound, "", "reply_to message %s is not in this conversation", req.ReplyTo)
		}
	}
	id, err := NewID("msg_")
	if err != nil {
		return nil, err
	}
	now := Now()
	var about, reply any
	if req.AboutWI != "" {
		about = req.AboutWI
	}
	if req.ReplyTo != "" {
		reply = req.ReplyTo
	}
	res, err := tx.Exec(`INSERT INTO messages(id, conversation_id, sender_id, text, about_wi, reply_to, created_at)
		VALUES (?1,?2,?3,?4,?5,?6,?7)`, id, convID, senderID, req.Text, about, reply, now)
	if err != nil {
		return nil, err
	}
	seq, err := res.LastInsertId()
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return &api.Message{ID: id, Seq: seq, ConversationID: convID, SenderID: senderID,
		Text: req.Text, AboutWI: req.AboutWI, ReplyTo: req.ReplyTo, CreatedAt: now}, nil
}

// allowSend applies the rolling per-sender cap.
func (m *AdminManager) allowSend(senderID string, now time.Time) bool {
	m.floodMu.Lock()
	defer m.floodMu.Unlock()
	if m.flood == nil {
		m.flood = map[string][]time.Time{}
	}
	cutoff := now.Add(-sendWindow)
	list := m.flood[senderID]
	kept := list[:0]
	for _, at := range list {
		if at.After(cutoff) {
			kept = append(kept, at)
		}
	}
	if len(kept) >= sendCap {
		// Keep the rolling window intact: the refused request does not
		// reset it, so the cap stays a true 60 per sender per 60 s.
		m.flood[senderID] = kept
		return false
	}
	m.flood[senderID] = append(kept, now)
	return true
}

func findOrCreateDirectTx(tx *sql.Tx, a, b string) (string, error) {
	pair := []string{a, b}
	sort.Strings(pair)
	key := pair[0] + "\x00" + pair[1]
	var id string
	err := tx.QueryRow(`SELECT id FROM conversations WHERE direct_key=?1`, key).Scan(&id)
	if err == nil {
		return id, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return "", err
	}
	id, err = NewID("conv_")
	if err != nil {
		return "", err
	}
	now := Now()
	if _, err := tx.Exec(`INSERT INTO conversations(id, kind, direct_key, created_at)
		VALUES (?1,'direct',?2,?3)`, id, key, now); err != nil {
		return "", err
	}
	for _, u := range pair {
		if _, err := tx.Exec(`INSERT INTO conversation_members(conversation_id,user_id,delivered_seq,read_seq,joined_at)
			VALUES (?1,?2,0,0,?3)`, id, u, now); err != nil {
			return "", err
		}
	}
	return id, nil
}

// rowQuerier is the one read requireHumans needs: the database outside a
// transaction, the transaction inside one (the single writer connection
// must never be asked for a second statement while a transaction holds it).
type rowQuerier interface {
	QueryRow(query string, args ...any) *sql.Row
}

// requireHumans refuses (CORE-404) any id that names no existing human
// user: machines and unknown ids are never message addresses or members.
func requireHumans(q rowQuerier, ids []string, field string) error {
	for _, id := range ids {
		var kind string
		err := q.QueryRow(`SELECT kind FROM users WHERE id=?1`, id).Scan(&kind)
		if errors.Is(err, sql.ErrNoRows) || (err == nil && kind != "human") {
			return Fail(api.ErrCoreNotFound, "", "%s must name an existing human user (got %q)", field, id)
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// memberTx refuses, inside tx, an unknown conversation (CORE-404) and a
// caller who is not one of its members (AUTH-403, admins included: an
// admin writes only its own conversations).
func memberTx(tx *sql.Tx, convID, callerID, action string) error {
	var n int
	if err := tx.QueryRow(`SELECT COUNT(*) FROM conversations WHERE id=?1`, convID).Scan(&n); err != nil {
		return err
	}
	if n == 0 {
		return Fail(api.ErrCoreNotFound, "", "conversation %q", convID)
	}
	if err := tx.QueryRow(`SELECT COUNT(*) FROM conversation_members WHERE conversation_id=?1 AND user_id=?2`,
		convID, callerID).Scan(&n); err != nil {
		return err
	}
	if n == 0 {
		return Fail(api.ErrAuthForbidden, "", "only a member of conversation %s %s it", convID, action)
	}
	return nil
}

// groupInvitees answers the distinct listed user ids other than the
// caller, in first-listed order, refusing a blank id (CORE-400).
func groupInvitees(callerID string, ids []string) ([]string, error) {
	seen := map[string]bool{callerID: true}
	out := []string{}
	for _, id := range ids {
		if strings.TrimSpace(id) == "" {
			return nil, Fail(api.ErrCoreBadInput, "", "members carries a blank user id")
		}
		if !seen[id] {
			seen[id] = true
			out = append(out, id)
		}
	}
	return out, nil
}

// groupCreatorTx refuses, inside tx, what memberTx refuses, a direct
// conversation (CORE-400: a pair's two members and history are fixed)
// and a member other than the group's creator (AUTH-403).
func groupCreatorTx(tx *sql.Tx, convID, callerID, action string) error {
	if err := memberTx(tx, convID, callerID, action); err != nil {
		return err
	}
	var kind, creator string
	if err := tx.QueryRow(`SELECT kind, COALESCE(created_by,'') FROM conversations WHERE id=?1`, convID).
		Scan(&kind, &creator); err != nil {
		return err
	}
	if kind != api.ConversationKindGroup {
		return Fail(api.ErrCoreBadInput, "", "conversation %s is direct: only a group's creator %s it", convID, action)
	}
	if creator != callerID {
		return Fail(api.ErrAuthForbidden, "", "only the creator of group %s %s it", convID, action)
	}
	return nil
}

// joinGroupTx adds users to a group with both cursors at the group's
// newest message: a new member has no unread backlog and its machines
// are not handed the history as pending delivery.
func joinGroupTx(tx *sql.Tx, convID string, users []string, now string) error {
	var last int64
	if err := tx.QueryRow(`SELECT COALESCE(MAX(seq),0) FROM messages WHERE conversation_id=?1`, convID).Scan(&last); err != nil {
		return err
	}
	for _, u := range users {
		if _, err := tx.Exec(`INSERT INTO conversation_members(conversation_id,user_id,delivered_seq,read_seq,joined_at)
			VALUES (?1,?2,?3,?3,?4)`, convID, u, last, now); err != nil {
			return err
		}
	}
	return nil
}

// CreateGroup creates one named group conversation whose members are the
// caller (its creator) and the listed human users, and answers its row.
// The name is one trimmed line (blank or a control character: CORE-400;
// over GroupNameMaxBytes: CORE-413; secret-shaped: CORE-422). Ordinary
// groups need another member (CORE-400). All groups hold at most
// GroupMembersMax (CORE-413); a non-human invitee is CORE-404.
// Nothing is written on a refusal.
func (m *AdminManager) CreateGroup(callerID string, req api.CreateGroup) (*api.Conversation, error) {
	if strings.TrimSpace(callerID) == "" {
		return nil, Fail(api.ErrAuthUnauthorized, "", "caller required")
	}
	name := strings.TrimSpace(req.Name)
	if name == "" {
		return nil, Fail(api.ErrCoreBadInput, "", "a group needs a name")
	}
	if len(name) > api.GroupNameMaxBytes {
		return nil, Fail(api.ErrCoreTooLarge, "", "group name is %d bytes; the bound is %d", len(name), api.GroupNameMaxBytes)
	}
	if strings.ContainsFunc(name, unicode.IsControl) {
		return nil, Fail(api.ErrCoreBadInput, "", "a group name is one line without control characters")
	}
	if pat, hit := secretpat.Scan(name); hit {
		return nil, Fail(api.ErrCoreSecret, "", "group refused: secret-shaped name (%s) is never stored", pat)
	}
	invitees, err := groupInvitees(callerID, req.Members)
	if err != nil {
		return nil, err
	}
	if len(invitees) == 0 {
		// One human can run several stations without inviting anyone else to the project mailbox.
		var solo bool
		if project, ok := strings.CutPrefix(name, "agents:"); ok {
			err := m.db.QueryRow(`SELECT count(*) = 1 AND min(u.id) = ?1
				FROM projects p JOIN project_members pm ON pm.project_id=p.id
				JOIN users u ON u.id=pm.user_id WHERE p.name=?2 AND u.kind='human'`, callerID, project).Scan(&solo)
			if err != nil {
				return nil, err
			}
		}
		if !solo {
			return nil, Fail(api.ErrCoreBadInput, "", "a group needs at least one member besides its creator")
		}
	}
	if len(invitees)+1 > api.GroupMembersMax {
		return nil, Fail(api.ErrCoreTooLarge, "", "a group holds at most %d members (got %d)", api.GroupMembersMax, len(invitees)+1)
	}
	if err := requireHumans(m.db, invitees, "members"); err != nil {
		return nil, err
	}
	id, err := NewID("conv_")
	if err != nil {
		return nil, err
	}
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	now := Now()
	if _, err := tx.Exec(`INSERT INTO conversations(id, kind, name, created_by, created_at)
		VALUES (?1,'group',?2,?3,?4)`, id, name, callerID, now); err != nil {
		return nil, err
	}
	if err := joinGroupTx(tx, id, append([]string{callerID}, invitees...), now); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return m.conversationRow(callerID, id)
}

// AddGroupMembers adds human users to a group and answers its row. Only
// the group's creator, while still a member, adds: an unknown
// conversation is CORE-404, a non-member (an admin included) AUTH-403, a
// direct conversation CORE-400, another member AUTH-403, and only then a
// listed id that is no human user CORE-404. A listed user already in the
// group is skipped; a new member's cursors start at the group's newest
// message (joinGroupTx); the group stays within GroupMembersMax
// (CORE-413). Nothing is written on a refusal.
func (m *AdminManager) AddGroupMembers(callerID, convID string, req api.AddMembers) (*api.Conversation, error) {
	if len(req.Members) == 0 {
		return nil, Fail(api.ErrCoreBadInput, "", "members is required")
	}
	invitees, err := groupInvitees(callerID, req.Members)
	if err != nil {
		return nil, err
	}
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	if err := groupCreatorTx(tx, convID, callerID, "adds members to"); err != nil {
		return nil, err
	}
	if err := requireHumans(tx, invitees, "members"); err != nil {
		return nil, err
	}
	var count int
	if err := tx.QueryRow(`SELECT COUNT(*) FROM conversation_members WHERE conversation_id=?1`, convID).Scan(&count); err != nil {
		return nil, err
	}
	fresh := []string{}
	for _, u := range invitees {
		var n int
		if err := tx.QueryRow(`SELECT COUNT(*) FROM conversation_members WHERE conversation_id=?1 AND user_id=?2`,
			convID, u).Scan(&n); err != nil {
			return nil, err
		}
		if n == 0 {
			fresh = append(fresh, u)
		}
	}
	if count+len(fresh) > api.GroupMembersMax {
		return nil, Fail(api.ErrCoreTooLarge, "", "a group holds at most %d members (got %d)", api.GroupMembersMax, count+len(fresh))
	}
	if err := joinGroupTx(tx, convID, fresh, Now()); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return m.conversationRow(callerID, convID)
}

// LeaveGroup removes the caller from a group: its member row (and with it
// its cursors) goes, so it reads and writes the group no more; the
// group's messages stay. An unknown conversation is CORE-404, a
// non-member (an admin included) AUTH-403, a direct conversation
// CORE-400 (a pair's history cannot be left). The creator may leave too;
// the group then takes no new members and is deleted by nobody.
func (m *AdminManager) LeaveGroup(callerID, convID string) error {
	tx, err := m.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := memberTx(tx, convID, callerID, "leaves"); err != nil {
		return err
	}
	var kind string
	if err := tx.QueryRow(`SELECT kind FROM conversations WHERE id=?1`, convID).Scan(&kind); err != nil {
		return err
	}
	if kind != api.ConversationKindGroup {
		return Fail(api.ErrCoreBadInput, "", "conversation %s is direct: only a group can be left", convID)
	}
	if _, err := tx.Exec(`DELETE FROM conversation_members WHERE conversation_id=?1 AND user_id=?2`,
		convID, callerID); err != nil {
		return err
	}
	return tx.Commit()
}

// DeleteGroup deletes one group conversation for good — its messages, its
// member rows (cursors with them), then its row — in one transaction. Only
// its creator, while still a member, deletes: an unknown conversation is
// CORE-404, a non-member (an admin included) AUTH-403, a direct
// conversation CORE-400 (a pair's history is never deleted), another
// member AUTH-403. Nothing is written on a refusal.
func (m *AdminManager) DeleteGroup(callerID, convID string) error {
	tx, err := m.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := groupCreatorTx(tx, convID, callerID, "deletes"); err != nil {
		return err
	}
	// One statement takes every message: a reply_to never leaves its
	// conversation (Send checks it), so no reference outlives the delete.
	for _, q := range []string{
		`DELETE FROM messages WHERE conversation_id=?1`,
		`DELETE FROM conversation_members WHERE conversation_id=?1`,
		`DELETE FROM conversations WHERE id=?1`,
	} {
		if _, err := tx.Exec(q, convID); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// Conversation answers one conversation row the caller may read
// (conversationAccess): CORE-404 for an unknown id, AUTH-403 for anyone
// else.
func (m *AdminManager) Conversation(callerID, convID string, isAdmin bool) (*api.Conversation, error) {
	if err := m.conversationAccess(callerID, convID, isAdmin); err != nil {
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
// caller who may not read it (AUTH-403). A member reads; an admin also
// reads a direct conversation it is not in, but a group only as a member.
func (m *AdminManager) conversationAccess(callerID, convID string, isAdmin bool) error {
	var kind string
	err := m.db.QueryRow(`SELECT kind FROM conversations WHERE id=?1`, convID).Scan(&kind)
	if errors.Is(err, sql.ErrNoRows) {
		return Fail(api.ErrCoreNotFound, "", "conversation %q", convID)
	}
	if err != nil {
		return err
	}
	if isAdmin && kind == api.ConversationKindDirect {
		return nil
	}
	var n int
	if err := m.db.QueryRow(`SELECT COUNT(*) FROM conversation_members WHERE conversation_id=?1 AND user_id=?2`,
		convID, callerID).Scan(&n); err != nil {
		return err
	}
	if n == 0 {
		if kind == api.ConversationKindGroup {
			return Fail(api.ErrAuthForbidden, "", "group %s is visible to its members only (admins included)", convID)
		}
		return Fail(api.ErrAuthForbidden, "", "conversation %s is visible to its members and admins only", convID)
	}
	return nil
}

// Page answers one stable page of history (seq cursor, default 50/max 200).
func (m *AdminManager) Page(callerID, convID string, isAdmin bool, after, before int64, limit int) (*api.MessagePage, error) {
	if err := m.conversationAccess(callerID, convID, isAdmin); err != nil {
		return nil, err
	}
	if limit <= 0 {
		limit = defaultPageSize
	}
	if limit > maxPageSize {
		limit = maxPageSize
	}
	q := `SELECT id, seq, conversation_id, sender_id, text, COALESCE(about_wi,''), COALESCE(reply_to,''), created_at
		FROM messages WHERE conversation_id=?1`
	args := []any{convID}
	if after > 0 {
		q += ` AND seq>?2`
		args = append(args, after)
	} else if before > 0 {
		q += ` AND seq<?2`
		args = append(args, before)
	}
	// Backwards paging must take the n messages immediately below the
	// cursor, so it selects from the cursor downwards and is reversed into
	// the ascending page order the caller reads.
	order := "ASC"
	if before > 0 && after <= 0 {
		order = "DESC"
	}
	q += ` ORDER BY seq ` + order + ` LIMIT ?`
	args = append(args, limit)
	rows, err := m.db.Query(q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	page := &api.MessagePage{Messages: []api.Message{}, AfterSeq: after}
	for rows.Next() {
		var msg api.Message
		if err := rows.Scan(&msg.ID, &msg.Seq, &msg.ConversationID, &msg.SenderID, &msg.Text,
			&msg.AboutWI, &msg.ReplyTo, &msg.CreatedAt); err != nil {
			return nil, err
		}
		page.Messages = append(page.Messages, msg)
		if msg.Seq > page.LastSeq {
			page.LastSeq = msg.Seq
		}
	}
	if order == "DESC" {
		for i, j := 0, len(page.Messages)-1; i < j; i, j = i+1, j-1 {
			page.Messages[i], page.Messages[j] = page.Messages[j], page.Messages[i]
		}
	}
	return page, rows.Err()
}

// Get reads one message the caller may see.
func (m *AdminManager) Get(callerID, messageID string, isAdmin bool) (*api.Message, error) {
	var msg api.Message
	err := m.db.QueryRow(`SELECT id, seq, conversation_id, sender_id, text, COALESCE(about_wi,''), COALESCE(reply_to,''), created_at
		FROM messages WHERE id=?1`, messageID).
		Scan(&msg.ID, &msg.Seq, &msg.ConversationID, &msg.SenderID, &msg.Text, &msg.AboutWI, &msg.ReplyTo, &msg.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, Fail(api.ErrCoreNotFound, "", "message %q", messageID)
	}
	if err != nil {
		return nil, err
	}
	if err := m.conversationAccess(callerID, msg.ConversationID, isAdmin); err != nil {
		return nil, err
	}
	return &msg, nil
}

// ListConversations answers the conversations the caller may see (its
// own; an admin also every direct conversation, never a group it is not
// in) with member ids, the members' display names (member_names, exactly
// the members' scope), a group's name and creator, last seq and unread
// count. Unread counts only the other members' messages above the
// caller's read cursor; the caller's own messages never count.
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
		LEFT JOIN messages msg ON msg.conversation_id=c.id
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
		if c.LastSeq > reads[i] {
			if err := m.db.QueryRow(`SELECT COUNT(*) FROM messages
				WHERE conversation_id=?1 AND seq>?2 AND sender_id<>?3`,
				c.ID, reads[i], callerID).Scan(&c.Unread); err != nil {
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
// CORE-404 and a non-member (admin included) is AUTH-403.
func (m *AdminManager) Acknowledge(callerID string, req api.AckMessage) error {
	if req.Seq <= 0 {
		return Fail(api.ErrCoreBadInput, "", "seq must be a positive message sequence")
	}
	if err := m.conversationAccess(callerID, req.ConversationID, false); err != nil {
		return err
	}
	var last int64
	if err := m.db.QueryRow(`SELECT COALESCE(MAX(seq),0) FROM messages WHERE conversation_id=?1`,
		req.ConversationID).Scan(&last); err != nil {
		return err
	}
	if req.Seq > last {
		return Fail(api.ErrCoreBadInput, "", "seq %d is past the newest message %d", req.Seq, last)
	}
	_, err := m.db.Exec(`UPDATE conversation_members SET read_seq=?3
		WHERE conversation_id=?1 AND user_id=?2 AND read_seq<?3`,
		req.ConversationID, callerID, req.Seq)
	return err
}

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

// MessagesAboutWI answers every message anchored to one work item
// the stored about_wi string is compared against the
// work item's slug AND its id, because the sender wrote it raw (a slug
// such as `acme#12` or a `wi_` id). Historical rows match too — the
// anchor is never migrated. Anchoring makes the message visible to
// anyone who can see the ticket; the console detail is the only reader.
func (m *AdminManager) MessagesAboutWI(wiID, slug string) ([]api.Message, error) {
	rows, err := m.db.Query(`SELECT id, seq, conversation_id, sender_id, text,
		COALESCE(about_wi,''), COALESCE(reply_to,''), created_at
		FROM messages WHERE about_wi=?1 OR about_wi=?2 ORDER BY seq`, slug, wiID)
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
