package server

// fleet_test.go (polyforge#286 dev.31 FLEET-HUB): the summary rows' four
// ownership fields, the lists' ?mine=, the heartbeat's live summary and the
// in-memory table it fills, and GET /api/v1/fleet/live's visibility.

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"testing"
)

// fleetClaim claims wiID with key on machine (a session id unique per call)
// and fails on a refusal.
func fleetClaim(t *testing.T, e *srvEnv, key, wiID, machine string) {
	t.Helper()
	sum := sha256.Sum256([]byte(wiID + machine))
	sid := hex.EncodeToString(sum[:16])
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+wiID+"/claim", key,
		map[string]string{"session_id": sid, "machine_id": machine}, nil); code != http.StatusOK {
		t.Fatalf("claim %s on %s: %d %s", wiID, machine, code, raw)
	}
}

// TestFleetSummaryRowsCarryOwnership: a summary row carries the full row's
// reporter and assignee, and — while a session holds it — the session's
// machine and start, read off the same columns.
func TestFleetSummaryRowsCarryOwnership(t *testing.T) {
	e := newSrvEnv(t)
	userID, userKey := memberUser(t, e, "fleet-runner", "writer")
	w74mSeedMachine(t, e, "m-fleet-run", userID)
	running := createExecWIOverHTTP(t, e, "fleet running")
	queued := createExecWIOverHTTP(t, e, "fleet queued")
	fleetClaim(t, e, userKey, running, "m-fleet-run")

	var full struct {
		Items []struct {
			ID               string  `json:"id"`
			Reporter         string  `json:"reporter"`
			Assignee         *string `json:"assignee"`
			SessionMachine   string  `json:"session_machine"`
			SessionStartedAt string  `json:"session_started_at"`
		} `json:"items"`
	}
	if code, raw := e.do(t, "GET", "/api/v1/work-items?project=alpha", e.key, nil, &full); code != 200 {
		t.Fatalf("full list: %d %s", code, raw)
	}
	var sum struct {
		Items []map[string]json.RawMessage `json:"items"`
	}
	if code, raw := e.do(t, "GET", "/api/v1/work-items/summary?project=alpha", e.key, nil, &sum); code != 200 {
		t.Fatalf("summary list: %d %s", code, raw)
	}
	if len(sum.Items) != 2 || len(full.Items) != 2 {
		t.Fatalf("rows: summary %d, full %d", len(sum.Items), len(full.Items))
	}
	for i, row := range sum.Items {
		f := full.Items[i]
		var got struct {
			ID               string  `json:"id"`
			Reporter         string  `json:"reporter"`
			Assignee         *string `json:"assignee"`
			SessionMachine   string  `json:"session_machine"`
			SessionStartedAt string  `json:"session_started_at"`
		}
		b, _ := json.Marshal(row)
		if err := json.Unmarshal(b, &got); err != nil {
			t.Fatal(err)
		}
		if _, ok := row["reporter"]; !ok {
			t.Fatalf("summary row %s has no reporter: %s", got.ID, b)
		}
		if _, ok := row["assignee"]; !ok {
			t.Fatalf("summary row %s has no assignee (null when none): %s", got.ID, b)
		}
		if got.ID != f.ID || got.Reporter != f.Reporter || got.Reporter != e.adminID ||
			(got.Assignee == nil) != (f.Assignee == nil) || (got.Assignee != nil && *got.Assignee != *f.Assignee) ||
			got.SessionMachine != f.SessionMachine || got.SessionStartedAt != f.SessionStartedAt {
			t.Fatalf("summary row %s = %s, the full row %+v", got.ID, b, f)
		}
		switch got.ID {
		case running:
			if got.Assignee == nil || *got.Assignee != userID || got.SessionMachine != "m-fleet-run" || got.SessionStartedAt == "" {
				t.Fatalf("the running row carries its claim: %s", b)
			}
		case queued:
			if got.Assignee != nil || got.SessionMachine != "" || got.SessionStartedAt != "" {
				t.Fatalf("the queued row carries no session: %s", b)
			}
			if _, ok := row["session_machine"]; ok {
				t.Fatalf("session_machine is omitted without a session: %s", b)
			}
		}
	}
}
