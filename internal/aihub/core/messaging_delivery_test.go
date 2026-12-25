package core

// messaging_delivery_test.go: the machine delivery cursor (PendingDelivery,
// MarkDelivered) beside the chat's own cases in messaging_test.go and
// messaging_group_test.go.

import (
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

// The delivery cursor advances per message, so a killed daemon replays at
// most the one message it had not delivered.
func TestDeliveryCursorAdvancesPerMessage(t *testing.T) {
	env := newEnv(t)
	u2, err := env.Admin.CreateUser("del-u2", "del2@example.com", "writer", "human")
	if err != nil {
		t.Fatal(err)
	}
	first, err := env.Admin.Send(env.UserID, api.SendMessage{To: u2.ID, Text: "first"})
	if err != nil {
		t.Fatal(err)
	}
	second, err := env.Admin.Send(env.UserID, api.SendMessage{To: u2.ID, Text: "second"})
	if err != nil {
		t.Fatal(err)
	}
	pending, err := env.Admin.PendingDelivery(u2.ID, 10)
	if err != nil || len(pending) != 2 {
		t.Fatalf("pending before delivery: %d %v", len(pending), err)
	}
	if err := env.Admin.MarkDelivered(u2.ID, api.AckMessage{ConversationID: first.ConversationID, Seq: first.Seq}); err != nil {
		t.Fatal(err)
	}
	pending, err = env.Admin.PendingDelivery(u2.ID, 10)
	if err != nil || len(pending) != 1 || pending[0].ID != second.ID {
		t.Fatalf("per-message delivery must leave exactly the undelivered one: %+v %v", pending, err)
	}
	// Delivery is idempotent and never moves backwards.
	if err := env.Admin.MarkDelivered(u2.ID, api.AckMessage{ConversationID: first.ConversationID, Seq: first.Seq}); err != nil {
		t.Fatal(err)
	}
	if err := env.Admin.MarkDelivered(u2.ID, api.AckMessage{ConversationID: first.ConversationID, Seq: second.Seq}); err != nil {
		t.Fatal(err)
	}
	if err := env.Admin.MarkDelivered(u2.ID, api.AckMessage{ConversationID: first.ConversationID, Seq: first.Seq}); err != nil {
		t.Fatal(err)
	}
	if pending, _ := env.Admin.PendingDelivery(u2.ID, 10); len(pending) != 0 {
		t.Fatalf("delivery cursor moved backwards: %+v", pending)
	}
}

// Delivery and read advance independently: a delivered message stays unread
// until its reader acknowledges it, and the feed replays nothing at or below
// the delivery cursor.
func TestDeliveryAndReadCursorsAreSplit(t *testing.T) {
	env := newEnv(t)
	u2, err := env.Admin.CreateUser("split-u2", "split2@example.com", "writer", "human")
	if err != nil {
		t.Fatal(err)
	}
	own, err := env.Admin.Send(env.UserID, api.SendMessage{To: u2.ID, Text: "own"})
	if err != nil {
		t.Fatal(err)
	}
	peerA, err := env.Admin.Send(u2.ID, api.SendMessage{To: env.UserID, Text: "peer-a"})
	if err != nil {
		t.Fatal(err)
	}
	peerB, err := env.Admin.Send(u2.ID, api.SendMessage{To: env.UserID, Text: "peer-b"})
	if err != nil {
		t.Fatal(err)
	}
	conv := own.ConversationID
	unreadOf := func(uid string) int {
		t.Helper()
		list, err := env.Admin.ListConversations(uid, false)
		if err != nil {
			t.Fatal(err)
		}
		for _, c := range list {
			if c.ID == conv {
				return c.Unread
			}
		}
		t.Fatalf("conversation %s is not in %s's member-only list", conv, uid)
		return -1
	}
	if got := unreadOf(env.UserID); got != 2 {
		t.Fatalf("unread = %d, want 2 (own message excluded)", got)
	}
	if got := unreadOf(u2.ID); got != 1 {
		t.Fatalf("peer unread = %d, want 1 (only the caller's own message)", got)
	}
	// Machine delivery advances only the delivery cursor.
	if err := env.Admin.MarkDelivered(env.UserID, api.AckMessage{ConversationID: conv, Seq: peerB.Seq}); err != nil {
		t.Fatal(err)
	}
	var delivered, read int64
	if err := env.DB.QueryRow(`SELECT delivered_seq, read_seq FROM conversation_members
		WHERE conversation_id=?1 AND user_id=?2`, conv, env.UserID).Scan(&delivered, &read); err != nil {
		t.Fatal(err)
	}
	if delivered != peerB.Seq || read != 0 {
		t.Fatalf("cursors = delivered %d / read %d, want %d / 0", delivered, read, peerB.Seq)
	}
	if got := unreadOf(env.UserID); got != 2 {
		t.Fatalf("delivery cleared unread: %d", got)
	}
	if pending, err := env.Admin.PendingDelivery(env.UserID, 10); err != nil || len(pending) != 0 {
		t.Fatalf("delivery is not replay-safe: %+v %v", pending, err)
	}
	// Acknowledging an older sequence leaves the newer one unread; a
	// repeated/backward ack is a successful no-op.
	if err := env.Admin.Acknowledge(env.UserID, api.AckMessage{ConversationID: conv, Seq: peerA.Seq}); err != nil {
		t.Fatal(err)
	}
	if got := unreadOf(env.UserID); got != 1 {
		t.Fatalf("unread after acking peer-a = %d, want 1", got)
	}
	if err := env.Admin.Acknowledge(env.UserID, api.AckMessage{ConversationID: conv, Seq: peerA.Seq}); err != nil {
		t.Fatalf("repeated ack must succeed: %v", err)
	}
	if err := env.Admin.Acknowledge(env.UserID, api.AckMessage{ConversationID: conv, Seq: own.Seq}); err != nil {
		t.Fatalf("backward ack must succeed: %v", err)
	}
	if got := unreadOf(env.UserID); got != 1 {
		t.Fatalf("backward ack moved the read cursor: unread %d", got)
	}
	if pending, err := env.Admin.PendingDelivery(env.UserID, 10); err != nil || len(pending) != 0 {
		t.Fatalf("acknowledgment changed the delivery feed: %+v %v", pending, err)
	}
}

// A group's members each have their own feed: the sender's own message is
// not in it, a newcomer's starts at the message after its joining, and a
// deleted group leaves nothing behind.
func TestGroupDeliveryStartsAtTheJoin(t *testing.T) {
	env := newEnv(t)
	u := groupUsers(t, env, "gp-alice", "gp-bob", "gp-carol", "gp-dave")
	alice, bob, carol, dave := u[0], u[1], u[2], u[3]
	g, err := env.Admin.CreateGroup(alice, api.CreateGroup{Name: "team", Members: []string{bob, carol}})
	if err != nil {
		t.Fatal(err)
	}
	first, err := env.Admin.Send(bob, api.SendMessage{ConversationID: g.ID, Text: "hello team"})
	if err != nil {
		t.Fatal(err)
	}
	if pending, err := env.Admin.PendingDelivery(carol, 10); err != nil || len(pending) != 1 || pending[0].ID != first.ID {
		t.Fatalf("carol's pending delivery: %+v %v", pending, err)
	}
	if pending, err := env.Admin.PendingDelivery(bob, 10); err != nil || len(pending) != 0 {
		t.Fatalf("the sender's own pending delivery: %+v %v", pending, err)
	}
	if _, err := env.Admin.AddGroupMembers(alice, g.ID, api.AddMembers{Members: []string{dave}}); err != nil {
		t.Fatal(err)
	}
	if pending, err := env.Admin.PendingDelivery(dave, 10); err != nil || len(pending) != 0 {
		t.Fatalf("newcomer pending delivery: %+v %v", pending, err)
	}
	next, err := env.Admin.Send(alice, api.SendMessage{ConversationID: g.ID, Text: "welcome"})
	if err != nil {
		t.Fatal(err)
	}
	if pending, err := env.Admin.PendingDelivery(dave, 10); err != nil || len(pending) != 1 || pending[0].ID != next.ID {
		t.Fatalf("newcomer pending after a new message: %+v %v", pending, err)
	}
	if err := env.Admin.DeleteGroup(alice, g.ID); err != nil {
		t.Fatal(err)
	}
	if pending, err := env.Admin.PendingDelivery(carol, 10); err != nil || len(pending) != 0 {
		t.Fatalf("carol's pending delivery after the delete: %+v %v", pending, err)
	}
}
