package server

import (
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/machinesign"
)

const (
	reportPath  = "/api/v1/machines/agents"
	letterPath  = "/api/v1/agent-messages"
	receiptPath = "/api/v1/machines/messages/received"
)

func (h mailHost) directory(t *testing.T, query string) string {
	t.Helper()
	var list api.AgentsList
	h.person().must(t, "GET", "/api/v1/agents?"+query, nil, &list)
	out := []string{}
	for _, a := range list.Agents {
		out = append(out, a.Address)
	}
	return strings.Join(out, " ")
}

func TestAgentMailAccess(t *testing.T) {
	world := func(t *testing.T) (*srvEnv, mailHost, mailHost) {
		e, a, b := mailPeople(t)
		a.reports(t, "sa")
		b.reports(t, "sb")
		return e, a, b
	}
	stranger := func(t *testing.T, e *srvEnv) mailHost {
		id, key := memberUser(t, e, "stranger", "")
		h := newMailHost(t, e, id, key, "m-s")
		h.reports(t, "ss")
		return h
	}

	t.Run("without a shared project nothing is found or written", func(t *testing.T) {
		e, a, b := world(t)
		s := stranger(t, e)
		wi := newRunningWI(t, e, "m-b")
		if got := s.directory(t, ""); got != "agent:ss" {
			t.Fatalf("a stranger finds %q", got)
		}
		if got := a.directory(t, "q=stranger"); got != "" {
			t.Fatalf("alice finds the stranger's session: %q", got)
		}
		s.refused(t, api.ErrAuthForbidden, "POST", letterPath, letterTo("agent:ss", "agent:sb", "x"))
		s.refused(t, api.ErrAuthForbidden, "POST", letterPath, letterTo("agent:ss", b.user, "x"))
		real := s.refused(t, api.ErrCoreNotFound, "POST", letterPath, letterTo("agent:ss", "butler:"+wi, "x"))
		none := s.refused(t, api.ErrCoreNotFound, "POST", letterPath, letterTo("agent:ss", "butler:wi_none", "x"))
		if strings.ReplaceAll(real, wi, "wi_none") != none {
			t.Fatalf("a hidden ticket reads %s, a missing one %s", real, none)
		}
		a.refused(t, api.ErrAuthForbidden, "POST", letterPath, letterTo("agent:sa", "agent:ss", "x"))
	})
	t.Run("a session is written to through a project it is registered with", func(t *testing.T) {
		e, a, b := world(t)
		if _, err := e.admin.CreateProject(core.CreateProjectRequest{Name: "beta"}, b.user); err != nil {
			t.Fatal(err)
		}
		b.must(t, "PUT", reportPath, api.AgentsReport{Agents: []api.AgentRow{
			{ID: "sb", Projects: []string{"beta", "no-such-project"}, Public: true, LastActiveAt: "2030-01-01T00:00:00Z"}}}, nil)
		if got := a.directory(t, "q=bob"); got != "" {
			t.Fatalf("a session of bob's other project shows as %q", got)
		}
		a.refused(t, api.ErrAuthForbidden, "POST", letterPath, letterTo("agent:sa", "agent:sb", "x"))
		m := b.writes(t, "agent:sb", "agent:sa", "from beta")
		a.writes(t, "agent:sa", m.ID, "answer")
	})
	t.Run("leaving the project ends the writing", func(t *testing.T) {
		e, a, b := world(t)
		m := a.writes(t, "agent:sa", "agent:sb", "x")
		e.sql(t, `DELETE FROM project_members WHERE user_id=?1`, a.user)
		for _, to := range []string{"agent:sb", b.user, m.ID} {
			a.refused(t, api.ErrAuthForbidden, "POST", letterPath, letterTo("agent:sa", to, "y"))
		}
		b.refused(t, api.ErrAuthForbidden, "POST", letterPath, letterTo("agent:sb", m.ID, "y"))
		if got := a.directory(t, ""); got != "agent:sa" {
			t.Fatalf("alice finds %q after leaving", got)
		}
	})
	t.Run("a butler is written to and writes within its ticket's project", func(t *testing.T) {
		e, a, b := world(t)
		if _, err := e.admin.CreateProject(core.CreateProjectRequest{Name: "beta"}, b.user); err != nil {
			t.Fatal(err)
		}
		if err := e.admin.AddMember(e.adminProjectID(t, "beta"), a.user, "writer"); err != nil {
			t.Fatal(err)
		}
		b.must(t, "PUT", reportPath, api.AgentsReport{Agents: []api.AgentRow{{ID: "sb", Projects: []string{"beta"}, LastActiveAt: "2030-01-01T00:00:00Z"}}}, nil)
		wi := newRunningWI(t, e, "m-b")
		butler := "butler:" + wi
		m := a.writes(t, "agent:sa", butler, "x")
		answer := b.writes(t, butler, m.ID, "y")
		plain := a.writes(t, "agent:sa", "agent:sb", "between sessions")
		for name, gone := range map[string]string{"the other person": a.user, "the one who runs it": b.user} {
			e.sql(t, `DELETE FROM project_members WHERE user_id=?1 AND project_id=?2`, gone, e.adminProjectID(t, "alpha"))
			for _, status := range []string{api.StatusRunning, api.StatusParked} {
				machine := any("m-b")
				if status == api.StatusParked {
					machine = nil
				}
				e.ticketAt(t, wi, status, machine)
				a.refused(t, api.ErrAuthForbidden, "POST", letterPath, letterTo("agent:sa", answer.ID, name+" left"))
			}
			e.ticketAt(t, wi, api.StatusRunning, "m-b")
			b.refused(t, api.ErrAuthForbidden, "POST", letterPath, letterTo(butler, m.ID, name+" left"))
			b.refused(t, api.ErrAuthForbidden, "POST", letterPath, letterTo(butler, a.user, name+" left"))
			a.writes(t, "agent:sa", plain.ID, "sessions go on")
			if err := e.admin.AddMember(e.adminProjectID(t, "alpha"), gone, "writer"); err != nil {
				t.Fatal(err)
			}
			a.writes(t, "agent:sa", answer.ID, name+" is back")
		}
	})
	t.Run("a key scoped to a project finds that project's agents", func(t *testing.T) {
		e, a, b := world(t)
		if _, err := e.admin.CreateProject(core.CreateProjectRequest{Name: "beta"}, b.user); err != nil {
			t.Fatal(err)
		}
		if err := e.admin.AddMember(e.adminProjectID(t, "beta"), a.user, "writer"); err != nil {
			t.Fatal(err)
		}
		row := func(id string, projects ...string) api.AgentRow {
			return api.AgentRow{ID: id, Projects: projects, Public: true, LastActiveAt: "2030-01-01T00:00:00Z"}
		}
		a.must(t, "PUT", reportPath, api.AgentsReport{Agents: []api.AgentRow{row("sa", "alpha"), row("sa-beta", "beta"), row("sa-none")}}, nil)
		b.must(t, "PUT", reportPath, api.AgentsReport{Agents: []api.AgentRow{row("sb", "alpha", "beta"), row("sb-beta", "beta")}}, nil)
		if got := a.directory(t, ""); got != "agent:sa agent:sa-beta agent:sa-none agent:sb agent:sb-beta" {
			t.Fatalf("an unscoped key finds %q", got)
		}
		key, err := e.admin.CreateAPIKey(a.user, "scoped", "alpha")
		if err != nil {
			t.Fatal(err)
		}
		scoped := a
		scoped.key = key.Plain
		var list api.AgentsList
		scoped.person().must(t, "GET", "/api/v1/agents", nil, &list)
		if len(list.Agents) != 2 || list.Agents[0].Address != "agent:sa" || list.Agents[1].Address != "agent:sb" || strings.Join(list.Agents[1].Projects, " ") != "alpha" {
			t.Fatalf("a key scoped to alpha finds %+v", list.Agents)
		}
		for _, q := range []string{"q=beta", "project=beta"} {
			if got := scoped.directory(t, q); got != "" {
				t.Fatalf("with ?%s it finds %q", q, got)
			}
		}
	})
	t.Run("a machine speaks for its own sessions only", func(t *testing.T) {
		e, a, b := world(t)
		a2 := newMailHost(t, e, a.user, a.key, "m-a2")
		for _, h := range []mailHost{b, a2} {
			h.refused(t, api.ErrAuthForbidden, "POST", letterPath, letterTo("agent:sa", b.user, "x"))
		}
		a.refused(t, api.ErrAuthForbidden, "POST", letterPath, letterTo("agent:never-reported", b.user, "x"))
		a.refused(t, api.ErrCoreBadInput, "POST", letterPath, letterTo("sa", b.user, "x"))
		m := a.writes(t, "agent:sa", b.user, "x")
		b.refused(t, api.ErrAuthForbidden, "POST", "/api/v1/agent-conversations/"+m.ConversationID+"/done", api.AgentDone{Agent: "agent:sa"})
	})
	t.Run("the machine routes take a signature of the caller's machine", func(t *testing.T) {
		_, a, b := world(t)
		m := a.writes(t, "agent:sa", b.user, "x")
		other := a
		other.key = b.key
		wrong := a
		wrong.priv = b.priv
		for _, r := range []struct {
			method, path string
			body         any
		}{
			{"PUT", reportPath, api.AgentsReport{}},
			{"POST", letterPath, letterTo("agent:sa", b.user, "x")},
			{"POST", receiptPath, api.MailReceipts{}},
			{"GET", "/api/v1/machines/inbox?faces=messages&wait=1ms", nil},
			{"POST", "/api/v1/agent-conversations/" + m.ConversationID + "/done", api.AgentDone{Agent: "agent:sa"}},
			{"DELETE", "/api/v1/agent-conversations/" + m.ConversationID + "/done", api.AgentDone{Agent: "agent:sa"}},
		} {
			a.person().refused(t, api.ErrAuthUnauthorized, r.method, r.path, r.body)
			wrong.refused(t, api.ErrAuthUnauthorized, r.method, r.path, r.body)
			other.refused(t, api.ErrAuthForbidden, r.method, r.path, r.body)
		}
	})
	t.Run("a session id on another person's machine is refused by itself", func(t *testing.T) {
		e, a, _ := world(t)
		row := func(id string) api.AgentRow {
			return api.AgentRow{ID: id, Projects: []string{"alpha"}, Public: true, LastActiveAt: "2030-01-01T08:00:00+08:00"}
		}
		var got api.AgentsReported
		a.must(t, "PUT", reportPath, api.AgentsReport{Agents: []api.AgentRow{row("sa"), row("sb"), row("new")}}, &got)
		if len(got.Refused) != 1 || got.Refused[0] != "sb" {
			t.Fatalf("refused %v, want sb", got.Refused)
		}
		if mine, his := a.directory(t, "machine=m-a"), a.directory(t, "machine=m-b"); mine != "agent:new agent:sa" || his != "agent:sb" {
			t.Fatalf("on m-a %q, on m-b %q", mine, his)
		}
		a2 := newMailHost(t, e, a.user, a.key, "m-a2")
		a2.must(t, "PUT", reportPath, api.AgentsReport{Agents: []api.AgentRow{row("sa")}}, &got)
		if len(got.Refused) != 0 || a.directory(t, "machine=m-a2") != "agent:sa" {
			t.Fatalf("on the person's other machine: refused %v", got.Refused)
		}
	})
	t.Run("a butler writes from the machine that runs its ticket", func(t *testing.T) {
		e, a, b := world(t)
		wi := newRunningWI(t, e, "m-b")
		a.refused(t, api.ErrAuthForbidden, "POST", letterPath, letterTo("butler:"+wi, b.user, "x"))
		m := b.writes(t, "butler:"+wi, "agent:sa", "x")
		b.must(t, "POST", "/api/v1/agent-conversations/"+m.ConversationID+"/done", api.AgentDone{Agent: "butler:" + wi}, nil)
		for _, status := range []string{api.StatusPaused, api.StatusDone} {
			e.ticketAt(t, wi, status, "m-b")
			b.refused(t, api.ErrAuthForbidden, "POST", letterPath, letterTo("butler:"+wi, a.user, "x"))
		}
		s := stranger(t, e)
		e.ticketAt(t, wi, api.StatusRunning, s.machine)
		a.refused(t, api.ErrAuthForbidden, "POST", letterPath, letterTo("agent:sa", "butler:"+wi, "x"))
	})
	t.Run("a third person and an admin stay out of the round", func(t *testing.T) {
		e, a, b := world(t)
		carol, carolKey := memberUser(t, e, "carol", "writer")
		c := newMailHost(t, e, carol, carolKey, "m-c")
		c.reports(t, "sc")
		root := newMailHost(t, e, e.adminID, e.key, "m-root")
		root.reports(t, "sr")
		m := a.writes(t, "agent:sa", "agent:sb", "between us")
		conv := "/api/v1/conversations/" + m.ConversationID
		for _, h := range []mailHost{c, root} {
			p := h.person()
			p.refused(t, api.ErrAuthForbidden, "GET", conv+"/messages", nil)
			p.refused(t, api.ErrAuthForbidden, "GET", "/api/v1/messages/"+m.ID, nil)
			p.refused(t, api.ErrAuthForbidden, "POST", "/api/v1/messages", api.SendMessage{ConversationID: m.ConversationID, Text: "hi"})
			p.refused(t, api.ErrAuthForbidden, "POST", "/api/v1/agent-conversations/"+m.ConversationID+"/done", nil)
			if l := h.rounds(t, ""); len(l.Conversations)+l.Open+l.Done+l.Pending != 0 {
				t.Fatalf("%s lists the round: %+v", h.machine, l)
			}
			h.refused(t, api.ErrAuthForbidden, "POST", letterPath, letterTo("agent:s"+strings.TrimPrefix(h.machine, "m-")[:1], m.ID, "me too"))
		}
		b.person().refused(t, api.ErrAuthForbidden, "POST", "/api/v1/messages", api.SendMessage{ConversationID: m.ConversationID, Text: "hi"})
		var chat api.Message
		a.person().must(t, "POST", "/api/v1/messages", api.SendMessage{To: b.user, Text: "hi"}, &chat)
		b.refused(t, api.ErrCoreNotFound, "POST", letterPath, letterTo("agent:sb", chat.ID, "x"))
	})
	t.Run("a private session is written to by its address and shows no first words", func(t *testing.T) {
		_, a, b := world(t)
		private := func(name string) {
			b.must(t, "PUT", reportPath, api.AgentsReport{Agents: []api.AgentRow{
				{ID: "sb", Projects: []string{"alpha"}, Name: name, AutoName: "raise my salary", LastActiveAt: "2030-01-01T00:00:00Z"}}}, nil)
		}
		private("")
		for _, q := range []string{"", "q=salary", "q=bob", "machine=m-b", "project=alpha&q=salary"} {
			if got := a.directory(t, q); strings.Contains(got, "sb") {
				t.Fatalf("a teammate finds the private session with %q: %q", q, got)
			}
		}
		if got := b.directory(t, "q=salary"); got != "agent:sb" {
			t.Fatalf("its owner finds %q by its first words", got)
		}
		m := a.writes(t, "agent:sa", "agent:sb", "x")
		b.writes(t, "agent:sb", m.ID, "y")
		seen := func() string {
			var page api.MessagePage
			a.person().must(t, "GET", "/api/v1/conversations/"+m.ConversationID+"/messages", nil, &page)
			return a.inbox(t).Messages[0].FromAgentName + "|" + a.round(t, m.ConversationID).To.AgentName + "|" + page.Messages[1].FromAgentName
		}
		if got := seen(); got != "||" {
			t.Fatalf("the teammate reads the first words: %q", got)
		}
		private("release")
		if got := seen(); got != "release|release|release" {
			t.Fatalf("a given name is shown: %q", got)
		}
	})
	t.Run("only the agent acting for the starting side marks done", func(t *testing.T) {
		e, a, b := world(t)
		a.reports(t, "sa", "sa2")
		m := a.writes(t, "agent:sa", "agent:sb", "x")
		done := "/api/v1/agent-conversations/" + m.ConversationID + "/done"
		b.refused(t, api.ErrAuthForbidden, "POST", done, api.AgentDone{Agent: "agent:sb"})
		a.refused(t, api.ErrAuthForbidden, "POST", done, api.AgentDone{Agent: "agent:sa2"})
		a.writes(t, "agent:sa2", m.ID, "taking it on")
		a.refused(t, api.ErrAuthForbidden, "POST", done, api.AgentDone{Agent: "agent:sa"})
		a.must(t, "POST", done, api.AgentDone{Agent: "agent:sa2"}, nil)
		a.refused(t, api.ErrAuthUnauthorized, "DELETE", done, nil)
		a2 := newMailHost(t, e, a.user, a.key, "m-a2")
		a2.reports(t, "so")
		own := a.writes(t, "agent:sa", "agent:so", "x")
		a2.refused(t, api.ErrAuthForbidden, "POST", "/api/v1/agent-conversations/"+own.ConversationID+"/done", api.AgentDone{Agent: "agent:so"})
	})
	t.Run("a letter is bounded, clean and has one address", func(t *testing.T) {
		_, a, b := world(t)
		a.writes(t, "agent:sa", b.user, strings.Repeat("m", 4097))
		a.writes(t, "agent:sa", b.user, strings.Repeat("m", 16384))
		a.refused(t, api.ErrCoreTooLarge, "POST", letterPath, letterTo("agent:sa", b.user, strings.Repeat("m", 16385)))
		a.refused(t, api.ErrCoreSecret, "POST", letterPath, letterTo("agent:sa", b.user, "use pf_k1_ABCDEFGHIJKLMNOP"))
		a.refused(t, api.ErrCoreBadInput, "POST", letterPath, letterTo("agent:sa", b.user, "  "))
		a.refused(t, api.ErrCoreNotFound, "POST", letterPath, letterTo("agent:sa", "usr_nobody", "x"))
		a.refused(t, api.ErrCoreBadInput, "POST", letterPath, letterTo("agent:sa", "", "x"))
		both := letterTo("agent:sa", b.user, "x")
		both.ToAgent = "agent:sb"
		a.refused(t, api.ErrCoreBadInput, "POST", letterPath, both)
		unnamed := letterTo("agent:sa", b.user, "x")
		unnamed.ID = "letter-1"
		a.refused(t, api.ErrCoreBadInput, "POST", letterPath, unnamed)
	})
	t.Run("a letter's id tells another sender nothing", func(t *testing.T) {
		_, a, b := world(t)
		m := a.writes(t, "agent:sa", a.user, "a note to myself")
		theft := api.AgentLetter{ID: m.ID, FromAgent: "agent:sa", ToUser: b.user, Text: "x"}
		if raw := b.refused(t, api.ErrCoreConflict, "POST", letterPath, theft); strings.Contains(raw, "note") {
			t.Fatalf("the refusal quotes the letter: %s", raw)
		}
	})
	t.Run("a machine reports on its own letters and sessions only", func(t *testing.T) {
		e, a, b := world(t)
		s := stranger(t, e)
		m := a.writes(t, "agent:sa", "agent:sb", "x")
		for _, h := range []mailHost{a, s} {
			h.receipts(t, api.MailStored, "agent:sb", m.ID)
			h.receipts(t, api.MailAgentGone, "agent:sb", m.ID)
		}
		if got := b.waiting(t); got != "sb<x" {
			t.Fatalf("after other machines' reports the letter waits as %q", got)
		}
		wi := newRunningWI(t, e, "m-b")
		for _, bad := range []api.MailReceipt{
			{ID: m.ID, Outcome: api.MailAgentGone, Agent: "butler:" + wi}, {ID: m.ID, Outcome: "lost", Agent: "agent:sb"},
			{ID: m.ID, Outcome: api.MailStored}, {Outcome: api.MailStored, Agent: "agent:sb"},
		} {
			b.refused(t, api.ErrCoreBadInput, "POST", receiptPath, api.MailReceipts{Receipts: []api.MailReceipt{{ID: m.ID, Outcome: api.MailStored, Agent: "agent:sb"}, bad}})
		}
		if got := b.waiting(t); got != "sb<x" {
			t.Fatalf("a refused report took effect: %q", got)
		}
	})
	t.Run("a step's credential opens none of the routes", func(t *testing.T) {
		e, a, _ := world(t)
		var wi struct{ ID string }
		if code, raw := e.do(t, "POST", "/api/v1/work-items", e.key, map[string]string{"project": "alpha", "goal": "g", "bundle_name": "demo-bundle"}, &wi); code != http.StatusCreated {
			t.Fatalf("create: %d %s", code, raw)
		}
		session := "11112222333344445555666677778888"
		if code, raw := e.do(t, "POST", "/api/v1/work-items/"+wi.ID+"/claim", e.key, map[string]string{"session_id": session}, nil); code != http.StatusOK {
			t.Fatalf("claim: %d %s", code, raw)
		}
		done := "/api/v1/agent-conversations/conv_x/done"
		for _, r := range [][2]string{
			{"PUT", reportPath}, {"GET", "/api/v1/agents"}, {"POST", letterPath}, {"POST", receiptPath},
			{"GET", "/api/v1/machines/inbox"}, {"GET", "/api/v1/agent-conversations"}, {"POST", done}, {"DELETE", done},
		} {
			for _, key := range []string{session, ""} {
				step := a
				step.key = key
				step.refused(t, api.ErrAuthUnauthorized, r[0], r[1], nil)
				step.person().refused(t, api.ErrAuthUnauthorized, r[0], r[1], nil)
			}
		}
	})
}

