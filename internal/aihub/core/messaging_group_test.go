package core

import (
	"fmt"
	"strings"
	"sync"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

func groupUsers(t *testing.T, env *testEnv, labels ...string) []string {
	t.Helper()
	out := make([]string, len(labels))
	for i, l := range labels {
		u, err := env.Admin.CreateUser(l, l+"@example.com", "writer", "human")
		if err != nil {
			t.Fatal(err)
		}
		out[i] = u.ID
	}
	return out
}

func TestGroupCreateRefusalsWriteNothing(t *testing.T) {
	env := newEnv(t)
	u := groupUsers(t, env, "gc-alice", "gc-bob")
	machine, err := env.Admin.CreateUser("gc-machine", "gc-machine@example.com", "writer", "machine")
	if err != nil {
		t.Fatal(err)
	}
	many := []string{}
	for i := 0; i < api.GroupMembersMax; i++ {
		many = append(many, groupUsers(t, env, fmt.Sprintf("gc-many-%d", i))[0])
	}
	for _, c := range []struct {
		name string
		req  api.CreateGroup
		code string
	}{
		{"blank name", api.CreateGroup{Name: "  ", Members: []string{u[1]}}, api.ErrCoreBadInput},
		{"long name", api.CreateGroup{Name: strings.Repeat("n", api.GroupNameMaxBytes+1), Members: []string{u[1]}}, api.ErrCoreTooLarge},
		{"two-line name", api.CreateGroup{Name: "a\nb", Members: []string{u[1]}}, api.ErrCoreBadInput},
		{"secret name", api.CreateGroup{Name: "key pf_k1_ABCDEFGHIJKLMNOP", Members: []string{u[1]}}, api.ErrCoreSecret},
		{"no members", api.CreateGroup{Name: "g"}, api.ErrCoreBadInput},
		{"only the creator", api.CreateGroup{Name: "g", Members: []string{u[0], u[0]}}, api.ErrCoreBadInput},
		{"blank member", api.CreateGroup{Name: "g", Members: []string{u[1], " "}}, api.ErrCoreBadInput},
		{"unknown member", api.CreateGroup{Name: "g", Members: []string{u[1], "usr_nobody"}}, api.ErrCoreNotFound},
		{"machine member", api.CreateGroup{Name: "g", Members: []string{machine.ID}}, api.ErrCoreNotFound},
		{"over the member bound", api.CreateGroup{Name: "g", Members: many}, api.ErrCoreTooLarge},
	} {
		if _, err := env.Messages.CreateGroup(u[0], c.req); !IsCode(err, c.code) {
			t.Fatalf("%s: got %v, want %s", c.name, err, c.code)
		}
	}
	if n := countOf(t, env, "SELECT COUNT(*) FROM conversations"); n != 0 {
		t.Fatalf("refused creates wrote %d conversation(s)", n)
	}
	if n := countOf(t, env, "SELECT COUNT(*) FROM conversation_members"); n != 0 {
		t.Fatalf("refused creates wrote %d member row(s)", n)
	}

	// The bound counts the creator.
	g, err := env.Messages.CreateGroup(u[0], api.CreateGroup{Name: " full ", Members: append([]string{u[0]}, many[:api.GroupMembersMax-1]...)})
	if err != nil {
		t.Fatalf("a group at the bound: %v", err)
	}
	if len(g.Members) != api.GroupMembersMax || g.Name != "full" || g.CreatedBy != u[0] || g.Kind != api.ConversationKindGroup {
		t.Fatalf("group row = %+v", g)
	}
	members := countOf(t, env, "SELECT COUNT(*) FROM conversation_members")
	if _, err := env.Messages.AddGroupMembers(u[0], g.ID, api.AddMembers{Members: []string{u[1]}}); !IsCode(err, api.ErrCoreTooLarge) {
		t.Fatalf("adding past the bound: %v, want CORE-413", err)
	}
	if got := countOf(t, env, "SELECT COUNT(*) FROM conversation_members"); got != members {
		t.Fatalf("a refused add wrote member rows: %d -> %d", members, got)
	}
}

func TestGroupMembershipGatesEveryWrite(t *testing.T) {
	env := newEnv(t)
	u := groupUsers(t, env, "gm-alice", "gm-bob", "gm-carol", "gm-dave")
	alice, bob, carol, dave := u[0], u[1], u[2], u[3]
	g, err := env.Messages.CreateGroup(alice, api.CreateGroup{Name: "team", Members: []string{bob, carol, bob}})
	if err != nil {
		t.Fatal(err)
	}
	if len(g.Members) != 3 || len(g.MemberNames) != 3 || g.MemberNames[bob] != "gm-bob" || g.LastSeq != 0 || g.Unread != 0 {
		t.Fatalf("created group row = %+v", g)
	}
	first, err := env.Messages.Send(bob, api.SendMessage{ConversationID: g.ID, Text: "hello team"})
	if err != nil || first.ConversationID != g.ID {
		t.Fatalf("member send: %+v %v", first, err)
	}
	if row, err := env.Messages.Conversation(carol, g.ID, false); err != nil || row.Unread != 1 || row.LastSeq != first.Seq {
		t.Fatalf("carol's row: %+v %v", row, err)
	}

	before := countOf(t, env, "SELECT COUNT(*) FROM messages")
	if _, err := env.Messages.Send(dave, api.SendMessage{ConversationID: g.ID, Text: "let me in"}); !IsCode(err, api.ErrAuthForbidden) {
		t.Fatalf("non-member send: %v, want AUTH-403", err)
	}
	if got := countOf(t, env, "SELECT COUNT(*) FROM messages"); got != before {
		t.Fatalf("a refused non-member send stored a row: %d -> %d", before, got)
	}
	if _, err := env.Messages.Page(dave, g.ID, false, 0, 0, 10); !IsCode(err, api.ErrAuthForbidden) {
		t.Fatalf("non-member page: %v", err)
	}
	if _, err := env.Messages.Get(dave, first.ID, false); !IsCode(err, api.ErrAuthForbidden) {
		t.Fatalf("non-member get: %v", err)
	}
	if _, err := env.Messages.Conversation(dave, g.ID, false); !IsCode(err, api.ErrAuthForbidden) {
		t.Fatalf("non-member conversation: %v", err)
	}
	if err := env.Messages.Acknowledge(dave, api.AckMessage{ConversationID: g.ID, Seq: first.Seq}); !IsCode(err, api.ErrAuthForbidden) {
		t.Fatalf("non-member ack: %v", err)
	}
	if _, err := env.Messages.AddGroupMembers(dave, g.ID, api.AddMembers{Members: []string{dave}}); !IsCode(err, api.ErrAuthForbidden) {
		t.Fatalf("non-member add: %v", err)
	}
	if err := env.Messages.LeaveGroup(dave, g.ID); !IsCode(err, api.ErrAuthForbidden) {
		t.Fatalf("non-member leave: %v", err)
	}
	if list, err := env.Messages.ListConversations(dave, false); err != nil || len(list) != 0 {
		t.Fatalf("non-member list: %+v %v", list, err)
	}
	if _, err := env.Messages.Send(bob, api.SendMessage{ConversationID: "conv_nope", Text: "x"}); !IsCode(err, api.ErrCoreNotFound) {
		t.Fatalf("unknown send: %v", err)
	}
	if _, err := env.Messages.Conversation(bob, "conv_nope", false); !IsCode(err, api.ErrCoreNotFound) {
		t.Fatalf("unknown conversation: %v", err)
	}
	if _, err := env.Messages.AddGroupMembers(alice, "conv_nope", api.AddMembers{Members: []string{dave}}); !IsCode(err, api.ErrCoreNotFound) {
		t.Fatalf("unknown add: %v", err)
	}
	if err := env.Messages.LeaveGroup(alice, "conv_nope"); !IsCode(err, api.ErrCoreNotFound) {
		t.Fatalf("unknown leave: %v", err)
	}
	if _, err := env.Messages.Send(bob, api.SendMessage{To: alice, ConversationID: g.ID, Text: "x"}); !IsCode(err, api.ErrCoreBadInput) {
		t.Fatalf("both addresses: %v", err)
	}
	if _, err := env.Messages.Send(bob, api.SendMessage{Text: "x"}); !IsCode(err, api.ErrCoreBadInput) {
		t.Fatalf("no address: %v", err)
	}
	direct, err := env.Messages.Send(alice, api.SendMessage{To: bob, Text: "direct"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := env.Messages.Send(bob, api.SendMessage{ConversationID: g.ID, Text: "x", ReplyTo: direct.ID}); !IsCode(err, api.ErrCoreNotFound) {
		t.Fatalf("cross-conversation reply_to: %v", err)
	}
	if m, err := env.Messages.Send(bob, api.SendMessage{ConversationID: direct.ConversationID, Text: "by id"}); err != nil || m.ConversationID != direct.ConversationID {
		t.Fatalf("send to a direct conversation by id: %+v %v", m, err)
	}
	if _, err := env.Messages.AddGroupMembers(alice, direct.ConversationID, api.AddMembers{Members: []string{dave}}); !IsCode(err, api.ErrCoreBadInput) {
		t.Fatalf("add to a direct conversation: %v", err)
	}
	if err := env.Messages.LeaveGroup(alice, direct.ConversationID); !IsCode(err, api.ErrCoreBadInput) {
		t.Fatalf("leave a direct conversation: %v", err)
	}
}

func TestGroupAddByCreatorAndLeave(t *testing.T) {
	env := newEnv(t)
	u := groupUsers(t, env, "gl-alice", "gl-bob", "gl-carol", "gl-dave")
	alice, bob, carol, dave := u[0], u[1], u[2], u[3]
	g, err := env.Messages.CreateGroup(alice, api.CreateGroup{Name: "growing", Members: []string{bob, carol}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := env.Messages.Send(bob, api.SendMessage{ConversationID: g.ID, Text: "before dave"}); err != nil {
		t.Fatal(err)
	}

	members := countOf(t, env, "SELECT COUNT(*) FROM conversation_members")
	if _, err := env.Messages.AddGroupMembers(bob, g.ID, api.AddMembers{Members: []string{dave}}); !IsCode(err, api.ErrAuthForbidden) {
		t.Fatalf("non-creator add: %v", err)
	}
	if _, err := env.Messages.AddGroupMembers(bob, g.ID, api.AddMembers{Members: []string{"usr_nobody"}}); !IsCode(err, api.ErrAuthForbidden) {
		t.Fatalf("non-creator add of an unknown user: %v, want AUTH-403 first", err)
	}
	if _, err := env.Messages.AddGroupMembers(alice, g.ID, api.AddMembers{Members: []string{dave, "usr_nobody"}}); !IsCode(err, api.ErrCoreNotFound) {
		t.Fatalf("creator adds an unknown user: %v", err)
	}
	if _, err := env.Messages.AddGroupMembers(alice, g.ID, api.AddMembers{}); !IsCode(err, api.ErrCoreBadInput) {
		t.Fatalf("empty add: %v", err)
	}
	if _, err := env.Messages.AddGroupMembers(alice, g.ID, api.AddMembers{Members: []string{dave, " "}}); !IsCode(err, api.ErrCoreBadInput) {
		t.Fatalf("blank member add: %v", err)
	}
	if got := countOf(t, env, "SELECT COUNT(*) FROM conversation_members"); got != members {
		t.Fatalf("a refused add wrote member rows: %d -> %d", members, got)
	}
	added, err := env.Messages.AddGroupMembers(alice, g.ID, api.AddMembers{Members: []string{dave, bob, alice}})
	if err != nil || len(added.Members) != 4 || added.MemberNames[dave] != "gl-dave" {
		t.Fatalf("creator add: %+v %v", added, err)
	}
	if row, err := env.Messages.Conversation(dave, g.ID, false); err != nil || row.Unread != 0 || row.LastSeq != 0 {
		t.Fatalf("newcomer row: %+v %v", row, err)
	}
	if page, err := env.Messages.Page(dave, g.ID, false, 0, 0, 10); err != nil || len(page.Messages) != 0 {
		t.Fatalf("newcomer history: %+v %v", page, err)
	}
	if _, err := env.Messages.Send(alice, api.SendMessage{ConversationID: g.ID, Text: "welcome"}); err != nil {
		t.Fatal(err)
	}
	if row, err := env.Messages.Conversation(dave, g.ID, false); err != nil || row.Unread != 1 {
		t.Fatalf("newcomer unread after a new message: %+v %v", row, err)
	}

	msgs := countOf(t, env, "SELECT COUNT(*) FROM messages")
	if err := env.Messages.LeaveGroup(carol, g.ID); err != nil {
		t.Fatal(err)
	}
	if got := countOf(t, env, "SELECT COUNT(*) FROM messages"); got != msgs {
		t.Fatalf("leaving deleted messages: %d -> %d", msgs, got)
	}
	if _, err := env.Messages.Page(carol, g.ID, false, 0, 0, 10); !IsCode(err, api.ErrAuthForbidden) {
		t.Fatalf("read after leaving: %v", err)
	}
	if _, err := env.Messages.Send(carol, api.SendMessage{ConversationID: g.ID, Text: "still here?"}); !IsCode(err, api.ErrAuthForbidden) {
		t.Fatalf("send after leaving: %v", err)
	}
	if err := env.Messages.LeaveGroup(carol, g.ID); !IsCode(err, api.ErrAuthForbidden) {
		t.Fatalf("second leave: %v", err)
	}
	if list, err := env.Messages.ListConversations(carol, false); err != nil || len(list) != 0 {
		t.Fatalf("the leaver's list: %+v %v", list, err)
	}
	if row, err := env.Messages.Conversation(alice, g.ID, false); err != nil || len(row.Members) != 3 {
		t.Fatalf("after carol left: %+v %v", row, err)
	} else if _, ok := row.MemberNames[carol]; ok {
		t.Fatalf("member_names still names the leaver: %v", row.MemberNames)
	}
	if _, err := env.Messages.AddGroupMembers(alice, g.ID, api.AddMembers{Members: []string{carol}}); err != nil {
		t.Fatalf("re-adding a leaver: %v", err)
	}
	if row, err := env.Messages.Conversation(carol, g.ID, false); err != nil || row.Unread != 0 {
		t.Fatalf("a re-added member's row: %+v %v", row, err)
	}

	if err := env.Messages.LeaveGroup(alice, g.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.Messages.AddGroupMembers(alice, g.ID, api.AddMembers{Members: []string{carol}}); !IsCode(err, api.ErrAuthForbidden) {
		t.Fatalf("a creator who left adds: %v", err)
	}
	if err := env.Messages.DeleteGroup(alice, g.ID); !IsCode(err, api.ErrAuthForbidden) {
		t.Fatalf("a creator who left deletes: %v", err)
	}
	if _, err := env.Messages.Send(dave, api.SendMessage{ConversationID: g.ID, Text: "after the creator left"}); err != nil {
		t.Fatalf("a remaining member sends: %v", err)
	}
}

func TestChatNewMember(t *testing.T) {
	env := newEnv(t)
	u := groupUsers(t, env, "cn-alice", "cn-bob", "cn-carol")
	alice, bob, carol := u[0], u[1], u[2]
	g, err := env.Messages.CreateGroup(alice, api.CreateGroup{Name: "history", Members: []string{bob}})
	if err != nil {
		t.Fatal(err)
	}
	send := func(req api.SendMessage) *api.Message {
		t.Helper()
		req.ConversationID = g.ID
		m, err := env.Messages.Send(bob, req)
		if err != nil {
			t.Fatal(err)
		}
		return m
	}
	add := func(users ...string) {
		t.Helper()
		if _, err := env.Messages.AddGroupMembers(alice, g.ID, api.AddMembers{Members: users}); err != nil {
			t.Fatal(err)
		}
	}
	page := func(who string, after, before int64, limit int) string {
		t.Helper()
		p, err := env.Messages.Page(who, g.ID, who == env.UserID, after, before, limit)
		if err != nil {
			t.Fatal(err)
		}
		var texts []string
		for _, m := range p.Messages {
			texts = append(texts, m.Text)
		}
		return strings.Join(texts, " ")
	}
	// sees checks the row, the list and the pages both ways.
	sees := func(when, who string, unread int, want ...*api.Message) {
		t.Helper()
		var texts []string
		var last int64
		for _, m := range want {
			texts, last = append(texts, m.Text), m.Seq
		}
		row, err := env.Messages.Conversation(who, g.ID, who == env.UserID)
		if err != nil || row.LastSeq != last || row.Unread != unread {
			t.Fatalf("%s: row %+v %v, want last_seq %d and %d unread", when, row, err, last, unread)
		}
		list, err := env.Messages.ListConversations(who, who == env.UserID)
		if err != nil || len(list) != 1 || list[0].LastSeq != last || list[0].Unread != unread {
			t.Fatalf("%s: list %+v %v, want last_seq %d and %d unread", when, list, err, last, unread)
		}
		all := strings.Join(texts, " ")
		if up, down := page(who, 0, 0, 10), page(who, 0, 1000, 10); up != all || down != all {
			t.Fatalf("%s: forwards %q, backwards %q, want %q", when, up, down, all)
		}
	}
	first, second := send(api.SendMessage{Text: "m1"}), send(api.SendMessage{Text: "m2"})
	add(carol, env.UserID)
	for name, who := range map[string]string{"a newcomer": carol, "an admin newcomer": env.UserID} {
		sees(name, who, 0)
		for _, m := range []*api.Message{first, second} {
			if _, err := env.Messages.Get(who, m.ID, who == env.UserID); !IsCode(err, api.ErrCoreNotFound) {
				t.Fatalf("%s reads an earlier message: %v, want CORE-404", name, err)
			}
		}
	}

	third := send(api.SendMessage{Text: "m3", ReplyTo: first.ID})
	sees("after a new message", carol, 1, third)
	sees("the member from the start", alice, 3, first, second, third)
	if m, err := env.Messages.Get(carol, third.ID, false); err != nil || m.Text != "m3" {
		t.Fatalf("a newcomer reads a later message: %+v %v", m, err)
	}
	if a, b, c := page(carol, 0, 0, 1), page(carol, first.Seq, 0, 1), page(carol, 0, third.Seq, 10); a != "m3" || b != "m3" || c != "" {
		t.Fatalf("a newcomer's short pages: %q %q %q, want m3, m3 and nothing", a, b, c)
	}
	if _, err := env.DB.Exec(`UPDATE conversation_members SET read_seq=0 WHERE user_id=?1`, carol); err != nil {
		t.Fatal(err)
	}
	sees("with the read cursor at the start", carol, 1, third)
	if err := env.Messages.Acknowledge(carol, api.AckMessage{ConversationID: g.ID, Seq: third.Seq}); err != nil {
		t.Fatal(err)
	}
	sees("after reading", carol, 0, third)

	if err := env.Messages.LeaveGroup(carol, g.ID); err != nil {
		t.Fatal(err)
	}
	send(api.SendMessage{Text: "m4"})
	add(carol)
	sees("added back", carol, 0)
	if _, err := env.Messages.Get(carol, third.ID, false); !IsCode(err, api.ErrCoreNotFound) {
		t.Fatalf("a member added back reads its earlier stay: %v, want CORE-404", err)
	}
	sees("a message after the return", carol, 1, send(api.SendMessage{Text: "m5"}))
}

// A member removed after the access check and before the read has no join to
// read from.
func TestGroupReadWithoutAMemberRowIsEmpty(t *testing.T) {
	env := newEnv(t)
	u := groupUsers(t, env, "gr-alice", "gr-bob", "gr-carol")
	alice, bob, carol := u[0], u[1], u[2]
	g, err := env.Messages.CreateGroup(alice, api.CreateGroup{Name: "gone", Members: []string{bob}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := env.Messages.Send(alice, api.SendMessage{ConversationID: g.ID, Text: "m1"}); err != nil {
		t.Fatal(err)
	}
	for who, want := range map[string]int{bob: 1, carol: 0} {
		var n int
		if err := env.DB.QueryRow(`SELECT COUNT(*) FROM (`+messageSQL+` WHERE msg.conversation_id=?2 AND msg.seq>`+joinedAtSQL("?2")+`)`,
			who, g.ID).Scan(&n); err != nil {
			t.Fatal(err)
		}
		if n != want {
			t.Fatalf("a read by %s answers %d message(s), want %d", who, n, want)
		}
	}
}

func TestGroupAdminReadsOnlyItsOwnGroups(t *testing.T) {
	env := newEnv(t)
	u := groupUsers(t, env, "ga-alice", "ga-bob", "ga-eve")
	alice, bob, admin := u[0], u[1], env.UserID
	g, err := env.Messages.CreateGroup(alice, api.CreateGroup{Name: "no admins", Members: []string{bob}})
	if err != nil {
		t.Fatal(err)
	}
	gm, err := env.Messages.Send(bob, api.SendMessage{ConversationID: g.ID, Text: "members only"})
	if err != nil {
		t.Fatal(err)
	}
	dm, err := env.Messages.Send(alice, api.SendMessage{To: bob, Text: "a direct line"})
	if err != nil {
		t.Fatal(err)
	}
	mine, err := env.Messages.CreateGroup(alice, api.CreateGroup{Name: "with the admin", Members: []string{admin}})
	if err != nil {
		t.Fatal(err)
	}

	if _, err := env.Messages.Conversation(admin, g.ID, true); !IsCode(err, api.ErrAuthForbidden) {
		t.Fatalf("admin non-member conversation: %v, want AUTH-403", err)
	}
	if _, err := env.Messages.Page(admin, g.ID, true, 0, 0, 10); !IsCode(err, api.ErrAuthForbidden) {
		t.Fatalf("admin non-member page: %v, want AUTH-403", err)
	}
	if _, err := env.Messages.Get(admin, gm.ID, true); !IsCode(err, api.ErrAuthForbidden) {
		t.Fatalf("admin non-member get: %v, want AUTH-403", err)
	}
	if _, err := env.Messages.Send(admin, api.SendMessage{ConversationID: g.ID, Text: "admin"}); !IsCode(err, api.ErrAuthForbidden) {
		t.Fatalf("admin non-member send: %v, want AUTH-403", err)
	}
	if err := env.Messages.Acknowledge(admin, api.AckMessage{ConversationID: g.ID, Seq: gm.Seq}); !IsCode(err, api.ErrAuthForbidden) {
		t.Fatalf("admin non-member ack: %v, want AUTH-403", err)
	}
	members := countOf(t, env, "SELECT COUNT(*) FROM conversation_members")
	if _, err := env.Messages.AddGroupMembers(admin, g.ID, api.AddMembers{Members: []string{admin}}); !IsCode(err, api.ErrAuthForbidden) {
		t.Fatalf("admin non-member add: %v, want AUTH-403", err)
	}
	if err := env.Messages.LeaveGroup(admin, g.ID); !IsCode(err, api.ErrAuthForbidden) {
		t.Fatalf("admin non-member leave: %v, want AUTH-403", err)
	}
	if got := countOf(t, env, "SELECT COUNT(*) FROM conversation_members"); got != members {
		t.Fatalf("an admin's refused add/leave wrote: %d -> %d", members, got)
	}
	if _, err := env.Messages.Conversation(admin, "conv_nope", true); !IsCode(err, api.ErrCoreNotFound) {
		t.Fatalf("admin unknown conversation: %v", err)
	}

	if row, err := env.Messages.Conversation(admin, dm.ConversationID, true); err != nil || row.Kind != api.ConversationKindDirect {
		t.Fatalf("admin direct conversation: %+v %v", row, err)
	}
	if page, err := env.Messages.Page(admin, dm.ConversationID, true, 0, 0, 10); err != nil || len(page.Messages) != 1 {
		t.Fatalf("admin direct page: %+v %v", page, err)
	}
	if m, err := env.Messages.Get(admin, dm.ID, true); err != nil || m.ID != dm.ID {
		t.Fatalf("admin direct get: %+v %v", m, err)
	}
	if _, err := env.Messages.Page(u[2], dm.ConversationID, false, 0, 0, 10); !IsCode(err, api.ErrAuthForbidden) {
		t.Fatalf("a direct conversation read by an outsider: %v, want AUTH-403", err)
	}
	if page, err := env.Messages.Page(admin, mine.ID, true, 0, 0, 10); err != nil || len(page.Messages) != 0 {
		t.Fatalf("admin member page: %+v %v", page, err)
	}

	list, err := env.Messages.ListConversations(admin, true)
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]bool{}
	for _, c := range list {
		got[c.ID] = true
	}
	if len(list) != 2 || !got[dm.ConversationID] || !got[mine.ID] || got[g.ID] {
		t.Fatalf("admin list = %+v, want the direct conversation and its own group only", list)
	}

	if _, err := env.Messages.AddGroupMembers(admin, mine.ID, api.AddMembers{Members: []string{bob}}); !IsCode(err, api.ErrAuthForbidden) {
		t.Fatalf("admin non-creator add: %v, want AUTH-403", err)
	}
	if err := env.Messages.LeaveGroup(admin, mine.ID); err != nil {
		t.Fatalf("admin member leave: %v", err)
	}
	if _, err := env.Messages.Page(admin, mine.ID, true, 0, 0, 10); !IsCode(err, api.ErrAuthForbidden) {
		t.Fatalf("admin page after leaving: %v, want AUTH-403", err)
	}
	if list, err := env.Messages.ListConversations(admin, true); err != nil || len(list) != 1 || list[0].ID != dm.ConversationID {
		t.Fatalf("admin list after leaving: %+v %v", list, err)
	}
}

func TestGroupDeleteByCreatorOnly(t *testing.T) {
	env := newEnv(t)
	u := groupUsers(t, env, "gd-alice", "gd-bob", "gd-carol", "gd-dave")
	alice, bob, carol, dave := u[0], u[1], u[2], u[3]
	g, err := env.Messages.CreateGroup(alice, api.CreateGroup{Name: "short-lived", Members: []string{bob, carol}})
	if err != nil {
		t.Fatal(err)
	}
	first, err := env.Messages.Send(bob, api.SendMessage{ConversationID: g.ID, Text: "first"})
	if err != nil {
		t.Fatal(err)
	}
	// A reply inside the group: the delete must take the referenced row too.
	if _, err := env.Messages.Send(alice, api.SendMessage{ConversationID: g.ID, Text: "re", ReplyTo: first.ID}); err != nil {
		t.Fatal(err)
	}
	direct, err := env.Messages.Send(alice, api.SendMessage{To: bob, Text: "direct stays"})
	if err != nil {
		t.Fatal(err)
	}
	other, err := env.Messages.CreateGroup(bob, api.CreateGroup{Name: "stays", Members: []string{carol}})
	if err != nil {
		t.Fatal(err)
	}
	kept, err := env.Messages.Send(carol, api.SendMessage{ConversationID: other.ID, Text: "kept"})
	if err != nil {
		t.Fatal(err)
	}

	counts := func() [3]int {
		return [3]int{countOf(t, env, "SELECT COUNT(*) FROM conversations"), countOf(t, env, "SELECT COUNT(*) FROM conversation_members"), countOf(t, env, "SELECT COUNT(*) FROM messages")}
	}
	before := counts()
	for _, c := range []struct {
		name, caller, conv, code string
	}{
		{"a member who is not the creator", bob, g.ID, api.ErrAuthForbidden},
		{"a non-member", dave, g.ID, api.ErrAuthForbidden},
		{"an admin who is no member", env.UserID, g.ID, api.ErrAuthForbidden},
		{"a direct conversation", alice, direct.ConversationID, api.ErrCoreBadInput},
		{"an unknown conversation", alice, "conv_nope", api.ErrCoreNotFound},
	} {
		if err := env.Messages.DeleteGroup(c.caller, c.conv); !IsCode(err, c.code) {
			t.Fatalf("delete by %s: %v, want %s", c.name, err, c.code)
		}
	}
	if got := counts(); got != before {
		t.Fatalf("a refused delete wrote: %v -> %v", before, got)
	}

	if err := env.Messages.DeleteGroup(alice, g.ID); err != nil {
		t.Fatalf("creator delete: %v", err)
	}
	if got, want := counts(), [3]int{before[0] - 1, before[1] - 3, before[2] - 2}; got != want {
		t.Fatalf("after the delete: %v, want %v", got, want)
	}
	rows, err := env.DB.Query(`PRAGMA foreign_key_check`)
	if err != nil {
		t.Fatal(err)
	}
	dangling := rows.Next()
	rows.Close()
	if dangling {
		t.Fatal("the delete left a dangling reference")
	}
	if _, err := env.Messages.Conversation(bob, g.ID, false); !IsCode(err, api.ErrCoreNotFound) {
		t.Fatalf("conversation after delete: %v", err)
	}
	if _, err := env.Messages.Page(carol, g.ID, false, 0, 0, 10); !IsCode(err, api.ErrCoreNotFound) {
		t.Fatalf("page after delete: %v", err)
	}
	if _, err := env.Messages.Get(bob, first.ID, false); !IsCode(err, api.ErrCoreNotFound) {
		t.Fatalf("get after delete: %v", err)
	}
	if _, err := env.Messages.Send(bob, api.SendMessage{ConversationID: g.ID, Text: "anyone?"}); !IsCode(err, api.ErrCoreNotFound) {
		t.Fatalf("send after delete: %v", err)
	}
	if err := env.Messages.DeleteGroup(alice, g.ID); !IsCode(err, api.ErrCoreNotFound) {
		t.Fatalf("second delete: %v", err)
	}
	if list, err := env.Messages.ListConversations(bob, false); err != nil || len(list) != 2 {
		t.Fatalf("bob's list after the delete: %+v %v", list, err)
	}
	if m, err := env.Messages.Get(bob, direct.ID, false); err != nil || m.Text != "direct stays" {
		t.Fatalf("the direct message: %+v %v", m, err)
	}
	if m, err := env.Messages.Get(bob, kept.ID, false); err != nil || m.Text != "kept" {
		t.Fatalf("the other group's message: %+v %v", m, err)
	}
}

func TestGroupUnreadCountsPerMember(t *testing.T) {
	env := newEnv(t)
	u := groupUsers(t, env, "gu-alice", "gu-bob", "gu-carol")
	alice, bob, carol := u[0], u[1], u[2]
	g, err := env.Messages.CreateGroup(alice, api.CreateGroup{Name: "unread", Members: []string{bob, carol}})
	if err != nil {
		t.Fatal(err)
	}
	var last *api.Message
	for _, s := range []struct{ from, text string }{{alice, "a1"}, {alice, "a2"}, {bob, "b1"}} {
		if last, err = env.Messages.Send(s.from, api.SendMessage{ConversationID: g.ID, Text: s.text}); err != nil {
			t.Fatal(err)
		}
	}
	unread := func(uid string) int {
		t.Helper()
		row, err := env.Messages.Conversation(uid, g.ID, false)
		if err != nil {
			t.Fatal(err)
		}
		list, err := env.Messages.ListConversations(uid, false)
		if err != nil || len(list) != 1 || list[0].Unread != row.Unread || list[0].Name != "unread" || list[0].CreatedBy != alice {
			t.Fatalf("%s list %+v disagrees with its row %+v (%v)", uid, list, row, err)
		}
		return row.Unread
	}
	if a, b, c := unread(alice), unread(bob), unread(carol); a != 1 || b != 2 || c != 3 {
		t.Fatalf("unread alice/bob/carol = %d/%d/%d, want 1/2/3", a, b, c)
	}
	if err := env.Messages.Acknowledge(carol, api.AckMessage{ConversationID: g.ID, Seq: last.Seq}); err != nil {
		t.Fatal(err)
	}
	if a, b, c := unread(alice), unread(bob), unread(carol); a != 1 || b != 2 || c != 0 {
		t.Fatalf("after carol's ack: %d/%d/%d, want 1/2/0", a, b, c)
	}
	if _, err := env.Messages.Send(carol, api.SendMessage{ConversationID: g.ID, Text: "c1"}); err != nil {
		t.Fatal(err)
	}
	if a, b, c := unread(alice), unread(bob), unread(carol); a != 2 || b != 3 || c != 0 {
		t.Fatalf("after carol's send: %d/%d/%d, want 2/3/0", a, b, c)
	}
}

func TestGroupConcurrentSendsKeepSeqMonotonic(t *testing.T) {
	env := newEnv(t)
	const senders, each = 6, 25
	labels := make([]string, senders)
	for i := range labels {
		labels[i] = fmt.Sprintf("gs-%d", i)
	}
	u := groupUsers(t, env, labels...)
	g, err := env.Messages.CreateGroup(u[0], api.CreateGroup{Name: "burst", Members: u[1:]})
	if err != nil {
		t.Fatal(err)
	}
	seqs := make([][]int64, senders)
	errs := make(chan error, senders*each)
	var wg sync.WaitGroup
	for i := 0; i < senders; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			for n := 0; n < each; n++ {
				m, err := env.Messages.Send(u[i], api.SendMessage{ConversationID: g.ID, Text: fmt.Sprintf("%d-%d", i, n)})
				if err != nil {
					errs <- err
					return
				}
				seqs[i] = append(seqs[i], m.Seq)
			}
		}(i)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatalf("concurrent send: %v", err)
	}
	for i, s := range seqs {
		for n := 1; n < len(s); n++ {
			if s[n] <= s[n-1] {
				t.Fatalf("sender %d got seq %d after %d", i, s[n], s[n-1])
			}
		}
	}
	page, err := env.Messages.Page(u[0], g.ID, false, 0, 0, 200)
	if err != nil || len(page.Messages) != senders*each {
		t.Fatalf("history: %d messages (%v), want %d", len(page.Messages), err, senders*each)
	}
	seen := map[int64]bool{}
	next := make([]int, senders)
	for i, m := range page.Messages {
		if seen[m.Seq] || (i > 0 && m.Seq <= page.Messages[i-1].Seq) {
			t.Fatalf("history seq %d at %d is not strictly ascending", m.Seq, i)
		}
		seen[m.Seq] = true
		var who, n int
		if _, err := fmt.Sscanf(m.Text, "%d-%d", &who, &n); err != nil || n != next[who] {
			t.Fatalf("message %q out of its sender's order (want %d-%d)", m.Text, who, next[who])
		}
		next[who]++
	}
	if page.LastSeq != page.Messages[len(page.Messages)-1].Seq {
		t.Fatalf("last_seq %d is not the newest message", page.LastSeq)
	}
}
