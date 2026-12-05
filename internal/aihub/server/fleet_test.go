package server

// fleet_test.go (polyforge#286 dev.31 FLEET-HUB): the summary rows' four
// ownership fields, the lists' ?mine=, the heartbeat's live summary and the
// in-memory table it fills, and GET /api/v1/fleet/live's visibility.

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/aihub/git"
	"github.com/silgrid/polyforge/internal/common/api"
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

// fleetIDs answers the ids of a list answer's items and its "mine" echo
// (nil when absent).
func fleetIDs(t *testing.T, e *srvEnv, path, key string) (code int, ids []string, mine *string, raw []byte) {
	t.Helper()
	var ans struct {
		Items []struct {
			ID string `json:"id"`
		} `json:"items"`
		Mine *string `json:"mine"`
	}
	code, raw = e.do(t, "GET", path, key, nil, nil)
	if code != http.StatusOK {
		return code, nil, nil, raw
	}
	if err := json.Unmarshal(raw, &ans); err != nil {
		t.Fatalf("decode %s: %v", raw, err)
	}
	for _, it := range ans.Items {
		ids = append(ids, it.ID)
	}
	sort.Strings(ids)
	return code, ids, ans.Mine, raw
}

func sortedOf(ids ...string) []string {
	out := append([]string{}, ids...)
	sort.Strings(out)
	return out
}

// TestFleetListMine: ?mine= narrows both work-item lists to the caller's
// own — reported, assigned, ran (the current session's machine is one the
// caller operates) or any — within the readable projects, echoes the value
// it applied, and refuses an unknown one.
func TestFleetListMine(t *testing.T) {
	e := newSrvEnv(t)
	userID, userKey := memberUser(t, e, "fleet-mine", "writer")
	w74mSeedMachine(t, e, "m-fleet-mine", userID)
	w74mSeedMachine(t, e, "m-fleet-root", e.adminID)

	var reported struct {
		ID string `json:"id"`
	}
	if code, raw := e.do(t, "POST", "/api/v1/work-items", userKey,
		map[string]any{"project": "alpha", "goal": "mine reported", "bundle_name": "demo-bundle"}, &reported); code != 201 {
		t.Fatalf("create as the user: %d %s", code, raw)
	}
	assigned := createExecWIOverHTTP(t, e, "mine assigned and ran")
	fleetClaim(t, e, userKey, assigned, "m-fleet-mine")
	// ran without being assigned: a session on the user's machine whose
	// assignee is someone else (set in the store: a claim assigns its caller).
	ranOnly := createExecWIOverHTTP(t, e, "mine ran only")
	fleetClaim(t, e, userKey, ranOnly, "m-fleet-mine")
	if _, err := e.db.Exec(`UPDATE work_items SET assignee=?1 WHERE id=?2`, e.adminID, ranOnly); err != nil {
		t.Fatal(err)
	}
	others := createExecWIOverHTTP(t, e, "someone else's")
	fleetClaim(t, e, e.key, others, "m-fleet-root")
	// reported by the user in a project the user cannot read: never listed.
	if _, err := e.admin.CreateProject(core.CreateProjectRequest{Name: "beta"}, e.adminID); err != nil {
		t.Fatal(err)
	}
	var hidden struct {
		ID string `json:"id"`
	}
	if code, raw := e.do(t, "POST", "/api/v1/work-items", e.key, map[string]any{"project": "beta", "goal": "unreadable"}, &hidden); code != 201 {
		t.Fatalf("create in beta: %d %s", code, raw)
	}
	if _, err := e.db.Exec(`UPDATE work_items SET reporter=?1, assignee=?1 WHERE id=?2`, userID, hidden.ID); err != nil {
		t.Fatal(err)
	}

	want := map[string][]string{
		api.MineReported: sortedOf(reported.ID),
		api.MineAssigned: sortedOf(assigned),
		api.MineRan:      sortedOf(assigned, ranOnly),
		api.MineAny:      sortedOf(reported.ID, assigned, ranOnly),
	}
	for _, base := range []string{"/api/v1/work-items", "/api/v1/work-items/summary"} {
		for mine, ids := range want {
			code, got, echo, raw := fleetIDs(t, e, base+"?mine="+mine, userKey)
			if code != http.StatusOK || strings.Join(got, ",") != strings.Join(ids, ",") {
				t.Fatalf("%s?mine=%s: %d %v, want %v (%s)", base, mine, code, got, ids, raw)
			}
			if echo == nil || *echo != mine {
				t.Fatalf("%s?mine=%s does not echo it: %s", base, mine, raw)
			}
		}
		// combined with another filter, and for another caller
		if _, got, _, raw := fleetIDs(t, e, base+"?mine=any&status=queued", userKey); strings.Join(got, ",") != reported.ID {
			t.Fatalf("%s?mine=any&status=queued: %v (%s)", base, got, raw)
		}
		if _, got, _, raw := fleetIDs(t, e, base+"?mine=assigned", e.key); strings.Join(got, ",") != strings.Join(sortedOf(others, ranOnly), ",") {
			t.Fatalf("%s?mine=assigned as the admin: %v (%s)", base, got, raw)
		}
		// no mine: no narrowing and no echo
		code, got, echo, raw := fleetIDs(t, e, base, userKey)
		if code != http.StatusOK || echo != nil || len(got) != 4 {
			t.Fatalf("%s without mine: %d %v echo %v (%s)", base, code, got, echo, raw)
		}
		if bytes.Contains(raw, []byte(`"mine"`)) {
			t.Fatalf("%s without mine carries a mine key: %s", base, raw)
		}
		code, _, _, raw = fleetIDs(t, e, base+"?mine=mine", userKey)
		if code != http.StatusBadRequest || errCodeOf(raw) != api.ErrCoreBadInput {
			t.Fatalf("%s?mine=mine: %d %s", base, code, raw)
		}
	}
}

