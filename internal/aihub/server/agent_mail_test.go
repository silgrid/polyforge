package server

// agent_mail_test.go: agents' letters over the real routes — how they are
// sent, waited for, taken over and given up, and the state each round reads
// as. Who may do what is agent_mail_access_test.go.

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/machinesign"
)

// mailHost is one machine of a person, signing with its own key.
type mailHost struct {
	e         *srvEnv
	key, user string
	machine   string
	priv      ed25519.PrivateKey
}

// newMailHost registers machine for a person of memberUser's making.
func newMailHost(t *testing.T, e *srvEnv, user, key, machine string) mailHost {
	t.Helper()
	priv, _ := signedMachineFor(t, e, machine, user)
	return mailHost{e: e, key: key, user: user, machine: machine, priv: priv}
}

// mailPeople are alice on m-a and bob on m-b, both writers of alpha.
func mailPeople(t *testing.T) (*srvEnv, mailHost, mailHost) {
	t.Helper()
	e := newSrvEnv(t)
	alice, aliceKey := memberUser(t, e, "alice", "writer")
	bob, bobKey := memberUser(t, e, "bob", "writer")
	return e, newMailHost(t, e, alice, aliceKey, "m-a"), newMailHost(t, e, bob, bobKey, "m-b")
}

// call makes one request, signed unless the host has no private key, and
// decodes a 200 into out.
func (h mailHost) call(t *testing.T, method, path string, body, out any) (*httptest.ResponseRecorder, string) {
	t.Helper()
	raw := []byte{}
	if body != nil {
		var err error
		if raw, err = json.Marshal(body); err != nil {
			t.Fatal(err)
		}
	}
	req := httptest.NewRequest(method, path, bytes.NewReader(raw))
	if h.key != "" {
		req.Header.Set("Authorization", "Bearer "+h.key)
	}
	if h.priv != nil {
		ts, nonce := time.Now().Unix(), machinesign.NewNonce()
		req.Header.Set(machinesign.HeaderMachineID, h.machine)
		req.Header.Set(machinesign.HeaderTimestamp, strconv.FormatInt(ts, 10))
		req.Header.Set(machinesign.HeaderNonce, nonce)
		req.Header.Set(machinesign.HeaderSignature, machinesign.Sign(h.priv, method, req.URL.Path, raw, ts, h.machine, nonce))
	}
	rec := httptest.NewRecorder()
	h.e.srv.ServeHTTP(rec, req)
	if out != nil && rec.Code == http.StatusOK {
		if err := json.Unmarshal(rec.Body.Bytes(), out); err != nil {
			t.Fatalf("%s %s: %v in %s", method, path, err, rec.Body)
		}
	}
	return rec, errCodeOf(rec.Body.Bytes())
}

// person is the host's owner in a client: the key alone.
func (h mailHost) person() mailHost {
	h.priv = nil
	return h
}

func (h mailHost) must(t *testing.T, method, path string, body, out any) {
	t.Helper()
	if rec, _ := h.call(t, method, path, body, out); rec.Code != http.StatusOK {
		t.Fatalf("%s %s from %s = %d %s", method, path, h.machine, rec.Code, rec.Body)
	}
}

func (h mailHost) refused(t *testing.T, code, method, path string, body any) string {
	t.Helper()
	rec, got := h.call(t, method, path, body, nil)
	if got != code {
		t.Fatalf("%s %s from %s = %d %s, want %s", method, path, h.machine, rec.Code, rec.Body, code)
	}
	return rec.Body.String()
}

// reports registers the named sessions, public and in alpha, as all of the
// host's.
func (h mailHost) reports(t *testing.T, ids ...string) {
	t.Helper()
	req := api.AgentsReport{Agents: []api.AgentRow{}}
	for _, id := range ids {
		req.Agents = append(req.Agents, api.AgentRow{ID: id, Projects: []string{"alpha"}, Name: "session " + id, Public: true, LastActiveAt: "2030-01-01T00:00:00Z"})
	}
	h.must(t, "PUT", "/api/v1/machines/agents", req, nil)
}

var letterSeq int

// writes sends one letter from a session of the host; to is a letter's id
// (msg_…), an agent's address or a person.
func (h mailHost) writes(t *testing.T, from, to, text string) api.Message {
	t.Helper()
	var msg api.Message
	h.must(t, "POST", "/api/v1/agent-messages", letterTo(from, to, text), &msg)
	return msg
}

func letterTo(from, to, text string) api.AgentLetter {
	letterSeq++
	l := api.AgentLetter{ID: fmt.Sprintf("msg_t%d", letterSeq), FromAgent: from, Text: text}
	switch {
	case strings.HasPrefix(to, "msg_"):
		l.ReplyTo = to
	case strings.Contains(to, ":"):
		l.ToAgent = to
	default:
		l.ToUser = to
	}
	return l
}

func (h mailHost) inbox(t *testing.T) api.MachineInbox {
	t.Helper()
	var in api.MachineInbox
	h.must(t, "GET", "/api/v1/machines/inbox?faces=queries,messages&wait=1ms", nil, &in)
	return in
}

// waiting is the host's inbox as "agent<text" in its order.
func (h mailHost) waiting(t *testing.T) string {
	t.Helper()
	out := []string{}
	for _, l := range h.inbox(t).Messages {
		out = append(out, strings.TrimPrefix(l.ToAgent, "agent:")+"<"+l.Text)
	}
	return strings.Join(out, " ")
}

func (h mailHost) receipts(t *testing.T, outcome, agent string, ids ...string) {
	t.Helper()
	req := api.MailReceipts{}
	for _, id := range ids {
		req.Receipts = append(req.Receipts, api.MailReceipt{ID: id, Outcome: outcome, Agent: agent})
	}
	h.must(t, "POST", "/api/v1/machines/messages/received", req, nil)
}

// takes stores everything waiting for the host, as a host coming online.
func (h mailHost) takes(t *testing.T) {
	t.Helper()
	for _, l := range h.inbox(t).Messages {
		h.receipts(t, api.MailStored, l.ToAgent, l.ID)
	}
	if left := h.waiting(t); left != "" {
		t.Fatalf("%s still has %q after storing its inbox", h.machine, left)
	}
}

func (h mailHost) rounds(t *testing.T, state string) api.AgentConversationsList {
	t.Helper()
	var list api.AgentConversationsList
	h.person().must(t, "GET", "/api/v1/agent-conversations?state="+state, nil, &list)
	return list
}

