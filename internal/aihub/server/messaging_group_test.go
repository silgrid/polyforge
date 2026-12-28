package server

import (
	"encoding/json"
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

func TestGroupRoutes(t *testing.T) {
	e := newSrvEnv(t)
	p := groupPeers(t, e, "rg-alice", "rg-bob", "rg-carol", "rg-dave")
	alice, bob, carol, dave := p[0], p[1], p[2], p[3]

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

	for _, path := range []string{"/api/v1/conversations/" + g.ID, "/api/v1/conversations/" + g.ID + "/messages", "/api/v1/messages/" + sent.ID} {
		if code, raw := e.do(t, "GET", path, e.key, nil, nil); code != http.StatusForbidden || !strings.Contains(string(raw), api.ErrAuthForbidden) {
			t.Fatalf("admin non-member GET %s: %d %s", path, code, raw)
		}
	}
	if code, raw := e.do(t, "GET", "/api/v1/conversations", e.key, nil, nil); code != http.StatusOK || strings.Contains(string(raw), g.ID) {
		t.Fatalf("admin list carries a group it is not in: %d %s", code, raw)
	}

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
	row = api.Conversation{}
	if code, raw := e.do(t, "GET", "/api/v1/conversations/"+g.ID, dave.key, nil, &row); code != http.StatusOK || row.Unread != 0 || row.LastSeq != 0 {
		t.Fatalf("newcomer row: %d %s", code, raw)
	}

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

func TestChatRemoveMember(t *testing.T) {
	e := newSrvEnv(t)
	p := groupPeers(t, e, "rm-alice", "rm-bob", "rm-carol", "rm-dave")
	alice, bob, carol, dave := p[0], p[1], p[2], p[3]
	var g, row api.Conversation
	if code, raw := e.do(t, "POST", "/api/v1/conversations", alice.key,
		api.CreateGroup{Name: "removal", Members: []string{bob.id, carol.id}}, &g); code != http.StatusOK {
		t.Fatalf("create: %d %s", code, raw)
	}
	send := func(who groupPeer, req api.SendMessage, want int) api.Message {
		t.Helper()
		var m api.Message
		if code, raw := e.do(t, "POST", "/api/v1/messages", who.key, req, &m); code != want {
			t.Fatalf("send: %d %s, want %d", code, raw, want)
		}
		return m
	}
	history := func(who groupPeer) string {
		t.Helper()
		var page api.MessagePage
		if code, raw := e.do(t, "GET", "/api/v1/conversations/"+g.ID+"/messages", who.key, nil, &page); code != http.StatusOK {
			t.Fatalf("history: %d %s", code, raw)
		}
		var texts []string
		for _, m := range page.Messages {
			texts = append(texts, m.Text)
		}
		return strings.Join(texts, " | ")
	}
	written := send(carol, api.SendMessage{ConversationID: g.ID, Text: "from carol"}, http.StatusOK)
	direct := send(alice, api.SendMessage{To: carol.id, Text: "direct"}, http.StatusOK)

	const stepCredential = "abababababababababababababababab"
	pub, priv := machineKey(t)
	e.registerSigned(t, e.key, "m-step", pub, priv)
	leaseClaim(t, e, createExecWIOverHTTP(t, e, "a step's ticket"), "m-step", stepCredential, e.key)
	member := func(conv, user string) string { return "/api/v1/conversations/" + conv + "/members/" + user }
	for _, c := range []struct {
		name, key, path string
		status          int
		code            string
	}{
		{"no key", "", member(g.ID, carol.id), http.StatusUnauthorized, api.ErrAuthUnauthorized},
		{"a step's credential", stepCredential, member(g.ID, carol.id), http.StatusUnauthorized, api.ErrAuthUnauthorized},
		{"another member", bob.key, member(g.ID, carol.id), http.StatusForbidden, api.ErrAuthForbidden},
		{"the member itself", carol.key, member(g.ID, carol.id), http.StatusForbidden, api.ErrAuthForbidden},
		{"a non-member", dave.key, member(g.ID, carol.id), http.StatusForbidden, api.ErrAuthForbidden},
		{"an admin who is no member", e.key, member(g.ID, carol.id), http.StatusForbidden, api.ErrAuthForbidden},
		{"an unknown group", alice.key, member("conv_nope", carol.id), http.StatusNotFound, api.ErrCoreNotFound},
		{"a direct conversation", alice.key, member(direct.ConversationID, carol.id), http.StatusBadRequest, api.ErrCoreBadInput},
		{"somebody not in the group", alice.key, member(g.ID, dave.id), http.StatusNotFound, api.ErrCoreNotFound},
	} {
		if code, raw := e.do(t, "DELETE", c.path, c.key, nil, nil); code != c.status || !strings.Contains(string(raw), c.code) {
			t.Fatalf("removal by %s: %d %s, want %d %s", c.name, code, raw, c.status, c.code)
		}
	}
	if code, raw := e.do(t, "GET", "/api/v1/conversations/"+g.ID, alice.key, nil, &row); code != http.StatusOK || len(row.Members) != 3 {
		t.Fatalf("after the refusals: %d %s", code, raw)
	}

	var ok map[string]any
	if code, raw := e.do(t, "DELETE", member(g.ID, carol.id), alice.key, nil, &ok); code != http.StatusOK || ok["ok"] != true {
		t.Fatalf("the creator removes carol: %d %s", code, raw)
	}
	row = api.Conversation{}
	if code, raw := e.do(t, "GET", "/api/v1/conversations/"+g.ID, bob.key, nil, &row); code != http.StatusOK || len(row.Members) != 2 || row.MemberNames[carol.id] != "" {
		t.Fatalf("the group without carol: %d %s", code, raw)
	}
	if got := history(bob); got != "from carol" {
		t.Fatalf("the others read %q, want what carol wrote", got)
	}
	send(carol, api.SendMessage{ConversationID: g.ID, Text: "still here?"}, http.StatusForbidden)
	for _, path := range []string{"/api/v1/conversations/" + g.ID, "/api/v1/conversations/" + g.ID + "/messages", "/api/v1/messages/" + written.ID} {
		if code, raw := e.do(t, "GET", path, carol.key, nil, nil); code != http.StatusForbidden {
			t.Fatalf("carol reads %s after her removal: %d %s", path, code, raw)
		}
	}
	var list api.ConversationsAnswer
	if code, raw := e.do(t, "GET", "/api/v1/conversations", carol.key, nil, &list); code != http.StatusOK ||
		len(list.Conversations) != 1 || list.Conversations[0].ID != direct.ConversationID {
		t.Fatalf("carol's list after her removal: %d %s", code, raw)
	}
	if code, raw := e.do(t, "DELETE", member(g.ID, carol.id), alice.key, nil, nil); code != http.StatusNotFound {
		t.Fatalf("a second removal: %d %s", code, raw)
	}

	if code, raw := e.do(t, "POST", "/api/v1/conversations/"+g.ID+"/members", alice.key,
		api.AddMembers{Members: []string{carol.id}}, nil); code != http.StatusOK {
		t.Fatalf("adding carol back: %d %s", code, raw)
	}
	send(bob, api.SendMessage{ConversationID: g.ID, Text: "welcome back"}, http.StatusOK)
	if got := history(carol); got != "welcome back" {
		t.Fatalf("carol reads %q after her return, want only what came after it", got)
	}
}

func TestGroupSlackSwitch(t *testing.T) {
	e := newSrvEnv(t)
	p := groupPeers(t, e, "sw-alice", "sw-bob", "sw-carol", "sw-dave")
	alice, bob, carol, dave := p[0], p[1], p[2], p[3]
	do := func(want int, who groupPeer, method, path string, body, out any) string {
		t.Helper()
		code, raw := e.do(t, method, "/api/v1/"+path, who.key, body, out)
		if code != want {
			t.Fatalf("%s %s: %d %s, want %d", method, path, code, raw, want)
		}
		return string(raw)
	}
	var g api.Conversation
	do(200, alice, "POST", "conversations", api.CreateGroup{Name: "switch", Members: []string{bob.id, carol.id}}, &g)
	shown := func(who groupPeer) string {
		t.Helper()
		var one api.Conversation
		var list api.ConversationsAnswer
		do(200, who, "GET", "conversations/"+g.ID, nil, &one)
		do(200, who, "GET", "conversations", nil, &list)
		if len(list.Conversations) != 1 || list.Conversations[0].Slack != one.Slack {
			t.Fatalf("the list %+v differs from %+v", list.Conversations, one)
		}
		return one.Slack
	}
	for _, who := range []groupPeer{alice, bob} {
		if _, err := e.srv.Slack.Bind(who.id, "U"+who.id); err != nil {
			t.Fatal(err)
		}
	}
	if raw := do(200, carol, "GET", "conversations", nil, nil); strings.Contains(raw, "slack") {
		t.Fatalf("somebody without Slack sees %s", raw)
	}
	set := func(want int, who groupPeer, conv string, body any) {
		t.Helper()
		do(want, who, "PUT", "conversations/"+conv+"/slack", body, nil)
	}
	set(200, bob, g.ID, api.GroupSlack{On: false})
	if a, b := shown(alice), shown(bob); a != api.SlackOn || b != api.SlackOff {
		t.Fatalf("after bob turned his off: alice %q, bob %q", a, b)
	}
	set(200, bob, g.ID, api.GroupSlack{On: true})
	if got := shown(bob); got != api.SlackOn {
		t.Fatalf("on again: %q", got)
	}
	set(200, bob, g.ID, api.GroupSlack{On: false})
	do(200, bob, "POST", "conversations/"+g.ID+"/leave", nil, nil)
	do(200, alice, "POST", "conversations/"+g.ID+"/members", api.AddMembers{Members: []string{bob.id}}, nil)
	if got := shown(bob); got != api.SlackOn {
		t.Fatalf("after joining anew: %q", got)
	}

	set(http.StatusUnauthorized, groupPeer{}, g.ID, api.GroupSlack{})
	set(http.StatusForbidden, dave, g.ID, api.GroupSlack{})
	set(http.StatusNotFound, bob, "conv_nope", api.GroupSlack{})
	set(http.StatusBadRequest, bob, g.ID, map[string]any{"on": false, "user": alice.id})
	var direct api.Message
	do(200, alice, "POST", "messages", api.SendMessage{To: bob.id, Text: "direct"}, &direct)
	set(http.StatusBadRequest, bob, direct.ConversationID, api.GroupSlack{})
}
