package server

// carries: internal/aihub/core/claimhold.go, internal/aihub/core/session.go, internal/aihub/core/queue.go

// claimhold_test.go: two hosts (two signed machines) claim at once over
// HTTP. Of two work items sharing a component only one starts, the other
// refused CLAIM_HELD; two disjoint ones both start; a foundational work
// item holds the ready ones it shares a component with; the project's
// max_running, set by PATCH, holds every claim past it. The ready queue's
// items view says the same as held_by.

import (
	"crypto/ed25519"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

type holdHost struct {
	machine string
	priv    ed25519.PrivateKey
}

type holdRig struct {
	e      *srvEnv
	a, b   holdHost
	n      int
	secret int
	mu     sync.Mutex
}

func newHoldRig(t *testing.T) *holdRig {
	e := newSrvEnv(t)
	r := &holdRig{e: e}
	for _, h := range []*holdHost{&r.a, &r.b} {
		pub, priv := machineKey(t)
		h.priv = priv
		h.machine = map[*holdHost]string{&r.a: "host-a", &r.b: "host-b"}[h]
		e.registerSigned(t, e.key, h.machine, pub, priv)
	}
	// both hosts are one user's: with no primary machine either may claim,
	// leaving the holds below as the only refusals
	if _, err := e.db.Exec(`UPDATE users SET primary_machine_id=NULL`); err != nil {
		t.Fatal(err)
	}
	return r
}

// wi files an executable work item whose analysis round (host A's) wrote
// the facts.
func (r *holdRig) wi(t *testing.T, foundational bool, components ...string) string {
	t.Helper()
	r.n++
	id := createExecWIOverHTTP(t, r.e, fmt.Sprintf("hold %d", r.n))
	if code, g, raw := leasePost(t, r.e, analysisKindPath+"/acquire", r.e.key, r.a.machine, r.a.priv, 0,
		map[string]any{"request_id": fmt.Sprintf("hold_%d", r.n), "work_item": id}); code != http.StatusOK || g.Status != "granted" {
		t.Fatalf("acquire: %d %s", code, raw)
	}
	if code, raw := r.e.doSigned(t, "PUT", "/api/v1/work-items/"+id+"/analysis-facts", r.e.key, r.a.machine, r.a.priv, 0,
		map[string]any{"components": components, "foundational": foundational}); code != http.StatusOK {
		t.Fatalf("facts: %d %s", code, raw)
	}
	return id
}

// claim claims id on host h: the HTTP status and, on a refusal, its reason.
func (r *holdRig) claim(t *testing.T, h holdHost, id string) (int, string) {
	r.mu.Lock()
	r.secret++
	secret := fmt.Sprintf("hold-secret-%04d-%s", r.secret, strings.Repeat("x", 16))
	r.mu.Unlock()
	code, raw := r.e.do(t, "POST", "/api/v1/work-items/"+id+"/claim", r.e.key,
		map[string]any{"session_id": secret, "machine_id": h.machine}, nil)
	if code == http.StatusOK {
		return code, ""
	}
	_, extra := leaseErrExtra(t, raw)
	return code, extra["reason"] + ": " + string(raw)
}

// race claims x on host A and y on host B at the same moment.
func (r *holdRig) race(t *testing.T, x, y string) [2]int {
	var codes [2]int
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i, job := range []struct {
		h  holdHost
		id string
	}{{r.a, x}, {r.b, y}} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			codes[i], _ = r.claim(t, job.h, job.id)
		}()
	}
	close(start)
	wg.Wait()
	return codes
}

func (r *holdRig) heldBy(t *testing.T) map[string]string {
	t.Helper()
	var q struct {
		Items []struct {
			ID     string `json:"id"`
			HeldBy string `json:"held_by"`
		} `json:"items"`
	}
	if code, raw := r.e.do(t, "GET", "/api/v1/projects/alpha/ready-queue?view=items", r.e.key, nil, &q); code != http.StatusOK {
		t.Fatalf("ready queue: %d %s", code, raw)
	}
	out := map[string]string{}
	for _, it := range q.Items {
		out[it.ID] = it.HeldBy
	}
	return out
}

