//go:build !android

package tsbridge

// Integration tests of the gomobile API against Tailscale's in-process control server (testcontrol) and DERP/STUN on
// 127.0.0.1 (plan-android §6.4, S7): the bridge is the phone, a second tsnet node in the test is the Polyforge host.
// fakeHost plays the Kotlin side (TsNode: state store, interface list, OnState).
//
// Run inside a network namespace with lo up and one dummy interface (netmon pauses the control client while no
// non-loopback interface is up):
//
//	unshare -n sh -c 'ip link set lo up && ip link add pf0 type dummy && ip addr add 10.77.0.1/24 dev pf0 &&
//	  ip link set pf0 up && exec go test -race -tags ts_omit_logtail .'
//
// The bridge keeps one node per process (package state), so these tests run one after another and Close at the end.

import (
	"bufio"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"tailscale.com/client/local"
	"tailscale.com/ipn"
	"tailscale.com/ipn/store/mem"
	"tailscale.com/net/netns"
	"tailscale.com/tailcfg"
	"tailscale.com/tsnet"
	"tailscale.com/tstest/integration"
	"tailscale.com/tstest/integration/testcontrol"
	"tailscale.com/types/key"
	"tailscale.com/types/logger"
)

const magicDomain = "tail-scale.ts.net"

// ---------------------------------------------------------------- the Kotlin side

type stateEv struct {
	state, authURL string
	info           nodeInfo
}

type fakeHost struct {
	mu         sync.Mutex
	store      map[string][]byte
	writes     int
	ifaceCalls atomic.Int64
	ifaces     func() string // nil: the real interfaces
	events     chan stateEv
	last       stateEv
}

func newFakeHost() *fakeHost {
	return &fakeHost{store: map[string][]byte{}, events: make(chan stateEv, 256)}
}

func (h *fakeHost) ReadState(id string) ([]byte, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]byte(nil), h.store[id]...), nil
}

func (h *fakeHost) WriteState(id string, data []byte) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.store[id] = append([]byte(nil), data...)
	h.writes++
	return nil
}

// InterfacesJSON is what TsNode.interfacesJSON builds from java.net.NetworkInterface.
func (h *fakeHost) InterfacesJSON() string {
	h.ifaceCalls.Add(1)
	if h.ifaces != nil {
		return h.ifaces()
	}
	return realInterfacesJSON()
}

func realInterfacesJSON() string {
	var out []map[string]any
	ifs, _ := net.Interfaces()
	for _, i := range ifs {
		var addrs []map[string]any
		as, _ := i.Addrs()
		for _, a := range as {
			if n, ok := a.(*net.IPNet); ok {
				ones, _ := n.Mask.Size()
				addrs = append(addrs, map[string]any{"ip": n.IP.String(), "prefixLen": ones})
			}
		}
		out = append(out, map[string]any{"name": i.Name, "index": i.Index, "mtu": i.MTU, "up": i.Flags&net.FlagUp != 0,
			"loopback": i.Flags&net.FlagLoopback != 0, "pointToPoint": i.Flags&net.FlagPointToPoint != 0,
			"multicast": i.Flags&net.FlagMulticast != 0, "addrs": addrs})
	}
	b, _ := json.Marshal(out)
	return string(b)
}

func (h *fakeHost) OnState(state, authURL, infoJSON string) {
	var ni nodeInfo
	if err := json.Unmarshal([]byte(infoJSON), &ni); err != nil {
		panic("OnState infoJSON: " + err.Error())
	}
	ev := stateEv{state, authURL, ni}
	h.mu.Lock()
	h.last = ev
	h.mu.Unlock()
	h.events <- ev
}

func (h *fakeHost) Log(string) {}

func (h *fakeHost) snapshot() map[string][]byte {
	h.mu.Lock()
	defer h.mu.Unlock()
	m := make(map[string][]byte, len(h.store))
	for k, v := range h.store {
		m[k] = v
	}
	return m
}

// await waits for an OnState that satisfies ok.
func (h *fakeHost) await(t *testing.T, what string, timeout time.Duration, ok func(stateEv) bool) stateEv {
	t.Helper()
	h.mu.Lock()
	last := h.last
	h.mu.Unlock()
	if ok(last) {
		return last
	}
	deadline := time.After(timeout)
	for {
		select {
		case ev := <-h.events:
			if ok(ev) {
				return ev
			}
		case <-deadline:
			h.mu.Lock()
			last := h.last
			h.mu.Unlock()
			t.Fatalf("timeout waiting for %s; last OnState %+v; NodeJSON %s", what, last, NodeJSON())
		}
	}
}

