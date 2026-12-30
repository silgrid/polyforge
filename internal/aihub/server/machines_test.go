package server

import (
	"crypto/ed25519"
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/machinesign"
)

const hbPath = "/api/v1/machines/heartbeat"

type machinesResp struct {
	Machines []struct {
		ID                  string   `json:"id"`
		OperatorID          string   `json:"operator_id"`
		RuntimeVersion      string   `json:"runtime_version"`
		Mode                string   `json:"mode"`
		LiveWIIDs           []string `json:"live_wi_ids"`
		LastHeartbeatAt     string   `json:"last_heartbeat_at"`
		HeartbeatAgeSeconds *int64   `json:"heartbeat_age_seconds"`
		Stale               bool     `json:"stale"`
	} `json:"machines"`
	StaleAfterSeconds int64 `json:"stale_after_seconds"`
	Count             int   `json:"count"`
}

func (e *srvEnv) registerSigned(t *testing.T, key, machineID, pub string, priv ed25519.PrivateKey) {
	t.Helper()
	code, body := e.doSigned(t, "POST", hbPath, key, machineID, priv, 0, map[string]any{
		"machine_id": machineID, "public_key": pub, "launcher": "pi-web",
		"role": "runner", "live_wi_ids": []string{},
	})
	if code != http.StatusOK {
		t.Fatalf("register %s: %d %s", machineID, code, body)
	}
}

func memberUser(t *testing.T, e *srvEnv, name, memberRole string) (userID, key string) {
	t.Helper()
	u, err := e.admin.CreateUser(name, name+"@example.com", "writer", "human")
	if err != nil {
		t.Fatalf("create %s: %v", name, err)
	}
	k, err := e.admin.CreateAPIKey(u.ID, name, "")
	if err != nil {
		t.Fatalf("key for %s: %v", name, err)
	}
	if memberRole != "" {
		projectID := e.adminProjectID(t, "alpha")
		if code, raw := e.do(t, "PATCH", "/api/v1/projects/"+projectID, e.key,
			map[string]any{"members": []map[string]string{{"user_id": u.ID, "role": memberRole}}}, nil); code != http.StatusOK {
			t.Fatalf("membership for %s: %d %s", name, code, raw)
		}
	}
	return u.ID, k.Plain
}

func (e *srvEnv) machineRow(t *testing.T, id, column string) string {
	t.Helper()
	var v string
	if err := e.db.QueryRow(`SELECT COALESCE(`+column+`,'') FROM machines WHERE id=?1`, id).Scan(&v); err != nil {
		t.Fatalf("read %s.%s: %v", id, column, err)
	}
	return v
}

func TestMachinesFaceOverHTTP(t *testing.T) {
	e := newSrvEnv(t)
	e.srv.StaleAfter = 2 * time.Second

	pubStale, privStale := machineKey(t)
	if code, body := e.doSigned(t, "POST", hbPath, e.key, "m-stale", privStale, 0, map[string]any{
		"machine_id": "m-stale", "public_key": pubStale, "mode": "manual",
		"live_wi_ids": []string{"p#7"}, "runtime_version": "v1.5"}); code != http.StatusOK {
		t.Fatalf("register m-stale: %d %s", code, body)
	}
	pubFresh, privFresh := machineKey(t)
	if code, body := e.doSigned(t, "POST", hbPath, e.key, "m-fresh", privFresh, 0, map[string]any{
		"machine_id": "m-fresh", "public_key": pubFresh, "mode": "auto"}); code != http.StatusOK {
		t.Fatalf("register m-fresh: %d %s", code, body)
	}
	backdated := time.Now().UTC().Add(-time.Hour).Format(time.RFC3339Nano)
	if _, err := e.db.Exec(`UPDATE machines SET last_heartbeat_at=? WHERE id='m-stale'`, backdated); err != nil {
		t.Fatalf("backdate: %v", err)
	}

	var out machinesResp
	code, raw := e.do(t, "GET", "/api/v1/machines", e.key, nil, &out)
	if code != 200 {
		t.Fatalf("GET machines: %d", code)
	}
	if out.Count != 2 || len(out.Machines) != 2 || out.StaleAfterSeconds != 2 {
		t.Fatalf("listing shape: %+v", out)
	}
	if strings.Contains(string(raw), `"user_id"`) {
		t.Fatalf("GET /machines still reports user_id: %s", raw)
	}
	for i := range out.Machines {
		m := &out.Machines[i]
		if m.OperatorID != e.adminID {
			t.Fatalf("%s operator_id = %q, want %q", m.ID, m.OperatorID, e.adminID)
		}
		switch m.ID {
		case "m-stale":
			if !m.Stale {
				t.Fatalf("m-stale must be stale: %+v", m)
			}
			if m.Mode != "manual" || m.RuntimeVersion != "v1.5" || len(m.LiveWIIDs) != 1 || m.LiveWIIDs[0] != "p#7" {
				t.Fatalf("m-stale projection: %+v", m)
			}
			if m.HeartbeatAgeSeconds == nil || *m.HeartbeatAgeSeconds < 3500 {
				t.Fatalf("m-stale age: %+v", m.HeartbeatAgeSeconds)
			}
			if _, err := time.Parse(time.RFC3339, m.LastHeartbeatAt); err != nil {
				t.Fatalf("m-stale stamp: %v", err)
			}
		case "m-fresh":
			if m.Stale {
				t.Fatalf("m-fresh must not be stale: %+v", m)
			}
			if m.Mode != "auto" {
				t.Fatalf("m-fresh mode: %+v", m)
			}
			if m.HeartbeatAgeSeconds == nil || *m.HeartbeatAgeSeconds > 60 {
				t.Fatalf("m-fresh age: %+v", m.HeartbeatAgeSeconds)
			}
		default:
			t.Fatalf("unexpected machine %q", m.ID)
		}
	}
}

