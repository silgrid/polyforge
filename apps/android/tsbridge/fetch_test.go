package tsbridge

// Loopback-only tests of Fetch's dialing (run under `unshare -n` with lo up): the tailnet dialer is replaced by one that
// fails a few times first, as the path to a peer does right after the node (re)started (ANDSTATUS: ≈5 s).

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// withFetchDial makes `up` the only allowed target and `dial` Fetch's dialer for one test.
func withFetchDial(t *testing.T, up string, dial dialFunc) {
	t.Helper()
	var d net.Dialer
	p, err := newProxy(d.DialContext)
	if err != nil {
		t.Fatal(err)
	}
	p.SetTargets([]string{up})
	mu.Lock()
	old := proxy
	proxy = p
	mu.Unlock()
	oldDial := fetchDial
	fetchDial = dial
	t.Cleanup(func() {
		mu.Lock()
		proxy = old
		mu.Unlock()
		fetchDial = oldDial
		p.Close()
	})
}

// failingFirst fails the first `n` dials (like a path that is not up yet), then dials for real; it counts every dial.
func failingFirst(n int32, dials *atomic.Int32) dialFunc {
	var d net.Dialer
	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		if dials.Add(1) <= n {
			return nil, errors.New("no path to peer yet")
		}
		return d.DialContext(ctx, network, addr)
	}
}

func TestFetchRetriesTheDialUntilThePathIsUp(t *testing.T) {
	var requests atomic.Int32
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		b, _ := io.ReadAll(r.Body)
		io.WriteString(w, r.Method+" "+string(b))
	}))
	defer up.Close()
	var dials atomic.Int32
	withFetchDial(t, strings.TrimPrefix(up.URL, "http://"), failingFirst(2, &dials))
	r := fetch("POST", up.URL+"/api/devices/login", `{"Content-Type":"application/json"}`, []byte(`{"a":1}`), 5000)
	if r.Status != 200 || r.Body != `POST {"a":1}` {
		t.Fatalf("fetch after two failed dials: %+v", r)
	}
	if dials.Load() != 3 || requests.Load() != 1 {
		t.Fatalf("dials %d (want 3), requests %d (want 1: only the dial is retried)", dials.Load(), requests.Load())
	}
}

func TestFetchGivesUpWithinItsTimeout(t *testing.T) {
	var dials atomic.Int32
	withFetchDial(t, "127.0.0.1:9", failingFirst(1<<30, &dials))
	t0 := time.Now()
	r := fetch("GET", "http://127.0.0.1:9/api/web-auth", "", nil, 1200)
	if took := time.Since(t0); took > 3*time.Second {
		t.Fatalf("took %v, past the 1.2 s timeout", took)
	}
	if r.Kind != "timeout" || !strings.Contains(r.Error, "no path to peer yet") {
		t.Fatalf("want a timeout naming the last dial's error: %+v", r)
	}
	if dials.Load() < 3 {
		t.Fatalf("only %d dials within 1.2 s", dials.Load())
	}
}