func (h *fakeHost) awaitState(t *testing.T, state string) stateEv {
	t.Helper()
	return h.await(t, state, 60*time.Second, func(e stateEv) bool { return e.state == state })
}

// ---------------------------------------------------------------- control, host node

func startControl(t *testing.T, configure func(*testcontrol.Server)) *testcontrol.Server {
	t.Helper()
	netns.SetEnabled(false) // no SO_MARK / bind-to-device in tests
	t.Cleanup(func() { netns.SetEnabled(true) })
	derpMap := integration.RunDERPAndSTUN(t, logger.Discard, "127.0.0.1")
	c := &testcontrol.Server{DERPMap: derpMap, DNSConfig: &tailcfg.DNSConfig{Proxied: true}, MagicDNSDomain: magicDomain,
		Logf: logger.Discard}
	if configure != nil {
		configure(c)
	}
	c.HTTPTestServer = httptest.NewUnstartedServer(c)
	c.HTTPTestServer.Start()
	t.Cleanup(c.HTTPTestServer.Close)
	return c
}

// hostNode is the Polyforge host on the tailnet: http on :80 and https (test certificate) on :443, both answering
// with the caller's Tailscale login (WhoIs), as `tailscale serve` hands it to the station (D2).
type hostNode struct {
	s     *tsnet.Server
	name  string // MagicDNS name
	roots *tls.Config
}

func startHostNode(t *testing.T, c *testcontrol.Server, name string) *hostNode {
	t.Helper()
	s := &tsnet.Server{Dir: t.TempDir(), Hostname: name, ControlURL: c.BaseURL(), Store: new(mem.Store), Ephemeral: true,
		Logf: logger.Discard}
	t.Cleanup(func() { s.Close() })
	if err := s.Start(); err != nil {
		t.Fatal(err)
	}
	lc, err := s.LocalClient()
	if err != nil {
		t.Fatal(err)
	}
	if c.RequireAuth { // the host logs in interactively too
		completeLogin(t, c, lc)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	if _, err := s.Up(ctx); err != nil {
		t.Fatalf("host node up: %v", err)
	}
	page := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		login := "?"
		if who, err := lc.WhoIs(r.Context(), r.RemoteAddr); err == nil && who.UserProfile != nil {
			login = who.UserProfile.LoginName
		}
		if r.URL.Path == "/redirect" {
			http.Redirect(w, r, "http://elsewhere.example/", http.StatusFound)
			return
		}
		b, _ := io.ReadAll(r.Body)
		w.Header().Set("X-Seen-Header", r.Header.Get("X-Test"))
		fmt.Fprintf(w, "host=%s login=%s path=%s method=%s body=%s", r.Host, login, r.URL.Path, r.Method, b)
	})
	ln80, err := s.Listen("tcp", ":80")
	if err != nil {
		t.Fatal(err)
	}
	go http.Serve(ln80, page)
	ln443, err := s.Listen("tcp", ":443")
	if err != nil {
		t.Fatal(err)
	}
	fqdn := name + "." + magicDomain
	cert, pool := testCert(t, fqdn)
	go http.Serve(tls.NewListener(ln443, &tls.Config{Certificates: []tls.Certificate{cert}}), page)
	return &hostNode{s: s, name: fqdn, roots: &tls.Config{RootCAs: pool}}
}

// testCert makes a throwaway CA and a server certificate for name (the host's MagicDNS name).
func testCert(t *testing.T, name string) (tls.Certificate, *x509.CertPool) {
	t.Helper()
	caKey, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	caTmpl := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "tsbridge test CA"}, IsCA: true,
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), KeyUsage: x509.KeyUsageCertSign, BasicConstraintsValid: true}
	caDER, err := x509.CreateCertificate(rand.Reader, caTmpl, caTmpl, &caKey.PublicKey, caKey)
	if err != nil {
		t.Fatal(err)
	}
	ca, _ := x509.ParseCertificate(caDER)
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(2), Subject: pkix.Name{CommonName: name}, DNSNames: []string{name},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		KeyUsage: x509.KeyUsageDigitalSignature}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, ca, &key.PublicKey, caKey)
	if err != nil {
		t.Fatal(err)
	}
	pool := x509.NewCertPool()
	pool.AddCert(ca)
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}, pool
}