func TestDeactivatedProjectSharesNobody(t *testing.T) {
	e, a, b := mailPeople(t)
	a.reports(t, "sa")
	b.reports(t, "sb")
	first := a.writes(t, "agent:sa", "agent:sb", "while active")
	sides := []struct {
		me, other mailHost
		from, to  string
	}{{a, b, "agent:sa", "agent:sb"}, {b, a, "agent:sb", "agent:sa"}}
	letters := func() (n int) {
		if err := e.db.QueryRow(`SELECT COUNT(*) FROM messages`).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}

	if _, err := e.admin.DeactivateProject("alpha"); err != nil {
		t.Fatal(err)
	}
	before := letters()
	for _, s := range sides {
		if got := s.me.contacts(t, "alpha", ""); len(got) != 0 {
			t.Fatalf("%s has the contacts %v", s.from, got)
		}
		if got := s.me.directory(t, ""); got != s.from {
			t.Fatalf("%s finds %q", s.from, got)
		}
		for _, to := range []string{s.other.user, s.to, first.ID} {
			s.me.refused(t, api.ErrAuthForbidden, "POST", letterPath, letterTo(s.from, to, "x"))
		}
	}
	if n := letters(); n != before {
		t.Fatalf("the refused letters left %d messages, want %d", n, before)
	}

	if _, err := e.admin.RestoreProject("alpha"); err != nil {
		t.Fatal(err)
	}
	for _, s := range sides {
		if got := s.me.contacts(t, "alpha", ""); got[s.other.user] == nil {
			t.Fatalf("after the restore %s has the contacts %v", s.from, got)
		}
		if got := s.me.directory(t, ""); got != "agent:sa agent:sb" {
			t.Fatalf("after the restore %s finds %q", s.from, got)
		}
		for _, to := range []string{s.other.user, s.to, first.ID} {
			s.me.writes(t, s.from, to, "x")
		}
	}
}

