package core

// Named group conversations: nobody but the members, an admin included, reads
// or writes one.

import (
	"database/sql"
	"strings"
	"unicode"

	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/secretpat"
)

// groupInvitees answers the distinct listed user ids other than the caller.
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

// groupCreatorTx refuses all but the group's creator while it is a member; a
// direct conversation too, as a pair's members and history are fixed.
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

// joinGroupTx starts both cursors at the group's newest message: what a new
// member sees starts after it (joinedAtSQL), with nothing unread.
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

// CreateGroup creates a group of the caller, its creator, and the listed human
// users.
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
		return nil, Fail(api.ErrCoreBadInput, "", "a group needs at least one member besides its creator")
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

// AddGroupMembers: only the group's creator adds. The creator is checked before
// the listed ids, so nobody else learns which ids exist; a listed user already
// in the group is skipped.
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

// RemoveGroupMember: only the group's creator removes; the member's messages
// stay.
func (m *AdminManager) RemoveGroupMember(callerID, convID, userID string) error {
	tx, err := m.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := groupCreatorTx(tx, convID, callerID, "removes members from"); err != nil {
		return err
	}
	res, err := tx.Exec(`DELETE FROM conversation_members WHERE conversation_id=?1 AND user_id=?2`, convID, userID)
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err != nil {
		return err
	} else if n == 0 {
		return Fail(api.ErrCoreNotFound, "", "user %q is not a member of group %s", userID, convID)
	}
	return tx.Commit()
}

// LeaveGroup removes the caller from a group; its messages stay. The creator
// may leave too; the group then takes no new members and nobody deletes it.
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

// DeleteGroup deletes one group conversation for good; only its creator may.
// The files of its images go once that is committed.
func (m *AdminManager) DeleteGroup(callerID, convID string) error {
	tx, err := m.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := groupCreatorTx(tx, convID, callerID, "deletes"); err != nil {
		return err
	}
	images, err := conversationImagesTx(tx, convID)
	if err != nil {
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
	if err := tx.Commit(); err != nil {
		return err
	}
	m.dropImages(images)
	return nil
}
