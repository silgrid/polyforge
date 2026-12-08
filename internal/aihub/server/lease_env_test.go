package server

// carries: internal/aihub/server/landinglock.go, internal/aihub/core/lease.go

// lease_env_test.go: a shared environment's lease over the signed lease
// face. It is a project's, keyed by the project's id and the environment's
// name: two batches racing for one environment get exactly one grant per
// round, the other an immediate LEASE_HELD naming the holder; the same
// environment name of another kind (a schedule's lock) is another lease.

import (
	"crypto/ed25519"
	"fmt"
	"net/http"
	"sync"
	"testing"
)

const envKindPath = "/api/v1/leases/env"

func TestLeaseEnvOneBatchAtATime(t *testing.T) {
	e := newSrvEnv(t)
	pubA, privA := machineKey(t)
	e.registerSigned(t, e.key, "m-a", pubA, privA)
	writerID, keyB := memberUser(t, e, "env-b", "")
	projectID := e.adminProjectID(t, "alpha")
	if code, raw := e.do(t, "PATCH", "/api/v1/projects/"+projectID, e.key, map[string]any{"members": []map[string]string{
		{"user_id": writerID, "role": "writer"}}}, nil); code != http.StatusOK {
		t.Fatalf("memberships: %d %s", code, raw)
	}
	pubB, privB := machineKey(t)
	e.registerSigned(t, keyB, "m-b", pubB, privB)

	for round := 0; round < 10; round++ {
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
				code, g, _ := leasePost(t, e, envKindPath+"/acquire", key, id, priv, 0,
					map[string]any{"key": "staging", "request_id": fmt.Sprintf("env_%s_%d", id, round), "project": "alpha"})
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
				if code, _, raw := leasePost(t, e, envKindPath+"/release", key, machine, priv, 0,
					map[string]any{"key": "staging", "request_id": fmt.Sprintf("env_%s_%d", machine, round), "project": "alpha", "token": a.token}); code != http.StatusOK {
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

	code, g, raw := leasePost(t, e, envKindPath+"/acquire", e.key, "m-a", privA, 0,
		map[string]any{"key": "staging", "request_id": "env_hold", "project": "alpha"})
	if code != http.StatusOK || g.Key != projectID+"/staging" {
		t.Fatalf("acquire = %d %+v %s, want granted keyed %s/staging", code, g, raw, projectID)
	}
	code, _, raw = leasePost(t, e, envKindPath+"/acquire", keyB, "m-b", privB, 0,
		map[string]any{"key": "staging", "request_id": "env_late", "project": "alpha"})
	errCode, extra := leaseErrExtra(t, raw)
	if code != http.StatusConflict || errCode != "CORE-409" || extra["reason"] != "LEASE_HELD" || extra["machine_id"] != "m-a" {
		t.Fatalf("the second batch = %d %s, want LEASE_HELD naming m-a", code, raw)
	}
	// another kind's lease of the same name is not this one
	if code, _, raw := leasePost(t, e, "/api/v1/leases/schedule/acquire", keyB, "m-b", privB, 0,
		map[string]any{"key": "staging", "request_id": "sch_same_name", "project": "alpha"}); code != http.StatusOK {
		t.Fatalf("a schedule lock of the same name: %d %s, want granted", code, raw)
	}
	if code, _, raw := leasePost(t, e, envKindPath+"/renew", e.key, "m-a", privA, 0,
		map[string]any{"key": "staging", "request_id": "env_hold", "project": "alpha", "token": g.Token}); code != http.StatusOK {
		t.Fatalf("renew: %d %s", code, raw)
	}
	if code, _, raw := leasePost(t, e, envKindPath+"/release", e.key, "m-a", privA, 0,
		map[string]any{"key": "staging", "request_id": "env_hold", "project": "alpha", "token": g.Token}); code != http.StatusOK {
		t.Fatalf("release: %d %s", code, raw)
	}
	if code, _, raw := leasePost(t, e, envKindPath+"/acquire", keyB, "m-b", privB, 0,
		map[string]any{"key": "staging", "request_id": "env_after", "project": "alpha"}); code != http.StatusOK {
		t.Fatalf("after the release: %d %s", code, raw)
	}
}