func TestMachinesFaceAuth(t *testing.T) {
	e := newSrvEnv(t)
	if code, _ := e.do(t, "GET", "/api/v1/machines", "", nil, nil); code != 401 {
		t.Fatalf("no key: %d", code)
	}
	u2, err := e.admin.CreateUser("wr", "wr@example.com", "writer", "human")
	if err != nil {
		t.Fatalf("user: %v", err)
	}
	k2, err := e.admin.CreateAPIKey(u2.ID, "wr", "")
	if err != nil {
		t.Fatalf("key: %v", err)
	}
	for id, operator := range map[string]any{"m-mine": u2.ID, "m-spare": u2.ID, "m-gone": u2.ID, "m-theirs": e.adminID, "m-ownerless": nil} {
		if _, err := e.db.Exec(`INSERT INTO machines(id, operator_id, mode, last_heartbeat_at) VALUES (?1,?2,?3,?4)`,
			id, operator, map[bool]string{true: "removed"}[id == "m-gone"], time.Now().UTC().Format(time.RFC3339Nano)); err != nil {
			t.Fatalf("seed %s: %v", id, err)
		}
	}
	listed := func(key string) string {
		var out machinesResp
		code, body := e.do(t, "GET", "/api/v1/machines", key, nil, &out)
		if code != 200 || out.Count != len(out.Machines) {
			t.Fatalf("machine list: %d %s", code, body)
		}
		ids := make([]string, 0, len(out.Machines))
		for _, m := range out.Machines {
			ids = append(ids, m.ID)
		}
		slices.Sort(ids)
		return strings.Join(ids, " ")
	}
	if got := listed(k2.Plain); got != "m-mine m-spare" {
		t.Fatalf("a member's list = %q", got)
	}
	if got := listed(e.key); got != "m-mine m-ownerless m-spare m-theirs" {
		t.Fatalf("an admin's list = %q", got)
	}
	if _, err := e.admin.CreateProject(core.CreateProjectRequest{Name: "beta"}, e.adminID); err != nil {
		t.Fatalf("project: %v", err)
	}
	running := map[string]string{}
	for _, project := range []string{"alpha", "beta"} {
		if err := e.admin.AddMember(e.adminProjectID(t, project), u2.ID, "writer"); err != nil {
			t.Fatalf("membership: %v", err)
		}
		var wi struct {
			ID string `json:"id"`
		}
		if code, body := e.do(t, "POST", "/api/v1/work-items", e.key, map[string]any{"project": project, "goal": "g"}, &wi); code != 201 {
			t.Fatalf("ticket in %s: %d %s", project, code, body)
		}
		running[project] = wi.ID
	}
	scoped, err := e.admin.CreateAPIKey(u2.ID, "wr-alpha", e.adminProjectID(t, "alpha"))
	if err != nil {
		t.Fatalf("scoped key: %v", err)
	}
	if _, err := e.db.Exec(`UPDATE machines SET live_wi_ids=?1 WHERE id='m-mine'`, fmt.Sprintf(`[%q,%q,"wi_unknown"]`, running["alpha"], running["beta"])); err != nil {
		t.Fatalf("seed live tickets: %v", err)
	}
	for key, want := range map[string]string{scoped.Plain: running["alpha"], k2.Plain: running["alpha"] + " " + running["beta"], e.key: running["alpha"] + " " + running["beta"] + " wi_unknown"} {
		var out machinesResp
		if code, body := e.do(t, "GET", "/api/v1/machines", key, nil, &out); code != 200 {
			t.Fatalf("machine list: %d %s", code, body)
		}
		for _, m := range out.Machines {
			if got := strings.Join(m.LiveWIIDs, " "); m.ID == "m-mine" && got != want {
				t.Fatalf("running tickets = %q, want %q", got, want)
			}
		}
	}
	primary := func() string {
		var id string
		if err := e.db.QueryRow(`SELECT COALESCE(primary_machine_id,'') FROM users WHERE id=?1`, u2.ID).Scan(&id); err != nil {
			t.Fatalf("read the primary machine: %v", err)
		}
		return id
	}
	if code, body := e.do(t, "PUT", "/api/v1/machines/m-spare/primary", k2.Plain, nil, nil); code != 200 || primary() != "m-spare" {
		t.Fatalf("own machine as primary: %d %s, now %q", code, body, primary())
	}
	for _, id := range []string{"m-theirs", "m-ownerless"} {
		if code, body := e.do(t, "PUT", "/api/v1/machines/"+id+"/primary", k2.Plain, nil, nil); code != 403 || primary() != "m-spare" {
			t.Fatalf("%s as primary: %d %s, now %q", id, code, body, primary())
		}
	}
	if code, body := e.do(t, "GET", "/api/v1/machines", e.key, nil, nil); code != 200 {
		t.Fatalf("admin: %d %s", code, body)
	} else {
		var raw map[string]json.RawMessage
		_ = json.Unmarshal(body, &raw)
		if string(raw["machines"]) == "null" {
			t.Fatalf("machines must be [] not null: %s", body)
		}
	}
}