// fleetBeat sends one signed heartbeat of machine with live (nil = none).
func fleetBeat(t *testing.T, e *srvEnv, key, machine string, priv ed25519.PrivateKey, live any) (int, []byte) {
	t.Helper()
	body := map[string]any{"machine_id": machine, "live_wi_ids": []string{}, "runtime_version": "v0.3.0-dev.31"}
	if live != nil {
		body["live"] = live
	}
	return e.doSigned(t, "POST", hbPath, key, machine, priv, 0, body)
}

// fleetLiveOf is one machine's live summary with jobs on wis.
func fleetLiveOf(asOf string, wis ...string) map[string]any {
	jobs := []map[string]any{}
	for i, wi := range wis {
		jobs = append(jobs, map[string]any{"wi": wi, "state": "running", "step": "implement", "round": 1, "spawn_n": i + 1,
			"harness": "claude", "model": "m", "effort": "high", "throttled": i == 1, "context_pct": 12.5})
	}
	return map[string]any{"as_of": asOf, "slots": map[string]any{"max": 4, "busy": len(wis), "pending": 0, "tasks_max": 2, "tasks_busy": 0},
		"drain": "", "jobs": jobs}
}

// fleetGet reads GET /api/v1/fleet/live.
func fleetGet(t *testing.T, e *srvEnv, key, query string) (int, api.FleetLive, []byte) {
	t.Helper()
	var ans api.FleetLive
	code, raw := e.do(t, "GET", "/api/v1/fleet/live"+query, key, nil, nil)
	if code == http.StatusOK {
		if err := json.Unmarshal(raw, &ans); err != nil {
			t.Fatalf("decode %s: %v", raw, err)
		}
	}
	return code, ans, raw
}

// fleetClock pins the server's live-table clock; the returned func moves it.
func fleetClock(e *srvEnv, start time.Time) func(time.Duration) {
	now := start
	e.srv.live.now = func() time.Time { return now }
	return func(d time.Duration) { now = now.Add(d) }
}