// round is the one round conv as the host's owner sees it.
func (h mailHost) round(t *testing.T, conv string) api.AgentConversation {
	t.Helper()
	for _, c := range h.rounds(t, "").Conversations {
		if c.ID == conv {
			return c
		}
	}
	t.Fatalf("%s does not list the round %s", h.machine, conv)
	return api.AgentConversation{}
}

func (h mailHost) wantState(t *testing.T, conv, want string) {
	t.Helper()
	if got := h.round(t, conv).State; got != want {
		t.Fatalf("the owner of %s sees %q, want %q", h.machine, got, want)
	}
}

// sql writes the store directly: a moment, or a ticket's place.
func (e *srvEnv) sql(t *testing.T, q string, args ...any) {
	t.Helper()
	if _, err := e.db.Exec(q, args...); err != nil {
		t.Fatal(err)
	}
}

func (e *srvEnv) ticketAt(t *testing.T, wi, status string, machine any) {
	t.Helper()
	e.sql(t, `UPDATE work_items SET status=?2, session_machine=?3 WHERE id=?1`, wi, status, machine)
}

func TestAgentMailOffline(t *testing.T) {
	_, a, b := mailPeople(t)
	a.reports(t, "sa")
	b.reports(t, "sb")
	first := a.writes(t, "agent:sa", "agent:sb", "one")
	second := a.writes(t, "agent:sa", first.ID, "two")
	third := a.writes(t, "agent:sa", "agent:sb", "three")
	if first.ConversationID != second.ConversationID || first.ConversationID == third.ConversationID {
		t.Fatalf("the reply continues the round and the next letter opens another: %s %s %s", first.ConversationID, second.ConversationID, third.ConversationID)
	}
	if got := b.waiting(t); got != "sb<one sb<two sb<three" {
		t.Fatalf("the inbox after the host came back = %q", got)
	}
	l := b.inbox(t).Messages[1]
	want := api.AgentMail{ID: second.ID, Seq: second.Seq, ConversationID: first.ConversationID, ToAgent: "agent:sb", FromAgent: "agent:sa",
		FromAgentName: "session sa", SenderID: a.user, SenderName: "alice", FromMachineName: "a", ReplyTo: first.ID, Text: "two", CreatedAt: second.CreatedAt}
	if l != want {
		t.Fatalf("a letter in the inbox:\n%+v\nwant\n%+v", l, want)
	}
	// A letter comes again until it is reported stored, and only it leaves.
	b.receipts(t, api.MailStored, "agent:sb", first.ID)
	if got := b.waiting(t); got != "sb<two sb<three" {
		t.Fatalf("the inbox after one receipt = %q", got)
	}
	b.takes(t)
	var page api.MessagePage
	a.person().must(t, "GET", "/api/v1/conversations/"+first.ConversationID+"/messages", nil, &page)
	if len(page.Messages) != 2 || page.Messages[0].DeliveredAt == "" || page.Messages[1].DeliveredAt == "" {
		t.Fatalf("the sender reads its letters as delivered: %+v", page.Messages)
	}
}

func TestAgentMailResend(t *testing.T) {
	e, a, b := mailPeople(t)
	a.reports(t, "sa", "sa2")
	b.reports(t, "sb")
	letter := letterTo("agent:sa", "agent:sb", "once")
	var first, again api.Message
	a.must(t, "POST", "/api/v1/agent-messages", letter, &first)
	other := letter
	other.FromAgent = "agent:sa2"
	a.refused(t, api.ErrCoreConflict, "POST", "/api/v1/agent-messages", other)

	// At the agent's cap a new letter waits, the same one is answered.
	for i := 1; i < 60; i++ {
		a.writes(t, "agent:sa", first.ID, fmt.Sprintf("n%d", i))
	}
	rec, code := a.call(t, "POST", "/api/v1/agent-messages", letterTo("agent:sa", first.ID, "over"), nil)
	after, err := strconv.Atoi(rec.Header().Get("Retry-After"))
	if code != api.ErrCoreTooMany || err != nil || after < 1 || after > 61 {
		t.Fatalf("the 61st letter in a minute = %d %s, Retry-After %q", rec.Code, rec.Body, rec.Header().Get("Retry-After"))
	}
	a.must(t, "POST", "/api/v1/agent-messages", letter, &again)
	if !reflect.DeepEqual(first, again) {
		t.Fatalf("sent again:\n%+v\nwant\n%+v", again, first)
	}
	a.writes(t, "agent:sa2", first.ID, "another agent has its own cap")
	a.person().must(t, "POST", "/api/v1/messages", api.SendMessage{To: b.user, Text: "so has the person"}, nil)

	// Whatever has changed since: alice left the project.
	e.sql(t, `DELETE FROM project_members WHERE user_id=?1`, a.user)
	a.must(t, "POST", "/api/v1/agent-messages", letter, &again)
	var n int
	if err := e.db.QueryRow(`SELECT COUNT(*) FROM messages WHERE text='once'`).Scan(&n); err != nil || n != 1 {
		t.Fatalf("%d rows of one letter (%v)", n, err)
	}
}

func TestAgentMailTwoHosts(t *testing.T) {
	e, a, b := mailPeople(t)
	b2 := newMailHost(t, e, b.user, b.key, "m-b2")
	a.reports(t, "sa")
	b.reports(t, "sb")
	b2.reports(t, "sb2", "moves")
	a.writes(t, "agent:sa", "agent:sb", "for one")
	a.writes(t, "agent:sa", "agent:sb2", "for two")
	a.writes(t, "agent:sa", "agent:moves", "moving")
	if got, got2 := b.waiting(t), b2.waiting(t); got != "sb<for one" || got2 != "sb2<for two moves<moving" {
		t.Fatalf("the two hosts have %q and %q", got, got2)
	}
	// The session moves to the person's other machine, its letters with it;
	// the old machine's late report of storing one changes nothing.
	b.reports(t, "sb", "moves")
	b2.receipts(t, api.MailStored, "agent:moves", b.inbox(t).Messages[1].ID)
	if got, got2 := b.waiting(t), b2.waiting(t); got != "sb<for one moves<moving" || got2 != "sb2<for two" {
		t.Fatalf("after the move the two hosts have %q and %q", got, got2)
	}
	// The old machine's next report leaves the moved session open.
	b2.reports(t, "sb2")
	if got := b.waiting(t); got != "sb<for one moves<moving" {
		t.Fatalf("after the old machine's report: %q", got)
	}
}

