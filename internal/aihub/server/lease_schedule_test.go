package server

// carries: internal/aihub/server/landinglock.go, internal/aihub/core/lease.go

// lease_schedule_test.go: a schedule's run lock over the signed lease
// face. The lease is a project's, keyed by the project's id and the
// schedule's name; machines racing for it get exactly one grant per
// round, the others an immediate LEASE_HELD naming the holder; a viewer's
// machine is refused; a release frees it, and a lapsed one frees itself.

import (
	"crypto/ed25519"
	"fmt"
	"net/http"
	"sync"
	"testing"
)

const scheduleKindPath = "/api/v1/leases/schedule"

func TestLeaseScheduleOneHostPerRun(t *testing.T) {
	e := newSrvEnv(t)
	pubA, privA := machineKey(t)
	e.registerSigned(t, e.key, "m-a", pubA, privA)
	writerID, keyB := memberUser(t, e, "sched-b", "")
	readerID, keyR := memberUser(t, e, "sched-r", "")
	projectID := e.adminProjectID(t, "alpha")
	if code, raw := e.do(t, "PATCH", "/api/v1/projects/"+projectID, e.key, map[string]any{"members": []map[string]string{
		{"user_id": writerID, "role": "writer"}, {"user_id": readerID, "role": "viewer"}}}, nil); code != http.StatusOK {
		t.Fatalf("memberships: %d %s", code, raw)
	}
	pubB, privB := machineKey(t)
	e.registerSigned(t, keyB, "m-b", pubB, privB)
	pubR, privR := machineKey(t)
	e.registerSigned(t, keyR, "m-r", pubR, privR)

	// ① two machines race for one schedule's lock, round after round: one grant each round
	for round := 0; round < 20; round++ {
		type ans struct {
			code   int
			status string
			token  string
		}
		answers := make([]ans, 2)
		var wg sync.WaitGroup
		start := make(chan struct{})
		for i, m := range []struct {
			key, id string
			priv    ed25519.PrivateKey
		}{{e.key, "m-a", privA}, {keyB, "m-b", privB}} {
			wg.Add(1)
			go func(i int, key, id string, priv ed25519.PrivateKey) {
				defer wg.Done()
				<-start
				code, g, _ := leasePost(t, e, scheduleKindPath+"/acquire", key, id, priv, 0,
					map[string]any{"key": "sweep", "request_id": fmt.Sprintf("sch_%s_%d", id, round), "project": "alpha"})
				answers[i] = ans{code, g.Status, g.Token}
			}(i, m.key, m.id, m.priv)
		}
		close(start)
		wg.Wait()
		granted := 0
		for i, a := range answers {
			if a.code == http.StatusOK && a.status == "granted" {
				granted++
				machine := []string{"m-a", "m-b"}[i]
				priv := []ed25519.PrivateKey{privA, privB}[i]
				key := []string{e.key, keyB}[i]
				if code, _, raw := leasePost(t, e, scheduleKindPath+"/release", key, machine, priv, 0,
					map[string]any{"key": "sweep", "request_id": fmt.Sprintf("sch_%s_%d", machine, round), "project": "alpha", "token": a.token}); code != http.StatusOK {
					t.Fatalf("round %d release: %d %s", round, code, raw)
				}
			} else if a.code != http.StatusConflict {
				t.Fatalf("round %d: the loser answered %d, want 409 LEASE_HELD", round, a.code)
			}
		}
		if granted != 1 {
			t.Fatalf("round %d: %d grants, want exactly one (%+v)", round, granted, answers)
		}
	}

	// ② the key is the project's: the same name elsewhere is another lock, the body's project decides
	code, g, raw := leasePost(t, e, scheduleKindPath+"/acquire", e.key, "m-a", privA, 0,
		map[string]any{"key": "sweep", "request_id": "sch_hold", "project": "alpha"})
	if code != http.StatusOK || g.Key != projectID+"/sweep" {
		t.Fatalf("acquire = %d %+v %s, want granted keyed %s/sweep", code, g, raw, projectID)
	}
	code, _, raw = leasePost(t, e, scheduleKindPath+"/acquire", keyB, "m-b", privB, 0,
		map[string]any{"key": "sweep", "request_id": "sch_late", "project": projectID})
	errCode, extra := leaseErrExtra(t, raw)
	if code != http.StatusConflict || errCode != "CORE-409" || extra["reason"] != "LEASE_HELD" || extra["machine_id"] != "m-a" {
		t.Fatalf("the project named by id = %d %s, want LEASE_HELD naming m-a", code, raw)
	}

	// ③ a viewer's machine and a malformed request are refused
	if code, _, raw := leasePost(t, e, scheduleKindPath+"/acquire", keyR, "m-r", privR, 0,
		map[string]any{"key": "other", "request_id": "sch_r", "project": "alpha"}); code != http.StatusForbidden {
		t.Fatalf("viewer = %d %s, want 403", code, raw)
	}
	for _, body := range []map[string]any{
		{"key": "sweep", "request_id": "sch_np"},
		{"key": "Not A Name", "request_id": "sch_bad", "project": "alpha"},
	} {
		if code, _, raw := leasePost(t, e, scheduleKindPath+"/acquire", e.key, "m-a", privA, 0, body); code != http.StatusBadRequest {
			t.Fatalf("%v = %d %s, want 400", body, code, raw)
		}
	}
	// ④ renew and release by the holder
	if code, _, raw := leasePost(t, e, scheduleKindPath+"/renew", e.key, "m-a", privA, 0,
		map[string]any{"key": "sweep", "request_id": "sch_hold", "project": "alpha", "token": g.Token}); code != http.StatusOK {
		t.Fatalf("renew: %d %s", code, raw)
	}
	if code, _, raw := leasePost(t, e, scheduleKindPath+"/release", e.key, "m-a", privA, 0,
		map[string]any{"key": "sweep", "request_id": "sch_hold", "project": "alpha", "token": g.Token}); code != http.StatusOK {
		t.Fatalf("release: %d %s", code, raw)
	}
	if code, _, raw := leasePost(t, e, scheduleKindPath+"/acquire", keyB, "m-b", privB, 0,
		map[string]any{"key": "sweep", "request_id": "sch_after", "project": "alpha"}); code != http.StatusOK {
		t.Fatalf("after the release: %d %s", code, raw)
	}
}