func TestHeartbeatRegistersWithoutAProject(t *testing.T) {
	e := newSrvEnv(t)

	var outsiderID, outsiderKey string
	var outsiderPriv ed25519.PrivateKey
	for _, role := range []string{"", "viewer", "writer", "maintainer"} {
		opID, opKey := memberUser(t, e, "w57-role-"+role, role)
		pub, priv := machineKey(t)
		machine := "m-gate-" + role
		code, body := e.doSigned(t, "POST", hbPath, opKey, machine, priv, 0, map[string]any{
			"machine_id": machine, "public_key": pub, "live_wi_ids": []string{},
		})
		if code != http.StatusOK {
			t.Fatalf("%q registration = %d %s, want 200", role, code, body)
		}
		var hb struct {
			Registered bool   `json:"registered"`
			OperatorID string `json:"operator_id"`
		}
		if err := json.Unmarshal(body, &hb); err != nil || !hb.Registered || hb.OperatorID != opID {
			t.Fatalf("%q registration answer: %s", role, body)
		}
		if strings.Contains(string(body), `"user_id"`) {
			t.Fatalf("%q registration still reports user_id: %s", role, body)
		}
		if got := e.machineRow(t, machine, "operator_id"); got != opID {
			t.Fatalf("%q machine operator_id = %q, want %q", role, got, opID)
		}
		if role == "" {
			outsiderID, outsiderKey, outsiderPriv = opID, opKey, priv
		}
	}
	var n int
	if err := e.db.QueryRow(`SELECT COUNT(*) FROM users WHERE email LIKE '%@machines.local'`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("a registration minted a machine user: n=%d err=%v", n, err)
	}

	pubAdmin, privAdmin := machineKey(t)
	e.registerSigned(t, e.key, "m-admin-out", pubAdmin, privAdmin)
	if code, body := e.doSigned(t, "POST", hbPath, e.key, "m-admin-out", privAdmin, 0, map[string]any{
		"machine_id": "m-admin-out", "live_wi_ids": []string{"wi-admin"},
	}); code != http.StatusOK {
		t.Fatalf("admin refresh = %d %s", code, body)
	}

	if code, body := e.doSigned(t, "GET", "/api/v1/machines/inbox?faces=queries&wait=1ms", outsiderKey, "m-gate-", outsiderPriv, 0, nil); code != http.StatusOK {
		t.Fatalf("inbox without a project = %d %s", code, body)
	}
	if code, body := e.doSigned(t, "PUT", "/api/v1/machines/agents", outsiderKey, "m-gate-", outsiderPriv, 0, map[string]any{
		"agents": []map[string]any{{"id": "ses-out", "projects": []string{}, "last_active_at": "2030-01-01T00:00:00Z"}},
	}); code != http.StatusOK {
		t.Fatalf("session report without a project = %d %s", code, body)
	}
	if code, body := e.do(t, "GET", "/api/v1/projects", outsiderKey, nil, nil); code != http.StatusOK || !strings.Contains(string(body), `"items":[]`) {
		t.Fatalf("project list without a project = %d %s, want no items", code, body)
	}

	if _, err := e.db.Exec(`INSERT INTO machines(id, last_heartbeat_at, role)
		VALUES ('m-ownerless',?1,'runner')`, time.Now().UTC().Format(time.RFC3339Nano)); err != nil {
		t.Fatalf("seed an ownerless machine: %v", err)
	}
	pub, priv := machineKey(t)
	_, wrongPriv := machineKey(t)
	beat := func(machine string, priv ed25519.PrivateKey) (int, []byte) {
		return e.doSigned(t, "POST", hbPath, outsiderKey, machine, priv, 0, map[string]any{
			"machine_id": machine, "public_key": pub, "live_wi_ids": []string{"wi-out"},
		})
	}
	for name, key := range map[string]ed25519.PrivateKey{"unsigned": nil, "signed by another key": wrongPriv} {
		for _, machine := range []string{"m-ownerless", "m-new"} {
			if code, body := beat(machine, key); code != http.StatusUnauthorized || errCodeOf(body) != api.ErrAuthUnauthorized {
				t.Fatalf("%s beat for %s = %d %s, want 401", name, machine, code, body)
			}
		}
	}
	for _, column := range []string{"operator_id", "public_key", "live_wi_ids"} {
		if got := e.machineRow(t, "m-ownerless", column); got != "" {
			t.Fatalf("a refused claim wrote %s = %q", column, got)
		}
	}
	if err := e.db.QueryRow(`SELECT COUNT(*) FROM machines WHERE id='m-new'`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("a refused registration left a machines row: n=%d err=%v", n, err)
	}
	live := e.machineRow(t, "m-admin-out", "live_wi_ids")
	if code, body := beat("m-admin-out", priv); code != http.StatusForbidden || errCodeOf(body) != api.ErrAuthForbidden {
		t.Fatalf("beat for another person's machine = %d %s, want 403", code, body)
	}
	if op, key, got := e.machineRow(t, "m-admin-out", "operator_id"), e.machineRow(t, "m-admin-out", "public_key"), e.machineRow(t, "m-admin-out", "live_wi_ids"); op != e.adminID || key != pubAdmin || got != live {
		t.Fatalf("a refused beat wrote: operator %q key %q live %q", op, key, got)
	}

	if code, body := beat("m-ownerless", priv); code != http.StatusOK {
		t.Fatalf("claim without a project = %d %s, want 200", code, body)
	}
	if got := e.machineRow(t, "m-ownerless", "operator_id"); got != outsiderID {
		t.Fatalf("claimed machine operator_id = %q, want %q", got, outsiderID)
	}
}

