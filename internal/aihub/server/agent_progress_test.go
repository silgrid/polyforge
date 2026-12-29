package server

import (
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
)

const since = "2030-01-01T00:00:00Z"

func (h mailHost) beats(t *testing.T, agents []api.AgentState, letters ...api.LetterProgress) {
	t.Helper()
	h.must(t, "POST", hbPath, map[string]any{"machine_id": h.machine, "live": api.MachineLive{
		AsOf: time.Now().UTC().Format(time.RFC3339Nano), Jobs: []api.MachineLiveJob{}, Agents: agents, Letters: letters}}, nil)
}

func (h mailHost) stops(t *testing.T, agent string, letter api.Message) {
	t.Helper()
	h.must(t, "POST", "/api/v1/agent-messages", api.AgentLetter{ID: api.StoppedLetterPrefix + strings.TrimPrefix(letter.ID, "msg_"),
		FromAgent: agent, ReplyTo: letter.ID, Text: "no answer"}, nil)
}

func (e *srvEnv) heard(t *testing.T, machine string, ago time.Duration) string {
	t.Helper()
	at := time.Now().Add(-ago).UTC().Format(time.RFC3339Nano)
	e.sql(t, `UPDATE machines SET last_heartbeat_at=?2 WHERE id=?1`, machine, at)
	return at
}

func working(letter api.Message) api.LetterProgress {
	return api.LetterProgress{ID: letter.ID, State: "working", Since: since, Said: "reading", Tools: 3, Command: since}
}

func TestLetterProgressIsForTheWaitingSide(t *testing.T) {
	_, a, b := mailPeople(t)
	a.reports(t, "sa")
	b.reports(t, "sb")
	letter := a.writes(t, "agent:sa", "agent:sb", "look")
	want := working(letter)
	b.beats(t, nil, want)
	if got := a.round(t, letter.ConversationID).Progress; got == nil || *got != want {
		t.Fatalf("the side that waits reads %+v, want %+v", got, want)
	}
	if got := b.round(t, letter.ConversationID).Progress; got != nil {
		t.Fatalf("the side that was asked reads %+v", got)
	}
	b.writes(t, "agent:sb", letter.ID, "done")
	if c := a.round(t, letter.ConversationID); c.State != api.RoundAnswered || c.Progress != nil {
		t.Fatalf("answered: %s %+v", c.State, c.Progress)
	}
}

func TestLetterProgressHiddenFromAnAdmin(t *testing.T) {
	e, a, b := mailPeople(t)
	a.reports(t, "sa")
	b.reports(t, "sb")
	b.beats(t, nil, working(a.writes(t, "agent:sa", "agent:sb", "look")))
	_, other := memberUser(t, e, "carol", "writer")
	for who, key := range map[string]string{"an admin": e.key, "a teammate": other} {
		for _, path := range []string{"/api/v1/agent-conversations", "/api/v1/agents"} {
			rec, _ := mailHost{e: e, key: key}.call(t, "GET", path, nil, nil)
			if rec.Code != 200 || strings.Contains(rec.Body.String(), "reading") {
				t.Fatalf("%s reads %s: %d %s", who, path, rec.Code, rec.Body)
			}
		}
	}
}

func TestStoppedLetterShowsTheStateAlone(t *testing.T) {
	_, a, b := mailPeople(t)
	a.reports(t, "sa")
	b.reports(t, "sb")
	letter := a.writes(t, "agent:sa", "agent:sb", "look")
	b.stops(t, "agent:sb", letter)
	b.stops(t, "agent:sb", letter)
	b.beats(t, []api.AgentState{{ID: "sb", State: "busy", Since: since}}, working(letter))
	c := a.round(t, letter.ConversationID)
	if c.LastSeq != letter.Seq+1 || c.Progress == nil || *c.Progress != (api.LetterProgress{ID: c.LastID, State: "busy", Since: since}) {
		t.Fatalf("stopped: %+v, progress %+v", c, c.Progress)
	}
	if got := b.round(t, letter.ConversationID).Progress; got != nil {
		t.Fatalf("the side that stopped reads %+v", got)
	}
	b.beats(t, nil)
	if got := a.round(t, letter.ConversationID).Progress; got != nil {
		t.Fatalf("a session its host says nothing of: %+v", got)
	}
}

func TestPrivateSessionShowsNothingToATeammate(t *testing.T) {
	e, a, b := mailPeople(t)
	a.reports(t, "sa")
	b.reports(t, "sb", "sb2")
	letter, own := a.writes(t, "agent:sa", "agent:sb", "look"), b.writes(t, "agent:sb2", "agent:sb", "look")
	e.sql(t, `UPDATE agents SET public=0`)
	shows := func(when string, own api.AgentConversation, state string) {
		t.Helper()
		if got := a.round(t, letter.ConversationID).Progress; got != nil {
			t.Fatalf("%s a teammate reads %+v", when, got)
		}
		if own.Progress == nil || own.Progress.State != state {
			t.Fatalf("%s its person reads %+v, want %s", when, own.Progress, state)
		}
	}
	b.beats(t, []api.AgentState{{ID: "sb", State: "busy", Since: since}}, working(letter), working(own))
	shows("at work", b.round(t, own.ConversationID), "working")
	b.stops(t, "agent:sb", letter)
	b.stops(t, "agent:sb", own)
	shows("stopped", b.round(t, own.ConversationID), "busy")
	e.heard(t, "m-b", time.Hour)
	shows("lost", b.round(t, own.ConversationID), api.StateLost)
}