func (h mailHost) polls(t *testing.T, wait time.Duration) (api.MachineInbox, time.Duration) {
	t.Helper()
	var in api.MachineInbox
	began := time.Now()
	h.must(t, "GET", "/api/v1/machines/inbox?faces=queries,messages&wait="+wait.String(), nil, &in)
	return in, time.Since(began)
}

func TestAgentMailReachesOnlyItsHost(t *testing.T) {
	e, a, b := mailPeople(t)
	b2 := newMailHost(t, e, b.user, b.key, "m-b2")
	a.reports(t, "sa")
	b.reports(t, "sb")
	b2.reports(t, "sb2")
	type answer struct {
		in   api.MachineInbox
		took time.Duration
	}
	poll := func(wait time.Duration, hosts ...mailHost) []chan answer {
		out := []chan answer{}
		for _, h := range hosts {
			ch := make(chan answer, 1)
			out = append(out, ch)
			go func() {
				in, took := h.polls(t, wait)
				ch <- answer{in, took}
			}()
		}
		time.Sleep(200 * time.Millisecond)
		return out
	}
	const long, short = 20 * time.Second, 2 * time.Second
	got := poll(long, b)
	others := poll(short, a, b2)
	m := a.writes(t, "agent:sa", "agent:sb", "for sb")
	if r := <-got[0]; len(r.in.Messages) != 1 || r.in.Messages[0].ID != m.ID || r.took >= long {
		t.Fatalf("the letter's host was answered after %s: %+v", r.took, r.in)
	}
	for _, ch := range others {
		if r := <-ch; len(r.in.Messages) != 0 || r.took < short {
			t.Fatalf("another host was answered after %s: %+v", r.took, r.in)
		}
	}
	b.takes(t)

	lost := a.writes(t, "agent:sa", "agent:sb", "lost")
	told := poll(long, a)
	if n, err := e.messages.ExpireMail(time.Now().Add(8 * 24 * time.Hour)); err != nil || n != 1 {
		t.Fatalf("the sweep gave up %d (%v)", n, err)
	}
	e.srv.pending.signal()
	if r := <-told[0]; len(r.in.Messages) != 0 || len(r.in.Undelivered) != 1 || r.in.Undelivered[0].ID != lost.ID || r.took >= long {
		t.Fatalf("the notice was answered after %s: %+v", r.took, r.in)
	}
	a.receipts(t, api.MailSenderTold, "agent:sa", lost.ID)
	b.reports(t)
	kept := a.writes(t, "agent:sa", "agent:sb", "for later")
	opened := poll(long, b)
	b.reports(t, "sb")
	if r := <-opened[0]; len(r.in.Messages) != 1 || r.in.Messages[0].ID != kept.ID || r.took >= long {
		t.Fatalf("the session opened, its host was answered after %s: %+v", r.took, r.in)
	}
	b.takes(t)

	all := poll(short, a, b, b2)
	a.writes(t, "agent:sa", b.user, "for bob")
	b2.receipts(t, api.MailAgentGone, "agent:sb2", m.ID)
	a.writes(t, "agent:sa", "agent:sb2", "for a closed session")
	for _, ch := range all {
		if r := <-ch; len(r.in.Messages) != 0 || r.took < short {
			t.Fatalf("a letter nobody has taken answered a poll after %s: %+v", r.took, r.in)
		}
	}
	a.writes(t, "agent:sa", "agent:sb", "x")
	var in api.MachineInbox
	b.must(t, "GET", inboxPoll, nil, &in)
	if len(in.Messages) != 0 {
		t.Fatalf("faces=queries brought letters: %+v", in)
	}
}

