package server

// Lanes live on the hosts: AIHub serves no workflow catalog, publish,
// install, repin or market, for any caller. The registry's tables stay in
// the store only so an older AIHub rolled back onto it still reads them.

import (
	"net/http"
	"testing"
)

func TestNoWorkflowRegistryRoutes(t *testing.T) {
	e := newSrvEnv(t)
	wi := createPlainWI(t, e, e.key, "a work item")
	hash := "0000000000000000000000000000000000000000000000000000000000000000"
	for _, r := range []struct{ method, path string }{
		{"GET", "/api/v1/workflows"},
		{"GET", "/api/v1/workflows/demo"},
		{"GET", "/api/v1/workflows/demo/versions/1"},
		{"POST", "/api/v1/workflows/demo/versions"},
		{"DELETE", "/api/v1/workflows/demo"},
		{"GET", "/api/v1/workflow-archives/" + hash},
		{"GET", "/api/v1/lane-installs"},
		{"PUT", "/api/v1/lane-installs/demo"},
		{"DELETE", "/api/v1/lane-installs/demo"},
		{"POST", "/api/v1/work-items/" + wi + "/repin"},
		{"GET", "/api/v1/market"},
		{"PUT", "/api/v1/market"},
		{"GET", "/api/v1/market/workflows"},
		{"GET", "/api/v1/market/workflows/demo"},
		{"GET", "/api/v1/market/workflows/demo/versions/1"},
		{"GET", "/api/v1/market/archives/" + hash},
	} {
		for _, key := range []string{e.key, ""} {
			if code, body := e.doRaw(t, r.method, r.path, key, map[string]any{}, nil); code != http.StatusNotFound {
				t.Errorf("%s %s (key %v): %d %s, want 404", r.method, r.path, key != "", code, body)
			}
		}
	}
}