func (r *holdRig) setMaxRunning(t *testing.T, n int) {
	t.Helper()
	var p api.Project
	if code, raw := r.e.do(t, "PATCH", "/api/v1/projects/alpha", r.e.key, map[string]any{"max_running": n}, &p); code != http.StatusOK || p.MaxRunning != n {
		t.Fatalf("PATCH max_running %d: %d %s", n, code, raw)
	}
}

func TestClaimHoldTwoHostsClaimingAtOnce(t *testing.T) {
	r := newHoldRig(t)
	r.setMaxRunning(t, 1000)
	for round := 0; round < 20; round++ {
		c := fmt.Sprintf("app:shared%d", round)
		x, y := r.wi(t, false, c, fmt.Sprintf("app:x%d", round)), r.wi(t, false, c, fmt.Sprintf("app:y%d", round))
		codes := r.race(t, x, y)
		won := 0
		for _, code := range codes {
			if code == http.StatusOK {
				won++
			} else if code != http.StatusConflict {
				t.Fatalf("round %d: claim answered %d", round, code)
			}
		}
		if won != 1 {
			t.Fatalf("round %d: %d of two work items sharing %s started at once (codes %v), want 1", round, won, c, codes)
		}
		loser := y
		if codes[1] == http.StatusOK {
			loser = x
		}
		if held := r.heldBy(t)[loser]; !strings.Contains(held, "component "+c+" is taken by alpha#") {
			t.Fatalf("round %d: the loser's held_by %q", round, held)
		}
		if code, why := r.claim(t, r.b, loser); code != http.StatusConflict || !strings.HasPrefix(why, "CLAIM_HELD") {
			t.Fatalf("round %d: the loser claimed again: %d %s", round, code, why)
		}
	}
	// disjoint work items both start
	x, y := r.wi(t, false, "app:left"), r.wi(t, false, "app:right")
	if codes := r.race(t, x, y); codes != [2]int{http.StatusOK, http.StatusOK} {
		t.Fatalf("disjoint claims: %v, want both 200", codes)
	}
}

func TestClaimHoldFoundationalAndCapOverHTTP(t *testing.T) {
	r := newHoldRig(t)
	f := r.wi(t, true, "app:core")
	n := r.wi(t, false, "app:core", "app:ui")
	m := r.wi(t, false, "app:docs")
	held := r.heldBy(t)
	if !strings.HasPrefix(held[n], "foundational alpha#") || held[m] != "" || held[f] != "" {
		t.Fatalf("held_by: f %q, n %q, m %q", held[f], held[n], held[m])
	}
	if code, why := r.claim(t, r.b, n); code != http.StatusConflict || !strings.HasPrefix(why, "CLAIM_HELD") {
		t.Fatalf("n beside a ready foundational work item: %d %s", code, why)
	}
	if code, why := r.claim(t, r.b, m); code != http.StatusOK {
		t.Fatalf("m: %d %s", code, why)
	}
	if code, why := r.claim(t, r.a, f); code != http.StatusOK {
		t.Fatalf("f: %d %s", code, why)
	}

	// two running: a cap of 2 holds the next claim, a cap of 3 lets it go
	r.setMaxRunning(t, 2)
	o := r.wi(t, false, "app:other")
	if held := r.heldBy(t)[o]; held != "project alpha runs 2 work items, its max_running" {
		t.Fatalf("held_by at the cap: %q", held)
	}
	if code, why := r.claim(t, r.b, o); code != http.StatusConflict || !strings.Contains(why, "max_running") {
		t.Fatalf("claim at the cap: %d %s", code, why)
	}
	if code, raw := r.e.do(t, "PATCH", "/api/v1/projects/alpha", r.e.key, map[string]any{"max_running": 0}, nil); code != http.StatusBadRequest {
		t.Fatalf("max_running 0: %d %s, want 400", code, raw)
	}
	r.setMaxRunning(t, 3)
	if code, why := r.claim(t, r.b, o); code != http.StatusOK {
		t.Fatalf("below the cap: %d %s", code, why)
	}
}