// completeLogin waits for the node's login URL and completes it at the control server (the user's browser step).
func completeLogin(t *testing.T, c *testcontrol.Server, lc *local.Client) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	w, err := lc.WatchIPNBus(ctx, ipn.NotifyInitialState)
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	for {
		n, err := w.Next()
		if err != nil {
			t.Fatalf("host login: %v", err)
		}
		if n.BrowseToURL != nil && *n.BrowseToURL != "" {
			if !c.CompleteAuth(*n.BrowseToURL) {
				t.Fatal("CompleteAuth refused the host's URL")
			}
			return
		}
		if n.State != nil && *n.State == ipn.Running {
			return
		}
	}
}

// ---------------------------------------------------------------- the bridge (phone)

func startBridge(t *testing.T, c *testcontrol.Server, h *fakeHost, dir string) {
	t.Helper()
	// appDirs points these at dir (process-wide, as in the app); restore them after the test, t.TempDir needs TMPDIR.
	for _, e := range []string{"TS_LOGS_DIR", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "TMPDIR", "HOME"} {
		t.Setenv(e, os.Getenv(e))
	}
	if err := Start(dir, "polyforge-test-phone", c.BaseURL(), "", h); err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() { Close() })
}

func bridgeNodeKey(t *testing.T) key.NodePublic {
	t.Helper()
	mu.Lock()
	s := srv
	mu.Unlock()
	lc, err := s.LocalClient()
	if err != nil {
		t.Fatal(err)
	}
	st, err := lc.StatusWithoutPeers(context.Background())
	if err != nil || st.Self == nil {
		t.Fatalf("status: %v", err)
	}
	return st.Self.PublicKey
}

// viaProxy fetches url through the bridge's local proxy with its credential (what the WebView/HostApi do).
func viaProxy(t *testing.T, rawURL string, roots *tls.Config) (int, string) {
	t.Helper()
	pu := &url.URL{Scheme: "http", Host: ProxyAddr(), User: url.UserPassword(ProxyUser(), ProxyPass())}
	cl := &http.Client{Timeout: 30 * time.Second, Transport: &http.Transport{Proxy: http.ProxyURL(pu), TLSClientConfig: roots}}
	var lastErr error
	for i := 0; i < 20; i++ { // a fresh peer path can take a few seconds (DERP, then direct)
		res, err := cl.Get(rawURL)
		if err == nil {
			b, _ := io.ReadAll(res.Body)
			res.Body.Close()
			return res.StatusCode, string(b)
		}
		lastErr = err
		time.Sleep(500 * time.Millisecond)
	}
	t.Fatalf("GET %s via proxy: %v", rawURL, lastErr)
	return 0, ""
}

// ---------------------------------------------------------------- tests