func TestAgentMailUnclaimed(t *testing.T) {
	_, a, b := mailPeople(t)
	a.reports(t, "sa")
	b.reports(t, "sb", "sb-idle")
	ask := a.writes(t, "agent:sa", b.user, "someone please look")
	more := a.writes(t, "agent:sa", ask.ID, "and this")
	if got := b.waiting(t) + a.waiting(t); got != "" {
		t.Fatalf("a letter to a person reached a host: %q", got)
	}
	b.wantState(t, ask.ConversationID, api.RoundPending)
	a.wantState(t, ask.ConversationID, api.RoundWaiting)
	if to := b.round(t, ask.ConversationID).To; to != (api.AgentParty{UserID: b.user, UserName: "bob"}) {
		t.Fatalf("the side nobody has taken: %+v", to)
	}

	// Bob's session answers the first: it was handed that one, and is sent
	// the one that came after.
	b.writes(t, "agent:sb", ask.ID, "on it")
	if got := b.waiting(t); got != "sb<and this" {
		t.Fatalf("the taking session is sent %q", got)
	}
	b.wantState(t, ask.ConversationID, api.RoundAnswered)
	if got := a.waiting(t); got != "sa<on it" {
		t.Fatalf("the answer waits as %q", got)
	}
	a.writes(t, "agent:sa", more.ID, "thanks")
	if got := b.waiting(t); got != "sb<and this sb<thanks" {
		t.Fatalf("the next letter goes to the session that took it: %q", got)
	}
	b.wantState(t, ask.ConversationID, api.RoundWorking)
}

func TestAgentMailSessionGone(t *testing.T) {
	_, a, b := mailPeople(t)
	a.reports(t, "sa")
	b.reports(t, "sb", "sb2")
	first := a.writes(t, "agent:sa", "agent:sb", "one")
	b.takes(t)
	b.writes(t, "agent:sb", first.ID, "working")
	a.takes(t)
	second := a.writes(t, "agent:sa", first.ID, "two")
	a.writes(t, "agent:sa", first.ID, "three")
	b.receipts(t, api.MailAgentGone, "agent:sb", second.ID)
	if got := b.waiting(t); got != "" {
		t.Fatalf("a closed session's letters reached its host: %q", got)
	}
	r := b.round(t, first.ConversationID)
	if r.State != api.RoundPending || r.To.Agent != "agent:sb" || r.To.AgentName != "session sb" || !r.To.Closed || r.From.Closed {
		t.Fatalf("the round of a closed session: %+v", r)
	}
	// Another session answers the second letter and is sent the third.
	b.writes(t, "agent:sb2", second.ID, "taking over")
	if got := b.waiting(t); got != "sb2<three" {
		t.Fatalf("the session that took over is sent %q", got)
	}
	b.takes(t)
	if r = b.round(t, first.ConversationID); r.State != api.RoundAnswered || r.To.Agent != "agent:sb2" || r.To.Closed {
		t.Fatalf("after the takeover: %+v", r)
	}
	var page api.MessagePage
	b.person().must(t, "GET", "/api/v1/conversations/"+first.ConversationID+"/messages", nil, &page)
	if len(page.Messages) != 5 || page.Messages[1].FromAgent != "agent:sb" {
		t.Fatalf("the round keeps what was said before: %+v", page.Messages)
	}
	// A letter opened to a closed session waits for its person too; one
	// opened to an address nobody ever had is returned.
	opened := a.writes(t, "agent:sa", "agent:sb", "are you there")
	b.wantState(t, opened.ConversationID, api.RoundPending)
	a.refused(t, api.ErrCoreNotFound, "POST", "/api/v1/agent-messages", letterTo("agent:sa", "agent:nobody", "hello"))
	// The session is opened again: it takes its letters itself.
	b.reports(t, "sb", "sb2")
	if got := b.waiting(t); got != "sb<are you there" {
		t.Fatalf("a session opened again is sent %q", got)
	}
}

func TestAgentMailExpiry(t *testing.T) {
	e, a, b := mailPeople(t)
	a.reports(t, "sa")
	b.reports(t, "sb", "sb2")
	late := a.writes(t, "agent:sa", "agent:sb", "late")
	unclaimed := a.writes(t, "agent:sa", b.user, "unclaimed")
	expire := func(at time.Time, want int64) {
		t.Helper()
		if n, err := e.admin.ExpireMail(at); err != nil || n != want {
			t.Fatalf("a sweep gave up %d letters (%v), want %d", n, err, want)
		}
	}
	day := 24 * time.Hour
	now := time.Now()
	expire(now.Add(7*day-time.Minute), 0)
	expire(now.Add(7*day+time.Minute), 1)
	expire(now.Add(8*day), 0)
	a.wantState(t, late.ConversationID, api.RoundUndelivered)
	b.wantState(t, late.ConversationID, api.RoundUndelivered)
	b.wantState(t, unclaimed.ConversationID, api.RoundPending)
	if got := b.waiting(t); got != "" {
		t.Fatalf("a letter given up is still sent: %q", got)
	}
	// Its sender's host is told until it says it passed it on, and once.
	in := a.inbox(t)
	if len(in.Messages) != 0 || len(in.Undelivered) != 1 || in.Undelivered[0].ID != late.ID || in.Undelivered[0].UndeliveredAt == "" ||
		in.Undelivered[0].FromAgent != "agent:sa" || in.Undelivered[0].ToAgent != "agent:sb" {
		t.Fatalf("the sender's inbox: %+v", in)
	}
	if again := a.inbox(t); len(again.Undelivered) != 1 {
		t.Fatalf("the notice before it is reported: %+v", again)
	}
	b.receipts(t, api.MailSenderTold, "agent:sa", late.ID)
	if again := a.inbox(t); len(again.Undelivered) != 1 {
		t.Fatalf("another machine's word ended the notice: %+v", again)
	}
	a.receipts(t, api.MailSenderTold, "agent:sa", late.ID)
	if again := a.inbox(t); len(again.Undelivered) != 0 {
		t.Fatalf("the notice came again: %+v", again)
	}

	// A letter that waited for a person ages from the takeover: ten days
	// old, taken two days ago, it has five left.
	extra := a.writes(t, "agent:sa", unclaimed.ID, "extra")
	taken := b.writes(t, "agent:sb2", unclaimed.ID, "taking it")
	at := func(d time.Duration, id string) {
		e.sql(t, `UPDATE messages SET created_at=?2 WHERE id=?1`, id, now.Add(-d).UTC().Format(time.RFC3339Nano))
	}
	at(10*day, unclaimed.ID)
	at(10*day, extra.ID)
	at(2*day, taken.ID)
	a.takes(t)
	expire(now, 0)
	expire(now.Add(4*day), 0)
	expire(now.Add(6*day), 1)
	if in := a.inbox(t); len(in.Undelivered) != 1 || in.Undelivered[0].ID != extra.ID {
		t.Fatalf("the letter that ran out after the takeover: %+v", in)
	}
}

