package server

// messaging_group_test.go: the group conversation HTTP face
// (polyforge#288). POST /api/v1/conversations creates a group, GET
// /api/v1/conversations/{id} reads one row, POST .../members adds (the
// creator only), POST .../leave leaves, DELETE /api/v1/conversations/{id}
// deletes a group (its creator only), and POST /api/v1/messages takes a
// conversation_id address. Every route needs a key; a non-member — an
// admin included, for a group — is AUTH-403 and an unknown conversation
// CORE-404; a direct row's wire shape gains no key.

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

type groupPeer struct{ id, key string }

func groupPeers(t *testing.T, e *srvEnv, labels ...string) []groupPeer {
	t.Helper()
	out := make([]groupPeer, len(labels))
	for i, l := range labels {
		u, err := e.admin.CreateUser(l, l+"@example.com", "writer", "human")
		if err != nil {
			t.Fatal(err)
		}
		k, err := e.admin.CreateAPIKey(u.ID, l, "")
		if err != nil {
			t.Fatal(err)
		}
		out[i] = groupPeer{u.ID, k.Plain}
	}
	return out
}

func TestSoloProjectMailboxRoundTrip(t *testing.T) {
	e := newSrvEnv(t)
	var group api.Conversation
	if code, raw := e.do(t, "POST", "/api/v1/conversations", e.key, api.CreateGroup{Name: "agents:alpha"}, &group); code != http.StatusOK {
		t.Fatalf("create: %d %s", code, raw)
	}
	for i, text := range []string{`{"to":"owner@west","text":"Ready?"}`, `{"to":"butler:local/alpha@east","text":"Yes"}`} {
		body := api.SendMessage{ConversationID: group.ID, Text: text}
		if code, raw := e.do(t, "POST", "/api/v1/messages", e.key, body, nil); code != http.StatusOK {
			t.Fatalf("send: %d %s", code, raw)
		}
		var page api.MessagePage
		path := fmt.Sprintf("/api/v1/conversations/%s/messages?after=%d", group.ID, i)
		if code, _ := e.do(t, "GET", path, e.key, nil, &page); code != http.StatusOK || len(page.Messages) != 1 || page.Messages[0].Text != text {
			t.Fatalf("read: %d %+v", code, page)
		}
	}
	var list api.ConversationsAnswer
	if code, _ := e.do(t, "GET", "/api/v1/conversations", e.key, nil, &list); code != http.StatusOK || len(list.Conversations) != 1 {
		t.Fatalf("expected one conversation, got %d: %+v", code, list)
	}
	g := list.Conversations[0]
	if g.Name != "agents:alpha" || g.Kind != api.ConversationKindGroup || len(g.Members) != 1 || g.Members[0] != e.adminID || g.LastSeq != 2 {
		t.Fatalf("wrong mailbox conversation: %+v", g)
	}
}

