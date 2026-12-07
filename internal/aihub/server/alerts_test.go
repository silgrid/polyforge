package server

// alerts_test.go: the alert records' HTTP face. An admin opens a record
// once per key (a second open of an open key changes nothing and posts no
// message), clears it once, and the team message rides the same request;
// a writer reads the records it may see and the settings, and writes
// neither; the settings take only a group the writer is in and minutes in
// range.

import (
	"net/http"
	"strings"
	"sync"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

// alertGroup creates a group named name by creator (members besides it).
func alertGroup(t *testing.T, e *srvEnv, key, name string, members ...string) string {
	t.Helper()
	var g api.Conversation
	if code, raw := e.do(t, "POST", "/api/v1/conversations", key, api.CreateGroup{Name: name, Members: members}, &g); code != http.StatusOK {
		t.Fatalf("create group: %d %s", code, raw)
	}
	return g.ID
}

// alertMessages answers the texts of a conversation, oldest first.
func alertMessages(t *testing.T, e *srvEnv, key, conv string) []string {
	t.Helper()
	var page api.MessagePage
	if code, raw := e.do(t, "GET", "/api/v1/conversations/"+conv+"/messages", key, nil, &page); code != http.StatusOK {
		t.Fatalf("messages: %d %s", code, raw)
	}
	var out []string
	for _, m := range page.Messages {
		out = append(out, m.Text)
	}
	return out
}

func TestAlertSettingsDefaultsAndWrites(t *testing.T) {
	e := newSrvEnv(t)
	writer := groupPeers(t, e, "al-writer")[0]

	var s api.AlertSettings
	if code, raw := e.do(t, "GET", "/api/v1/alerts/settings", writer.key, nil, &s); code != http.StatusOK {
		t.Fatalf("settings read: %d %s", code, raw)
	}
	if s.GroupID != "" || s.MachineLostMinutes != api.DefaultMachineLostMinutes || s.RateLimitMinutes != api.DefaultRateLimitMinutes || s.UpdatedBy != "" {
		t.Fatalf("defaults = %+v", s)
	}
	mine := alertGroup(t, e, e.key, "alerts", writer.id)
	notMine := alertGroup(t, e, writer.key, "elsewhere", groupPeers(t, e, "al-third")[0].id)

	if code, raw := e.do(t, "PUT", "/api/v1/alerts/settings", writer.key, api.AlertSettings{GroupID: mine, MachineLostMinutes: 10, RateLimitMinutes: 5}, nil); code != http.StatusForbidden {
		t.Fatalf("a writer's settings write: %d %s, want 403", code, raw)
	}
	for _, bad := range []api.AlertSettings{
		{MachineLostMinutes: 2, RateLimitMinutes: 5},
		{MachineLostMinutes: 1441, RateLimitMinutes: 5},
		{MachineLostMinutes: 10, RateLimitMinutes: 121},
		{MachineLostMinutes: 10, RateLimitMinutes: -1},
		{GroupID: notMine, MachineLostMinutes: 10, RateLimitMinutes: 5},
		{GroupID: "conv_missing", MachineLostMinutes: 10, RateLimitMinutes: 5},
	} {
		if code, raw := e.do(t, "PUT", "/api/v1/alerts/settings", e.key, bad, nil); code != http.StatusBadRequest {
			t.Fatalf("settings %+v: %d %s, want 400", bad, code, raw)
		}
	}
	if code, raw := e.do(t, "PUT", "/api/v1/alerts/settings", e.key, map[string]any{"group_id": mine, "machine_lost_minutes": 10, "rate_limit_minutes": 5, "extra": 1}, nil); code != http.StatusBadRequest {
		t.Fatalf("settings with an unknown field: %d %s, want 400", code, raw)
	}
	if code, raw := e.do(t, "PUT", "/api/v1/alerts/settings", e.key, api.AlertSettings{GroupID: mine, MachineLostMinutes: 0, RateLimitMinutes: 120}, &s); code != http.StatusOK {
		t.Fatalf("settings write: %d %s", code, raw)
	}
	if s.GroupID != mine || s.GroupName != "alerts" || s.MachineLostMinutes != 0 || s.RateLimitMinutes != 120 || s.UpdatedBy != e.adminID || s.UpdatedAt == "" {
		t.Fatalf("written = %+v", s)
	}
	var again api.AlertSettings
	if code, raw := e.do(t, "GET", "/api/v1/alerts/settings", writer.key, nil, &again); code != http.StatusOK || again != s {
		t.Fatalf("read back: %d %s, want %+v", code, raw, s)
	}
	// the group's name only to its members
	outsider := groupPeers(t, e, "al-outsider")[0]
	var seen api.AlertSettings
	if code, raw := e.do(t, "GET", "/api/v1/alerts/settings", outsider.key, nil, &seen); code != http.StatusOK || seen.GroupID != mine || seen.GroupName != "" {
		t.Fatalf("an outsider's read: %d %s, want the id without the name", code, raw)
	}
}

func TestAlertOpenClearOncePerKeyWithTheTeamMessage(t *testing.T) {
	e := newSrvEnv(t)
	writer := groupPeers(t, e, "al-member")[0]
	group := alertGroup(t, e, e.key, "alerts", writer.id)
	if code, raw := e.do(t, "PUT", "/api/v1/alerts/settings", e.key, api.AlertSettings{GroupID: group, MachineLostMinutes: 10, RateLimitMinutes: 5}, nil); code != http.StatusOK {
		t.Fatalf("settings: %d %s", code, raw)
	}
	open := api.AlertOpen{Kind: api.AlertKindRateLimit, Subject: "pi/glm-5.3", Detail: "2 jobs backing off", Message: "【告警】模型 pi/glm-5.3 持续限流"}

	if code, raw := e.do(t, "POST", "/api/v1/alerts", writer.key, open, nil); code != http.StatusForbidden {
		t.Fatalf("a writer's open: %d %s, want 403", code, raw)
	}
	var first api.AlertChange
	if code, raw := e.do(t, "POST", "/api/v1/alerts", e.key, open, &first); code != http.StatusOK {
		t.Fatalf("open: %d %s", code, raw)
	}
	if !first.Changed || first.MessageID == "" || first.Alert.Key != "rate_limit:pi/glm-5.3" || first.Alert.OpenedBy != e.adminID || first.Alert.ClearedAt != "" || !strings.HasPrefix(first.Alert.ID, "alr_") {
		t.Fatalf("first open = %+v", first)
	}
	var second api.AlertChange
	if code, raw := e.do(t, "POST", "/api/v1/alerts", e.key, open, &second); code != http.StatusOK {
		t.Fatalf("second open: %d %s", code, raw)
	}
	if second.Changed || second.MessageID != "" || second.Alert.ID != first.Alert.ID {
		t.Fatalf("second open = %+v, want the first record unchanged and no message", second)
	}

	var list api.AlertsList
	if code, raw := e.do(t, "GET", "/api/v1/alerts", writer.key, nil, &list); code != http.StatusOK || len(list.Alerts) != 1 || list.Alerts[0].ID != first.Alert.ID {
		t.Fatalf("open list: %d %s", code, raw)
	}

	clearPath := "/api/v1/alerts/" + first.Alert.ID + "/clear"
	if code, raw := e.do(t, "POST", clearPath, writer.key, api.AlertClear{}, nil); code != http.StatusForbidden {
		t.Fatalf("a writer's clear: %d %s, want 403", code, raw)
	}
	var cleared api.AlertChange
	if code, raw := e.do(t, "POST", clearPath, e.key, api.AlertClear{Message: "【已恢复】模型 pi/glm-5.3"}, &cleared); code != http.StatusOK {
		t.Fatalf("clear: %d %s", code, raw)
	}
	if !cleared.Changed || cleared.MessageID == "" || cleared.Alert.ClearedAt == "" || cleared.Alert.ClearedBy != e.adminID {
		t.Fatalf("clear = %+v", cleared)
	}
	var again api.AlertChange
	if code, raw := e.do(t, "POST", clearPath, e.key, api.AlertClear{Message: "【已恢复】again"}, &again); code != http.StatusOK || again.Changed || again.MessageID != "" {
		t.Fatalf("second clear: %d %s, want unchanged and no message", code, raw)
	}
	if code, raw := e.do(t, "POST", "/api/v1/alerts/alr_missing/clear", e.key, api.AlertClear{}, nil); code != http.StatusNotFound {
		t.Fatalf("clear of an unknown record: %d %s, want 404", code, raw)
	}

	if code, raw := e.do(t, "GET", "/api/v1/alerts", writer.key, nil, &list); code != http.StatusOK || len(list.Alerts) != 0 {
		t.Fatalf("open list after the clear: %d %s", code, raw)
	}
	if code, raw := e.do(t, "GET", "/api/v1/alerts?state=all", writer.key, nil, &list); code != http.StatusOK || len(list.Alerts) != 1 || list.Alerts[0].ClearedAt == "" {
		t.Fatalf("all list: %d %s", code, raw)
	}
	if code, raw := e.do(t, "GET", "/api/v1/alerts?state=closed", writer.key, nil, nil); code != http.StatusBadRequest {
		t.Fatalf("an unknown state: %d %s, want 400", code, raw)
	}

	// the key opens anew once cleared
	var reopened api.AlertChange
	if code, raw := e.do(t, "POST", "/api/v1/alerts", e.key, open, &reopened); code != http.StatusOK || !reopened.Changed || reopened.Alert.ID == first.Alert.ID {
		t.Fatalf("reopen: %d %s", code, raw)
	}
	want := []string{open.Message, "【已恢复】模型 pi/glm-5.3", open.Message}
	if got := alertMessages(t, e, writer.key, group); strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("group messages = %q, want %q", got, want)
	}
}