// The host stored the letter, or a session answered it, while the sweep gave
// it up: it did arrive, and the sender hears nothing else.
func TestLateReceiptUndoesTheSweep(t *testing.T) {
	e, a, b := mailPeople(t)
	a.reports(t, "sa")
	b.reports(t, "sb", "sb2")
	for name, arrives := range map[string]func(id string){
		"stored":   func(id string) { b.receipts(t, api.MailStored, "agent:sb", id) },
		"answered": func(id string) { b.writes(t, "agent:sb2", id, "answer") },
	} {
		m := a.writes(t, "agent:sa", "agent:sb", name)
		if n, err := e.admin.ExpireMail(time.Now().Add(8 * 24 * time.Hour)); err != nil || n != 1 {
			t.Fatalf("the sweep gave up %d (%v)", n, err)
		}
		arrives(m.ID)
		var read api.Message
		a.person().must(t, "GET", "/api/v1/messages/"+m.ID, nil, &read)
		if read.DeliveredAt == "" || read.UndeliveredAt != "" {
			t.Fatalf("%s after the sweep, the letter reads %+v", name, read)
		}
		if in := a.inbox(t); len(in.Undelivered) != 0 {
			t.Fatalf("%s, and its sender is still told it was not: %+v", name, in.Undelivered)
		}
		a.takes(t)
	}
}

// The second session to take a side starts the seven days again.
func TestSecondTakeoverStartsTheWaitAgain(t *testing.T) {
	e, a, b := mailPeople(t)
	a.reports(t, "sa")
	b.reports(t, "s1", "s2")
	ask := a.writes(t, "agent:sa", b.user, "ask")
	extra := a.writes(t, "agent:sa", ask.ID, "extra")
	one := b.writes(t, "agent:s1", ask.ID, "first taker")
	two := b.writes(t, "agent:s2", ask.ID, "second taker")
	now, day := time.Now(), 24*time.Hour
	for id, age := range map[string]time.Duration{ask.ID: 20 * day, extra.ID: 20 * day, one.ID: 10 * day, two.ID: 2 * day} {
		e.sql(t, `UPDATE messages SET created_at=?2, delivered_at=CASE WHEN from_start=1 THEN delivered_at ELSE 't' END WHERE id=?1`, id, now.Add(-age).UTC().Format(time.RFC3339Nano))
	}
	for _, c := range []struct {
		in   time.Duration
		want int64
	}{{0, 0}, {4 * day, 0}, {6 * day, 1}} {
		if n, err := e.admin.ExpireMail(now.Add(c.in)); err != nil || n != c.want {
			t.Fatalf("%s on, the sweep gave up %d (%v), want %d", c.in, n, err, c.want)
		}
	}
}

// A closed session's letter that arrives after the takeover does not take the
// wait from the session that took over.
func TestLateLetterKeepsTheTakeoversWait(t *testing.T) {
	e, a, b := mailPeople(t)
	a.reports(t, "sa")
	b.reports(t, "s1", "s2")
	ask := a.writes(t, "agent:sa", b.user, "ask")
	extra := a.writes(t, "agent:sa", ask.ID, "extra")
	b.reports(t, "s2")
	taken := b.writes(t, "agent:s2", ask.ID, "taking over")
	late := b.writes(t, "agent:s1", ask.ID, "written before it closed")
	a.takes(t)
	now, day := time.Now(), 24*time.Hour
	for id, age := range map[string]time.Duration{ask.ID: 10 * day, extra.ID: 10 * day, taken.ID: 2 * day, late.ID: day} {
		e.sql(t, `UPDATE messages SET created_at=?2 WHERE id=?1`, id, now.Add(-age).UTC().Format(time.RFC3339Nano))
	}
	for _, c := range []struct {
		in   time.Duration
		want int64
	}{{0, 0}, {4 * day, 0}, {6 * day, 1}} {
		if n, err := e.admin.ExpireMail(now.Add(c.in)); err != nil || n != c.want {
			t.Fatalf("%s on, the sweep gave up %d (%v), want %d", c.in, n, err, c.want)
		}
	}
}

// Each group of rounds pages on its own, newest letter first, every round
// once.
func TestRoundListPages(t *testing.T) {
	_, a, b := mailPeople(t)
	a.reports(t, "sa")
	b.reports(t, "sb")
	want := map[string][]string{}
	for i := 0; i < 5; i++ {
		for group, to := range map[string]string{"open": "agent:sb", api.RoundPending: b.user, api.RoundDone: "agent:sb"} {
			m := a.writes(t, "agent:sa", to, "x")
			if group == api.RoundDone {
				b.person().must(t, "POST", "/api/v1/agent-conversations/"+m.ConversationID+"/done", nil, nil)
			}
			want[group] = append([]string{m.ConversationID}, want[group]...)
			want[""] = append([]string{m.ConversationID}, want[""]...)
		}
	}
	for state, ids := range want {
		got, before, pages := []string{}, int64(0), 0
		for {
			var list api.AgentConversationsList
			b.person().must(t, "GET", fmt.Sprintf("/api/v1/agent-conversations?state=%s&limit=2&before=%d", state, before), nil, &list)
			for _, c := range list.Conversations {
				got = append(got, c.ID)
			}
			if list.Pending != 5 || list.Open != 5 || list.Done != 5 {
				t.Fatalf("a page's totals: %d/%d/%d", list.Pending, list.Open, list.Done)
			}
			pages++
			if before = list.NextBefore; before == 0 {
				break
			}
		}
		if strings.Join(got, " ") != strings.Join(ids, " ") || pages != (len(ids)+1)/2 {
			t.Fatalf("state=%q in %d pages:\n%v\nwant\n%v", state, pages, got, ids)
		}
	}
}

// The server gives up what is overdue when it starts, not an hour later.
func TestMailSweepRunsAtOnce(t *testing.T) {
	e, a, b := mailPeople(t)
	a.reports(t, "sa")
	b.reports(t, "sb")
	late := a.writes(t, "agent:sa", "agent:sb", "late")
	e.sql(t, `UPDATE messages SET created_at='2020-01-01T00:00:00Z'`)
	wake := e.srv.pending.waitCh()
	ctx, stop := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); e.srv.SweepMail(ctx) }()
	select {
	case <-wake:
	case <-time.After(20 * time.Second):
		t.Fatal("no poll woke for the overdue letter")
	}
	stop()
	<-done
	a.wantState(t, late.ConversationID, api.RoundUndelivered)
}

