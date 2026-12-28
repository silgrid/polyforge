package tsbridge

// Loopback only (run under `unshare -n`).

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func echoServer(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() { defer c.Close(); io.Copy(c, c) }()
		}
	}()
	return ln.Addr().String()
}

func rawConnect(t *testing.T, p *localProxy, target string) (net.Conn, int, *bufio.Reader) {
	t.Helper()
	c, err := net.Dial("tcp", p.Addr())
	if err != nil {
		t.Fatal(err)
	}
	u, pw := p.Credential()
	b64 := base64.StdEncoding.EncodeToString([]byte(u + ":" + pw))
	_, _ = io.WriteString(c, "CONNECT "+target+" HTTP/1.1\r\nHost: "+target+"\r\nProxy-Authorization: Basic "+b64+"\r\n\r\n")
	br := bufio.NewReader(c)
	_ = c.SetReadDeadline(time.Now().Add(10 * time.Second))
	line, err := br.ReadString('\n')
	if err != nil {
		return c, -1, br
	}
	for { // rest of the head
		l, err := br.ReadString('\n')
		if err != nil || l == "\r\n" {
			break
		}
	}
	code := 0
	if f := strings.Fields(line); len(f) > 1 {
		for _, ch := range f[1] {
			code = code*10 + int(ch-'0')
		}
	}
	_ = c.SetReadDeadline(time.Time{})
	return c, code, br
}

func statsMap(t *testing.T, p *localProxy) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal([]byte(p.StatsJSON()), &m); err != nil {
		t.Fatal(err)
	}
	return m
}

func TestConnectRetriesTransientDialErrors(t *testing.T) {
	echo := echoServer(t)
	var d net.Dialer
	var calls atomic.Int32
	p, err := newProxy(func(ctx context.Context, n, a string) (net.Conn, error) {
		if calls.Add(1) <= 3 {
			return nil, errors.New("no route to peer yet")
		}
		return d.DialContext(ctx, n, a)
	})
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	p.retryBase = 20 * time.Millisecond
	p.SetTargets([]string{echo})
	c, code, br := rawConnect(t, p, echo)
	defer c.Close()
	if code != 200 {
		t.Fatalf("status %d, want 200 after retries", code)
	}
	_, _ = io.WriteString(c, "ping\n")
	if l, _ := br.ReadString('\n'); l != "ping\n" {
		t.Fatalf("echo %q", l)
	}
	m := statsMap(t, p)
	if m["dialRetries"].(float64) != 3 || m["upstreamErrors"].(float64) != 0 || m["connects"].(float64) != 1 {
		t.Fatalf("stats %v", m)
	}
}

func TestConnectGivesUpAfterRetryWindow(t *testing.T) {
	p, err := newProxy(func(ctx context.Context, n, a string) (net.Conn, error) { return nil, errors.New("unreachable") })
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	p.retryBase, p.retryWindow = 20*time.Millisecond, 300*time.Millisecond
	p.SetTargets([]string{"peer.example:443"})
	t0 := time.Now()
	c, code, _ := rawConnect(t, p, "peer.example:443")
	c.Close()
	if code != 502 || time.Since(t0) < 250*time.Millisecond {
		t.Fatalf("status %d after %v, want 502 after the retry window", code, time.Since(t0))
	}
	m := statsMap(t, p)
	if m["upstreamErrors"].(float64) != 1 {
		t.Fatalf("stats %v", m)
	}
	ev := p.EventsJSON()
	if !strings.Contains(ev, `"target":"peer.example:443"`) || !strings.Contains(ev, `"outcome":"dial-error"`) || !strings.Contains(ev, "unreachable") {
		t.Fatalf("events %s", ev)
	}
}

