package server

// messaging_test.go: POST /api/v1/messages/ack, a Bearer route: it is not
// reachable without a key and moves the caller's own read cursor, forward
// only.

import (
	"net/http"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

func TestMessagingAckRoute(t *testing.T) {
	e := newSrvEnv(t)
	alice, err := e.admin.CreateUser("route-alice", "route-alice@example.com", "writer", "human")
	if err != nil {
		t.Fatal(err)
	}
	bob, err := e.admin.CreateUser("route-bob", "route-bob@example.com", "writer", "human")
	if err != nil {
		t.Fatal(err)
	}
	aliceKey, err := e.admin.CreateAPIKey(alice.ID, "route-alice", "")
	if err != nil {
		t.Fatal(err)
	}
	bobKey, err := e.admin.CreateAPIKey(bob.ID, "route-bob", "")
	if err != nil {
		t.Fatal(err)
	}

	var sent api.Message
	if code, raw := e.do(t, "POST", "/api/v1/messages", bobKey.Plain,
		api.SendMessage{To: alice.ID, Text: "hello"}, &sent); code != http.StatusOK {
		t.Fatalf("send: %d %s", code, raw)
	}

	if code, _ := e.do(t, "POST", "/api/v1/messages/ack", "",
		api.AckMessage{ConversationID: sent.ConversationID, Seq: sent.Seq}, nil); code != http.StatusUnauthorized {
		t.Fatalf("ack without a key: %d", code)
	}

	// The ack route moves the read cursor, forward only, and refuses a
	// sequence past the newest message with CORE-400.
	if code, raw := e.do(t, "POST", "/api/v1/messages/ack", aliceKey.Plain,
		api.AckMessage{ConversationID: sent.ConversationID, Seq: sent.Seq + 1}, nil); code != http.StatusBadRequest {
		t.Fatalf("ack past newest: %d %s", code, raw)
	}
	if code, raw := e.do(t, "POST", "/api/v1/messages/ack", aliceKey.Plain,
		api.AckMessage{ConversationID: sent.ConversationID, Seq: sent.Seq}, nil); code != http.StatusOK {
		t.Fatalf("ack: %d %s", code, raw)
	}
	var read int64
	if err := e.db.QueryRow(`SELECT read_seq FROM conversation_members
		WHERE conversation_id=?1 AND user_id=?2`, sent.ConversationID, alice.ID).Scan(&read); err != nil {
		t.Fatal(err)
	}
	if read != sent.Seq {
		t.Fatalf("alice read cursor after ack = %d, want %d", read, sent.Seq)
	}
	if list, err := e.admin.ListConversations(alice.ID, false); err != nil || len(list) != 1 || list[0].Unread != 0 {
		t.Fatalf("ack did not clear unread: %+v %v", list, err)
	}
}