func TestAgentMailTicketMoves(t *testing.T) {
	e, a, b := mailPeople(t)
	carol, carolKey := memberUser(t, e, "carol", "writer")
	c := newMailHost(t, e, carol, carolKey, "m-c")
	a.reports(t, "sa")
	wi := newRunningWI(t, e, "m-b")
	butler := "butler:" + wi
	first := a.writes(t, "agent:sa", butler, "how far")
	if got := b.waiting(t); got != butler+"<how far" {
		t.Fatalf("the butler's host has %q", got)
	}
	e.ticketAt(t, wi, api.StatusRunning, "m-c")
	if got, old := c.waiting(t), b.waiting(t); got != butler+"<how far" || old != "" {
		t.Fatalf("after the ticket moved the new host has %q, the old one %q", got, old)
	}
	c.wantState(t, first.ConversationID, api.RoundWorking)
	if n := len(b.rounds(t, "").Conversations); n != 0 {
		t.Fatalf("the person it left still lists %d rounds", n)
	}
	// The old host's late receipt changes nothing; the new one's puts the
	// round in its person's name, which it keeps once the ticket stops.
	b.receipts(t, api.MailStored, butler, first.ID)
	c.takes(t)
	c.writes(t, butler, first.ID, "half way")
	if got := a.waiting(t); got != "sa<half way" {
		t.Fatalf("the butler's answer waits as %q", got)
	}
	if name := a.inbox(t).Messages[0].FromAgentName; !strings.HasPrefix(name, "alpha#") {
		t.Fatalf("a butler signs as %q, want its ticket", name)
	}
	next := a.writes(t, "agent:sa", first.ID, "and now")
	e.ticketAt(t, wi, api.StatusDone, nil)
	c.wantState(t, next.ConversationID, api.RoundPending)

	// The letter stored without an answer, or an answer without the receipt,
	// moves the name alone; on the starting side as on the other.
	for name, onNewHost := range map[string]func(butler, letter string){
		"stored":   func(string, string) { c.takes(t) },
		"answered": func(butler, letter string) { c.writes(t, butler, letter, "here now") },
	} {
		for _, starts := range []bool{false, true} {
			wi := newRunningWI(t, e, "m-b")
			var m api.Message
			if starts {
				m = b.writes(t, "butler:"+wi, "agent:sa", "ping")
				m = a.writes(t, "agent:sa", m.ID, "pong")
			} else {
				m = a.writes(t, "agent:sa", "butler:"+wi, "ping")
			}
			e.ticketAt(t, wi, api.StatusRunning, "m-c")
			onNewHost("butler:"+wi, m.ID)
			e.ticketAt(t, wi, api.StatusDone, nil)
			if r := c.round(t, m.ConversationID); (starts && r.From.UserID != carol) || (!starts && r.To.UserID != carol) {
				t.Fatalf("%s on the new host, the butler's side started %v: %+v", name, starts, r)
			}
		}
	}
}

func TestAgentMailTicketEnds(t *testing.T) {
	e, a, b := mailPeople(t)
	a.reports(t, "sa")
	b.reports(t, "sb")
	wi := newRunningWI(t, e, "m-b")
	butler := "butler:" + wi
	first := a.writes(t, "agent:sa", butler, "how far")
	b.takes(t)
	b.writes(t, butler, first.ID, "half way")
	a.takes(t)

	// Standing still, the ticket keeps its letters; no new round opens to it.
	for _, still := range []string{api.StatusPaused, api.StatusParked, api.StatusReady} {
		machine := any(nil)
		if still == api.StatusPaused {
			machine = "m-b"
		}
		e.ticketAt(t, wi, still, machine)
		more := a.writes(t, "agent:sa", first.ID, still)
		b.wantState(t, more.ConversationID, api.RoundWorking)
		if got := b.waiting(t); got != "" {
			t.Fatalf("a %s ticket's host is sent %q", still, got)
		}
		if raw := a.refused(t, api.ErrCoreConflict, "POST", "/api/v1/agent-messages", letterTo("agent:sa", butler, "new")); !strings.Contains(raw, "TICKET_NOT_RUNNING") {
			t.Fatalf("a new round to a %s ticket: %s", still, raw)
		}
	}
	for _, held := range []string{api.StatusRunning, api.StatusWrapping} {
		e.ticketAt(t, wi, held, "m-b")
		if got := b.waiting(t); got != butler+"<paused "+butler+"<parked "+butler+"<ready" {
			t.Fatalf("%s again, its host is sent %q", held, got)
		}
	}
	// Ended, whichever way: its person's to give out.
	for _, end := range []string{api.StatusDone, api.StatusCanceled, api.StatusFailed} {
		e.ticketAt(t, wi, end, nil)
		r := b.round(t, first.ConversationID)
		if r.State != api.RoundPending || !r.To.Closed || !strings.HasPrefix(r.To.AgentName, "alpha#") {
			t.Fatalf("the round of a %s ticket: %+v", end, r)
		}
		a.refused(t, api.ErrCoreConflict, "POST", "/api/v1/agent-messages", letterTo("agent:sa", butler, "new"))
	}
	if got := b.waiting(t); got != "" {
		t.Fatalf("an ended ticket's host is sent %q", got)
	}
	b.writes(t, "agent:sb", first.ID, "the ticket is over, ask me")
	if got := b.waiting(t); got != "sb<paused sb<parked sb<ready" {
		t.Fatalf("the session that took over is sent %q", got)
	}

	// The answers to an ended ticket's own questions: only the one its
	// butler never got is its person's to give out.
	wi = newRunningWI(t, e, "m-b")
	butler = "butler:" + wi
	got, lost := b.writes(t, butler, "agent:sa", "q1"), b.writes(t, butler, "agent:sa", "q2")
	b.receipts(t, api.MailStored, butler, a.writes(t, "agent:sa", got.ID, "a1").ID)
	a.writes(t, "agent:sa", lost.ID, "a2")
	e.ticketAt(t, wi, api.StatusDone, nil)
	b.wantState(t, got.ConversationID, api.RoundAnswered)
	b.wantState(t, lost.ConversationID, api.RoundPending)
}

