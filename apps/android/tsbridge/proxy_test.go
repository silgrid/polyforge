package tsbridge

// Loopback-only tests of the local proxy (run under `unshare -n` with lo up). The tailnet dialer is replaced by a plain
// net.Dialer; the tsnet path itself is covered by the Redroid + Headscale spike (../S0.md).

import (
	"bufio"
	"context"
	"crypto/tls"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

func testProxy(t *testing.T) *localProxy {
	t.Helper()
	var d net.Dialer
	p, err := newProxy(d.DialContext)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { p.Close() })
	return p
}

func proxyClient(p *localProxy, user, pass string, tlsCfg *tls.Config) *http.Client {
	u := &url.URL{Scheme: "http", Host: p.Addr()}
	if user != "" {
		u.User = url.UserPassword(user, pass)
	}
	return &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{Proxy: http.ProxyURL(u), TLSClientConfig: tlsCfg}}
}

func TestListensOnLoopbackWithRandomCredential(t *testing.T) {
	p1, p2 := testProxy(t), testProxy(t)
	if host, _, _ := net.SplitHostPort(p1.Addr()); host != "127.0.0.1" {
		t.Fatalf("addr %s", p1.Addr())
	}
	u1, w1 := p1.Credential()
	u2, w2 := p2.Credential()
	if u1 == u2 || w1 == w2 || len(w1) != 32 {
		t.Fatalf("credentials not random: %s/%d %s", u1, len(w1), u2)
	}
}

func TestPlainHTTPAllowedForwardsWithoutProxyAuth(t *testing.T) {
	var gotAuth, gotHost string
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth, gotHost = r.Header.Get("Proxy-Authorization"), r.Host
		http.SetCookie(w, &http.Cookie{Name: "s", Value: "1", HttpOnly: true})
		io.WriteString(w, "hello "+r.URL.Path)
	}))
	defer up.Close()
	p := testProxy(t)
	p.SetTargets([]string{strings.TrimPrefix(up.URL, "http://")})
	user, pass := p.Credential()
	res, err := proxyClient(p, user, pass, nil).Get(up.URL + "/x")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if res.StatusCode != 200 || string(body) != "hello /x" || res.Header.Get("Set-Cookie") == "" {
		t.Fatalf("%d %q %v", res.StatusCode, body, res.Header)
	}
	if gotAuth != "" || gotHost != strings.TrimPrefix(up.URL, "http://") {
		t.Fatalf("upstream saw auth=%q host=%q", gotAuth, gotHost)
	}
}

func TestMissingOrWrongCredentialIs407(t *testing.T) {
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { t.Error("reached upstream") }))
	defer up.Close()
	p := testProxy(t)
	p.SetTargets([]string{strings.TrimPrefix(up.URL, "http://")})
	user, _ := p.Credential()
	for _, c := range []*http.Client{proxyClient(p, "", "", nil), proxyClient(p, user, "wrong", nil)} {
		res, err := c.Get(up.URL)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != http.StatusProxyAuthRequired || !strings.HasPrefix(res.Header.Get("Proxy-Authenticate"), "Basic ") {
			t.Fatalf("%d %v", res.StatusCode, res.Header)
		}
	}
	// a raw CONNECT without credentials, as another app on the phone would send it
	conn, err := net.Dial("tcp", p.Addr())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	io.WriteString(conn, "CONNECT "+strings.TrimPrefix(up.URL, "http://")+" HTTP/1.1\r\nHost: x\r\n\r\n")
	res, err := http.ReadResponse(bufio.NewReader(conn), nil)
	if err != nil || res.StatusCode != 407 {
		t.Fatalf("raw CONNECT: %v %v", err, res)
	}
}