func TestProgressEndsWithTheSharedProject(t *testing.T) {
	e, a, b := mailPeople(t)
	a.reports(t, "sa")
	b.reports(t, "sb")
	wi := newRunningWI(t, e, "m-b")
	session, butler := a.writes(t, "agent:sa", "agent:sb", "look"), a.writes(t, "agent:sa", "butler:"+wi, "look")
	b.must(t, "POST", hbPath, map[string]any{"machine_id": "m-b", "live": api.MachineLive{AsOf: time.Now().UTC().Format(time.RFC3339Nano),
		Jobs: []api.MachineLiveJob{{WI: wi, State: "running", Public: true}}, Letters: []api.LetterProgress{working(session), working(butler)}}}, nil)
	reads := func(when string, want bool) {
		t.Helper()
		for _, letter := range []api.Message{session, butler} {
			if got := a.round(t, letter.ConversationID).Progress; (got != nil) != want {
				t.Fatalf("%s: %+v", when, got)
			}
		}
	}
	reads("in the project", true)
	e.sql(t, `DELETE FROM project_members WHERE user_id=?1`, a.user)
	reads("taken out of the project", false)
	e.heard(t, "m-b", time.Hour)
	reads("the host lost as well", false)
}

func TestButlersProgressFollowsItsTicketsSharing(t *testing.T) {
	e, a, b := mailPeople(t)
	a.reports(t, "sa")
	wi := newRunningWI(t, e, "m-b")
	letter := a.writes(t, "agent:sa", "butler:"+wi, "look")
	for _, public := range []bool{true, false} {
		b.must(t, "POST", hbPath, map[string]any{"machine_id": "m-b", "live": api.MachineLive{AsOf: time.Now().UTC().Format(time.RFC3339Nano),
			Jobs: []api.MachineLiveJob{{WI: wi, State: "running", Public: public}}, Letters: []api.LetterProgress{working(letter)}}}, nil)
		if got := a.round(t, letter.ConversationID).Progress; (got != nil) != public {
			t.Fatalf("public %v: %+v", public, got)
		}
	}
}

func TestOnlyTheTicketsHostSaysItsButlerIsPublic(t *testing.T) {
	e, a, b := mailPeople(t)
	id, key := memberUser(t, e, "carol", "writer")
	c := newMailHost(t, e, id, key, "m-c")
	a.reports(t, "sa")
	wi := newRunningWI(t, e, "m-b")
	letter := a.writes(t, "agent:sa", "butler:"+wi, "look")
	b.must(t, "POST", hbPath, map[string]any{"machine_id": "m-b", "live": api.MachineLive{AsOf: since,
		Jobs: []api.MachineLiveJob{{WI: wi, State: "running"}}, Letters: []api.LetterProgress{working(letter)}}}, nil)
	c.runs(t, since, api.MachineLiveJob{WI: wi, State: "running", Public: true})
	if got := a.round(t, letter.ConversationID).Progress; got != nil {
		t.Fatalf("another host's word shows %+v", got)
	}
	if got := a.directory(t, "q=bob"); got != "" {
		t.Fatalf("another host's word lists %q", got)
	}
}

func TestFleetLiveCarriesNoProgress(t *testing.T) {
	e, a, b := mailPeople(t)
	a.reports(t, "sa")
	b.reports(t, "sb")
	b.beats(t, []api.AgentState{{ID: "sb", State: "busy", Since: since}}, working(a.writes(t, "agent:sa", "agent:sb", "look")))
	rec, _ := mailHost{e: e, key: e.key}.call(t, "GET", "/api/v1/fleet/live", nil, nil)
	if body := rec.Body.String(); !strings.Contains(body, `"m-b"`) || strings.Contains(body, "letters") || strings.Contains(body, "agents") {
		t.Fatalf("/fleet/live = %s", body)
	}
}

func (h mailHost) states(t *testing.T) map[string]string {
	t.Helper()
	var list api.AgentsList
	h.person().must(t, "GET", "/api/v1/agents?not_machine="+h.machine, nil, &list)
	out := map[string]string{}
	for _, a := range list.Agents {
		out[a.Address] = strings.TrimSpace(a.State + " " + a.StateSince)
	}
	return out
}

