package daemon

// w286_proxy_gzip_test.go (polyforge#286): the real `pf queue` through the
// real Host's data-plane proxy to a REAL aihub server (the w359 rig). The
// Cell's hub client asks for gzip and the server compresses the large
// list; the daemon relays it decompressed — the CLI side of the socket
// never sees a Content-Encoding, and nothing is compressed twice — and
// `pf queue --summary` reads the summary list without any ticket body.

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"testing"

	"github.com/silgrid/polyforge/internal/polyforge/aihubclient"
)

// w286Wire records, per request the Hub served, its Accept-Encoding and
// the Content-Encoding it answered with.
type w286Wire struct {
	next http.Handler
	mu   sync.Mutex
	seen []string
}

func (h *w286Wire) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h.next.ServeHTTP(w, r)
	h.mu.Lock()
	h.seen = append(h.seen, r.URL.Path+" ae="+r.Header.Get("Accept-Encoding")+" ce="+w.Header().Get("Content-Encoding"))
	h.mu.Unlock()
}

func (h *w286Wire) find(path string) string {
	h.mu.Lock()
	defer h.mu.Unlock()
	for i := len(h.seen) - 1; i >= 0; i-- {
		if strings.HasPrefix(h.seen[i], path+" ") {
			return h.seen[i]
		}
	}
	return ""
}

func TestW286ProxyRelaysCompressedListPlain(t *testing.T) {
	hub, sees, _, key := newW359AIHub(t)
	wire := &w286Wire{next: sees.next}
	sees.next = wire
	c := aihubclient.New(hub.URL, key)
	body := strings.Repeat("a ticket body line that repeats\n", 300)
	for i := 0; i < 5; i++ {
		if _, err := c.CreateWorkItem(aihubclient.CreateWorkItemRequest{Project: "workbench", Goal: "w286 list", Content: &body}); err != nil {
			t.Fatalf("create: %v", err)
		}
	}
	th := w359Host(t, hub.URL, key)

	code, out, errOut := runW359CLI(t, th.sock, "--json", "queue", "--project", "workbench")
	if code != 0 {
		t.Fatalf("pf --json queue: %d %s", code, errOut)
	}
	var full struct {
		Items []struct {
			Content *string `json:"content"`
		} `json:"items"`
	}
	if err := json.Unmarshal([]byte(out), &full); err != nil || len(full.Items) != 5 || full.Items[0].Content == nil || *full.Items[0].Content != body {
		t.Fatalf("the full list through the proxy: %v %.200s", err, out)
	}
	if got := wire.find("/api/v1/work-items"); !strings.Contains(got, "ae=gzip") || !strings.HasSuffix(got, "ce=gzip") {
		t.Fatalf("the Cell's client must ask for gzip and the Hub compress the list: %q", got)
	}

	code, out, errOut = runW359CLI(t, th.sock, "--json", "queue", "--project", "workbench", "--summary")
	if code != 0 {
		t.Fatalf("pf --json queue --summary: %d %s", code, errOut)
	}
	if strings.Contains(out, `"content":`) || strings.Contains(out, "a ticket body line") || !strings.Contains(out, `"content_facts"`) ||
		!strings.Contains(out, `"total":5`) {
		t.Fatalf("the summary list through the proxy: %.400s", out)
	}
	if got := wire.find("/api/v1/work-items/summary"); !strings.Contains(got, "ae=gzip") {
		t.Fatalf("the summary request: %q", got)
	}

	// The socket side: a client that asks the daemon for gzip itself gets
	// the plain body — the daemon never relays the Hub's encoding and
	// never compresses its own answer.
	raw := &http.Client{Transport: &http.Transport{
		DisableCompression: true,
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", th.sock)
		},
	}}
	req, _ := http.NewRequest("GET", "http://daemon/aihub/api/v1/work-items?project=workbench", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	resp, err := raw.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != 200 || resp.Header.Get("Content-Encoding") != "" || !json.Valid(data) || !strings.Contains(string(data), "a ticket body line") {
		t.Fatalf("the daemon's answer: %d %v %.120q", resp.StatusCode, resp.Header, data)
	}
}