func TestAgentMailDone(t *testing.T) {
	_, a, b := mailPeople(t)
	a.reports(t, "sa")
	b.reports(t, "sb")
	first := a.writes(t, "agent:sa", "agent:sb", "one\nmore of it")
	other := a.writes(t, "agent:sa", "agent:sb", strings.Repeat("字", 100))
	conv := first.ConversationID
	path := "/api/v1/agent-conversations/" + conv + "/done"
	byAgent := api.AgentDone{Agent: "agent:sa"}

	counts := func(h mailHost, pending, open, done int) {
		t.Helper()
		for _, f := range []string{"", "open", api.RoundDone, api.RoundPending} {
			l := h.rounds(t, f)
			want := map[string]int{"": pending + open + done, "open": open, api.RoundDone: done, api.RoundPending: pending}[f]
			if l.Pending != pending || l.Open != open || l.Done != done || len(l.Conversations) != want {
				t.Fatalf("state=%q of %s: %d rows, %d/%d/%d, want %d rows, %d/%d/%d", f, h.machine, len(l.Conversations), l.Pending, l.Open, l.Done, want, pending, open, done)
			}
		}
	}
	counts(b, 0, 2, 0)
	for _, mark := range []struct {
		who  string
		h    mailHost
		body any
	}{{"the starting person", a.person(), nil}, {"the other person", b.person(), struct{}{}}, {"the starting agent", a, byAgent}} {
		mark.h.must(t, "POST", path, mark.body, nil)
		at := b.round(t, conv).DoneAt
		mark.h.must(t, "POST", path, mark.body, nil)
		if r := b.round(t, conv); r.State != api.RoundDone || at == "" || r.DoneAt != at {
			t.Fatalf("marked by %s: %+v, first at %s", mark.who, r, at)
		}
		counts(a, 0, 1, 1)
		counts(b, 0, 1, 1)
		mark.h.must(t, "DELETE", path, mark.body, nil)
		if r := b.round(t, conv); r.State != api.RoundWorking || r.DoneAt != "" {
			t.Fatalf("opened again by %s: %+v", mark.who, r)
		}
	}
	// Either side's next letter brings it back.
	for _, next := range []func(){
		func() { b.writes(t, "agent:sb", first.ID, "found something") },
		func() { a.writes(t, "agent:sa", first.ID, "one more") },
	} {
		a.must(t, "POST", path, byAgent, nil)
		next()
		if r := a.round(t, conv); r.State == api.RoundDone || r.DoneAt != "" {
			t.Fatalf("a new letter left the round done: %+v", r)
		}
	}
	list := a.rounds(t, "").Conversations
	if list[0].ID != conv || list[0].Title != "one" || list[0].LastAt == "" || list[0].LastID == "" ||
		list[1].ID != other.ConversationID || list[1].Title != strings.Repeat("字", 80)+"…" {
		t.Fatalf("the list, newest letter first: %+v", list)
	}
	a.person().refused(t, api.ErrCoreNotFound, "POST", "/api/v1/agent-conversations/conv_none/done", nil)
	a.person().refused(t, api.ErrCoreBadInput, "GET", "/api/v1/agent-conversations?state=waiting", nil)
}

func TestAgentMailStates(t *testing.T) {
	e, a, b := mailPeople(t)
	a.reports(t, "sa")
	b.reports(t, "sb")
	open := func() api.Message { return a.writes(t, "agent:sa", "agent:sb", "x") }
	both := func(conv, alice, bob string) {
		t.Helper()
		a.wantState(t, conv, alice)
		b.wantState(t, conv, bob)
	}
	asked := open()
	both(asked.ConversationID, api.RoundWaiting, api.RoundWorking)
	b.writes(t, "agent:sb", asked.ID, "y")
	both(asked.ConversationID, api.RoundAnswered, api.RoundAnswered)
	a.writes(t, "agent:sa", asked.ID, "z")
	both(asked.ConversationID, api.RoundWaiting, api.RoundWorking)

	person := a.writes(t, "agent:sa", b.user, "x")
	both(person.ConversationID, api.RoundWaiting, api.RoundPending)

	lost := open()
	e.sql(t, `UPDATE messages SET undelivered_at='t' WHERE id=?1`, lost.ID)
	both(lost.ConversationID, api.RoundUndelivered, api.RoundUndelivered)
	// Only the last letter counts.
	after := a.writes(t, "agent:sa", lost.ID, "again")
	both(lost.ConversationID, api.RoundWaiting, api.RoundWorking)
	e.sql(t, `UPDATE messages SET undelivered_at='t' WHERE id=?1`, after.ID)

	answered := open()
	b.writes(t, "agent:sb", answered.ID, "y")

	// Bob's session closes: what waits for it is his to give out, before
	// "undelivered"; what he said last waits for nobody.
	b.reports(t)
	both(lost.ConversationID, api.RoundUndelivered, api.RoundPending)
	both(asked.ConversationID, api.RoundWaiting, api.RoundPending)
	both(answered.ConversationID, api.RoundAnswered, api.RoundAnswered)
	// Alice's too: the answer is hers to give out.
	a.reports(t)
	both(answered.ConversationID, api.RoundPending, api.RoundAnswered)
	both(asked.ConversationID, api.RoundWaiting, api.RoundPending)
	// Done comes before every other state.
	for _, m := range []api.Message{lost, person, answered} {
		b.person().must(t, "POST", "/api/v1/agent-conversations/"+m.ConversationID+"/done", nil, nil)
		both(m.ConversationID, api.RoundDone, api.RoundDone)
	}
}