func TestGroupRoutes(t *testing.T) {
	e := newSrvEnv(t)
	p := groupPeers(t, e, "rg-alice", "rg-bob", "rg-carol", "rg-dave")
	alice, bob, carol, dave := p[0], p[1], p[2], p[3]

	// Create: no key is 401, an unknown body field 400, then the row.
	body := api.CreateGroup{Name: "route team", Members: []string{bob.id, carol.id}}
	if code, _ := e.do(t, "POST", "/api/v1/conversations", "", body, nil); code != http.StatusUnauthorized {
		t.Fatalf("create without a key: %d", code)
	}
	if code, raw := e.do(t, "POST", "/api/v1/conversations", alice.key,
		map[string]any{"name": "x", "members": []string{bob.id}, "owner": alice.id}, nil); code != http.StatusBadRequest {
		t.Fatalf("create with an unknown field: %d %s", code, raw)
	}
	var g api.Conversation
	if code, raw := e.do(t, "POST", "/api/v1/conversations", alice.key, body, &g); code != http.StatusOK {
		t.Fatalf("create: %d %s", code, raw)
	}
	if g.Kind != api.ConversationKindGroup || g.Name != "route team" || g.CreatedBy != alice.id || len(g.Members) != 3 {
		t.Fatalf("created row = %+v", g)
	}
	if code, raw := e.do(t, "POST", "/api/v1/conversations", alice.key,
		api.CreateGroup{Name: "y", Members: []string{"usr_nobody"}}, nil); code != http.StatusNotFound {
		t.Fatalf("create with an unknown member: %d %s", code, raw)
	}

	// Send by conversation_id: a member 200, a non-member 403.
	var sent api.Message
	if code, raw := e.do(t, "POST", "/api/v1/messages", bob.key,
		api.SendMessage{ConversationID: g.ID, Text: "hi all"}, &sent); code != http.StatusOK || sent.ConversationID != g.ID {
		t.Fatalf("member send: %d %s", code, raw)
	}
	if code, raw := e.do(t, "POST", "/api/v1/messages", dave.key,
		api.SendMessage{ConversationID: g.ID, Text: "intruder"}, nil); code != http.StatusForbidden || !strings.Contains(string(raw), api.ErrAuthForbidden) {
		t.Fatalf("non-member send: %d %s", code, raw)
	}
	if code, raw := e.do(t, "POST", "/api/v1/messages", bob.key,
		api.SendMessage{To: alice.id, ConversationID: g.ID, Text: "both"}, nil); code != http.StatusBadRequest {
		t.Fatalf("both addresses: %d %s", code, raw)
	}

	// Read faces: member 200, non-member 403, unknown 404.
	for _, path := range []string{"/api/v1/conversations/" + g.ID, "/api/v1/conversations/" + g.ID + "/messages", "/api/v1/messages/" + sent.ID} {
		if code, raw := e.do(t, "GET", path, carol.key, nil, nil); code != http.StatusOK {
			t.Fatalf("member GET %s: %d %s", path, code, raw)
		}
		if code, raw := e.do(t, "GET", path, dave.key, nil, nil); code != http.StatusForbidden {
			t.Fatalf("non-member GET %s: %d %s", path, code, raw)
		}
	}
	if code, _ := e.do(t, "GET", "/api/v1/conversations/conv_nope", alice.key, nil, nil); code != http.StatusNotFound {
		t.Fatalf("unknown conversation: %d", code)
	}
	var row api.Conversation
	if code, raw := e.do(t, "GET", "/api/v1/conversations/"+g.ID, carol.key, nil, &row); code != http.StatusOK || row.Unread != 1 || row.LastSeq != sent.Seq {
		t.Fatalf("carol's row: %d %s", code, raw)
	}

	// An admin who is no member reads none of the group's faces and its
	// list leaves the group out.
	for _, path := range []string{"/api/v1/conversations/" + g.ID, "/api/v1/conversations/" + g.ID + "/messages", "/api/v1/messages/" + sent.ID} {
		if code, raw := e.do(t, "GET", path, e.key, nil, nil); code != http.StatusForbidden || !strings.Contains(string(raw), api.ErrAuthForbidden) {
			t.Fatalf("admin non-member GET %s: %d %s", path, code, raw)
		}
	}
	if code, raw := e.do(t, "GET", "/api/v1/conversations", e.key, nil, nil); code != http.StatusOK || strings.Contains(string(raw), g.ID) {
		t.Fatalf("admin list carries a group it is not in: %d %s", code, raw)
	}

	// Add: the creator only — no key 401, an unknown body field 400,
	// another member, a non-member admin 403, an unknown conversation 404.
	add := api.AddMembers{Members: []string{dave.id}}
	members := "/api/v1/conversations/" + g.ID + "/members"
	if code, _ := e.do(t, "POST", members, "", add, nil); code != http.StatusUnauthorized {
		t.Fatalf("add without a key: %d", code)
	}
	if code, raw := e.do(t, "POST", members, alice.key,
		map[string]any{"members": []string{dave.id}, "user": dave.id}, nil); code != http.StatusBadRequest {
		t.Fatalf("add with an unknown field: %d %s", code, raw)
	}
	for _, k := range []string{bob.key, dave.key, e.key} {
		if code, raw := e.do(t, "POST", members, k, add, nil); code != http.StatusForbidden || !strings.Contains(string(raw), api.ErrAuthForbidden) {
			t.Fatalf("add by a non-creator: %d %s", code, raw)
		}
	}
	if code, _ := e.do(t, "POST", "/api/v1/conversations/conv_nope/members", alice.key, add, nil); code != http.StatusNotFound {
		t.Fatalf("unknown add: %d", code)
	}
	if code, raw := e.do(t, "POST", members, alice.key, add, &row); code != http.StatusOK || len(row.Members) != 4 || row.MemberNames[dave.id] != "rg-dave" {
		t.Fatalf("creator add: %d %s", code, raw)
	}
	// The newcomer starts at the newest message: nothing unread.
	row = api.Conversation{} // unread is omitempty: decode into a fresh row
	if code, raw := e.do(t, "GET", "/api/v1/conversations/"+g.ID, dave.key, nil, &row); code != http.StatusOK || row.Unread != 0 || row.LastSeq != sent.Seq {
		t.Fatalf("newcomer row: %d %s", code, raw)
	}

	// Leave: no key 401, a non-member admin 403; then the leaver reads and
	// writes no more and the others keep the group.
	leave := "/api/v1/conversations/" + g.ID + "/leave"
	if code, _ := e.do(t, "POST", leave, "", nil, nil); code != http.StatusUnauthorized {
		t.Fatalf("leave without a key: %d", code)
	}
	if code, raw := e.do(t, "POST", leave, e.key, nil, nil); code != http.StatusForbidden || !strings.Contains(string(raw), api.ErrAuthForbidden) {
		t.Fatalf("admin non-member leave: %d %s", code, raw)
	}
	var left map[string]any
	if code, raw := e.do(t, "POST", leave, carol.key, nil, &left); code != http.StatusOK || left["ok"] != true {
		t.Fatalf("leave: %d %s", code, raw)
	}
	if code, _ := e.do(t, "GET", "/api/v1/conversations/"+g.ID+"/messages", carol.key, nil, nil); code != http.StatusForbidden {
		t.Fatalf("read after leaving: %d", code)
	}
	if code, _ := e.do(t, "POST", leave, carol.key, nil, nil); code != http.StatusForbidden {
		t.Fatalf("second leave: %d", code)
	}
	if code, raw := e.do(t, "GET", "/api/v1/conversations/"+g.ID, alice.key, nil, &row); code != http.StatusOK || len(row.Members) != 3 {
		t.Fatalf("after carol left: %d %s", code, raw)
	}

	// Delete: the creator only; no key 401, another member, a non-member
	// and a non-member admin 403, an unknown conversation 404.
	if code, _ := e.do(t, "DELETE", "/api/v1/conversations/"+g.ID, "", nil, nil); code != http.StatusUnauthorized {
		t.Fatalf("delete without a key: %d", code)
	}
	for _, k := range []string{bob.key, dave.key, e.key} {
		if code, raw := e.do(t, "DELETE", "/api/v1/conversations/"+g.ID, k, nil, nil); code != http.StatusForbidden {
			t.Fatalf("delete by a non-creator: %d %s", code, raw)
		}
	}
	if code, _ := e.do(t, "DELETE", "/api/v1/conversations/conv_nope", alice.key, nil, nil); code != http.StatusNotFound {
		t.Fatalf("unknown delete: %d", code)
	}
	doomed := g
	if code, raw := e.do(t, "POST", "/api/v1/conversations", alice.key, body, &g); code != http.StatusOK {
		t.Fatalf("second create: %d %s", code, raw)
	}
	var ok map[string]any
	if code, raw := e.do(t, "DELETE", "/api/v1/conversations/"+doomed.ID, alice.key, nil, &ok); code != http.StatusOK || ok["ok"] != true {
		t.Fatalf("creator delete: %d %s", code, raw)
	}
	for _, path := range []string{"/api/v1/conversations/" + doomed.ID, "/api/v1/conversations/" + doomed.ID + "/messages", "/api/v1/messages/" + sent.ID} {
		if code, raw := e.do(t, "GET", path, bob.key, nil, nil); code != http.StatusNotFound {
			t.Fatalf("GET %s after the delete: %d %s", path, code, raw)
		}
	}
	if code, _ := e.do(t, "DELETE", "/api/v1/conversations/"+doomed.ID, alice.key, nil, nil); code != http.StatusNotFound {
		t.Fatalf("second delete: %d", code)
	}
	if code, raw := e.do(t, "POST", "/api/v1/messages", bob.key,
		api.SendMessage{ConversationID: g.ID, Text: "in the new group"}, nil); code != http.StatusOK {
		t.Fatalf("send to the second group: %d %s", code, raw)
	}

	// The list: the deleted group is gone, the live group row carries its
	// name and creator; a direct row's wire shape gains no key.
	if code, raw := e.do(t, "POST", "/api/v1/messages", alice.key, api.SendMessage{To: bob.id, Text: "direct"}, nil); code != http.StatusOK {
		t.Fatalf("direct send: %d %s", code, raw)
	}
	code, raw := e.do(t, "GET", "/api/v1/conversations", alice.key, nil, nil)
	if code != http.StatusOK {
		t.Fatalf("list: %d %s", code, raw)
	}
	var list struct {
		Conversations []map[string]any `json:"conversations"`
	}
	if err := json.Unmarshal(raw, &list); err != nil || len(list.Conversations) != 2 {
		t.Fatalf("list answer: %v %s", err, raw)
	}
	for _, c := range list.Conversations {
		switch c["kind"] {
		case "group":
			if c["name"] != "route team" || c["created_by"] != alice.id || c["unread"] != float64(1) {
				t.Fatalf("group row = %v", c)
			}
		case "direct":
			if _, has := c["name"]; has {
				t.Fatalf("a direct row grew a name key: %v", c)
			}
			if _, has := c["created_by"]; has {
				t.Fatalf("a direct row grew a created_by key: %v", c)
			}
		default:
			t.Fatalf("unexpected row %v", c)
		}
	}
}