// TestFleetHeartbeatLive: a heartbeat answers telemetry_version 1 with or
// without a live summary, a live summary leaves the old fields' handling as
// it was, and a summary AIHub cannot keep — an as_of that is no RFC 3339
// time, or one over 256 KiB — refuses the whole beat and writes nothing.
func TestFleetHeartbeatLive(t *testing.T) {
	e := newSrvEnv(t)
	userID, userKey := memberUser(t, e, "fleet-hb", "writer")
	pub, priv := machineKey(t)
	e.registerSigned(t, userKey, "m-fleet-hb", pub, priv)
	wi := createExecWIOverHTTP(t, e, "on the machine")

	var res api.MachineHeartbeatResult
	code, raw := e.doSigned(t, "POST", hbPath, userKey, "m-fleet-hb", priv, 0, map[string]any{
		"machine_id": "m-fleet-hb", "live_wi_ids": []string{wi}, "runtime_version": "v0.3.0-dev.31", "mode": "auto",
		"live": fleetLiveOf("2026-12-05T10:00:00Z", wi)})
	if code != http.StatusOK || json.Unmarshal(raw, &res) != nil {
		t.Fatalf("beat with live: %d %s", code, raw)
	}
	if res.TelemetryVersion != api.TelemetryVersion || res.OperatorID != userID || res.MachineFaceVersion != api.MachineFaceVersion {
		t.Fatalf("answer: %s", raw)
	}
	if got := e.machineRow(t, "m-fleet-hb", "live_wi_ids"); got != `["`+wi+`"]` {
		t.Fatalf("live_wi_ids = %s", got)
	}
	if e.machineRow(t, "m-fleet-hb", "mode") != "auto" || e.machineRow(t, "m-fleet-hb", "runtime_version") != "v0.3.0-dev.31" {
		t.Fatalf("mode/runtime_version not written")
	}
	code, raw = fleetBeat(t, e, userKey, "m-fleet-hb", priv, nil)
	if code != http.StatusOK || json.Unmarshal(raw, &res) != nil || res.TelemetryVersion != 1 {
		t.Fatalf("beat without live: %d %s", code, raw)
	}

	before := e.machineRow(t, "m-fleet-hb", "last_heartbeat_at")
	time.Sleep(5 * time.Millisecond)
	code, raw = fleetBeat(t, e, userKey, "m-fleet-hb", priv, fleetLiveOf("yesterday", wi))
	if code != http.StatusBadRequest || errCodeOf(raw) != api.ErrCoreBadInput || !strings.Contains(string(raw), "as_of") {
		t.Fatalf("a bad as_of: %d %s", code, raw)
	}
	big := fleetLiveOf("2026-12-05T10:01:00Z", wi)
	big["drain"] = strings.Repeat("x", 300<<10)
	code, raw = fleetBeat(t, e, userKey, "m-fleet-hb", priv, big)
	if code != http.StatusRequestEntityTooLarge || errCodeOf(raw) != api.ErrCoreTooLarge {
		t.Fatalf("an oversized live: %d %s", code, raw)
	}
	if after := e.machineRow(t, "m-fleet-hb", "last_heartbeat_at"); after != before {
		t.Fatalf("a refused beat wrote the row: %s -> %s", before, after)
	}
	if _, ans, raw := fleetGet(t, e, e.key, ""); len(ans.Machines) != 1 || ans.Machines[0].AsOf != "2026-12-05T10:00:00Z" {
		t.Fatalf("the refused summaries replaced the kept one: %s", raw)
	}
}

