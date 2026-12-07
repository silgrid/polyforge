// carries: packages/pf-station/src/cells/alerts.ts, packages/pf-station/src/engine/cell.ts, packages/pf-core/src/alerts/index.ts, internal/aihub/server/alerts.go, internal/aihub/core/alerts.go
package test

// pf296_alert_patrol_e2e_test.go: the REAL station, on an
// admin's key, looks at the REAL aihub every minute and raises a machine
// that went silent with work in hand — one team message 「【告警】…」 in the
// settings' group and an open record — and, once the machine beats again,
// clears it with 「【已恢复】…」. The silent machine is a row written into
// the aihub's store with an old heartbeat (no outage is staged); its return
// is the same row's heartbeat moved to now. A rate-limiting model is fakepi
// ending every dispatch on a 429 turn: the station backs off the same model
// (1 s doubling to 3 min), its heartbeat reports the job throttled, and the
// patrol raises the model once it has seen that at two looks a minute apart.

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
)

// alertCall sends one JSON request with the install's admin key and decodes
// a 200 answer into out (nil: ignored); any other answer fails the test.
func alertCall(t *testing.T, inst *v1Install, method, path string, body, out any) {
	t.Helper()
	var rdr io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		rdr = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, inst.url+path, rdr)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+inst.adminKey)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, path, err)
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(res.Body)
	if res.StatusCode != http.StatusOK && res.StatusCode != http.StatusCreated {
		t.Fatalf("%s %s: %d %s", method, path, res.StatusCode, raw)
	}
	if out != nil {
		if err := json.Unmarshal(raw, out); err != nil {
			t.Fatalf("%s %s: decode %s: %v", method, path, raw, err)
		}
	}
}

// alertGroupTexts answers the group's message texts, oldest first.
func alertGroupTexts(t *testing.T, inst *v1Install, conv string) []string {
	t.Helper()
	var page api.MessagePage
	alertCall(t, inst, "GET", "/api/v1/conversations/"+conv+"/messages", nil, &page)
	var out []string
	for _, m := range page.Messages {
		out = append(out, m.Text)
	}
	return out
}

func TestPF296AlertPatrolRaisesAndClearsASilentMachine(t *testing.T) {
	inst := newV1Install(t)
	var peer api.User
	alertCall(t, inst, "POST", "/api/v1/users", api.UserCreateRequest{DisplayName: "alert-peer", Email: "alert-peer@example.com", UserType: "human", Role: "writer"}, &peer)
	var group api.Conversation
	alertCall(t, inst, "POST", "/api/v1/conversations", api.CreateGroup{Name: "告警", Members: []string{peer.ID}}, &group)
	alertCall(t, inst, "PUT", "/api/v1/alerts/settings", api.AlertSettings{GroupID: group.ID, MachineLostMinutes: 3, RateLimitMinutes: 5}, nil)

	db := projDelDB(t, inst)
	old := time.Now().UTC().Add(-10 * time.Minute).Format(time.RFC3339Nano)
	if _, err := db.Exec(`INSERT INTO machines(id, last_heartbeat_at, role, live_wi_ids) VALUES ('m-silent', ?1, 'runner', '["wi_held"]')`, old); err != nil {
		t.Fatalf("seed the silent machine: %v", err)
	}

	d := newV1Daemon(t, inst)
	d.start()
	// the station's first look comes a minute after its start: the heartbeat is 10 or 11 minutes old by then
	var raised string
	waitUntil(t, 100*time.Second, "the team message for the silent machine", func() bool {
		texts := alertGroupTexts(t, inst, group.ID)
		if len(texts) == 0 {
			return false
		}
		raised = texts[0]
		return len(texts) == 1
	})
	if !strings.HasPrefix(raised, "【告警】主机 m-silent 失联：最后心跳在 1") || !strings.HasSuffix(raised, " 分钟前，当时手上有 1 张票（wi_held）。") {
		t.Fatalf("the team message = %q", raised)
	}
	var open api.AlertsList
	alertCall(t, inst, "GET", "/api/v1/alerts", nil, &open)
	if len(open.Alerts) != 1 || open.Alerts[0].Key != "machine_lost:m-silent" || open.Alerts[0].ClearedAt != "" {
		t.Fatalf("open records = %+v, want the one machine_lost record", open.Alerts)
	}

	if _, err := db.Exec(`UPDATE machines SET last_heartbeat_at=?1 WHERE id='m-silent'`, time.Now().UTC().Format(time.RFC3339Nano)); err != nil {
		t.Fatalf("the machine beats again: %v", err)
	}
	want := raised + "|【已恢复】主机 m-silent 恢复心跳。"
	waitUntil(t, 100*time.Second, "the team message for the machine back", func() bool {
		return strings.Join(alertGroupTexts(t, inst, group.ID), "|") == want
	})
	alertCall(t, inst, "GET", "/api/v1/alerts", nil, &open)
	if len(open.Alerts) != 0 {
		t.Fatalf("open records after the clear = %+v, want none", open.Alerts)
	}
	if log := v1ReadString(d.logPath); !strings.Contains(log, "daemon: alert opened machine_lost:m-silent (team message msg_") || !strings.Contains(log, "daemon: alert cleared machine_lost:m-silent") {
		t.Fatalf("the station's log names neither change:\n%s", log)
	}
}