func TestInboxLaneFitsQueriesAndMail(t *testing.T) {
	idle := int((machinesign.ReplayTTL + inboxLongPoll - 1) / inboxLongPoll)
	if relayHolderQuota+idle+1+inboxMailQuota != machinesign.ReplayQuota || inboxMailQuota != 71 {
		t.Fatalf("%d queries + %d idle polls and one under way + %d letters, want the lane's %d", relayHolderQuota, idle, inboxMailQuota, machinesign.ReplayQuota)
	}
	e, a, b := mailPeople(t)
	a.reports(t, "sa")
	b.reports(t, "sb")
	a.writes(t, "agent:sa", "agent:sb", "never stored")
	const long, short = 20 * time.Second, 500 * time.Millisecond
	for i := 0; i < inboxMailQuota; i++ {
		if in, took := b.polls(t, long); len(in.Messages) != 1 || took >= long {
			t.Fatalf("poll %d was answered after %s: %+v", i+1, took, in)
		}
	}
	if in, took := b.polls(t, short); len(in.Messages) != 1 || took < short {
		t.Fatalf("past the quota a poll was answered after %s: %+v", took, in)
	}
	go func() {
		time.Sleep(200 * time.Millisecond)
		e.srv.pending.add(&pendingQuery{ID: "q-1", Kind: "progress", Holder: b.machine, Deadline: time.Now().Add(time.Minute), Waiter: make(chan *queryResult, 1)})
	}()
	if in, took := b.polls(t, long); len(in.Queries) != 1 || len(in.Messages) != 1 || took >= long {
		t.Fatalf("a query past the quota was answered after %s: %+v", took, in)
	}
	if b.waiting(t); !e.srv.mail.admit(time.Now(), "m-a") {
		t.Fatal("one machine's quota refused another's letter")
	}
	if e.srv.mail.admit(time.Now(), b.machine) || !e.srv.mail.admit(time.Now().Add(machinesign.ReplayTTL+time.Second), b.machine) {
		t.Fatal("the quota does not follow the window")
	}
	if n := len(e.srv.mail.at); n != 1 {
		t.Fatalf("%d machines are kept after the window, want the one admitted", n)
	}
}