func TestHeartbeatRefreshMatrix(t *testing.T) {
	e := newSrvEnv(t)
	pub, priv := machineKey(t)
	e.registerSigned(t, e.key, "m-sig", pub, priv)
	otherID, otherKey := memberUser(t, e, "w57-other", "writer")

	if code, body := e.doSigned(t, "POST", hbPath, e.key, "m-sig", priv, 0, map[string]any{
		"machine_id": "m-sig", "live_wi_ids": []string{"wi-a"}, "mode": "run",
	}); code != http.StatusOK {
		t.Fatalf("operator's signed beat = %d %s, want 200", code, body)
	}
	live := e.machineRow(t, "m-sig", "live_wi_ids")
	if !strings.Contains(live, "wi-a") {
		t.Fatalf("signed beat did not refresh live_wi_ids: %q", live)
	}

	code, body := e.doSigned(t, "POST", hbPath, otherKey, "m-sig", priv, 0, map[string]any{
		"machine_id": "m-sig", "live_wi_ids": []string{"wi-b"},
	})
	if code != http.StatusForbidden || errCodeOf(body) != api.ErrAuthForbidden {
		t.Fatalf("machine signature under another Bearer = %d %s, want 403", code, body)
	}
	if !strings.Contains(string(body), "--machine-id") {
		t.Fatalf("collision refusal does not suggest a different --machine-id: %s", body)
	}
	if strings.Contains(string(body), otherID) || strings.Contains(string(body), "w57-other") ||
		strings.Contains(string(body), e.adminID) || strings.Contains(string(body), "root") {
		t.Fatalf("collision refusal names an operator: %s", body)
	}
	if got := e.machineRow(t, "m-sig", "live_wi_ids"); got != live {
		t.Fatalf("a refused beat changed live_wi_ids: %q", got)
	}

	_, wrongPriv := machineKey(t)
	code, body = e.doSigned(t, "POST", hbPath, e.key, "m-sig", wrongPriv, 0, map[string]any{
		"machine_id": "m-sig", "live_wi_ids": []string{"wi-c"},
	})
	if code != http.StatusUnauthorized || errCodeOf(body) != api.ErrAuthUnauthorized {
		t.Fatalf("operator Bearer with a foreign signature = %d %s, want 401", code, body)
	}
	if got := e.machineRow(t, "m-sig", "live_wi_ids"); got != live {
		t.Fatalf("a bad signature changed live_wi_ids: %q", got)
	}

	ts, nonce := time.Now().Unix(), machinesign.NewNonce()
	replayBody := map[string]any{"machine_id": "m-sig", "live_wi_ids": []string{"wi-d"}}
	if code, body := e.doSignedNonce(t, "POST", hbPath, e.key, "m-sig", priv, ts, nonce, replayBody); code != http.StatusOK {
		t.Fatalf("beat to replay = %d %s, want 200", code, body)
	}
	live = e.machineRow(t, "m-sig", "live_wi_ids")
	if code, body := e.doSignedNonce(t, "POST", hbPath, e.key, "m-sig", priv, ts, nonce, replayBody); code != http.StatusUnauthorized || errCodeOf(body) != api.ErrAuthUnauthorized {
		t.Fatalf("replayed beat = %d %s, want 401", code, body)
	}
	if got := e.machineRow(t, "m-sig", "live_wi_ids"); got != live {
		t.Fatalf("a replayed beat changed live_wi_ids: %q", got)
	}

	code, body = e.doSigned(t, "POST", hbPath, e.key, "m-sig", priv, time.Now().Unix()-3600,
		map[string]any{"machine_id": "m-sig", "live_wi_ids": []string{"wi-e"}})
	if code != http.StatusUnauthorized || errCodeOf(body) != api.ErrAuthUnauthorized {
		t.Fatalf("stale signed beat = %d %s, want 401", code, body)
	}
	if got := e.machineRow(t, "m-sig", "live_wi_ids"); got != live {
		t.Fatalf("a stale beat changed live_wi_ids: %q", got)
	}

	code, body = e.doSigned(t, "POST", hbPath, otherKey, "m-sig", nil, 0,
		map[string]any{"machine_id": "m-sig", "mode": "x", "live_wi_ids": []string{"wi-f"}})
	if code != http.StatusForbidden || errCodeOf(body) != api.ErrAuthForbidden {
		t.Fatalf("third-party unsigned beat = %d %s, want 403", code, body)
	}
	if got := e.machineRow(t, "m-sig", "live_wi_ids"); got != live {
		t.Fatalf("a third-party beat changed live_wi_ids: %q", got)
	}
	if got := e.machineRow(t, "m-sig", "mode"); got != "run" {
		t.Fatalf("a third-party beat changed mode to %q", got)
	}
}

func TestHeartbeatUnsignedRefusedOverHTTP(t *testing.T) {
	e := newSrvEnv(t)
	pub, priv := machineKey(t)
	e.registerSigned(t, e.key, "m-unsigned", pub, priv)
	for _, c := range []struct{ stored, claimed string }{
		{"v2.20.6", "v2.20.7"},
		{"v2.20.6", "v2.20.6"},
		{"v0.2.4", "v0.2.4"},
		{"v0.2.0-fork.1", "v0.2.0-fork.1"},
		{"dev", "dev"},
		{"", ""},
	} {
		if _, err := e.db.Exec(`UPDATE machines SET runtime_version=NULLIF(?1,'') WHERE id='m-unsigned'`, c.stored); err != nil {
			t.Fatalf("seed stored version %q: %v", c.stored, err)
		}
		before := map[string]string{}
		for _, col := range []string{"last_heartbeat_at", "runtime_version", "mode", "live_wi_ids", "role", "public_key", "launcher"} {
			before[col] = e.machineRow(t, "m-unsigned", col)
		}
		code, body := e.doSigned(t, "POST", hbPath, e.key, "m-unsigned", nil, 0, map[string]any{
			"machine_id": "m-unsigned", "runtime_version": c.claimed, "mode": "run", "live_wi_ids": []string{"wi-u"},
		})
		if code != http.StatusUnauthorized || errCodeOf(body) != api.ErrAuthUnauthorized {
			t.Fatalf("unsigned beat claiming %q on a row stored at %q = %d %s, want 401 %s", c.claimed, c.stored, code, body, api.ErrAuthUnauthorized)
		}
		for col, want := range before {
			if got := e.machineRow(t, "m-unsigned", col); got != want {
				t.Fatalf("refused unsigned beat (claimed %q, stored %q) wrote %s: %q, want %q", c.claimed, c.stored, col, got, want)
			}
		}
	}
	if code, body := e.doSigned(t, "POST", hbPath, e.key, "m-unsigned", priv, 0, map[string]any{
		"machine_id": "m-unsigned", "runtime_version": "v0.3.0", "mode": "signed", "live_wi_ids": []string{"wi-s"},
	}); code != http.StatusOK {
		t.Fatalf("signed beat = %d %s, want 200", code, body)
	}
	if got := e.machineRow(t, "m-unsigned", "mode"); got != "signed" {
		t.Fatalf("signed beat wrote mode %q, want signed", got)
	}
}

