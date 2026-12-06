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
	// net/http hands DialContext a context without the request's deadline (WithoutCancel): the retrying must end with
	// fetch's own timeout, not leave a dialer behind for every request that timed out.
	time.Sleep(300 * time.Millisecond)
	settled := dials.Load()
	time.Sleep(2500 * time.Millisecond) // longer than the longest pause between dials
	if after := dials.Load(); after != settled {
		t.Fatalf("still dialing after fetch returned: %d dials, then %d", settled, after)
	}
}

// net/http dials with a context detached from the request's (context.WithoutCancel, transport.go getConn): the retrying
// itself must stop when fetch's own timeout (`stop`) ends, whatever the dial's context says.
func TestDialRetryingStopsWithFetchsTimeoutNotTheDialContext(t *testing.T) {
	var dials atomic.Int32
	oldDial := fetchDial
	fetchDial = failingFirst(1<<30, &dials)
	t.Cleanup(func() { fetchDial = oldDial })
	stop, cancel := context.WithTimeout(context.Background(), 600*time.Millisecond)
	defer cancel()
	var last atomic.Value
	done := make(chan error, 1)
	go func() {
		_, err := dialRetrying(stop, &last)(context.WithoutCancel(stop), "tcp", "127.0.0.1:9")
		done <- err
	}()
	select {
	case err := <-done:
		if err == nil || !strings.Contains(err.Error(), "no path to peer yet") {
			t.Fatalf("want the last dial's error, got %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("still dialing 3 s after fetch's 0.6 s timeout (%d dials)", dials.Load())
	}
	settled := dials.Load()
	time.Sleep(2500 * time.Millisecond)
	if after := dials.Load(); after != settled {
		t.Fatalf("dials went on after it returned: %d, then %d", settled, after)
	}
}