func TestAgentDirectory(t *testing.T) {
	e, a, b := mailPeople(t)
	row := func(id, name, auto, project, active string, public bool) api.AgentRow {
		return api.AgentRow{ID: id, Name: name, AutoName: auto, Projects: []string{project}, Public: public, Harness: "claude", Model: "opus", LastActiveAt: active}
	}
	for _, p := range []string{"beta", "gamma"} {
		if _, err := e.admin.CreateProject(core.CreateProjectRequest{Name: p}, b.user); err != nil {
			t.Fatal(err)
		}
	}
	a.must(t, "PUT", reportPath, api.AgentsReport{Agents: []api.AgentRow{row("sa", "", "Fix THE build", "alpha", "2030-01-01T10:00:00+08:00", false)}}, nil)
	sb := row("sb", "Release", "", e.adminProjectID(t, "alpha"), "2030-01-01T03:00:00Z", true)
	sb.Projects = append(sb.Projects, "beta")
	b.must(t, "PUT", reportPath, api.AgentsReport{Agents: []api.AgentRow{sb,
		row("sb2", "", "use sk-abcdefghijklmnopqrstuvwx", "alpha", "2030-01-01T01:00:00Z", true),
		row("sb3", "gamma only", "", "gamma", "2030-01-01T04:00:00Z", true)}}, nil)
	wi := newRunningWI(t, e, "m-b")
	e.sql(t, `UPDATE work_items SET updated_at='2030-01-01T02:30:00Z' WHERE id=?1`, wi)
	butler := "butler:" + wi
	b.runs(t, "2030-01-01T00:00:00Z", api.MachineLiveJob{WI: wi, State: "running", Public: true})

	var list api.AgentsList
	a.person().must(t, "GET", "/api/v1/agents?limit=10", nil, &list)
	slug := "alpha#" + e.slugSeq(t, wi)
	want := []api.AgentEntry{
		{Address: "agent:sb", Name: "Release", Public: true, Projects: []string{"alpha"}, UserID: b.user, UserName: "bob", MachineID: "m-b", MachineName: "b", Harness: "claude", Model: "opus", LastActiveAt: "2030-01-01T03:00:00Z"},
		{Address: butler, Name: slug, WorkItem: slug, Public: true, Projects: []string{"alpha"}, UserID: b.user, UserName: "bob", MachineID: "m-b", MachineName: "b", LastActiveAt: "2030-01-01T02:30:00Z", State: "busy"},
		{Address: "agent:sa", Name: "Fix THE build", Projects: []string{"alpha"}, UserID: a.user, UserName: "alice", MachineID: "m-a", MachineName: "a", Harness: "claude", Model: "opus", LastActiveAt: "2030-01-01T02:00:00Z"},
		{Address: "agent:sb2", Public: true, Projects: []string{"alpha"}, UserID: b.user, UserName: "bob", MachineID: "m-b", MachineName: "b", Harness: "claude", Model: "opus", LastActiveAt: "2030-01-01T01:00:00Z"},
	}
	if fmt.Sprintf("%+v", list.Agents) != fmt.Sprintf("%+v", want) || list.NextCursor != "" {
		t.Fatalf("the directory:\n%+v\nwant\n%+v", list, want)
	}
	for _, c := range []struct{ query, want string }{
		{"q=the", "agent:sa"}, {"q=BOB", "agent:sb " + butler + " agent:sb2"}, {"q=release", "agent:sb"}, {"q=alpha", "agent:sb " + butler + " agent:sa agent:sb2"},
		{"q=beta", ""}, {"q=%25", ""}, {"q=a&machine=m-a", "agent:sa"}, {"not_machine=m-b", "agent:sa"}, {"machine=m-b&q=release", "agent:sb"},
		{"project=alpha", "agent:sb " + butler + " agent:sa agent:sb2"}, {"project=" + e.adminProjectID(t, "alpha") + "&q=alice", "agent:sa"},
		{"project=beta", ""}, {"project=nowhere", ""}, {"wi=" + wi, butler}, {"wi=" + strings.ReplaceAll(slug, "#", "%23"), butler}, {"wi=alpha%2399", ""},
	} {
		if got := a.directory(t, c.query); got != c.want {
			t.Fatalf("?%s finds %q, want %q", c.query, got, c.want)
		}
	}
	if got := b.directory(t, "project=beta"); got != "agent:sb" {
		t.Fatalf("bob finds %q in beta", got)
	}

	e.sql(t, `UPDATE agents SET last_active_at='2030-01-01T02:30:00Z' WHERE id='sa'`)
	pages, cursor := []string{}, ""
	for {
		list = api.AgentsList{}
		a.person().must(t, "GET", "/api/v1/agents?limit=1&after="+cursor, nil, &list)
		pages = append(pages, list.Agents[0].Address)
		if cursor = list.NextCursor; cursor == "" {
			break
		}
	}
	if got := strings.Join(pages, " "); got != "agent:sb agent:sa "+butler+" agent:sb2" {
		t.Fatalf("the pages = %q", got)
	}
	a.person().refused(t, api.ErrCoreBadInput, "GET", "/api/v1/agents?after=junk", nil)

	b.must(t, "PUT", reportPath, api.AgentsReport{Agents: []api.AgentRow{sb}}, nil)
	if got := a.directory(t, ""); got != "agent:sb agent:sa "+butler {
		t.Fatalf("after a session closed: %q", got)
	}
	list = api.AgentsList{}
	a.person().must(t, "GET", "/api/v1/agents?closed=true&q=bob", nil, &list)
	if n := len(list.Agents); n != 3 || list.Agents[2].Address != "agent:sb2" || list.Agents[2].ClosedAt == "" || list.Agents[0].ClosedAt != "" {
		t.Fatalf("with the closed ones: %+v", list.Agents)
	}
	for _, c := range []struct {
		status  string
		machine any
		want    string
	}{{api.StatusWrapping, "m-b", butler}, {api.StatusPaused, "m-b", ""}, {api.StatusParked, nil, ""}} {
		e.ticketAt(t, wi, c.status, c.machine)
		if got := a.directory(t, "wi="+wi); got != c.want {
			t.Fatalf("a %s ticket's butler: %q, want %q", c.status, got, c.want)
		}
	}
	b.refused(t, api.ErrCoreBadInput, "PUT", reportPath, api.AgentsReport{Agents: []api.AgentRow{row("sb", "", "", "alpha", "yesterday", true)}})
	b.refused(t, api.ErrCoreBadInput, "PUT", reportPath, api.AgentsReport{Agents: []api.AgentRow{row("", "", "", "alpha", "2030-01-01T00:00:00Z", true)}})
}