func TestAlertOpenRacesOpenOneRecordAndPostOneMessage(t *testing.T) {
	e := newSrvEnv(t)
	group := alertGroup(t, e, e.key, "alerts", groupPeers(t, e, "al-race")[0].id)
	if code, raw := e.do(t, "PUT", "/api/v1/alerts/settings", e.key, api.AlertSettings{GroupID: group, MachineLostMinutes: 10, RateLimitMinutes: 5}, nil); code != http.StatusOK {
		t.Fatalf("settings: %d %s", code, raw)
	}
	open := api.AlertOpen{Kind: api.AlertKindRateLimit, Subject: "claude/opus", Detail: "d", Message: "【告警】race"}
	const n = 8
	changed := make([]bool, n)
	var wg sync.WaitGroup
	for i := range n {
		wg.Add(1)
		go func() {
			defer wg.Done()
			var c api.AlertChange
			if code, raw := e.do(t, "POST", "/api/v1/alerts", e.key, open, &c); code != http.StatusOK {
				t.Errorf("open %d: %d %s", i, code, raw)
			}
			changed[i] = c.Changed
		}()
	}
	wg.Wait()
	won := 0
	for _, c := range changed {
		if c {
			won++
		}
	}
	if won != 1 {
		t.Fatalf("%d of %d racing opens changed the record, want 1", won, n)
	}
	if got := alertMessages(t, e, e.key, group); len(got) != 1 {
		t.Fatalf("group messages = %q, want one", got)
	}
}