func TestHeartbeatRegistrationNeedsProof(t *testing.T) {
	e := newSrvEnv(t)
	pubA, _ := machineKey(t)
	_, privB := machineKey(t)
	cases := []struct {
		name string
		body map[string]any
		priv ed25519.PrivateKey
	}{
		{"no public key", map[string]any{"machine_id": "m-nokey", "live_wi_ids": []string{}}, privB},
		{"unsigned", map[string]any{"machine_id": "m-unsigned", "public_key": pubA, "live_wi_ids": []string{}}, nil},
		{"signed by another key", map[string]any{"machine_id": "m-mismatch", "public_key": pubA, "live_wi_ids": []string{}}, privB},
	}
	for _, c := range cases {
		code, body := e.doSigned(t, "POST", hbPath, e.key, c.body["machine_id"].(string), c.priv, 0, c.body)
		if code != http.StatusUnauthorized || errCodeOf(body) != api.ErrAuthUnauthorized {
			t.Errorf("%s = %d %s, want 401", c.name, code, body)
		}
		var n int
		if err := e.db.QueryRow(`SELECT COUNT(*) FROM machines WHERE id=?1`, c.body["machine_id"]).Scan(&n); err != nil || n != 0 {
			t.Errorf("%s left a machines row: n=%d err=%v", c.name, n, err)
		}
	}
}

func TestRekeyIsAdminOnlyAndRetiresTheOldKey(t *testing.T) {
	e := newSrvEnv(t)
	opID, opKey := memberUser(t, e, "rekey-operator", "maintainer")
	pubOld, privOld := machineKey(t)
	pubNew, privNew := machineKey(t)
	e.registerSigned(t, opKey, "m-rekey", pubOld, privOld)

	path, body := "/api/v1/machines/m-rekey/rekey", map[string]any{"public_key": pubNew}
	if code, raw := e.do(t, "POST", path, opKey, body, nil); code != http.StatusForbidden || errCodeOf(raw) != api.ErrAuthForbidden {
		t.Fatalf("a non-admin rekey = %d %s, want 403", code, raw)
	}
	if got := e.machineRow(t, "m-rekey", "public_key"); got != pubOld {
		t.Fatalf("a refused rekey bound %q", got)
	}
	if code, raw := e.do(t, "POST", path, e.key, body, nil); code != http.StatusOK {
		t.Fatalf("admin rekey: %d %s", code, raw)
	}
	if key, op := e.machineRow(t, "m-rekey", "public_key"), e.machineRow(t, "m-rekey", "operator_id"); key != pubNew || op != opID {
		t.Fatalf("after the rekey: key %q operator %q, want %q %q", key, op, pubNew, opID)
	}

	beat := map[string]any{"machine_id": "m-rekey", "live_wi_ids": []string{"wi-rekey"}}
	live := e.machineRow(t, "m-rekey", "live_wi_ids")
	if code, raw := e.doSigned(t, "POST", hbPath, opKey, "m-rekey", privOld, 0, beat); code == http.StatusOK {
		t.Fatalf("a beat signed by the retired key was accepted: %s", raw)
	}
	if key, got := e.machineRow(t, "m-rekey", "public_key"), e.machineRow(t, "m-rekey", "live_wi_ids"); key != pubNew || got != live {
		t.Fatalf("the refused beat wrote: key %q live %q", key, got)
	}
	if code, raw := e.doSigned(t, "POST", hbPath, opKey, "m-rekey", privNew, 0, beat); code != http.StatusOK {
		t.Fatalf("a beat signed by the new key = %d %s, want 200", code, raw)
	}
}

func TestMachinesFaceUnparseableStamp(t *testing.T) {
	e := newSrvEnv(t)
	pub, priv := machineKey(t)
	e.registerSigned(t, e.key, "m-weird", pub, priv)
	if _, err := e.db.Exec(`UPDATE machines SET last_heartbeat_at='not-a-time' WHERE id='m-weird'`); err != nil {
		t.Fatalf("corrupt stamp: %v", err)
	}
	var out machinesResp
	if code, _ := e.do(t, "GET", "/api/v1/machines", e.key, nil, &out); code != 200 {
		t.Fatalf("GET: %d", code)
	}
	if len(out.Machines) != 1 {
		t.Fatalf("listing: %+v", out)
	}
	m := out.Machines[0]
	if m.Stale || m.HeartbeatAgeSeconds != nil {
		t.Fatalf("unparseable stamp must report stale=false, age omitted: %+v", m)
	}
}

