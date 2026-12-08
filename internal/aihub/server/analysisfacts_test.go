package server

// carries: internal/aihub/server/analysisfacts.go, internal/aihub/core/analysisfacts.go

// analysisfacts_test.go: PUT /work-items/{id}/analysis-facts over HTTP —
// a signed machine route only; the machine holding the ticket's analysis
// lease writes, another machine is refused; the attrs route refuses the two
// keys; the ready queue's items view carries them.

import (
	"encoding/json"
	"fmt"
	"net/http"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

func TestAnalysisFactsRouteOverHTTP(t *testing.T) {
	e := newSrvEnv(t)
	pubA, privA := machineKey(t)
	e.registerSigned(t, e.key, "m-a", pubA, privA)
	pubB, privB := machineKey(t)
	e.registerSigned(t, e.key, "m-b", pubB, privB)
	wi := createExecWIOverHTTP(t, e, "analysed over http")
	path := "/api/v1/work-items/" + wi + "/analysis-facts"
	n := 0
	body := func() map[string]any {
		n++
		return map[string]any{"components": []string{"app:ui", "app:core"}, "foundational": true, "nonce": fmt.Sprint(n)}
	}

	// a member key alone is no machine
	if code, raw := e.do(t, "PUT", path, e.key, body(), nil); code != http.StatusUnauthorized {
		t.Fatalf("unsigned: %d %s, want 401", code, raw)
	}
	// no round yet
	code, raw := e.doSigned(t, "PUT", path, e.key, "m-a", privA, 0, body())
	if errCode, extra := leaseErrExtra(t, raw); code != http.StatusConflict || errCode != api.ErrCoreConflict || extra["reason"] != "ANALYSIS_LEASE_NOT_HELD" {
		t.Fatalf("without the round: %d %s", code, raw)
	}
	if code, g, raw := leasePost(t, e, analysisKindPath+"/acquire", e.key, "m-a", privA, 0,
		map[string]any{"request_id": "facts_a", "work_item": wi}); code != http.StatusOK || g.Status != "granted" {
		t.Fatalf("acquire: %d %s", code, raw)
	}
	// another machine of the same operator
	code, raw = e.doSigned(t, "PUT", path, e.key, "m-b", privB, 0, body())
	if _, extra := leaseErrExtra(t, raw); code != http.StatusConflict || extra["reason"] != "ANALYSIS_LEASE_NOT_HELD" {
		t.Fatalf("not the holder: %d %s", code, raw)
	}
	// an unknown field is refused
	code, raw = e.doSigned(t, "PUT", path, e.key, "m-a", privA, 0,
		map[string]any{"components": []string{}, "foundational": false, "extra": 1})
	if code != http.StatusBadRequest {
		t.Fatalf("unknown field: %d %s, want 400", code, raw)
	}
	// the holder
	code, raw = e.doSigned(t, "PUT", path, e.key, "m-a", privA, 0, body())
	if code != http.StatusOK {
		t.Fatalf("the holder: %d %s", code, raw)
	}
	var wiv struct {
		Attrs map[string]any `json:"attrs"`
	}
	if err := json.Unmarshal(raw, &wiv); err != nil {
		t.Fatal(err)
	}
	if c, _ := json.Marshal(wiv.Attrs["components"]); string(c) != `["app:core","app:ui"]` || wiv.Attrs["foundational"] != true {
		t.Fatalf("answered attrs: %v", wiv.Attrs)
	}

	// the generic attrs route refuses either key, whoever signs
	for _, key := range []string{"components", "foundational"} {
		code, raw = e.doSigned(t, "PATCH", "/api/v1/work-items/"+wi+"/attrs", e.key, "m-a", privA, 0,
			map[string]any{"key": key, "value": nil})
		if errCode, extra := leaseErrExtra(t, raw); code != http.StatusBadRequest || errCode != api.ErrCoreBadInput || extra["reason"] != "ANALYSIS_FACTS_RESERVED" {
			t.Fatalf("attrs %s: %d %s", key, code, raw)
		}
	}

	// the items view carries both
	var q struct {
		View  string `json:"view"`
		Items []struct {
			ID           string   `json:"id"`
			Components   []string `json:"components"`
			Foundational bool     `json:"foundational"`
		} `json:"items"`
	}
	if code, raw := e.do(t, "GET", "/api/v1/projects/alpha/ready-queue?view=items", e.key, nil, &q); code != http.StatusOK {
		t.Fatalf("ready queue: %d %s", code, raw)
	}
	found := false
	for _, it := range q.Items {
		if it.ID == wi {
			found = true
			if len(it.Components) != 2 || it.Components[0] != "app:core" || !it.Foundational {
				t.Fatalf("row: %+v", it)
			}
		}
	}
	if q.View != "items" || !found {
		t.Fatalf("items view: %+v", q)
	}
}