// TestFleetLiveTable: the table keeps one summary per machine, drops one
// older than the kept, marks a machine stale past two heartbeat periods
// (120 s) and forgets it past the machines' stale threshold (300 s); a
// restarted AIHub starts empty.
func TestFleetLiveTable(t *testing.T) {
	e := newSrvEnv(t)
	_, userKey := memberUser(t, e, "fleet-tbl", "writer")
	pub, priv := machineKey(t)
	e.registerSigned(t, userKey, "m-fleet-tbl", pub, priv)
	wi1 := createExecWIOverHTTP(t, e, "first")
	wi2 := createExecWIOverHTTP(t, e, "second")
	t0 := time.Date(2026, 12, 5, 10, 0, 0, 0, time.UTC)
	move := fleetClock(e, t0)

	if code, raw := fleetBeat(t, e, userKey, "m-fleet-tbl", priv, fleetLiveOf("2026-12-05T10:00:05Z", wi1, wi2)); code != 200 {
		t.Fatalf("beat: %d %s", code, raw)
	}
	// an older summary (a beat that crossed a newer one in flight) is dropped
	if code, raw := fleetBeat(t, e, userKey, "m-fleet-tbl", priv, fleetLiveOf("2026-12-05T10:00:04Z", wi1)); code != 200 {
		t.Fatalf("older beat: %d %s", code, raw)
	}
	_, ans, raw := fleetGet(t, e, e.key, "")
	if len(ans.Machines) != 1 || ans.Machines[0].AsOf != "2026-12-05T10:00:05Z" || len(ans.Machines[0].Jobs) != 2 ||
		ans.Machines[0].Stale || ans.Machines[0].AgeSeconds != 0 || ans.StaleAfterSeconds != 120 || ans.DropAfterSeconds != 300 {
		t.Fatalf("after an older summary: %s", raw)
	}
	// a newer one replaces it whole
	move(10 * time.Second)
	if code, raw := fleetBeat(t, e, userKey, "m-fleet-tbl", priv, fleetLiveOf("2026-12-05T10:00:15.5Z", wi2)); code != 200 {
		t.Fatalf("newer beat: %d %s", code, raw)
	}
	_, ans, raw = fleetGet(t, e, e.key, "")
	if len(ans.Machines) != 1 || len(ans.Machines[0].Jobs) != 1 || ans.Machines[0].Jobs[0].WI != wi2 ||
		ans.Machines[0].ReceivedAt != t0.Add(10*time.Second).Format(time.RFC3339Nano) {
		t.Fatalf("after a newer summary: %s", raw)
	}
	move(120 * time.Second)
	if _, ans, raw = fleetGet(t, e, e.key, ""); len(ans.Machines) != 1 || ans.Machines[0].Stale || ans.Machines[0].AgeSeconds != 120 {
		t.Fatalf("at 120 s: %s", raw)
	}
	move(time.Second)
	if _, ans, raw = fleetGet(t, e, e.key, ""); len(ans.Machines) != 1 || !ans.Machines[0].Stale {
		t.Fatalf("past 120 s the machine is stale: %s", raw)
	}
	move(179 * time.Second) // 300 s: still kept
	if _, ans, raw = fleetGet(t, e, e.key, ""); len(ans.Machines) != 1 {
		t.Fatalf("at 300 s: %s", raw)
	}
	move(time.Second)
	if _, ans, raw = fleetGet(t, e, e.key, ""); len(ans.Machines) != 0 || ans.Machines == nil {
		t.Fatalf("past 300 s the machine is forgotten (machines: []): %s", raw)
	}
	// forgotten, the machine's next beat is kept whatever its as_of
	if code, raw := fleetBeat(t, e, userKey, "m-fleet-tbl", priv, fleetLiveOf("2026-12-05T09:00:00Z", wi1)); code != 200 {
		t.Fatalf("beat after forgetting: %d %s", code, raw)
	}
	if _, ans, raw = fleetGet(t, e, e.key, ""); len(ans.Machines) != 1 {
		t.Fatalf("a forgotten machine's next summary is kept: %s", raw)
	}

	// a restarted AIHub (a new server on the same store) starts empty
	gitMgr, err := git.NewManager(e.dataDir, core.NewOwnerManager(e.db))
	if err != nil {
		t.Fatal(err)
	}
	restarted := New(e.db, e.dataDir, gitMgr)
	ts := httptest.NewServer(restarted)
	defer ts.Close()
	req, _ := http.NewRequest("GET", ts.URL+"/api/v1/fleet/live", nil)
	req.Header.Set("Authorization", "Bearer "+e.key)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var fresh api.FleetLive
	if err := json.NewDecoder(resp.Body).Decode(&fresh); err != nil || resp.StatusCode != 200 || len(fresh.Machines) != 0 {
		t.Fatalf("restarted: %d %+v %v", resp.StatusCode, fresh, err)
	}
}