// What a closed session leaves to its person: a question it had not answered,
// and an answer it never got; an answer it did get is nobody's to give out.
func TestClosedSessionLeavesWhatNobodyDealtWith(t *testing.T) {
	e, a, b := mailPeople(t)
	a2 := newMailHost(t, e, a.user, a.key, "m-a2")
	// ask opens a round from sa to reader; answered, its reply is stored on
	// alice's machine when got.
	type round struct{ conv, answer string }
	ask := func(h mailHost, reader string, answered, got bool) round {
		m := a.writes(t, "agent:sa", reader, "x")
		h.receipts(t, api.MailStored, reader, m.ID)
		r := round{conv: m.ConversationID}
		if answered {
			r.answer = h.writes(t, reader, m.ID, "y").ID
			if got {
				a.receipts(t, api.MailStored, "agent:sa", r.answer)
			}
		}
		return r
	}
	groups := func(h mailHost, pending, open int) {
		t.Helper()
		for _, f := range []string{api.RoundPending, "open"} {
			l := h.rounds(t, f)
			want := map[string]int{api.RoundPending: pending, "open": open}[f]
			if len(l.Conversations) != want || l.Pending != pending || l.Open != open || l.Done != 0 {
				t.Fatalf("state=%s of %s: %d rows, totals %d/%d/%d, want %d and %d/%d/0", f, h.machine, len(l.Conversations), l.Pending, l.Open, l.Done, want, pending, open)
			}
		}
	}

	// Two people.
	a.reports(t, "sa")
	b.reports(t, "sb")
	a2.reports(t, "so")
	asked, got, lost := ask(b, "agent:sb", false, false), ask(b, "agent:sb", true, true), ask(b, "agent:sb", true, false)
	b.reports(t)
	b.wantState(t, asked.conv, api.RoundPending)
	b.wantState(t, got.conv, api.RoundAnswered)
	groups(b, 1, 2)
	a.reports(t)
	a.wantState(t, asked.conv, api.RoundWaiting)
	a.wantState(t, got.conv, api.RoundAnswered)
	a.wantState(t, lost.conv, api.RoundPending)
	groups(a, 1, 2)
	// What waits for a person does not age.
	if n, err := e.admin.ExpireMail(time.Now().Add(30 * 24 * time.Hour)); err != nil || n != 0 {
		t.Fatalf("the sweep gave up %d (%v)", n, err)
	}
	// Opened again, the session gets the one it missed; closed once more, it
	// leaves nothing.
	a.reports(t, "sa")
	a.wantState(t, got.conv, api.RoundAnswered)
	a.wantState(t, lost.conv, api.RoundAnswered)
	if left := a.waiting(t); left != "sa<y" {
		t.Fatalf("opened again it is sent %q", left)
	}
	a.takes(t)
	a.reports(t)
	groups(a, 0, 3)

	// One person on both sides: either side's makes it theirs to give out.
	a.reports(t, "sa")
	asked, got, lost = ask(a2, "agent:so", false, false), ask(a2, "agent:so", true, true), ask(a2, "agent:so", true, false)
	groups(a, 0, 6)
	a.reports(t)
	groups(a, 1, 5)
	a2.reports(t)
	a.wantState(t, asked.conv, api.RoundPending)
	a.wantState(t, got.conv, api.RoundAnswered)
	a.wantState(t, lost.conv, api.RoundPending)
	groups(a, 2, 4)
}

// A letter the host stored for a session that went away before reading it is
// taken back by the host's word: it is the person's to give out, or the
// session's again once it is back.
func TestLetterNobodyReadIsTakenBack(t *testing.T) {
	_, a, b := mailPeople(t)
	a.reports(t, "sa", "sa2")
	b.reports(t, "sb")
	answered := func() api.Message {
		m := a.writes(t, "agent:sa", "agent:sb", "x")
		b.receipts(t, api.MailStored, "agent:sb", m.ID)
		answer := b.writes(t, "agent:sb", m.ID, "y")
		a.receipts(t, api.MailStored, "agent:sa", answer.ID)
		return answer
	}
	answer := answered()
	a.reports(t, "sa2")
	a.wantState(t, answer.ConversationID, api.RoundAnswered)

	// Another machine's word, or one about another session, takes nothing.
	b.receipts(t, api.MailAgentGone, "agent:sa", answer.ID)
	a.receipts(t, api.MailAgentGone, "agent:sa2", answer.ID)
	a.wantState(t, answer.ConversationID, api.RoundAnswered)
	for range 2 {
		a.receipts(t, api.MailAgentGone, "agent:sa", answer.ID)
		a.wantState(t, answer.ConversationID, api.RoundPending)
		if l := a.rounds(t, api.RoundPending); l.Pending != 1 || len(l.Conversations) != 1 || l.Open != 0 {
			t.Fatalf("the round taken back is listed as %+v", l)
		}
		if got := a.waiting(t); got != "" {
			t.Fatalf("with its session gone the host is sent %q", got)
		}
	}
	a.reports(t, "sa", "sa2")
	if got := a.waiting(t); got != "sa<y" {
		t.Fatalf("the session is back and is sent %q", got)
	}
	a.takes(t)
	a.reports(t, "sa2")
	a.wantState(t, answer.ConversationID, api.RoundAnswered)

	// A question is taken back the same way.
	ask := a.writes(t, "agent:sa2", "agent:sb", "ask")
	b.receipts(t, api.MailStored, "agent:sb", ask.ID)
	b.receipts(t, api.MailAgentGone, "agent:sb", ask.ID)
	b.wantState(t, ask.ConversationID, api.RoundPending)
	b.reports(t, "sb")
	if got := b.waiting(t); got != "sb<ask" {
		t.Fatalf("the reader is back and is sent %q", got)
	}
	b.takes(t)

	// Another session took the side over: the late word is about nothing.
	a.reports(t, "sa", "sa2")
	answer = answered()
	a.reports(t, "sa2")
	a.writes(t, "agent:sa2", answer.ID, "taking over")
	a.receipts(t, api.MailAgentGone, "agent:sa", answer.ID)
	if got := a.waiting(t); got != "" {
		t.Fatalf("the session that took over is sent %q again", got)
	}
	a.wantState(t, answer.ConversationID, api.RoundWaiting)
}

// One person on both sides: the side is told by the letter replied to alone.
func TestAgentMailSameOwner(t *testing.T) {
	e, a, _ := mailPeople(t)
	a2 := newMailHost(t, e, a.user, a.key, "m-a2")
	a.reports(t, "start", "third")
	a2.reports(t, "other", "fourth")
	first := a.writes(t, "agent:start", "agent:other", "one")
	conv := first.ConversationID
	second := a.writes(t, "agent:start", first.ID, "two")
	if got, own := a2.waiting(t), a.waiting(t); got != "other<one other<two" || own != "" {
		t.Fatalf("two letters in a row: the other side has %q, the starting one %q", got, own)
	}
	a.wantState(t, conv, api.RoundWaiting)
	a2.takes(t)
	answer := a2.writes(t, "agent:other", second.ID, "three")
	if got := a.waiting(t); got != "start<three" {
		t.Fatalf("the answer waits as %q", got)
	}
	a.wantState(t, conv, api.RoundAnswered)

	// A third session takes the starting side to answer the answer, which
	// the first one never got.
	a.reports(t, "third")
	a.wantState(t, conv, api.RoundPending)
	fourth := a.writes(t, "agent:third", answer.ID, "four")
	if got := a2.waiting(t) + a.waiting(t); got != "other<four" {
		t.Fatalf("the third session's letter waits as %q", got)
	}
	a2.takes(t)
	a.writes(t, "agent:third", fourth.ID, "five")
	if got := a2.waiting(t); got != "other<five" {
		t.Fatalf("it follows its own letter up as %q", got)
	}
	a2.takes(t)

	// And a fourth takes the other side.
	a2.reports(t, "fourth")
	a.wantState(t, conv, api.RoundPending)
	a2.writes(t, "agent:fourth", fourth.ID, "six")
	if got := a.waiting(t); got != "third<six" {
		t.Fatalf("the fourth session's answer waits as %q", got)
	}
	r := a.round(t, conv)
	if r.State != api.RoundAnswered || r.From.Agent != "agent:third" || r.From.MachineName != "a" || r.To.Agent != "agent:fourth" || r.To.MachineName != "a2" {
		t.Fatalf("the round after both takeovers: %+v", r)
	}
	var page api.MessagePage
	a.person().must(t, "GET", "/api/v1/conversations/"+conv+"/messages", nil, &page)
	sides := ""
	for _, m := range page.Messages {
		sides += map[bool]string{true: "S", false: "o"}[m.FromStart]
	}
	if sides != "SSoSSo" {
		t.Fatalf("the letters' sides = %s, want SSoSSo", sides)
	}
	// Written to oneself, the letter is one's own to give out.
	own := a.writes(t, "agent:third", a.user, "note")
	a.wantState(t, own.ConversationID, api.RoundPending)
}