func TestPF296AlertPatrolRaisesARateLimitingModel(t *testing.T) {
	const errMsg = `429 {"type":"error","error":{"type":"rate_limit_error","message":"rate limit exceeded"}}`
	inst := newV1Install(t)
	var peer api.User
	alertCall(t, inst, "POST", "/api/v1/users", api.UserCreateRequest{DisplayName: "alert-peer", Email: "alert-peer@example.com", UserType: "human", Role: "writer"}, &peer)
	var group api.Conversation
	alertCall(t, inst, "POST", "/api/v1/conversations", api.CreateGroup{Name: "告警", Members: []string{peer.ID}}, &group)
	alertCall(t, inst, "PUT", "/api/v1/alerts/settings", api.AlertSettings{GroupID: group.ID, MachineLostMinutes: 0, RateLimitMinutes: 1}, nil)

	var steps []map[string]any
	for range 14 {
		steps = append(steps, map[string]any{"do": "envelope", "id": "fix", "error_turn": errMsg})
	}
	steps = append(steps, map[string]any{"do": "envelope", "id": "fix", "outcome": "completed"})
	wi := inst.newWI(t, "pf296 rate-limited model", plan(steps), nil)
	t.Cleanup(func() { killOrphans(wi) })
	d := newV1Daemon(t, inst, optSupervision(supBounds{modelErrorGrace: 2 * time.Second}))
	d.start()
	d.pf(t, "submit", wi)

	var raised string
	waitUntil(t, 8*time.Minute, "the team message for the rate-limiting model", func() bool {
		for _, text := range alertGroupTexts(t, inst, group.ID) {
			if strings.HasPrefix(text, "【告警】模型 ") {
				raised = text
				return true
			}
		}
		return false
	})
	// in a backoff the job names the step's candidate; fakepi's lane has none: pi's default model, "pi"
	if !strings.HasPrefix(raised, "【告警】模型 pi 持续限流：") || !strings.Contains(raised, "个作业在限流退避，已持续 ") || !strings.Contains(raised, "（e2e#") {
		t.Fatalf("the team message = %q", raised)
	}
	var open api.AlertsList
	alertCall(t, inst, "GET", "/api/v1/alerts", nil, &open)
	if len(open.Alerts) != 1 || open.Alerts[0].Kind != api.AlertKindRateLimit || open.Alerts[0].Subject != "pi" {
		t.Fatalf("open records = %+v, want the one rate_limit record", open.Alerts)
	}
}