func TestAgentStateInTheDirectory(t *testing.T) {
	e, a, b := mailPeople(t)
	b.reports(t, "busy", "asks", "idle", "unsaid")
	runs, waits := newRunningWI(t, e, "m-b"), newRunningWI(t, e, "m-b")
	b.must(t, "POST", hbPath, map[string]any{"machine_id": "m-b", "live": api.MachineLive{AsOf: time.Now().UTC().Format(time.RFC3339Nano),
		Jobs:   []api.MachineLiveJob{{WI: runs, State: "running", StepStartedAt: since, Public: true}, {WI: waits, State: "paused", StateSince: since, Public: true}},
		Agents: []api.AgentState{{ID: "busy", State: "busy", Since: since}, {ID: "asks", State: "awaiting", Since: since}, {ID: "idle", State: "idle", Since: since}}}}, nil)
	got := a.states(t)
	for address, want := range map[string]string{"agent:busy": "busy " + since, "agent:asks": "awaiting " + since, "agent:idle": "idle " + since,
		"agent:unsaid": "", "butler:" + runs: "busy", "butler:" + waits: "awaiting " + since} {
		if state, listed := got[address]; !listed || state != want {
			t.Errorf("%s is %q (listed %v), want %q", address, state, listed, want)
		}
	}
	at := e.heard(t, "m-b", time.Hour)
	if state := a.states(t)["agent:busy"]; state != "lost "+at {
		t.Errorf("on a lost host: %q, want lost %s", state, at)
	}
}

func TestPrivateButlerFoundByItsTicketHasNoState(t *testing.T) {
	e, a, b := mailPeople(t)
	wi := newRunningWI(t, e, "m-b")
	b.runs(t, since, api.MachineLiveJob{WI: wi, State: "paused", StateSince: since})
	reads := func(who mailHost) string {
		var list api.AgentsList
		who.person().must(t, "GET", "/api/v1/agents?wi="+wi, nil, &list)
		if len(list.Agents) != 1 {
			t.Fatalf("%s finds %+v", who.machine, list.Agents)
		}
		return list.Agents[0].State
	}
	if own, other := reads(b), reads(a); own != api.StateAwaiting || other != "" {
		t.Fatalf("its person reads %q, a teammate %q", own, other)
	}
	e.heard(t, "m-b", time.Hour)
	if own, other := reads(b), reads(a); own != api.StateLost || other != "" {
		t.Fatalf("on a lost host its person reads %q, a teammate %q", own, other)
	}
}

func TestRestartCallsNoHostLost(t *testing.T) {
	e, a, b := mailPeople(t)
	a.reports(t, "sa")
	b.reports(t, "sb")
	letter := a.writes(t, "agent:sa", "agent:sb", "look")
	b.beats(t, []api.AgentState{{ID: "sb", State: "busy", Since: since}}, working(letter))
	e.srv.live = newLiveTable()
	if state, c := a.states(t)["agent:sb"], a.round(t, letter.ConversationID); state != "" || c.State != api.RoundWaiting || c.Progress != nil {
		t.Fatalf("after a restart: %q, %s %+v", state, c.State, c.Progress)
	}
	at := e.heard(t, "m-b", time.Hour)
	if got := a.round(t, letter.ConversationID).Progress; got == nil || got.State != api.StateLost || got.Since != at {
		t.Fatalf("a host silent for an hour: %+v, want lost since %s", got, at)
	}
}

func TestStoppedLetterLeavesADoneMatterDone(t *testing.T) {
	_, a, b := mailPeople(t)
	a.reports(t, "sa")
	b.reports(t, "sb")
	letter := a.writes(t, "agent:sa", "agent:sb", "look")
	a.must(t, "POST", "/api/v1/agent-conversations/"+letter.ConversationID+"/done", api.AgentDone{Agent: "agent:sa"}, nil)
	b.refused(t, api.ErrCoreConflict, "POST", "/api/v1/agent-messages", api.AgentLetter{ID: api.StoppedLetterPrefix + "x", FromAgent: "agent:sb", ReplyTo: letter.ID, Text: "no answer"})
	if c := a.round(t, letter.ConversationID); c.State != api.RoundDone || c.LastID != letter.ID {
		t.Fatalf("the done matter: %+v", c)
	}
	b.writes(t, "agent:sb", letter.ID, "an answer")
	if c := a.round(t, letter.ConversationID); c.State != api.RoundAnswered {
		t.Fatalf("a real answer opens it again: %+v", c)
	}
}

func TestStoppedLetterLeavesALaterOneWaiting(t *testing.T) {
	_, a, b := mailPeople(t)
	a.reports(t, "sa")
	b.reports(t, "sb")
	first := a.writes(t, "agent:sa", "agent:sb", "look")
	second := a.writes(t, "agent:sa", first.ID, "and this")
	b.refused(t, api.ErrCoreConflict, "POST", "/api/v1/agent-messages", api.AgentLetter{ID: api.StoppedLetterPrefix + "x", FromAgent: "agent:sb", ReplyTo: first.ID, Text: "no answer"})
	b.beats(t, nil, working(second))
	if c := a.round(t, first.ConversationID); c.State != api.RoundWaiting || c.LastID != second.ID || c.Progress == nil {
		t.Fatalf("the later letter: %+v", c)
	}
	b.stops(t, "agent:sb", second)
}