// plan §2.7.3: NeedsLogin with a login URL → (user logs in) → Running with account/tailnet; the proxy reaches the host
// by MagicDNS name (plain http and CONNECT+TLS end to end); Close → Start from the stored state without a new login;
// Logout → NeedsLogin, a new Login gives a fresh URL.
func TestLoginStateMachine(t *testing.T) {
	c := startControl(t, func(c *testcontrol.Server) { c.RequireAuth = true; c.AllNodesSameUser = true })
	host := startHostNode(t, c, "station")
	h := newFakeHost()
	dir := t.TempDir()
	startBridge(t, c, h, dir)

	ev := h.await(t, "NeedsLogin with a login URL", 60*time.Second, func(e stateEv) bool { return e.state == "NeedsLogin" && e.authURL != "" })
	if !strings.HasPrefix(ev.authURL, c.BaseURL()+"/auth/") {
		t.Fatalf("login URL %q not at the control server", ev.authURL)
	}
	if ev.info.LoginName != "" || ev.info.KeyExpiry != "" {
		t.Fatalf("account before login: %+v", ev.info)
	}
	if !c.CompleteAuth(ev.authURL) {
		t.Fatal("CompleteAuth")
	}
	run := h.await(t, "Running with the account", 60*time.Second, func(e stateEv) bool { return e.state == "Running" && e.info.LoginName != "" })
	if run.authURL != "" {
		t.Fatalf("login URL kept after Running: %q", run.authURL)
	}
	if run.info.MagicDNSSuffix != magicDomain || !strings.HasPrefix(run.info.DNSName, "polyforge-test-phone.") || run.info.IP4 == "" {
		t.Fatalf("node info %+v", run.info)
	}
	var nj nodeInfo
	if err := json.Unmarshal([]byte(NodeJSON()), &nj); err != nil || nj.State != "Running" || nj.LoginName != run.info.LoginName {
		t.Fatalf("NodeJSON %s (%v)", NodeJSON(), err)
	}

	SetTargets(host.name + ":80," + host.name + ":443")
	code, body := viaProxy(t, "http://"+host.name+"/app/", nil)
	if code != 200 || !strings.Contains(body, "host="+host.name) || !strings.Contains(body, "login="+run.info.LoginName) {
		t.Fatalf("plain http via proxy: %d %q", code, body)
	}
	code, body = viaProxy(t, "https://"+host.name+"/app/", host.roots)
	if code != 200 || !strings.Contains(body, "path=/app/") {
		t.Fatalf("https via CONNECT: %d %q", code, body)
	}
	if line := bridgeConnect(t, host.name+":443", "", ""); !strings.Contains(line, " 407 ") {
		t.Fatalf("CONNECT without the proxy credential: %q, want 407", line)
	}
	if line := bridgeConnect(t, host.name+":443", ProxyUser(), ProxyPass()); !strings.Contains(line, " 200 ") {
		t.Fatalf("CONNECT with the credential: %q", line)
	}
	SetTargets(host.name + ":443")
	if code, _ := viaProxy(t, "http://"+host.name+"/app/", nil); code != http.StatusForbidden {
		t.Fatalf("target off the allowlist: %d, want 403", code)
	}

	// Close keeps the state; Start again comes up Running without any login URL (foreground restart, A17).
	if err := Close(); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(NodeJSON(), `"state":"Stopped"`) {
		t.Fatalf("after Close: %s", NodeJSON())
	}
	h2 := newFakeHost()
	h2.store = h.snapshot()
	t0 := time.Now()
	startBridge(t, c, h2, dir)
	again := h2.await(t, "Running after restart", 60*time.Second, func(e stateEv) bool {
		if e.authURL != "" {
			t.Fatalf("restart asked for a login: %+v", e)
		}
		return e.state == "Running" && e.info.LoginName != ""
	})
	t.Logf("restart → Running in %v", time.Since(t0))
	if again.info.DNSName != run.info.DNSName {
		t.Fatalf("restart is another node: %q vs %q", again.info.DNSName, run.info.DNSName)
	}

	// Logout: the control server drops the node key, the state goes back to NeedsLogin with a fresh login URL at the
	// same (custom) control server, the account is gone, the stored profile no longer holds the node key.
	if err := Logout(); err != nil {
		t.Fatalf("Logout: %v", err)
	}
	relog := h2.await(t, "NeedsLogin with a fresh URL", 60*time.Second, func(e stateEv) bool { return e.state == "NeedsLogin" && e.authURL != "" })
	if relog.authURL == ev.authURL || !strings.HasPrefix(relog.authURL, c.BaseURL()+"/auth/") || relog.info.LoginName != "" {
		t.Fatalf("after logout: %+v (first URL %q)", relog, ev.authURL)
	}
	for k, v := range h2.snapshot() {
		if strings.HasPrefix(k, "profile-") && strings.Contains(string(v), run.info.LoginName) && strings.Contains(string(v), "privkey:") {
			t.Fatalf("logged-out profile %s still holds the node key", k)
		}
	}
	// and a second login works (the node is usable again)
	c.CompleteAuth(relog.authURL)
	h2.await(t, "Running after re-login", 60*time.Second, func(e stateEv) bool { return e.state == "Running" && e.info.LoginName != "" })
}

