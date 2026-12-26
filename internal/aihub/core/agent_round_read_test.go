package core

// agent_round_read_test.go: who reads a round of agent letters through the
// conversation faces, what a letter's row shows its reader, and that the
// chat's own faces neither list, mark nor take one. The rounds are written
// raw: this is the read side alone.

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

// roundWorld is alice's session (machine m-a) writing bob, whose session
// (m-b) answered, a third person, and the admin env.UserID.
type roundWorld struct {
	*testEnv
	alice, bob, carol string
}

func newRoundWorld(t *testing.T) roundWorld {
	t.Helper()
	env := newEnv(t)
	u := groupUsers(t, env, "alice", "bob", "carol")
	w := roundWorld{env, u[0], u[1], u[2]}
	w.exec(t, `INSERT INTO machines(id, last_heartbeat_at, operator_id) VALUES ('m-a','t',?1), ('m-b','t',?2), ('m-c','t',?3)`, w.alice, w.bob, w.carol)
	w.exec(t, `INSERT INTO agents(id, machine_id, name, auto_name, public, last_active_at) VALUES
		('sa','m-a','','what alice typed first',0,'t'), ('sb','m-b','','what bob typed first',1,'t')`)
	w.exec(t, `INSERT INTO conversations(id, kind, created_by, created_at, from_agent, to_user, to_agent)
		VALUES ('conv_r','agent',?1,'t0','agent:sa',?2,'agent:sb')`, w.alice, w.bob)
	w.exec(t, `INSERT INTO messages(id, conversation_id, sender_id, text, created_at, from_agent, from_start, delivered_at, undelivered_at) VALUES
		('msg_1','conv_r',?1,'please look','t1','agent:sa',1,'t2',NULL),
		('msg_2','conv_r',?2,'looked','t3','agent:sb',0,NULL,'t9')`, w.alice, w.bob)
	return w
}

func (w roundWorld) exec(t *testing.T, q string, args ...any) {
	t.Helper()
	if _, err := w.DB.Exec(q, args...); err != nil {
		t.Fatalf("%v\n%s", err, q)
	}
}

func (w roundWorld) names(t *testing.T, reader string) string {
	t.Helper()
	page, err := w.Admin.Page(reader, "conv_r", false, 0, 0, 10)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, m := range page.Messages {
		out = append(out, m.SenderName+"/"+m.FromAgentName)
	}
	return strings.Join(out, " | ")
}

func TestAgentRoundIsReadByItsTwoPeopleOnly(t *testing.T) {
	w := newRoundWorld(t)
	for _, reader := range []string{w.alice, w.bob} {
		page, err := w.Admin.Page(reader, "conv_r", false, 0, 0, 10)
		if err != nil || len(page.Messages) != 2 || page.LastSeq != 2 {
			t.Fatalf("a side reads the round: %+v %v", page, err)
		}
		if m, err := w.Admin.Get(reader, "msg_1", false); err != nil || m.Text != "please look" {
			t.Fatalf("a side reads one letter: %+v %v", m, err)
		}
	}
	for name, reader := range map[string]string{"a third person": w.carol, "an admin": w.UserID} {
		admin := reader == w.UserID
		if _, err := w.Admin.Page(reader, "conv_r", admin, 0, 0, 10); !IsCode(err, api.ErrAuthForbidden) {
			t.Fatalf("%s reads the round: %v, want AUTH-403", name, err)
		}
		if _, err := w.Admin.Get(reader, "msg_1", admin); !IsCode(err, api.ErrAuthForbidden) {
			t.Fatalf("%s reads a letter: %v, want AUTH-403", name, err)
		}
		if _, err := w.Admin.Conversation(reader, "conv_r", admin); !IsCode(err, api.ErrAuthForbidden) {
			t.Fatalf("%s reads the row: %v, want AUTH-403", name, err)
		}
	}
}

