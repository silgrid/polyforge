// carries: internal/aihub/server/version.go, internal/aihub/server/server.go, internal/common/api/types.go, internal/aihub/server/version_route_test.go

package server

// version_route_test.go — GET /api/v1/version answers the AIHub binary's
// build version to any key holder and refuses a caller without a key, so a
// host can tell an AIHub too old for it from one that is new enough.

import (
	"encoding/json"
	"net/http"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/version"
)

func TestVersionRoute(t *testing.T) {
	e := newSrvEnv(t)
	was := version.Version
	version.Version = "v9.9.9-rc.1"
	t.Cleanup(func() { version.Version = was })

	code, raw := e.do(t, "GET", "/api/v1/version", e.key, nil, nil)
	if code != http.StatusOK {
		t.Fatalf("GET /api/v1/version with a key: %d %s, want 200", code, raw)
	}
	var got api.VersionResponse
	if err := json.Unmarshal(raw, &got); err != nil {
		t.Fatalf("GET /api/v1/version body %s: %v", raw, err)
	}
	if want := (api.VersionResponse{Version: "v9.9.9-rc.1"}); got != want {
		t.Fatalf("GET /api/v1/version body %s decoded %+v, want %+v", raw, got, want)
	}

	code, raw = e.do(t, "GET", "/api/v1/version", "", nil, nil)
	if code != http.StatusUnauthorized {
		t.Fatalf("GET /api/v1/version without a key: %d %s, want 401", code, raw)
	}
}