func (e *srvEnv) slugSeq(t *testing.T, wi string) string {
	t.Helper()
	var seq string
	if err := e.db.QueryRow(`SELECT seq FROM work_items WHERE id=?1`, wi).Scan(&seq); err != nil {
		t.Fatal(err)
	}
	return seq
}

func (h mailHost) runs(t *testing.T, asOf string, jobs ...api.MachineLiveJob) {
	t.Helper()
	h.must(t, "POST", hbPath, map[string]any{"machine_id": h.machine, "live": api.MachineLive{AsOf: asOf, Jobs: jobs}}, nil)
}

func TestButlerIsListedOnItsHostsWord(t *testing.T) {
	e, a, b := mailPeople(t)
	a.reports(t, "sa")
	id, key := memberUser(t, e, "stranger", "")
	stranger := newMailHost(t, e, id, key, "m-s")
	wi, other := newRunningWI(t, e, "m-b"), newRunningWI(t, e, "m-b")
	butler := "butler:" + wi
	e.sql(t, `UPDATE work_items SET updated_at='2030-01-01T00:00:00Z' WHERE id=?1`, wi)
	e.sql(t, `UPDATE work_items SET updated_at='2029-01-01T00:00:00Z', bundle_name='session' WHERE id=?1`, other)
	finds := func(when string, h mailHost, query, want string) {
		t.Helper()
		if got := h.directory(t, query); got != want {
			t.Fatalf("%s: %s finds %q with %q, want %q", when, h.machine, got, query, want)
		}
	}

	finds("before a heartbeat", a, "machine=m-b", "")
	b.runs(t, "2026-12-28T10:00:00Z", api.MachineLiveJob{WI: wi, State: "running"})
	finds("not public", a, "machine=m-b", "")
	finds("not public", b, "machine=m-b", butler)
	finds("not public, by its ticket", a, "wi="+wi, butler)
	finds("not public, by its ticket", stranger, "wi="+wi, "")
	a.writes(t, "agent:sa", butler, "still reaches it")
	if got := b.waiting(t); got != butler+"<still reaches it" {
		t.Fatalf("the ticket's host is brought %q", got)
	}

	b.runs(t, "2026-12-28T10:00:01Z", api.MachineLiveJob{WI: wi, State: "running", Public: true})
	finds("public", a, "machine=m-b", butler)
	finds("public", stranger, "", "")
	b.runs(t, "2026-12-28T10:00:02Z", api.MachineLiveJob{WI: wi, State: "running"})
	finds("private again", a, "machine=m-b", "")

	b.runs(t, "2026-12-28T10:00:03Z", api.MachineLiveJob{WI: wi, State: "running", Public: true})
	e.ticketAt(t, wi, api.StatusWrapping, "m-b")
	b.runs(t, "2026-12-28T10:00:04Z")
	finds("wrapping up", a, "machine=m-b", "")
	finds("wrapping up", b, "machine=m-b", butler)

	b.runs(t, "2026-12-28T10:00:05Z", api.MachineLiveJob{WI: other, State: "running", Public: true})
	finds("a ticket a session works", a, "machine=m-b", "")
	finds("a ticket a session works", b, "wi="+other, "")
}