func TestAlertMachineLostNeedsAKnownMachineAndShowsOnlyToAdminsAndItsOperator(t *testing.T) {
	e := newSrvEnv(t)
	p := groupPeers(t, e, "al-operator", "al-other")
	operator, other := p[0], p[1]
	w74mSeedMachine(t, e, "m-lost", operator.id)

	if code, raw := e.do(t, "POST", "/api/v1/alerts", e.key, api.AlertOpen{Kind: api.AlertKindMachineLost, Subject: "m-unknown", Detail: "d"}, nil); code != http.StatusNotFound {
		t.Fatalf("an unknown machine: %d %s, want 404", code, raw)
	}
	for _, bad := range []api.AlertOpen{
		{Kind: "cost", Subject: "x", Detail: "d"},
		{Kind: api.AlertKindRateLimit, Subject: "", Detail: "d"},
		{Kind: api.AlertKindRateLimit, Subject: "a\nb", Detail: "d"},
		{Kind: api.AlertKindRateLimit, Subject: strings.Repeat("x", api.AlertSubjectMaxBytes+1), Detail: "d"},
		{Kind: api.AlertKindRateLimit, Subject: "x", Detail: strings.Repeat("x", api.AlertDetailMaxBytes+1)},
	} {
		if code, raw := e.do(t, "POST", "/api/v1/alerts", e.key, bad, nil); code != http.StatusBadRequest {
			t.Fatalf("open %+v: %d %s, want 400", bad.Kind, code, raw)
		}
	}
	var c api.AlertChange
	if code, raw := e.do(t, "POST", "/api/v1/alerts", e.key, api.AlertOpen{Kind: api.AlertKindMachineLost, Subject: "m-lost", Detail: "silent", Message: "【告警】m-lost"}, &c); code != http.StatusOK {
		t.Fatalf("open: %d %s", code, raw)
	}
	if !c.Changed || c.MessageID != "" || c.MessageSkipped != api.AlertMessageNoGroup {
		t.Fatalf("open without a group = %+v, want changed and message skipped no_group", c)
	}
	for _, who := range []struct {
		key  string
		want int
	}{{e.key, 1}, {operator.key, 1}, {other.key, 0}} {
		var list api.AlertsList
		if code, raw := e.do(t, "GET", "/api/v1/alerts", who.key, nil, &list); code != http.StatusOK || len(list.Alerts) != who.want {
			t.Fatalf("list: %d %s, want %d record(s)", code, raw, who.want)
		}
	}
	if code, _ := e.do(t, "GET", "/api/v1/alerts", "", nil, nil); code != http.StatusUnauthorized {
		t.Fatalf("a list without a key: %d", code)
	}
}

