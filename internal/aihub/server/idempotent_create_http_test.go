package server

// carries: internal/aihub/server/server.go, internal/aihub/core/workitem.go

// idempotent_create_http_test.go: the create door's idempotency echo — the
// first create with a key answers 201 and X-Pf-Idempotency: created, a
// later one 200, replayed and the same work item; a create without a key
// carries no echo.

import (
	"bytes"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

func idemPost(t *testing.T, e *srvEnv, body map[string]any) (int, string, api.WorkItem) {
	t.Helper()
	raw, _ := json.Marshal(body)
	req, err := http.NewRequest("POST", e.ts.URL+"/api/v1/work-items", bytes.NewReader(raw))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+e.key)
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var wi api.WorkItem
	_ = json.NewDecoder(resp.Body).Decode(&wi)
	return resp.StatusCode, resp.Header.Get(api.HeaderIdempotency), wi
}

func TestIdempotentCreateEcho(t *testing.T) {
	e := newSrvEnv(t)
	body := map[string]any{"project": "alpha", "goal": "sweep", "idempotency_key": "schedule:sweep:b1"}
	code, echo, first := idemPost(t, e, body)
	if code != http.StatusCreated || echo != api.IdempotencyCreated || first.ID == "" {
		t.Fatalf("first create = %d %q %+v, want 201 created", code, echo, first)
	}
	code, echo, again := idemPost(t, e, body)
	if code != http.StatusOK || echo != api.IdempotencyReplayed || again.ID != first.ID {
		t.Fatalf("second create = %d %q %s, want 200 replayed %s", code, echo, again.ID, first.ID)
	}
	code, echo, _ = idemPost(t, e, map[string]any{"project": "alpha", "goal": "plain"})
	if code != http.StatusCreated || echo != "" {
		t.Fatalf("a create without a key = %d %q, want 201 and no echo", code, echo)
	}
}
