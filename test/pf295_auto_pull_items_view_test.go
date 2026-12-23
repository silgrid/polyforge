// carries: packages/hub/src/engine/cell.ts, apps/station/src/engine/projects.ts, packages/execution/src/butler/*, packages/hub/src/aihub/client.ts, internal/aihub/core/queue.go, internal/aihub/server/server.go

package test

// Record the station's API requests without proxying its Git traffic.
// A Hub may answer with full rows instead of echoing the requested view.

import (
	"bytes"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestAutoPullAsksForTheItemsView(t *testing.T) {
	inst := newV1Install(t)
	target, err := url.Parse(inst.url)
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	var uris []string
	echoed, unechoed := 0, 0
	proxy := &httputil.ReverseProxy{Rewrite: func(r *httputil.ProxyRequest) { r.SetURL(target) }}
	proxy.ModifyResponse = func(resp *http.Response) error {
		if !strings.HasSuffix(resp.Request.URL.Path, "/ready-queue") || resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Encoding") != "" {
			return nil
		}
		body, err := io.ReadAll(resp.Body)
		if err != nil {
			return err
		}
		resp.Body = io.NopCloser(bytes.NewReader(body))
		mu.Lock()
		if strings.Contains(string(body), `"view":"items"`) {
			echoed++
		} else {
			unechoed++
		}
		mu.Unlock()
		return nil
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/ready-queue") {
			mu.Lock()
			uris = append(uris, r.URL.RequestURI())
			mu.Unlock()
			r.Header.Del("Accept-Encoding") // the answer read in plain (the station's client asks for gzip)
		}
		proxy.ServeHTTP(w, r)
	})}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })

	wi := hostSessionWI(t, inst, "auto-pull through the items view", envelopeVehicle())
	d := newSessionDaemon(t, inst)
	optServerURL("http://" + ln.Addr().String())(d)
	setFixtureProject(t, d, map[string]any{"butler": map[string]any{"auto_run": true}})
	d.start()
	inst.waitWIStatus(t, wi, "done", 120*time.Second)

	mu.Lock()
	defer mu.Unlock()
	if len(uris) == 0 {
		t.Fatalf("the auto-pull never read the ready queue through the front")
	}
	for _, u := range uris {
		if !strings.HasSuffix(u, "/ready-queue?machine=m-e2e&view=items") {
			t.Fatalf("the auto-pull read %q: every poll must ask for view=items as its own machine (all reads: %v)", u, uris)
		}
	}
	t.Logf("%d ready-queue reads, all view=items; answers with the view echoed %d, without (an AIHub that ignores view) %d", len(uris), echoed, unechoed)
}