func TestReplayQuotaIsPerMachinePerLane(t *testing.T) {
	e := newSrvEnv(t)
	pub, priv := machineKey(t)
	e.registerSigned(t, e.key, "m-quota", pub, priv)
	for i := 1; i < machinesign.ReplayQuota; i++ {
		if got := e.srv.replay.Check(time.Now(), replayBucket("m-quota", laneHeartbeat), fmt.Sprintf("filler-%d", i)); got != machinesign.ReplayFresh {
			t.Fatalf("filler %d = %d, want ReplayFresh", i, got)
		}
	}
	live := e.machineRow(t, "m-quota", "live_wi_ids")
	code, body := e.doSigned(t, "POST", hbPath, e.key, "m-quota", priv, 0, map[string]any{
		"machine_id": "m-quota", "live_wi_ids": []string{"wi-over"},
	})
	if code != http.StatusTooManyRequests || errCodeOf(body) != api.ErrCoreTooMany {
		t.Fatalf("over-quota beat = %d %s, want 429 %s", code, body, api.ErrCoreTooMany)
	}
	if got := e.machineRow(t, "m-quota", "live_wi_ids"); got != live {
		t.Fatalf("a refused over-quota beat wrote: %q", got)
	}
	pub2, priv2 := machineKey(t)
	e.registerSigned(t, e.key, "m-other", pub2, priv2)
	if code, body := e.doSigned(t, "POST", hbPath, e.key, "m-other", priv2, 0, map[string]any{
		"machine_id": "m-other", "live_wi_ids": []string{"wi-b"},
	}); code != http.StatusOK {
		t.Fatalf("another machine's beat = %d %s, want 200", code, body)
	}
	ts, nonce := time.Now().Unix(), machinesign.NewNonce()
	replayBody := map[string]any{"machine_id": "m-other", "live_wi_ids": []string{"wi-replay"}}
	if code, body := e.doSignedNonce(t, "POST", hbPath, e.key, "m-other", priv2, ts, nonce, replayBody); code != http.StatusOK {
		t.Fatalf("beat to replay = %d %s", code, body)
	}
	if code, body := e.doSignedNonce(t, "POST", hbPath, e.key, "m-other", priv2, ts, nonce, replayBody); code != http.StatusUnauthorized || errCodeOf(body) != api.ErrAuthUnauthorized {
		t.Fatalf("replayed beat = %d %s, want 401 %s", code, body, api.ErrAuthUnauthorized)
	}
}

func TestRelayAnswersCannotStarveHeartbeat(t *testing.T) {
	e := newSrvEnv(t)
	pub, priv := machineKey(t)
	e.registerSigned(t, e.key, "m-answers", pub, priv)
	answer := func(i int, ts int64, nonce string) (int, []byte) {
		return e.doSignedNonce(t, "POST", fmt.Sprintf("/api/v1/queries/q_flood_%d/answer", i), e.key, "m-answers", priv, ts, nonce,
			map[string]any{"holder_machine": "m-answers"})
	}
	firstTS, firstNonce := time.Now().Unix(), machinesign.NewNonce()
	full := false
	for i := 0; i < 2*machinesign.ReplayQuota && !full; i++ {
		ts, nonce := int64(0), machinesign.NewNonce()
		if i == 0 {
			ts, nonce = firstTS, firstNonce
		}
		code, body := answer(i, ts, nonce)
		switch {
		case code == http.StatusNotFound && errCodeOf(body) == api.ErrCoreNotFound:
		case code == http.StatusTooManyRequests && errCodeOf(body) == api.ErrCoreTooMany:
			full = true
		default:
			t.Fatalf("answer %d = %d %s", i, code, body)
		}
	}
	if !full {
		t.Fatalf("the answers never reached the quota within %d signed answers", 2*machinesign.ReplayQuota)
	}
	if code, body := answer(0, firstTS, firstNonce); code != http.StatusUnauthorized || errCodeOf(body) != api.ErrAuthUnauthorized {
		t.Fatalf("a replayed answer at quota = %d %s, want 401 %s", code, body, api.ErrAuthUnauthorized)
	}
	ts, nonce := time.Now().Unix(), machinesign.NewNonce()
	beat := map[string]any{"machine_id": "m-answers", "live_wi_ids": []string{"wi-after-flood"}}
	if code, body := e.doSignedNonce(t, "POST", hbPath, e.key, "m-answers", priv, ts, nonce, beat); code != http.StatusOK {
		t.Fatalf("the holder's beat after its answers filled = %d %s, want 200", code, body)
	}
	if got := e.machineRow(t, "m-answers", "live_wi_ids"); !strings.Contains(got, "wi-after-flood") {
		t.Fatalf("the accepted beat did not write: live_wi_ids=%q", got)
	}
	if code, body := e.doSignedNonce(t, "POST", hbPath, e.key, "m-answers", priv, ts, nonce, beat); code != http.StatusUnauthorized || errCodeOf(body) != api.ErrAuthUnauthorized {
		t.Fatalf("a replayed beat = %d %s, want 401 %s", code, body, api.ErrAuthUnauthorized)
	}
	if code, body := e.doSigned(t, "GET", "/api/v1/machines/inbox?faces=queries&wait=1ms", e.key, "m-answers", priv, 0, nil); code != http.StatusOK {
		t.Fatalf("the holder's inbox poll after its answers filled = %d %s, want 200", code, body)
	}
}

type beatContender struct {
	bearer string
	pub    string
	priv   ed25519.PrivateKey
}

type beatAnswer struct {
	code int
	body []byte
}

func (e *srvEnv) raceHeartbeats(t *testing.T, id string, cs []beatContender) []beatAnswer {
	t.Helper()
	start := make(chan struct{})
	out := make([]beatAnswer, len(cs))
	var wg sync.WaitGroup
	for i, c := range cs {
		wg.Add(1)
		go func(i int, c beatContender) {
			defer wg.Done()
			<-start
			out[i].code, out[i].body = e.doSigned(t, "POST", hbPath, c.bearer, id, c.priv, 0, map[string]any{
				"machine_id": id, "public_key": c.pub, "launcher": "pi-web",
				"role": "runner", "live_wi_ids": []string{fmt.Sprintf("wi-race-%d", i)},
			})
		}(i, c)
	}
	close(start)
	wg.Wait()
	return out
}