// fleetScene is the visibility fixture: projects alpha and beta; machine
// m-fleet-1 (operated by op, a writer of both) runs wA (alpha, reported by
// op), wA2 (alpha, assigned to member) and wB (beta), plus a work item no
// AIHub holds; m-fleet-2 (the admin's) is idle. member is an alpha viewer.
type fleetScene struct {
	e                            *srvEnv
	opID, opKey                  string
	memberID, memberKey          string
	outsiderKey                  string
	adminBetaKey, memberAlphaKey string
	wA, wA2, wB                  string
}

func newFleetScene(t *testing.T) *fleetScene {
	t.Helper()
	e := newSrvEnv(t)
	s := &fleetScene{e: e}
	s.opID, s.opKey = memberUser(t, e, "fleet-op", "writer")
	s.memberID, s.memberKey = memberUser(t, e, "fleet-member", "viewer")
	_, s.outsiderKey = memberUser(t, e, "fleet-outsider", "")
	beta, err := e.admin.CreateProject(core.CreateProjectRequest{Name: "beta"}, e.adminID)
	if err != nil {
		t.Fatal(err)
	}
	if code, raw := e.do(t, "PATCH", "/api/v1/projects/"+beta.ID, e.key,
		map[string]any{"members": []map[string]string{{"user_id": s.opID, "role": "writer"}}}, nil); code != http.StatusOK {
		t.Fatalf("op in beta: %d %s", code, raw)
	}
	k, err := e.admin.CreateAPIKey(e.adminID, "admin-beta", beta.ID)
	if err != nil {
		t.Fatal(err)
	}
	s.adminBetaKey = k.Plain
	alphaID := e.adminProjectID(t, "alpha")
	k, err = e.admin.CreateAPIKey(s.memberID, "member-alpha", alphaID)
	if err != nil {
		t.Fatal(err)
	}
	s.memberAlphaKey = k.Plain

	var w struct {
		ID string `json:"id"`
	}
	if code, raw := e.do(t, "POST", "/api/v1/work-items", s.opKey, map[string]any{"project": "alpha", "goal": "wA"}, &w); code != 201 {
		t.Fatalf("wA: %d %s", code, raw)
	}
	s.wA = w.ID
	s.wA2 = createExecWIOverHTTP(t, e, "wA2")
	if _, err := e.db.Exec(`UPDATE work_items SET assignee=?1 WHERE id=?2`, s.memberID, s.wA2); err != nil {
		t.Fatal(err)
	}
	if code, raw := e.do(t, "POST", "/api/v1/work-items", e.key, map[string]any{"project": "beta", "goal": "wB"}, &w); code != 201 {
		t.Fatalf("wB: %d %s", code, raw)
	}
	s.wB = w.ID

	pub1, priv1 := machineKey(t)
	e.registerSigned(t, s.opKey, "m-fleet-1", pub1, priv1)
	pub2, priv2 := machineKey(t)
	e.registerSigned(t, e.key, "m-fleet-2", pub2, priv2)
	live := fleetLiveOf("2026-12-05T10:00:00Z", s.wA, s.wA2, s.wB, "wi_notOnThisHub")
	live["drain"] = "upgrade"
	if code, raw := fleetBeat(t, e, s.opKey, "m-fleet-1", priv1, live); code != 200 {
		t.Fatalf("m-fleet-1 beat: %d %s", code, raw)
	}
	if code, raw := fleetBeat(t, e, e.key, "m-fleet-2", priv2, fleetLiveOf("2026-12-05T10:00:00Z")); code != 200 {
		t.Fatalf("m-fleet-2 beat: %d %s", code, raw)
	}
	return s
}