// A butler's side is the person whose machine runs the ticket now; while it
// does not run, the person the round names.
func TestAgentRoundOfAButlerIsItsMachinesPersons(t *testing.T) {
	w := newRoundWorld(t)
	wi := mustCreateExecWI(t, w.testEnv, "a ticket with a butler", nil, "")
	w.exec(t, `UPDATE conversations SET to_agent='butler:'||?1 WHERE id='conv_r'`, wi)
	reads := func(who string) bool {
		_, err := w.Admin.Page(who, "conv_r", false, 0, 0, 10)
		if err != nil && !IsCode(err, api.ErrAuthForbidden) {
			t.Fatal(err)
		}
		return err == nil
	}
	for _, c := range []struct {
		status     string
		machine    any
		bob, carol bool
	}{
		{"ready", nil, true, false},
		{"running", "m-b", true, false},
		{"running", "m-c", false, true},
		{"wrapping", "m-c", false, true},
		{"parked", "m-c", true, false},
		{"done", nil, true, false},
	} {
		w.exec(t, `UPDATE work_items SET status=?2, session_machine=?3 WHERE id=?1`, wi, c.status, c.machine)
		if b, k := reads(w.bob), reads(w.carol); b != c.bob || k != c.carol || !reads(w.alice) {
			t.Fatalf("%s on %v: bob reads %v, carol %v; want %v, %v", c.status, c.machine, b, k, c.bob, c.carol)
		}
	}
	wrote, err := w.WIs.Get(wi, GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	w.exec(t, `UPDATE messages SET from_agent='butler:'||?1 WHERE id='msg_2'`, wi)
	if got, want := w.names(t, w.alice), "alice/what alice typed first | bob/"+wrote.Slug; got != want {
		t.Fatalf("a butler's letter is signed %q, want %q", got, want)
	}
}

// A letter's row carries its agent's name as its reader may see it: a
// private session's first words are its owner's alone.
func TestAgentLetterShowsAPrivateSessionsFirstWordsToItsOwnerOnly(t *testing.T) {
	w := newRoundWorld(t)
	if got, want := w.names(t, w.alice), "alice/what alice typed first | bob/what bob typed first"; got != want {
		t.Fatalf("alice sees %q, want %q", got, want)
	}
	if got, want := w.names(t, w.bob), "alice/ | bob/what bob typed first"; got != want {
		t.Fatalf("bob sees %q, want %q", got, want)
	}
	one, err := w.Admin.Get(w.bob, "msg_1", false)
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(one)
	want := `{"id":"msg_1","seq":1,"conversation_id":"conv_r","sender_id":"` + w.alice + `","text":"please look","created_at":"t1",` +
		`"from_agent":"agent:sa","sender_name":"alice","from_start":true,"delivered_at":"t2"}`
	if string(raw) != want {
		t.Fatalf("a letter on the wire:\n%s\nwant\n%s", raw, want)
	}
	if two, err := w.Admin.Get(w.bob, "msg_2", false); err != nil || two.UndeliveredAt != "t9" || two.DeliveredAt != "" || two.FromStart {
		t.Fatalf("an undelivered letter: %+v %v", two, err)
	}
	w.exec(t, `UPDATE agents SET name='release' WHERE id='sa'`)
	if got, want := w.names(t, w.bob), "alice/release | bob/what bob typed first"; got != want {
		t.Fatalf("bob sees %q after alice named it, want %q", got, want)
	}
	// The session is gone from the directory: the letter stays readable.
	w.exec(t, `DELETE FROM agents WHERE id='sa'`)
	if got, want := w.names(t, w.bob), "alice/ | bob/what bob typed first"; got != want {
		t.Fatalf("bob sees %q of an unknown session, want %q", got, want)
	}
}

// The chat's faces leave a round out: no list, no unread count, no read
// cursor, no send, and a person's message carries none of a letter's fields.
func TestAgentRoundStaysOutOfTheChat(t *testing.T) {
	w := newRoundWorld(t)
	for _, c := range []struct {
		who   string
		admin bool
	}{{w.alice, false}, {w.bob, false}, {w.UserID, true}} {
		if list, err := w.Admin.ListConversations(c.who, c.admin); err != nil || len(list) != 0 {
			t.Fatalf("a chat list with a round in it: %+v %v", list, err)
		}
	}
	if row, err := w.Admin.Conversation(w.bob, "conv_r", false); err != nil || row.Unread != 0 || row.Kind != api.ConversationKindAgent {
		t.Fatalf("a round's row: %+v %v", row, err)
	}
	if err := w.Admin.Acknowledge(w.bob, api.AckMessage{ConversationID: "conv_r", Seq: 2}); !IsCode(err, api.ErrCoreBadInput) {
		t.Fatalf("marking a round read: %v, want CORE-400", err)
	}
	if err := w.Admin.Acknowledge(w.carol, api.AckMessage{ConversationID: "conv_r", Seq: 2}); !IsCode(err, api.ErrAuthForbidden) {
		t.Fatalf("a third person marking a round read: %v, want AUTH-403", err)
	}
	for _, who := range []string{w.alice, w.bob, w.carol, w.UserID} {
		if _, err := w.Admin.Send(who, api.SendMessage{ConversationID: "conv_r", Text: "hello"}); !IsCode(err, api.ErrAuthForbidden) {
			t.Fatalf("a chat message into a round: %v, want AUTH-403", err)
		}
		if err := w.Admin.DeleteGroup(who, "conv_r"); !IsCode(err, api.ErrAuthForbidden) {
			t.Fatalf("deleting a round as a group: %v, want AUTH-403", err)
		}
		if err := w.Admin.RemoveGroupMember(who, "conv_r", w.bob); !IsCode(err, api.ErrAuthForbidden) {
			t.Fatalf("removing a person from a round: %v, want AUTH-403", err)
		}
	}
	sent, err := w.Admin.Send(w.alice, api.SendMessage{To: w.bob, Text: "hi"})
	if err != nil {
		t.Fatal(err)
	}
	read, err := w.Admin.Get(w.bob, sent.ID, false)
	if err != nil || !reflect.DeepEqual(read, sent) {
		t.Fatalf("a person's message reads back as %+v (%v), want %+v", read, err, sent)
	}
	w.exec(t, `UPDATE messages SET ai_drafted=1 WHERE id=?1`, sent.ID)
	if page, err := w.Admin.Page(w.bob, sent.ConversationID, false, 0, 0, 10); err != nil || len(page.Messages) != 1 || !page.Messages[0].AIDrafted {
		t.Fatalf("a drafted message's mark: %+v %v", page, err)
	}
}

// A person whose agents write letters finds only its chats in the list,
// neither their number nor their unread count moved by the letters.
func TestChatListLeavesOutAgents(t *testing.T) {
	w := newRoundWorld(t)
	direct, err := w.Admin.Send(w.alice, api.SendMessage{To: w.bob, Text: "hi"})
	if err != nil {
		t.Fatal(err)
	}
	group, err := w.Admin.CreateGroup(w.alice, api.CreateGroup{Name: "team", Members: []string{w.bob}})
	if err != nil {
		t.Fatal(err)
	}
	w.exec(t, `INSERT INTO messages(id, conversation_id, sender_id, text, created_at, from_agent, from_start)
		VALUES ('msg_3','conv_r',?1,'one more','t4','agent:sa',1)`, w.alice)
	list, err := w.Admin.ListConversations(w.bob, false)
	if err != nil || len(list) != 2 {
		t.Fatalf("bob's list: %+v %v", list, err)
	}
	for _, c := range list {
		switch c.ID {
		case direct.ConversationID:
			if c.Kind != api.ConversationKindDirect || c.LastSeq != direct.Seq || c.Unread != 1 {
				t.Fatalf("the direct row: %+v", c)
			}
		case group.ID:
			if c.Kind != api.ConversationKindGroup || c.LastSeq != 0 || c.Unread != 0 {
				t.Fatalf("the group row: %+v", c)
			}
		default:
			t.Fatalf("a list with letters in it: %+v", c)
		}
	}
	if list, err := w.Admin.ListConversations(w.UserID, true); err != nil || len(list) != 1 || list[0].LastSeq != direct.Seq {
		t.Fatalf("the admin's list: %+v %v, want the direct conversation alone", list, err)
	}
}

// A person's message is bounded at 16 KiB, an alert's team message stays at
// 4 KiB.
func TestMessageBounds(t *testing.T) {
	env := newEnv(t)
	bob := groupUsers(t, env, "bob")[0]
	send := func(n int) error {
		_, err := env.Admin.Send(env.UserID, api.SendMessage{To: bob, Text: strings.Repeat("m", n)})
		return err
	}
	if err := send(16384); err != nil {
		t.Fatalf("16384 bytes: %v", err)
	}
	if err := send(16385); !IsCode(err, api.ErrCoreTooLarge) {
		t.Fatalf("16385 bytes: %v, want CORE-413", err)
	}
	alert := func(n int) error {
		_, err := NewAlertManager(env.DB).Open(env.UserID, api.AlertOpen{Kind: api.AlertKindRateLimit, Subject: "s", Message: strings.Repeat("a", n)})
		return err
	}
	if err := alert(4097); !IsCode(err, api.ErrCoreTooLarge) {
		t.Fatalf("a 4097-byte alert message: %v, want CORE-413", err)
	}
	if err := alert(4096); err != nil {
		t.Fatalf("a 4096-byte alert message: %v", err)
	}
}