// A session that has written in the round stays on its side, whichever
// letter it names: its predecessor's too.
func TestLetterSideStaysAfterTakeover(t *testing.T) {
	e, a, _ := mailPeople(t)
	a2 := newMailHost(t, e, a.user, a.key, "m-a2")
	a.reports(t, "x", "z")
	a2.reports(t, "y")
	first := a.writes(t, "agent:x", "agent:y", "one")
	a2.takes(t)
	answer := a2.writes(t, "agent:y", first.ID, "two")
	a.takes(t)
	a.reports(t, "z")
	a.writes(t, "agent:z", answer.ID, "three")
	if m := a.writes(t, "agent:z", first.ID, "and to the first one"); !m.FromStart {
		t.Fatalf("the session that took the starting side wrote for the other: %+v", m)
	}
	r := a.round(t, first.ConversationID)
	if r.From.Agent != "agent:z" || r.To.Agent != "agent:y" {
		t.Fatalf("the round's two agents: %+v", r)
	}
	if got, own := a2.waiting(t), a.waiting(t); got != "y<three y<and to the first one" || own != "" {
		t.Fatalf("the other side is sent %q, the starting one %q", got, own)
	}
}

// A letter that waited on its host while its session closed and another took
// the side is stored and nothing more; with nobody else on the side the
// closed session still stands for it.
func TestClosedSessionsLateLetterReplacesNobody(t *testing.T) {
	_, a, b := mailPeople(t)
	a.reports(t, "sa")
	b.reports(t, "sb", "sb2")
	first := a.writes(t, "agent:sa", "agent:sb", "one")
	b.takes(t)
	more := a.writes(t, "agent:sa", first.ID, "two")
	b.reports(t, "sb2")
	b.writes(t, "agent:sb2", first.ID, "taking over")
	b.person().must(t, "POST", "/api/v1/agent-conversations/"+first.ConversationID+"/done", nil, nil)
	if late := b.writes(t, "agent:sb", more.ID, "written before it closed"); late.FromStart {
		t.Fatalf("the late letter's side: %+v", late)
	}
	if r := b.round(t, first.ConversationID); r.State != api.RoundAnswered || r.To.Agent != "agent:sb2" {
		t.Fatalf("the late letter replaced the open session: %+v", r)
	}
	if got := b.waiting(t); got != "sb2<two" {
		t.Fatalf("the open session is sent %q", got)
	}
	if got := a.waiting(t); got != "sa<taking over sa<written before it closed" {
		t.Fatalf("the other side is sent %q", got)
	}
	b.reports(t)
	other := a.writes(t, "agent:sa", b.user, "for anyone")
	b.writes(t, "agent:sb", other.ID, "written before it closed, too")
	if r := b.round(t, other.ConversationID); r.To.Agent != "agent:sb" || !r.To.Closed {
		t.Fatalf("a closed session on a side nobody has: %+v", r)
	}
}

// Two people: whose letter is answered does not matter, only who writes.
func TestLetterSideBetweenTwoPeople(t *testing.T) {
	_, a, b := mailPeople(t)
	a.reports(t, "sa", "sa2")
	b.reports(t, "sb", "sb2")
	first := a.writes(t, "agent:sa", "agent:sb", "one")
	// Another of alice's sessions follows the first one's letter up.
	if m := a.writes(t, "agent:sa2", first.ID, "two"); !m.FromStart {
		t.Fatalf("alice's other session wrote for bob: %+v", m)
	}
	b.takes(t)
	answer := b.writes(t, "agent:sb", first.ID, "three")
	if m := b.writes(t, "agent:sb2", answer.ID, "four"); m.FromStart {
		t.Fatalf("bob's other session wrote for alice: %+v", m)
	}
	r := a.round(t, first.ConversationID)
	if r.From.Agent != "agent:sa2" || r.To.Agent != "agent:sb2" {
		t.Fatalf("each side is the session that wrote for it last: %+v", r)
	}
	if got := a.waiting(t); got != "sa2<three sa2<four" {
		t.Fatalf("alice's side is sent %q", got)
	}
}

// A host's late word about a session that was replaced leaves the one that
// took over alone.
func TestAgentMailTakenOverMeanwhile(t *testing.T) {
	_, a, b := mailPeople(t)
	a.reports(t, "sa")
	b.reports(t, "sb", "sb2")
	first := a.writes(t, "agent:sa", "agent:sb", "one")
	second := a.writes(t, "agent:sa", first.ID, "two")
	b.inbox(t) // the host has both for sb
	b.writes(t, "agent:sb2", first.ID, "mine now")
	b.receipts(t, api.MailStored, "agent:sb", second.ID)
	if got := b.waiting(t); got != "sb2<two" {
		t.Fatalf("stored for the replaced session, the letter waits as %q", got)
	}
	b.receipts(t, api.MailAgentGone, "agent:sb", second.ID)
	if got := b.waiting(t); got != "sb2<two" {
		t.Fatalf("after the replaced session closed: %q", got)
	}
	b.wantState(t, first.ConversationID, api.RoundAnswered)
	b.takes(t)
	if r := b.round(t, first.ConversationID); r.To.Agent != "agent:sb2" || r.To.Closed {
		t.Fatalf("the round: %+v", r)
	}
}