// fleetView flattens an answer to "machine:wi,wi" entries in order.
func fleetView(ans api.FleetLive) []string {
	var out []string
	for _, m := range ans.Machines {
		var wis []string
		for _, j := range m.Jobs {
			wis = append(wis, j.WI)
		}
		out = append(out, m.MachineID+":"+strings.Join(wis, ","))
	}
	return out
}

// TestFleetLiveVisibility: an unscoped admin key reads the whole fleet
// (operator, slots, drain, idle machines); every other key — a member, a
// key scoped to a project, an admin's included — reads the jobs of the work
// items it may read and the ids of the machines running them, nothing else
// of a machine; the readable set is the work-item list's own.
func TestFleetLiveVisibility(t *testing.T) {
	s := newFleetScene(t)
	e := s.e

	code, ans, raw := fleetGet(t, e, e.key, "")
	if code != 200 || !ans.AdminView || strings.Join(fleetView(ans), " ") != "m-fleet-1:"+s.wA+","+s.wA2+","+s.wB+" m-fleet-2:" {
		t.Fatalf("admin: %d %s", code, raw)
	}
	m1 := ans.Machines[0]
	if m1.OperatorID != s.opID || m1.Slots == nil || m1.Slots.Max != 4 || m1.Slots.Busy != 4 || m1.Drain != "upgrade" ||
		m1.Jobs[0].Project != "alpha" || !strings.HasPrefix(m1.Jobs[0].Slug, "alpha#") || m1.Jobs[2].Project != "beta" ||
		m1.Jobs[1].Throttled != true || m1.Jobs[0].ContextPct == nil || *m1.Jobs[0].ContextPct != 12.5 || m1.Jobs[0].Step != "implement" {
		t.Fatalf("admin view of m-fleet-1: %s", raw)
	}
	if ans.Machines[1].Jobs == nil || ans.Machines[1].OperatorID != e.adminID {
		t.Fatalf("the idle machine: %s", raw)
	}

	for _, c := range []struct {
		name, key string
		want      []string
	}{
		{"member", s.memberKey, []string{"m-fleet-1:" + s.wA + "," + s.wA2}},
		{"member key scoped to alpha", s.memberAlphaKey, []string{"m-fleet-1:" + s.wA + "," + s.wA2}},
		{"admin key scoped to beta", s.adminBetaKey, []string{"m-fleet-1:" + s.wB}},
		{"operator of both projects", s.opKey, []string{"m-fleet-1:" + s.wA + "," + s.wA2 + "," + s.wB}},
		{"outsider", s.outsiderKey, nil},
	} {
		code, ans, raw := fleetGet(t, e, c.key, "")
		if code != 200 || ans.AdminView || strings.Join(fleetView(ans), " ") != strings.Join(c.want, " ") || ans.Machines == nil {
			t.Fatalf("%s: %d %s", c.name, code, raw)
		}
		for _, k := range []string{`"operator_id"`, `"slots"`, `"drain"`, `"max"`} {
			if bytes.Contains(raw, []byte(k)) {
				t.Fatalf("%s sees %s of a machine: %s", c.name, k, raw)
			}
		}
		// the same readable set as the work-item list
		_, listed, _, _ := fleetIDs(t, e, "/api/v1/work-items", c.key)
		var seen []string
		for _, m := range ans.Machines {
			for _, j := range m.Jobs {
				seen = append(seen, j.WI)
			}
		}
		var listedJobs []string
		for _, id := range listed {
			if id == s.wA || id == s.wA2 || id == s.wB {
				listedJobs = append(listedJobs, id)
			}
		}
		sort.Strings(seen)
		if strings.Join(seen, ",") != strings.Join(listedJobs, ",") {
			t.Fatalf("%s: live jobs %v, the list's %v", c.name, seen, listedJobs)
		}
	}

	// filters: a project or mine filter drops machines without a match,
	// the admin view's idle ones too; machine narrows to one machine
	if _, ans, raw := fleetGet(t, e, e.key, "?project=beta"); !ans.AdminView || strings.Join(fleetView(ans), " ") != "m-fleet-1:"+s.wB {
		t.Fatalf("admin ?project=beta: %s", raw)
	}
	betaID := e.adminProjectID(t, "beta")
	if _, ans, raw := fleetGet(t, e, e.key, "?project="+betaID); strings.Join(fleetView(ans), " ") != "m-fleet-1:"+s.wB {
		t.Fatalf("admin ?project=<beta id>: %s", raw)
	}
	if _, ans, raw := fleetGet(t, e, e.key, "?machine=m-fleet-2"); strings.Join(fleetView(ans), " ") != "m-fleet-2:" {
		t.Fatalf("admin ?machine=m-fleet-2: %s", raw)
	}
	if _, ans, raw := fleetGet(t, e, s.memberKey, "?project=beta"); len(ans.Machines) != 0 {
		t.Fatalf("member ?project=beta: %s", raw)
	}
	if _, ans, raw := fleetGet(t, e, s.memberKey, "?machine=m-fleet-2"); len(ans.Machines) != 0 {
		t.Fatalf("member ?machine=m-fleet-2 (idle, nothing readable): %s", raw)
	}
	if code, raw := e.do(t, "GET", "/api/v1/fleet/live", "", nil, nil); code != http.StatusUnauthorized {
		t.Fatalf("no key: %d %s", code, raw)
	}
}