func TestNotOnAllowlistIs403(t *testing.T) {
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { t.Error("reached upstream") }))
	defer up.Close()
	upTLS := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { t.Error("reached upstream") }))
	defer upTLS.Close()
	p := testProxy(t)
	p.SetTargets([]string{"other.example:80", "bad-entry-without-port"})
	user, pass := p.Credential()
	res, err := proxyClient(p, user, pass, nil).Get(up.URL)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != 403 {
		t.Fatalf("plain: %d", res.StatusCode)
	}
	_, err = proxyClient(p, user, pass, upTLS.Client().Transport.(*http.Transport).TLSClientConfig).Get(upTLS.URL)
	if err == nil || !strings.Contains(err.Error(), "Forbidden") {
		t.Fatalf("CONNECT: %v", err)
	}
	if p.stats.Forbidden.Load() != 2 {
		t.Fatalf("forbidden=%d", p.stats.Forbidden.Load())
	}
}

func TestConnectTunnelKeepsTLSEndToEnd(t *testing.T) {
	up := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, "tls "+r.TLS.ServerName)
	}))
	defer up.Close()
	p := testProxy(t)
	hostport := strings.TrimPrefix(up.URL, "https://")
	p.SetTargets([]string{strings.ToUpper(hostport)}) // case-insensitive
	user, pass := p.Credential()
	trusted := up.Client().Transport.(*http.Transport).TLSClientConfig
	res, err := proxyClient(p, user, pass, trusted).Get(up.URL)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if res.StatusCode != 200 || !strings.HasPrefix(string(body), "tls ") {
		t.Fatalf("%d %q", res.StatusCode, body)
	}
	// the proxy does not terminate TLS: an untrusting client fails verification against the upstream's own cert
	_, err = proxyClient(p, user, pass, &tls.Config{}).Get(up.URL)
	if err == nil || !strings.Contains(err.Error(), "certificate") {
		t.Fatalf("untrusted client: %v", err)
	}
	if p.stats.Connects.Load() != 2 {
		t.Fatalf("connects=%d", p.stats.Connects.Load())
	}
}

func TestStreamingResponseIsFlushed(t *testing.T) {
	release := make(chan struct{})
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		io.WriteString(w, "data: first\n\n")
		w.(http.Flusher).Flush()
		<-release
	}))
	defer up.Close()
	defer close(release)
	p := testProxy(t)
	p.SetTargets([]string{strings.TrimPrefix(up.URL, "http://")})
	user, pass := p.Credential()
	res, err := proxyClient(p, user, pass, nil).Get(up.URL)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	line, err := bufio.NewReader(res.Body).ReadString('\n')
	if err != nil || line != "data: first\n" {
		t.Fatalf("%q %v", line, err)
	}
}

func TestDialWaitsForNodeAndTimesOutWithContext(t *testing.T) {
	ctx, c := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer c()
	start := time.Now()
	_, err := dialTailnet(ctx, "tcp", "127.0.0.1:1")
	if err == nil || time.Since(start) < 90*time.Millisecond {
		t.Fatalf("err=%v after %v", err, time.Since(start))
	}
}

func TestParseInterfaces(t *testing.T) {
	ifs, err := parseInterfaces(`[{"name":"wlan0","index":3,"mtu":1500,"up":true,"multicast":true,
	  "addrs":[{"ip":"192.168.1.5","prefixLen":24},{"ip":"fe80::1%wlan0","prefixLen":64},{"ip":"bad","prefixLen":1}]},
	  {"name":"lo","index":1,"mtu":65536,"up":true,"loopback":true,"addrs":[{"ip":"127.0.0.1","prefixLen":8}]},{"name":""}]`)
	if err != nil || len(ifs) != 2 {
		t.Fatalf("%v %d", err, len(ifs))
	}
	if ifs[0].Name != "wlan0" || ifs[0].Flags&net.FlagUp == 0 || len(ifs[0].AltAddrs) != 2 || ifs[0].AltAddrs[0].String() != "192.168.1.5/24" {
		t.Fatalf("%+v %v", ifs[0].Interface, ifs[0].AltAddrs)
	}
	if !ifs[1].IsLoopback() {
		t.Fatal("lo not loopback")
	}
}