// plan §2.7.2 step 7: the native client (HostApi) reaches a tailnet host through Fetch: plain http and https verified
// end to end (a wrong root is a "tls" failure, never a silent pass), headers and body go through, redirects are not
// followed, only allowlisted host:ports are reachable.
func TestFetchThroughNode(t *testing.T) {
	c := startControl(t, nil)
	host := startHostNode(t, c, "station")
	h := newFakeHost()
	startBridge(t, c, h, t.TempDir())
	run := h.awaitState(t, "Running")
	SetTargets(host.name + ":80," + host.name + ":443")
	var r fetchReply
	for i := 0; i < 20; i++ { // the first path to a new peer can take a moment
		if r = fetch("GET", "http://"+host.name+"/api/web-auth", `{"Accept":"application/json"}`, nil, 5000); r.Status == 200 {
			break
		}
		time.Sleep(300 * time.Millisecond)
	}
	if r.Status != 200 || !strings.Contains(r.Body, "path=/api/web-auth") || !strings.Contains(r.Body, "login="+run.info.LoginName) {
		t.Fatalf("http fetch: %+v", r)
	}
	t.Cleanup(func() { fetchRoots = nil })
	fetchRoots = host.roots.RootCAs
	r = fetch("POST", "https://"+host.name+"/api/devices/login", `{"Content-Type":"application/json","X-Test":"yes"}`, []byte(`{"a":1}`), 5000)
	if r.Status != 200 || !strings.Contains(r.Body, `method=POST body={"a":1}`) || r.Headers["x-seen-header"][0] != "yes" {
		t.Fatalf("https fetch: %+v", r)
	}
	if r = fetch("GET", "https://"+host.name+"/redirect", "", nil, 5000); r.Status != http.StatusFound {
		t.Fatalf("redirect followed: %+v", r)
	}
	fetchRoots = x509.NewCertPool() // a root that did not sign the host's certificate
	if r = fetch("GET", "https://"+host.name+"/", "", nil, 5000); r.Kind != "tls" {
		t.Fatalf("unverified TLS: %+v", r)
	}
	fetchRoots = host.roots.RootCAs
	SetTargets(host.name + ":80")
	if r = fetch("GET", "https://"+host.name+"/", "", nil, 5000); r.Kind != "refused" {
		t.Fatalf("off the allowlist: %+v", r)
	}
	if r = fetch("GET", "file:///etc/passwd", "", nil, 5000); r.Kind != "refused" {
		t.Fatalf("non-http URL: %+v", r)
	}
	var js map[string]any
	if err := json.Unmarshal([]byte(Fetch("GET", "http://"+host.name+"/", "", nil, 5000)), &js); err != nil || js["status"] != float64(200) {
		t.Fatalf("Fetch JSON: %v %v", js, err)
	}
}

// plan §2.7.3 设备审批: a tailnet that approves devices leaves the node in NeedsMachineAuth (the shell shows 「等待管理员
// 批准」) until the admin approves it, then Running.
func TestNeedsMachineAuth(t *testing.T) {
	c := startControl(t, func(c *testcontrol.Server) { c.RequireMachineAuth = true })
	h := newFakeHost()
	startBridge(t, c, h, t.TempDir())
	wait := h.awaitState(t, "NeedsMachineAuth")
	if wait.authURL != "" {
		t.Fatalf("approval wait carries a login URL: %q", wait.authURL)
	}
	nk := bridgeNodeKey(t)
	if !c.CompleteDeviceApproval(c.BaseURL(), c.BaseURL()+"/admin", &nk) {
		t.Fatal("CompleteDeviceApproval")
	}
	h.awaitState(t, "Running")
}

// plan §2.7.3 密钥到期: the key expiry reaches the shell (OnState on the node's own change, the 7-day warning is the
// shell's), an expired key turns the node to NeedsLogin, and a new login brings it back to Running.
func TestKeyExpiry(t *testing.T) {
	c := startControl(t, func(c *testcontrol.Server) { c.RequireAuth = true })
	h := newFakeHost()
	startBridge(t, c, h, t.TempDir())
	ev := h.await(t, "login URL", 60*time.Second, func(e stateEv) bool { return e.authURL != "" })
	c.CompleteAuth(ev.authURL)
	run := h.await(t, "Running", 60*time.Second, func(e stateEv) bool { return e.state == "Running" && e.info.LoginName != "" })
	if run.info.KeyExpiry != "" {
		t.Fatalf("testcontrol sets no expiry, got %q", run.info.KeyExpiry)
	}

	soon := time.Now().Add(3 * 24 * time.Hour).UTC().Truncate(time.Second)
	n := c.Node(bridgeNodeKey(t)).Clone()
	n.KeyExpiry = soon
	c.UpdateNode(n)
	exp := h.await(t, "key expiry in 3 days", 60*time.Second, func(e stateEv) bool { return e.info.KeyExpiry != "" })
	got, err := time.Parse(time.RFC3339, exp.info.KeyExpiry)
	if err != nil || !got.Equal(soon) || exp.info.KeyExpired || exp.state != "Running" {
		t.Fatalf("expiry %+v, want %s", exp, soon.Format(time.RFC3339))
	}

	c.SetExpireAllNodes(true)
	h.awaitState(t, "NeedsLogin")
	c.SetExpireAllNodes(false)
	if err := Login(); err != nil {
		t.Fatal(err)
	}
	re := h.await(t, "re-login URL", 60*time.Second, func(e stateEv) bool { return e.authURL != "" && e.authURL != ev.authURL })
	c.CompleteAuth(re.authURL)
	h.awaitState(t, "Running")
}