func (e *srvEnv) checkOneRaceWinner(t *testing.T, id string, answers []beatAnswer, cs []beatContender, operators []string) {
	t.Helper()
	winner := -1
	for i, a := range answers {
		switch a.code {
		case http.StatusOK:
			if winner >= 0 {
				t.Fatalf("%s has two winners: %v", id, answers)
			}
			winner = i
		case http.StatusForbidden:
			if errCodeOf(a.body) != api.ErrAuthForbidden {
				t.Fatalf("%s loser = %d %s, want %s", id, a.code, a.body, api.ErrAuthForbidden)
			}
			if !strings.Contains(strings.ToLower(string(a.body)), "another operator") {
				t.Fatalf("%s loser no longer says another operator: %s", id, a.body)
			}
			for _, op := range operators {
				if strings.Contains(string(a.body), op) {
					t.Fatalf("%s refusal named operator %q: %s", id, op, a.body)
				}
			}
		default:
			t.Fatalf("%s contender %d = %d %s, want 200 or 403 (never 500)", id, i, a.code, a.body)
		}
	}
	if winner < 0 {
		t.Fatalf("%s answered no 200: %v", id, answers)
	}
	var n int
	if err := e.db.QueryRow(`SELECT COUNT(*) FROM machines WHERE id=?1`, id).Scan(&n); err != nil || n != 1 {
		t.Fatalf("%s left %d rows (err %v), want 1", id, n, err)
	}
	if got := e.machineRow(t, id, "operator_id"); got != operators[winner] {
		t.Fatalf("%s operator_id = %q, want the winner %q", id, got, operators[winner])
	}
	if got := e.machineRow(t, id, "public_key"); got != cs[winner].pub {
		t.Fatalf("%s public_key = %q, want the winner's", id, got)
	}
}

func TestHeartbeatRaceOverHTTP(t *testing.T) {
	e := newSrvEnv(t)
	opA, keyA := memberUser(t, e, "w82-race-a", "maintainer")
	opB, keyB := memberUser(t, e, "w82-race-b", "maintainer")
	operators := []string{opA, opB}
	pubA, privA := machineKey(t)
	pubB, privB := machineKey(t)
	contenders := []beatContender{{keyA, pubA, privA}, {keyB, pubB, privB}}

	for round := 0; round < 5; round++ {
		id := fmt.Sprintf("w82-sameop-%d", round)
		pub, priv := machineKey(t)
		same := []beatContender{{keyA, pub, priv}, {keyA, pub, priv}, {keyA, pub, priv}, {keyA, pub, priv}}
		answers := e.raceHeartbeats(t, id, same)
		registered := 0
		for i, a := range answers {
			if a.code != http.StatusOK {
				t.Fatalf("same-operator race %s contender %d = %d %s, want 200", id, i, a.code, a.body)
			}
			var hb struct {
				Registered bool `json:"registered"`
			}
			if err := json.Unmarshal(a.body, &hb); err != nil {
				t.Fatalf("decode %s answer: %v (%s)", id, err, a.body)
			}
			if hb.Registered {
				registered++
			}
		}
		if registered != 1 {
			t.Fatalf("same-operator race %s answered %d registrations, want one: %v", id, registered, answers)
		}
		var n int
		if err := e.db.QueryRow(`SELECT COUNT(*) FROM machines WHERE id=?1`, id).Scan(&n); err != nil || n != 1 {
			t.Fatalf("same-operator race %s left %d rows (err %v)", id, n, err)
		}
		if got := e.machineRow(t, id, "operator_id"); got != opA {
			t.Fatalf("same-operator race %s operator_id = %q, want %q", id, got, opA)
		}
	}

	for round := 0; round < 8; round++ {
		id := fmt.Sprintf("w82-diffop-%d", round)
		e.checkOneRaceWinner(t, id, e.raceHeartbeats(t, id, contenders), contenders, operators)
	}

	for round := 0; round < 5; round++ {
		id := fmt.Sprintf("w82-claim-%d", round)
		if _, err := e.db.Exec(`INSERT INTO machines(id, last_heartbeat_at, role)
			VALUES (?1,?2,'runner')`, id, time.Now().UTC().Format(time.RFC3339Nano)); err != nil {
			t.Fatalf("seed legacy row %s: %v", id, err)
		}
		e.checkOneRaceWinner(t, id, e.raceHeartbeats(t, id, contenders), contenders, operators)
	}
}

func (e *srvEnv) removeMachine(t *testing.T, key, id string) (int, []byte) {
	t.Helper()
	return e.do(t, "DELETE", "/api/v1/machines/"+id, key, nil, nil)
}

func (e *srvEnv) listedStale(t *testing.T, id string) (stale, listed bool) {
	t.Helper()
	var out machinesResp
	if code, raw := e.do(t, "GET", "/api/v1/machines", e.key, nil, &out); code != http.StatusOK || out.Count != len(out.Machines) {
		t.Fatalf("GET machines: %d %s", code, raw)
	}
	for _, m := range out.Machines {
		if m.ID == id {
			return m.Stale, true
		}
	}
	return false, false
}