func TestAlertMessageSkippedWhenTheOpenerLeftTheGroup(t *testing.T) {
	e := newSrvEnv(t)
	creator := groupPeers(t, e, "al-creator")[0]
	group := alertGroup(t, e, creator.key, "alerts", e.adminID)
	if code, raw := e.do(t, "PUT", "/api/v1/alerts/settings", e.key, api.AlertSettings{GroupID: group, MachineLostMinutes: 10, RateLimitMinutes: 5}, nil); code != http.StatusOK {
		t.Fatalf("settings: %d %s", code, raw)
	}
	if code, raw := e.do(t, "POST", "/api/v1/conversations/"+group+"/leave", e.key, nil, nil); code != http.StatusOK && code != http.StatusNoContent {
		t.Fatalf("leave: %d %s", code, raw)
	}
	var c api.AlertChange
	if code, raw := e.do(t, "POST", "/api/v1/alerts", e.key, api.AlertOpen{Kind: api.AlertKindRateLimit, Subject: "pi/m", Detail: "d", Message: "【告警】x"}, &c); code != http.StatusOK {
		t.Fatalf("open: %d %s", code, raw)
	}
	if !c.Changed || c.MessageSkipped != api.AlertMessageNotMember {
		t.Fatalf("open = %+v, want message skipped not_member", c)
	}
	if code, raw := e.do(t, "DELETE", "/api/v1/conversations/"+group, creator.key, nil, nil); code != http.StatusOK && code != http.StatusNoContent {
		t.Fatalf("delete group: %d %s", code, raw)
	}
	if code, raw := e.do(t, "POST", "/api/v1/alerts/"+c.Alert.ID+"/clear", e.key, api.AlertClear{Message: "【已恢复】x"}, &c); code != http.StatusOK || !c.Changed || c.MessageSkipped != api.AlertMessageGroupGone {
		t.Fatalf("clear after the group went: %d %s, want changed and group_gone", code, raw)
	}
}
