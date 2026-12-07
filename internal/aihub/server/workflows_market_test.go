package server

// workflows_market_test.go — the anonymous, read-only workflow market:
// closed until an admin opens it (CORE-404 MARKET_CLOSED, a plain-text
// 404 being an AIHub without the market), it lists the active lanes only —
// never a schedule or a tombstone — shows a publisher's display name and
// never a user id, and serves a listed lane's versions and archives to a
// caller with no key.

import (
	"bytes"
	"io"
	"net/http"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

func TestMarketClosedUntilAnAdminOpensIt(t *testing.T) {
	e := newLaneEnv(t)
	e.mustPublish(t, e.alice, "demo", regLane("v1"), 0)
	var st api.MarketState
	if code, body := e.do(t, "GET", "/api/v1/market", "", nil, &st); code != http.StatusOK || st.Open {
		t.Fatalf("the market's state before any switch: %d %s", code, body)
	}
	for _, path := range []string{"/api/v1/market/workflows", "/api/v1/market/workflows/demo", "/api/v1/market/workflows/demo/versions/1"} {
		code, body := e.do(t, "GET", path, "", nil, nil)
		e.wantErr(t, path+" while closed", code, body, api.ErrCoreNotFound, api.ReasonMarketClosed, http.StatusNotFound)
	}
	for _, key := range []string{e.maint, e.alice, ""} {
		if code, _ := e.do(t, "PUT", "/api/v1/market", key, api.MarketState{Open: true}, nil); code == http.StatusOK {
			t.Fatalf("a non-admin opened the market")
		}
	}
	if code, body := e.do(t, "PUT", "/api/v1/market", e.key, api.MarketState{Open: true}, &st); code != http.StatusOK || !st.Open {
		t.Fatalf("an admin opens the market: %d %s", code, body)
	}
	if code, body := e.do(t, "GET", "/api/v1/market/workflows", "", nil, nil); code != http.StatusOK {
		t.Fatalf("the open market: %d %s", code, body)
	}
	if code, body := e.do(t, "PUT", "/api/v1/market", e.key, api.MarketState{Open: false}, &st); code != http.StatusOK || st.Open {
		t.Fatalf("an admin closes the market: %d %s", code, body)
	}
	code, body := e.do(t, "GET", "/api/v1/market/workflows", "", nil, nil)
	e.wantErr(t, "the market closed again", code, body, api.ErrCoreNotFound, api.ReasonMarketClosed, http.StatusNotFound)
}

func TestMarketServesActiveLanesToAnyone(t *testing.T) {
	e := newLaneEnv(t)
	e.mustPublish(t, e.alice, "demo", regLane("v1"), 0)
	v2 := e.mustPublish(t, e.alice, "demo", regLane("v2"), 1)
	sched := e.mustPublishSchedule(t, "sweep", regSchedule("s"))
	gone := e.mustPublish(t, e.bob, "gone", regLane("g"), 0)
	if code, body := e.do(t, "DELETE", "/api/v1/workflows/gone", e.bob, nil, nil); code != http.StatusOK {
		t.Fatalf("delete: %d %s", code, body)
	}
	e.do(t, "PUT", "/api/v1/market", e.key, api.MarketState{Open: true}, nil)

	var cat api.MarketCatalog
	code, raw := e.do(t, "GET", "/api/v1/market/workflows", "", nil, &cat)
	if code != http.StatusOK || len(cat.Workflows) != 1 || cat.Workflows[0].Name != "demo" || cat.Workflows[0].PublisherName != "alice" ||
		cat.Workflows[0].LatestVersion != 2 || cat.Workflows[0].Latest == nil || cat.Workflows[0].Latest.ContentHash != v2.ContentHash {
		t.Fatalf("the market catalog: %d %s", code, raw)
	}
	if strings.Contains(string(raw), e.aliceID) {
		t.Fatalf("the market shows a user id: %s", raw)
	}
	var mw api.MarketWorkflow
	if code, raw := e.do(t, "GET", "/api/v1/market/workflows/demo", "", nil, &mw); code != http.StatusOK || len(mw.Versions) != 2 ||
		mw.Latest.Version != 2 || strings.Contains(string(raw), e.aliceID) {
		t.Fatalf("a lane's market detail: %d %s", code, raw)
	}
	var v api.WorkflowVersion
	if code, raw := e.do(t, "GET", "/api/v1/market/workflows/demo/versions/2", "", nil, &v); code != http.StatusOK || len(v.Files) != 2 ||
		v.ContentHash != v2.ContentHash {
		t.Fatalf("a market version: %d %s", code, raw)
	}
	archive, _ := regArchive(regLane("v2"))
	resp, err := http.Get(e.ts.URL + "/api/v1/market/archives/" + strings.TrimPrefix(v2.ContentHash, "sha256:"))
	if err != nil {
		t.Fatal(err)
	}
	got, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Type") != "application/octet-stream" || !bytes.Equal(got, archive) {
		t.Fatalf("a market archive: %d %d bytes", resp.StatusCode, len(got))
	}

	for _, c := range []struct {
		what, path string
		want       int
	}{
		{"a schedule", "/api/v1/market/workflows/sweep", http.StatusNotFound},
		{"a tombstone", "/api/v1/market/workflows/gone", http.StatusNotFound},
		{"a schedule's version", "/api/v1/market/workflows/sweep/versions/1", http.StatusNotFound},
		{"an unknown lane", "/api/v1/market/workflows/nosuch", http.StatusNotFound},
		{"a schedule's archive", "/api/v1/market/archives/" + strings.TrimPrefix(sched.ContentHash, "sha256:"), http.StatusNotFound},
		{"a tombstone's archive", "/api/v1/market/archives/" + strings.TrimPrefix(gone.ContentHash, "sha256:"), http.StatusNotFound},
		{"an unknown version", "/api/v1/market/workflows/demo/versions/9", http.StatusNotFound},
		{"version 0", "/api/v1/market/workflows/demo/versions/0", http.StatusBadRequest},
		{"a malformed hash", "/api/v1/market/archives/xyz", http.StatusBadRequest},
	} {
		code, body := e.do(t, "GET", c.path, "", nil, nil)
		if code != c.want {
			t.Errorf("%s: %d %s, want %d", c.what, code, body, c.want)
		}
		if _, reason := reasonOf(body); reason == api.ReasonMarketClosed {
			t.Errorf("%s answered MARKET_CLOSED on an open market", c.what)
		}
	}
}