func TestRemoveMachineHidesItUntilItReportsAgain(t *testing.T) {
	e, a, b := mailPeople(t)
	a.reports(t, "sa")
	b.reports(t, "sb")
	b.must(t, "POST", hbPath, map[string]any{"machine_id": "m-b", "mode": "running"}, nil)
	kept := func() string {
		var primary string
		if err := e.db.QueryRow(`SELECT COALESCE(primary_machine_id,'') FROM users WHERE id=?1`, b.user).Scan(&primary); err != nil {
			t.Fatal(err)
		}
		return strings.Join([]string{e.machineRow(t, "m-b", "public_key"), e.machineRow(t, "m-b", "operator_id"), e.machineRow(t, "m-b", "role"), primary}, " ")
	}
	before := kept()
	if !strings.HasSuffix(before, " m-b") {
		t.Fatalf("m-b is not its person's primary machine: %s", before)
	}

	at := e.heard(t, "m-b", time.Hour)
	for range 2 {
		if code, raw := e.removeMachine(t, e.key, "m-b"); code != http.StatusOK {
			t.Fatalf("remove = %d %s", code, raw)
		}
		if _, listed := e.listedStale(t, "m-b"); listed {
			t.Fatal("a removed machine is still listed")
		}
	}
	if _, listed := e.listedStale(t, "m-a"); !listed {
		t.Fatal("another machine went with it")
	}
	if after := kept(); after != before {
		t.Fatalf("the row changed: %s, was %s", after, before)
	}
	if state := a.states(t)["agent:sb"]; state != "lost "+at {
		t.Fatalf("its session is %q, want lost %s", state, at)
	}
	a.writes(t, "agent:sa", "agent:sb", "meanwhile")

	b.must(t, "POST", hbPath, map[string]any{"machine_id": "m-b", "mode": "running"}, nil)
	if stale, listed := e.listedStale(t, "m-b"); !listed || stale {
		t.Fatalf("after its next report: listed %v, stale %v", listed, stale)
	}
	if after := kept(); after != before {
		t.Fatalf("it came back as another: %s, was %s", after, before)
	}
	if got := b.waiting(t); got != "sb<meanwhile" {
		t.Fatalf("the letter written meanwhile: %q", got)
	}

	e.heard(t, "m-b", time.Hour)
	if code, raw := e.removeMachine(t, e.key, "m-b"); code != http.StatusOK {
		t.Fatalf("remove again = %d %s", code, raw)
	}
	b.must(t, "POST", hbPath, map[string]any{"machine_id": "m-b"}, nil)
	if stale, listed := e.listedStale(t, "m-b"); !listed || stale {
		t.Fatalf("after a report without a mode: listed %v, stale %v", listed, stale)
	}
}

func TestRemoveMachineRefusesOneThatHoldsWork(t *testing.T) {
	c := newForceEndCase(t)
	e := c.e
	var held struct {
		Slug string `json:"slug"`
	}
	if code, raw := e.do(t, "GET", "/api/v1/work-items/"+c.id, e.key, nil, &held); code != http.StatusOK || held.Slug == "" {
		t.Fatalf("get: %d %s", code, raw)
	}
	refused := func(why, key, machine string, code int, class, reason string) []byte {
		t.Helper()
		got, raw := e.removeMachine(t, key, machine)
		if c, r := errEnvelope(t, raw); got != code || c != class || r != reason {
			t.Fatalf("%s = %d %s, want %d %s %s", why, got, raw, code, class, reason)
		}
		return raw
	}

	refused("online and holding work", e.key, "mh", 409, "CORE-409", "MACHINE_ONLINE")
	c.heartbeatAgo(t, 6*time.Minute)
	scoped, err := e.admin.CreateAPIKey(e.adminID, "one project", e.adminProjectID(t, "alpha"))
	if err != nil {
		t.Fatal(err)
	}
	refused("not an admin", c.holder, "mh", 403, "AUTH-403", "")
	refused("an admin's key for one project", scoped.Plain, "mh", 403, "AUTH-403", "")
	refused("an unknown machine", e.key, "m-none", 404, "CORE-404", "")

	second := createExecWIOverHTTP(t, e, "also held")
	for _, status := range []string{"running", "paused", "wrapping"} {
		e.sql(t, `UPDATE work_items SET status=?2 WHERE id=?1`, c.id, status)
		e.ticketAt(t, second, status, "mh")
		var said struct {
			Extra struct {
				Held string `json:"held_slugs"`
			} `json:"extra"`
		}
		raw := refused("holding a "+status+" one", e.key, "mh", 409, "CORE-409", "MACHINE_HOLDS_WORK")
		if err := json.Unmarshal(raw, &said); err != nil || said.Extra.Held != held.Slug+" alpha#2" {
			t.Fatalf("held_slugs %q (%v), want %s alpha#2", said.Extra.Held, err, held.Slug)
		}
	}
	if stale, listed := e.listedStale(t, "mh"); !listed || !stale {
		t.Fatalf("a refused removal hid the machine: listed %v, stale %v", listed, stale)
	}
	e.ticketAt(t, second, "ready", nil)

	e.sql(t, `UPDATE work_items SET status='running' WHERE id=?1`, c.id)
	if code, raw := e.do(t, "POST", c.path, c.writer, offlineBody("mh", c.fp), nil); code != http.StatusOK {
		t.Fatalf("take over: %d %s", code, raw)
	}
	e.sql(t, `UPDATE machines SET live_wi_ids=?1 WHERE id='mh'`, `["`+c.id+`"]`)
	if code, raw := e.removeMachine(t, e.key, "mh"); code != http.StatusOK {
		t.Fatalf("remove one that holds work only in its last report = %d %s", code, raw)
	}
	if s := c.status(t); s != "ready" {
		t.Fatalf("status %s, want ready", s)
	}
	if p := supersededPayload(t, e, c.id); p["basis"] != api.BasisHolderOffline {
		t.Fatalf("history %v", p)
	}
}

func TestHeartbeatCannotReportARemovedMode(t *testing.T) {
	e := newSrvEnv(t)
	pub, priv := machineKey(t)
	beat := func(mode string) (int, []byte) {
		return e.doSigned(t, "POST", hbPath, e.key, "m-mode", priv, 0, map[string]any{"machine_id": "m-mode", "public_key": pub, "mode": mode})
	}
	if code, raw := beat("removed"); code != http.StatusBadRequest || errCodeOf(raw) != api.ErrCoreBadInput {
		t.Fatalf("registering with it = %d %s, want 400", code, raw)
	}
	if code, raw := beat("running"); code != http.StatusOK {
		t.Fatalf("register = %d %s", code, raw)
	}
	if code, raw := beat("removed"); code != http.StatusBadRequest || errCodeOf(raw) != api.ErrCoreBadInput {
		t.Fatalf("reporting it = %d %s, want 400", code, raw)
	}
	if _, listed := e.listedStale(t, "m-mode"); !listed {
		t.Fatal("a refused report took the machine off the list")
	}
}