// plan §2.7.3 状态保存: every piece of node state, keys included, goes through Host.WriteState (Kotlin encrypts it with
// the Keystore); nothing secret is written under dir.
func TestStateOnlyThroughHost(t *testing.T) {
	c := startControl(t, nil)
	h := newFakeHost()
	dir := t.TempDir()
	startBridge(t, c, h, dir)
	h.awaitState(t, "Running")
	st := h.snapshot()
	if _, ok := st["_machinekey"]; !ok {
		t.Fatalf("machine key not stored through Host; keys %v", keys(st))
	}
	sawNodeKey := false
	for k, v := range st {
		if strings.HasPrefix(k, "profile-") && strings.Contains(string(v), "privkey:") {
			sawNodeKey = true
		}
	}
	if !sawNodeKey {
		t.Fatalf("no profile with the node key went through Host; keys %v", keys(st))
	}
	err := filepath.WalkDir(dir, func(p string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		b, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		if strings.Contains(string(b), "privkey:") || filepath.Base(p) == "tailscaled.state" {
			t.Errorf("secret on disk outside the Host store: %s", p)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

// gomobile turns a returned error into a Java exception by keeping it in a map: an error whose dynamic type is not
// hashable panics the whole app (Redroid E2E: Logout failed at Headscale, LocalClient returned local.httpStatusError,
// which holds an http.Header map → "panic: hash of unhashable type", SIGABRT). Every exported function must return a
// hashable error; here a control server that refuses the logout makes Logout fail through the LocalAPI.
func TestExportedErrorsAreHashable(t *testing.T) {
	var refuse atomic.Bool
	c := startControl(t, func(c *testcontrol.Server) {
		c.MaybeRejectRequest = func(r *http.Request) (int, string, string) {
			if refuse.Load() && r.URL.Path == "/machine/register" {
				return http.StatusInternalServerError, "", "no logout today"
			}
			return 0, "", ""
		}
	})
	h := newFakeHost()
	startBridge(t, c, h, t.TempDir())
	h.awaitState(t, "Running")
	refuse.Store(true)
	err := Logout()
	if err == nil {
		t.Fatal("Logout succeeded although the control server refused it")
	}
	if !reflect.TypeOf(err).Comparable() {
		t.Fatalf("Logout returned an unhashable %T (gomobile would panic): %v", err, err)
	}
	refuse.Store(false)
	h.awaitState(t, "Running") // a refused logout leaves the node as it was
	for _, f := range []func() error{Login, Close} {
		if err := f(); err != nil && !reflect.TypeOf(err).Comparable() {
			t.Fatalf("unhashable %T: %v", err, err)
		}
	}
	if err := Login(); err == nil || !reflect.TypeOf(err).Comparable() { // node closed: errNoServer
		t.Fatalf("Login without a node: %T %v", err, err)
	}
}

func keys(m map[string][]byte) []string {
	var out []string
	for k := range m {
		out = append(out, k)
	}
	return out
}

// plan §2.7.4 网络变化: Kotlin's NetworkCallback → NetworkChanged(iface): the default route interface is recorded (on
// Android handed to netmon), netmon re-reads the interface list from Host.InterfacesJSON, and the node keeps working.
func TestNetworkChangedFromKotlin(t *testing.T) {
	c := startControl(t, nil)
	host := startHostNode(t, c, "station")
	h := newFakeHost()
	startBridge(t, c, h, t.TempDir())
	h.awaitState(t, "Running")
	if h.ifaceCalls.Load() == 0 {
		t.Fatal("netmon never asked Host.InterfacesJSON (Android 11+ has no netlink)")
	}
	SetTargets(host.name + ":80")
	if code, _ := viaProxy(t, "http://"+host.name+"/", nil); code != 200 {
		t.Fatalf("before: %d", code)
	}
	before := h.ifaceCalls.Load()
	NetworkChanged("pf0")
	if DefaultRouteInterface() != "pf0" {
		t.Fatalf("default route %q", DefaultRouteInterface())
	}
	deadline := time.Now().Add(10 * time.Second)
	for h.ifaceCalls.Load() == before {
		if time.Now().After(deadline) {
			t.Fatal("NetworkChanged did not make netmon re-read the interfaces")
		}
		time.Sleep(50 * time.Millisecond)
	}
	if n := CloseProxyTunnels("test network change"); n < 0 {
		t.Fatal(n)
	}
	if code, _ := viaProxy(t, "http://"+host.name+"/", nil); code != 200 {
		t.Fatalf("after the network change: %d", code)
	}
	if !strings.Contains(NodeJSON(), `"state":"Running"`) {
		t.Fatalf("after: %s", NodeJSON())
	}
	NetworkChanged("") // network lost
	if DefaultRouteInterface() != "" {
		t.Fatal("lost network not recorded")
	}
}

// S0 crash regression (AND handoff §3): an Android app process has no HOME, no XDG dirs and no writable TMPDIR; before
// appDirs, tsnet's logpolicy.LogsDir panicked ("no safe place found to store log state"). The child process below runs
// as nobody with exactly that environment (cwd "/", /var/lib/tailscale not creatable) and must reach Running.
func TestStartWithoutHomeOrTmpdir(t *testing.T) {
	if os.Getuid() != 0 {
		t.Skip("needs root to run the child as nobody")
	}
	c := startControl(t, nil)
	base, err := os.MkdirTemp("", "tsbridge-nohome-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(base) })
	exe, _ := os.Executable()
	bin := filepath.Join(base, "tsbridge.test")
	if err := copyFile(exe, bin, 0o755); err != nil {
		t.Fatal(err)
	}
	state := filepath.Join(base, "state")
	if err := os.Mkdir(state, 0o700); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{base, state} {
		if err := os.Chown(p, 65534, 65534); err != nil {
			t.Fatal(err)
		}
	}
	os.Chmod(base, 0o755)
	cmd := exec.Command(bin, "-test.run=^TestHelperStartAsApp$", "-test.v")
	cmd.Dir = "/"
	cmd.Env = []string{"PF_TSBRIDGE_HELPER=1", "PF_TSBRIDGE_DIR=" + state, "PF_TSBRIDGE_CONTROL=" + c.BaseURL(), "TMPDIR=/nonexistent-tmp"}
	cmd.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: 65534, Gid: 65534}}
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("child (nobody, no HOME, TMPDIR unwritable): %v\n%s", err, tail(string(out), 3000))
	}
	if !strings.Contains(string(out), "HELPER RUNNING") {
		t.Fatalf("child did not reach Running:\n%s", tail(string(out), 3000))
	}
	if _, err := os.Stat(filepath.Join(state, "logs")); err != nil {
		t.Fatalf("logs dir not under the app dir: %v", err)
	}
}

func TestHelperStartAsApp(t *testing.T) {
	if os.Getenv("PF_TSBRIDGE_HELPER") != "1" {
		t.Skip("child of TestStartWithoutHomeOrTmpdir")
	}
	netns.SetEnabled(false)
	h := newFakeHost()
	if err := Start(os.Getenv("PF_TSBRIDGE_DIR"), "polyforge-nohome", os.Getenv("PF_TSBRIDGE_CONTROL"), "", h); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer Close()
	h.awaitState(t, "Running")
	fmt.Println("HELPER RUNNING")
}

func copyFile(src, dst string, mode os.FileMode) error {
	b, err := os.ReadFile(src)
	if err != nil {
		return err
	}
	return os.WriteFile(dst, b, mode)
}

func tail(s string, n int) string {
	if len(s) > n {
		return s[len(s)-n:]
	}
	return s
}

// ---------------------------------------------------------------- helpers shared with the proxy tests

// bridgeConnect sends a CONNECT through the bridge's proxy and returns the status line (test of the 407 path end to end).
func bridgeConnect(t *testing.T, target, user, pass string) string {
	t.Helper()
	c, err := net.Dial("tcp", ProxyAddr())
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	req := "CONNECT " + target + " HTTP/1.1\r\nHost: " + target + "\r\n"
	if user != "" {
		req += "Proxy-Authorization: Basic " + base64.StdEncoding.EncodeToString([]byte(user+":"+pass)) + "\r\n"
	}
	io.WriteString(c, req+"\r\n")
	line, _ := bufio.NewReader(c).ReadString('\n')
	return strings.TrimSpace(line)
}