func TestClientAbortDuringDialIsNotUpstreamError(t *testing.T) {
	entered := make(chan struct{}, 1)
	p, err := newProxy(func(ctx context.Context, n, a string) (net.Conn, error) {
		entered <- struct{}{}
		<-ctx.Done()
		return nil, ctx.Err()
	})
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	p.SetTargets([]string{"peer.example:443"})
	c, err := net.Dial("tcp", p.Addr())
	if err != nil {
		t.Fatal(err)
	}
	u, pw := p.Credential()
	b64 := base64.StdEncoding.EncodeToString([]byte(u + ":" + pw))
	_, _ = io.WriteString(c, "CONNECT peer.example:443 HTTP/1.1\r\nHost: peer.example:443\r\nProxy-Authorization: Basic "+b64+"\r\n\r\n")
	<-entered
	c.Close() // the WebView aborted the navigation (a new loadUrl, stopLoading, …)
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if m := statsMap(t, p); m["clientAborts"].(float64) == 1 {
			if m["upstreamErrors"].(float64) != 0 {
				t.Fatalf("stats %v", m)
			}
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("no clientAborts: %v", statsMap(t, p))
}

func TestReusedTunnelBytesCountedLivePerTarget(t *testing.T) {
	echo := echoServer(t)
	p := testProxy(t)
	p.SetTargets([]string{echo})
	c, code, br := rawConnect(t, p, echo)
	defer c.Close()
	if code != 200 {
		t.Fatalf("status %d", code)
	}
	tgt := func() map[string]any {
		return statsMap(t, p)["targets"].(map[string]any)[strings.ToLower(echo)].(map[string]any)
	}
	_, _ = io.WriteString(c, "first\n")
	br.ReadString('\n')
	before := tgt()["bytesDown"].(float64)
	_, _ = io.WriteString(c, "second request on the same tunnel\n") // a reload reusing the tunnel: no new CONNECT
	br.ReadString('\n')
	after := tgt()
	if after["bytesDown"].(float64) <= before || after["connects"].(float64) != 1 || after["active"].(float64) != 1 {
		t.Fatalf("before %v after %v", before, after)
	}
}

func TestCloseTunnelsResetsStaleTunnels(t *testing.T) {
	echo := echoServer(t)
	p := testProxy(t)
	p.SetTargets([]string{echo})
	c, code, br := rawConnect(t, p, echo)
	defer c.Close()
	if code != 200 {
		t.Fatalf("status %d", code)
	}
	if n := p.CloseTunnels("network change"); n != 1 {
		t.Fatalf("closed %d tunnels", n)
	}
	_ = c.SetReadDeadline(time.Now().Add(3 * time.Second))
	if _, err := br.ReadByte(); err == nil || isTimeout(err) {
		t.Fatalf("tunnel still open after CloseTunnels: %v", err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if statsMap(t, p)["activeTunnels"].(float64) == 0 {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("activeTunnels %v", statsMap(t, p)["activeTunnels"])
}

func TestEventsRecord407And403WithoutSecrets(t *testing.T) {
	p := testProxy(t)
	p.SetTargets([]string{"peer.example:443"})
	c, err := net.Dial("tcp", p.Addr())
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.WriteString(c, "CONNECT peer.example:443 HTTP/1.1\r\nHost: peer.example:443\r\n\r\n")
	bufio.NewReader(c).ReadString('\n')
	c.Close()
	c2, code, _ := rawConnect(t, p, "other.example:443")
	c2.Close()
	if code != 403 {
		t.Fatalf("status %d", code)
	}
	ev := p.EventsJSON()
	_, pw := p.Credential()
	if !strings.Contains(ev, `"outcome":"407"`) || !strings.Contains(ev, `"outcome":"403"`) || !strings.Contains(ev, "other.example:443") || strings.Contains(ev, pw) {
		t.Fatalf("events %s", ev)
	}
}

func isTimeout(err error) bool {
	var ne net.Error
	return errors.As(err, &ne) && ne.Timeout()
}

// Chromium on Android gives a proxy CONNECT 10 s (ERR_TIMED_OUT); a dial that hangs must end inside retryWindow with a 502,
// so the WebView gets a clean ERR_TUNNEL_CONNECTION_FAILED.
func TestHangingDialBoundedByRetryWindow(t *testing.T) {
	p, err := newProxy(func(ctx context.Context, n, a string) (net.Conn, error) { <-ctx.Done(); return nil, ctx.Err() })
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	if p.retryWindow >= 10*time.Second {
		t.Fatalf("retryWindow %v must stay below Chromium's 10 s tunnel timeout", p.retryWindow)
	}
	p.retryBase, p.retryWindow = 20*time.Millisecond, 400*time.Millisecond
	p.SetTargets([]string{"peer.example:443"})
	t0 := time.Now()
	c, code, _ := rawConnect(t, p, "peer.example:443")
	c.Close()
	if code != 502 || time.Since(t0) > 2*time.Second {
		t.Fatalf("status %d after %v", code, time.Since(t0))
	}
	if m := statsMap(t, p); m["upstreamErrors"].(float64) != 1 || m["clientAborts"].(float64) != 0 {
		t.Fatalf("stats %v", m)
	}
}

func TestProxyStatsReadsNoNodeStatus(t *testing.T) {
	p := testProxy(t)
	p.target("peer.example:443").BytesDown.Add(7)
	mu.Lock()
	old := proxy
	proxy = p
	mu.Unlock()
	t.Cleanup(func() {
		mu.Lock()
		proxy = old
		mu.Unlock()
	})
	var m map[string]any
	if err := json.Unmarshal([]byte(ProxyStatsJSON()), &m); err != nil {
		t.Fatal(err)
	}
	if got := m["targets"].(map[string]any)["peer.example:443"].(map[string]any)["bytesDown"]; got != float64(7) {
		t.Fatalf("bytesDown %v", got)
	}
	for _, key := range []string{"state", "goVersion", "goHeapInuseMB"} {
		if _, ok := m[key]; ok {
			t.Errorf("the node's %s is in the counters", key)
		}
	}
}
