package server

// carries: internal/aihub/core/claimhold.go, internal/aihub/core/admin.go, internal/aihub/core/queue.go, internal/aihub/core/workitem.go

// claimowner_test.go: over HTTP, a work item is claimed only by its
// executor's primary machine; PUT /machines/{id}/primary names another
// (only a machine the caller operates), GET /me shows it, the ready
// queue's items view with machine says why another machine waits, and
// PATCH assignee moves the work item to the new executor's machine.

import (
	"net/http"
	"strings"
	"testing"
)

func TestClaimOwnerOverHTTP(t *testing.T) {
	e := newSrvEnv(t)
	pubA, privA := machineKey(t)
	pubB, privB := machineKey(t)
	pubO, privO := machineKey(t)
	e.registerSigned(t, e.key, "own-first", pubA, privA)
	e.registerSigned(t, e.key, "own-later", pubB, privB)
	otherID, otherKey := memberUser(t, e, "owner-other", "writer")
	e.registerSigned(t, otherKey, "other-host", pubO, privO)

	var me struct {
		ID      string `json:"id"`
		Primary string `json:"primary_machine_id"`
	}
	if code, raw := e.do(t, "GET", "/api/v1/me", e.key, nil, &me); code != http.StatusOK || me.Primary != "own-first" {
		t.Fatalf("me: %d %s", code, raw)
	}
	wi := createExecWIOverHTTP(t, e, "owner over http")
	claim := func(key, machine, secret string) (int, string) {
		code, raw := e.do(t, "POST", "/api/v1/work-items/"+wi+"/claim", key,
			map[string]any{"session_id": strings.Repeat(secret, 32), "machine_id": machine}, nil)
		return code, string(raw)
	}
	heldFor := func(machine string) string {
		var q struct {
			Items []struct {
				ID     string `json:"id"`
				HeldBy string `json:"held_by"`
			} `json:"items"`
		}
		if code, raw := e.do(t, "GET", "/api/v1/projects/alpha/ready-queue?view=items&machine="+machine, e.key, nil, &q); code != http.StatusOK {
			t.Fatalf("ready queue: %d %s", code, raw)
		}
		for _, it := range q.Items {
			if it.ID == wi {
				return it.HeldBy
			}
		}
		t.Fatalf("%s is not in the ready queue", wi)
		return ""
	}
	if code, raw := e.do(t, "GET", "/api/v1/projects/alpha/ready-queue?machine=own-first", e.key, nil, nil); code != http.StatusBadRequest {
		t.Fatalf("machine without the items view: %d %s", code, raw)
	}
	if h := heldFor("own-first"); h != "" {
		t.Fatalf("held for the primary machine: %q", h)
	}
	if h := heldFor("own-later"); !strings.Contains(h, "waits for the primary host own-first") {
		t.Fatalf("held for the later machine: %q", h)
	}
	if code, raw := claim(e.key, "own-later", "a"); code != http.StatusConflict || !strings.Contains(raw, "CLAIM_HELD") {
		t.Fatalf("the later machine's claim: %d %s", code, raw)
	}

	// naming a machine: only one the caller operates
	if code, raw := e.do(t, "PUT", "/api/v1/machines/other-host/primary", e.key, nil, nil); code != http.StatusForbidden {
		t.Fatalf("naming another operator's machine: %d %s", code, raw)
	}
	if code, raw := e.do(t, "PUT", "/api/v1/machines/own-later/primary", e.key, nil, &me); code != http.StatusOK || me.Primary != "own-later" {
		t.Fatalf("naming own-later: %d %s", code, raw)
	}
	if h := heldFor("own-first"); !strings.Contains(h, "own-later") {
		t.Fatalf("held for the former primary: %q", h)
	}

	// a new executor: the other user's host claims
	if code, raw := e.do(t, "PATCH", "/api/v1/work-items/"+wi, e.key, map[string]any{"assignee": otherID}, nil); code != http.StatusOK {
		t.Fatalf("assign: %d %s", code, raw)
	}
	if code, raw := claim(e.key, "own-later", "b"); code != http.StatusConflict || !strings.Contains(raw, "other-host") {
		t.Fatalf("the former executor's claim: %d %s", code, raw)
	}
	if code, raw := claim(otherKey, "other-host", "c"); code != http.StatusOK {
		t.Fatalf("the new executor's claim: %d %s", code, raw)
	}
}