func TestTeammateReadsAPublicSessionsFirstWords(t *testing.T) {
	_, a, b := mailPeople(t)
	a.must(t, "PUT", reportPath, api.AgentsReport{Agents: []api.AgentRow{{ID: "sa", Projects: []string{"alpha"}, AutoName: "typed first",
		Public: true, LastActiveAt: "2030-01-01T00:00:00Z"}}}, nil)
	b.reports(t, "sb")
	a.writes(t, "agent:sa", "agent:sb", "a letter")

	for _, c := range []struct {
		who                mailHost
		name, found, party string
	}{{a, "typed first", "agent:sa", "typed first"}, {b, "typed first", "agent:sa", "typed first"}} {
		var list api.AgentsList
		c.who.person().must(t, "GET", "/api/v1/agents?machine=m-a", nil, &list)
		if len(list.Agents) != 1 || list.Agents[0].Name != c.name {
			t.Fatalf("%s reads the directory %+v, want the name %q", c.who.machine, list.Agents, c.name)
		}
		if got := c.who.directory(t, "q=typed"); got != c.found {
			t.Fatalf("%s finds %q by the first words, want %q", c.who.machine, got, c.found)
		}
		if rounds := c.who.rounds(t, "").Conversations; len(rounds) != 1 || rounds[0].From.AgentName != c.party {
			t.Fatalf("%s reads the rounds %+v, want the name %q", c.who.machine, rounds, c.party)
		}
	}
	if in := b.inbox(t).Messages; len(in) != 1 || in[0].FromAgentName != "typed first" {
		t.Fatalf("the letter arrives as %+v", in)
	}

	a.must(t, "PUT", reportPath, api.AgentsReport{Agents: []api.AgentRow{{ID: "sa", Projects: []string{"alpha"}, AutoName: "typed first",
		LastActiveAt: "2030-01-01T00:00:00Z"}}}, nil)
	if got := b.directory(t, "machine=m-a"); got != "" {
		t.Fatalf("a teammate finds the private session: %q", got)
	}
	if in := b.inbox(t).Messages; len(in) != 1 || in[0].FromAgentName != "" {
		t.Fatalf("a private session's letter arrives as %+v", in)
	}
	if rounds := b.rounds(t, "").Conversations; len(rounds) != 1 || rounds[0].From.AgentName != "" {
		t.Fatalf("a teammate reads a private session's rounds as %+v", rounds)
	}
}