// TestFleetLiveMine: ?mine= narrows the live jobs as it narrows the lists
// — ran here is the machine whose heartbeat carried the job — echoes the
// value and refuses an unknown one.
func TestFleetLiveMine(t *testing.T) {
	s := newFleetScene(t)
	e := s.e
	for _, c := range []struct {
		name, key, mine string
		want            []string
	}{
		{"member reported", s.memberKey, api.MineReported, nil},
		{"member assigned", s.memberKey, api.MineAssigned, []string{"m-fleet-1:" + s.wA2}},
		{"member ran", s.memberKey, api.MineRan, nil},
		{"member any", s.memberKey, api.MineAny, []string{"m-fleet-1:" + s.wA2}},
		{"op reported", s.opKey, api.MineReported, []string{"m-fleet-1:" + s.wA}},
		{"op assigned", s.opKey, api.MineAssigned, nil},
		{"op ran", s.opKey, api.MineRan, []string{"m-fleet-1:" + s.wA + "," + s.wA2 + "," + s.wB}},
		{"op any", s.opKey, api.MineAny, []string{"m-fleet-1:" + s.wA + "," + s.wA2 + "," + s.wB}},
		{"admin reported", e.key, api.MineReported, []string{"m-fleet-1:" + s.wA2 + "," + s.wB}},
		{"admin ran (its machine is idle)", e.key, api.MineRan, nil},
	} {
		code, ans, raw := fleetGet(t, e, c.key, "?mine="+c.mine)
		if code != 200 || ans.Mine != c.mine || strings.Join(fleetView(ans), " ") != strings.Join(c.want, " ") {
			t.Fatalf("%s: %d %s", c.name, code, raw)
		}
	}
	if _, _, raw := fleetGet(t, e, s.memberKey, ""); bytes.Contains(raw, []byte(`"mine"`)) {
		t.Fatalf("no mine asked, none echoed: %s", raw)
	}
	if code, _, raw := fleetGet(t, e, s.memberKey, "?mine=everything"); code != http.StatusBadRequest || errCodeOf(raw) != api.ErrCoreBadInput {
		t.Fatalf("?mine=everything: %d %s", code, raw)
	}
}
