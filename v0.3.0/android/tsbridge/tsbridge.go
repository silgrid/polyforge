// Package tsbridge embeds a Tailscale node (tsnet, userspace, no VpnService) in the Polyforge Android app and exposes
// a small gomobile API (plan-android §2.7.1): Start/Login/Logout/Close, the local proxy (§2.7.2), a Kotlin-backed state
// store (§2.7.3: nothing secret is written under dir), the Kotlin-provided interface list and default route (Android 11+
// netlink restriction, §2.7.4) and the node's login state with account, tailnet and key expiry (OnState, NodeJSON).
// Integration tests against Tailscale's testcontrol: integration_test.go.
//
// Build (gomobile bind): -tags ts_omit_logtail (no uploads to log.tailscale.com) and
// -ldflags "-linkmode=external -extldflags=-Wl,-z,max-page-size=16384" (16 KB page alignment); see ../build-aar.sh.
package tsbridge

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"tailscale.com/ipn"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/net/netmon"
	"tailscale.com/tsnet"
)

// Host is implemented in Kotlin.
type Host interface {
	// ReadState returns the stored value or an empty slice when absent.
	ReadState(id string) ([]byte, error)
	WriteState(id string, data []byte) error
	// InterfacesJSON lists the device's interfaces: [{"name","index","mtu","up","loopback","pointToPoint",
	// "multicast","addrs":[{"ip","prefixLen"}]}].
	InterfacesJSON() string
	// OnState reports the backend state (NoState, NeedsLogin, NeedsMachineAuth, Starting, Running, Stopped), when a
	// login is needed the URL to open in a Custom Tab, and NodeJSON's object (account, tailnet, key expiry). Called on
	// every state change, new login URL, and change of the node's own account/name/key expiry.
	OnState(state, authURL, infoJSON string)
	Log(line string)
}

// hostRef holds the Kotlin Host; read without mu because tsnet may log while Start holds mu.
var hostRef atomic.Pointer[hostBox]

type hostBox struct{ h Host }

func currentHost() Host {
	if b := hostRef.Load(); b != nil {
		return b.h
	}
	return nil
}

var (
	mu      sync.Mutex
	srv     *tsnet.Server
	cancel  context.CancelFunc
	proxy   *localProxy
	ready   = make(chan struct{}) // closed while srv is non-nil
	state   = "NoState"
	authURL string
	started time.Time
	running time.Duration // Start → first Running of the current server
	info    nodeInfo      // the node's own account and key, refreshed by watch
	// lastStart are the arguments of the last Start (Logout restarts with them).
	lastStart struct {
		dir, hostname, controlURL string
		host                      Host
	}
)

// nodeInfo is what the shell shows about the node (no secrets): NodeJSON and OnState's infoJSON.
type nodeInfo struct {
	State          string `json:"state"`
	LoginName      string `json:"loginName,omitempty"`      // the Tailscale account (D2: must be the host's)
	Tailnet        string `json:"tailnet,omitempty"`        // tailnet name
	MagicDNSSuffix string `json:"magicDNSSuffix,omitempty"` // e.g. tail1234.ts.net: hosts under it go through the node
	DNSName        string `json:"dnsName,omitempty"`        // the node's own MagicDNS name
	IP4            string `json:"ip4,omitempty"`
	KeyExpiry      string `json:"keyExpiry,omitempty"` // RFC 3339 UTC; absent = no expiry (disabled in the admin console)
	KeyExpired     bool   `json:"keyExpired,omitempty"`
}

// SetRootsFile points Go's TLS root store at a PEM file (tests with a private control server only; the app passes ""
// in normal use). Must be called before the first Start.
func SetRootsFile(path string) {
	if path != "" {
		_ = os.Setenv("SSL_CERT_FILE", path)
	}
}

// Start starts the node and, once per process, the local proxy. controlURL "" means Tailscale's default; authKey ""
// means interactive login (OnState delivers the URL). Safe to call again after Close.
func Start(dir, hostname, controlURL, authKey string, h Host) (err error) {
	defer func() { err = exported(err) }()
	mu.Lock()
	defer mu.Unlock()
	if srv != nil {
		return nil
	}
	if currentHost() == nil {
		netmon.RegisterInterfaceGetter(interfacesFromHost)
	}
	if err := appDirs(dir); err != nil {
		return err
	}
	hostRef.Store(&hostBox{h})
	lastStart.dir, lastStart.hostname, lastStart.controlURL, lastStart.host = dir, hostname, controlURL, h
	if proxy == nil {
		p, err := newProxy(dialTailnet)
		if err != nil {
			return err
		}
		proxy = p
	}
	s := &tsnet.Server{
		Dir:        dir,
		Hostname:   hostname,
		ControlURL: controlURL,
		AuthKey:    authKey,
		Store:      &hostStore{},
		Logf:       backendLogf, // backend chatter dropped (no logtail either)
		UserLogf:   func(format string, a ...any) { logf("tsnet: "+format, a...) },
	}
	started = time.Now()
	running = 0
	info = nodeInfo{State: "NoState"}
	if err := s.Start(); err != nil {
		s.Close()
		return err
	}
	srv = s
	close(ready)
	ctx, c := context.WithCancel(context.Background())
	cancel = c
	go watch(ctx, s)
	return nil
}

// appDirs points the process-wide directories tailscale looks for at dir (every Start: dir may differ). An app process
// has no HOME/XDG dirs and no writable TMPDIR, and tailscale's logpolicy.LogsDir panics without one ("no safe place
// found to store log state", the S0 crash; regression test TestStartWithoutHomeOrTmpdir). Everything stays under dir
// (noBackupFilesDir), nothing uploads (ts_omit_logtail).
func appDirs(dir string) error {
	for _, e := range [...]struct{ env, sub string }{{"TS_LOGS_DIR", "logs"}, {"XDG_CACHE_HOME", "cache"}, {"XDG_CONFIG_HOME", "config"}, {"TMPDIR", "tmp"}} {
		p := filepath.Join(dir, e.sub)
		if err := os.MkdirAll(p, 0o700); err != nil {
			return err
		}
		_ = os.Setenv(e.env, p)
	}
	if os.Getenv("HOME") == "" {
		_ = os.Setenv("HOME", dir)
	}
	return nil
}

func watch(ctx context.Context, s *tsnet.Server) {
	lc, err := s.LocalClient()
	if err != nil {
		logf("LocalClient: %v", err)
		return
	}
	w, err := lc.WatchIPNBus(ctx, ipn.NotifyInitialState)
	if err != nil {
		logf("WatchIPNBus: %v", err)
		return
	}
	defer w.Close()
	for {
		n, err := w.Next()
		if err != nil {
			return
		}
		mu.Lock()
		changed := false
		if n.State != nil && n.State.String() != state {
			state = n.State.String()
			changed = true
			if state != "NeedsLogin" {
				authURL = ""
			}
			if state == "Running" {
				if running == 0 {
					running = time.Since(started)
				}
			}
		}
		if n.BrowseToURL != nil && *n.BrowseToURL != authURL {
			authURL = *n.BrowseToURL
			changed = true
		}
		st := state
		mu.Unlock()
		// The node's own account, name and key expiry: on a state change, a login, or a change of the node itself
		// (key expiry set or extended in the admin console).
		if changed || n.SelfChange != nil || n.LoginFinished != nil {
			ni := readInfo(ctx, lc, st)
			mu.Lock()
			if srv != s { // closed meanwhile
				mu.Unlock()
				return
			}
			if ni != info {
				info = ni
				changed = true
			}
			u, infoJSON := authURL, info.json()
			mu.Unlock()
			h := currentHost()
			if changed && h != nil {
				h.OnState(st, u, infoJSON)
			}
		}
	}
}

type statusClient interface {
	StatusWithoutPeers(context.Context) (*ipnstate.Status, error)
}

// readInfo asks the backend for the node's own account and key (empty fields while it has none).
func readInfo(ctx context.Context, lc statusClient, st string) nodeInfo {
	ni := nodeInfo{State: st}
	c, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	ps, err := lc.StatusWithoutPeers(c)
	if err != nil || ps == nil {
		return ni
	}
	if ps.CurrentTailnet != nil {
		ni.Tailnet = ps.CurrentTailnet.Name
		ni.MagicDNSSuffix = ps.CurrentTailnet.MagicDNSSuffix
	}
	if self := ps.Self; self != nil && st != "NeedsLogin" && st != "NoState" {
		ni.DNSName = strings.TrimSuffix(self.DNSName, ".")
		if u, ok := ps.User[self.UserID]; ok {
			ni.LoginName = u.LoginName
		}
		if self.KeyExpiry != nil && !self.KeyExpiry.IsZero() {
			ni.KeyExpiry = self.KeyExpiry.UTC().Format(time.RFC3339)
			ni.KeyExpired = self.KeyExpiry.Before(time.Now())
		}
		if len(ps.TailscaleIPs) > 0 && ps.TailscaleIPs[0].Is4() {
			ni.IP4 = ps.TailscaleIPs[0].String()
		}
	}
	return ni
}

func (n nodeInfo) json() string {
	b, _ := json.Marshal(n)
	return string(b)
}

// NodeJSON is the node's state, account, tailnet and key expiry (nodeInfo; no secrets). Before the first Start or after
// Close: {"state":"NoState"|"Stopped"}.
func NodeJSON() string {
	mu.Lock()
	defer mu.Unlock()
	ni := info
	ni.State = state
	return ni.json()
}

// Login asks for a fresh interactive login URL (delivered through OnState). After Logout (or a key expiry) the backend
// is on a fresh profile that does not want to run and has no control URL: Login sets those back, as tsnet's Start and
// `tailscale up` do, so a custom control server (Headscale) stays in use.
func Login() (err error) {
	defer func() { err = exported(err) }()
	mu.Lock()
	s := srv
	mu.Unlock()
	if s == nil {
		return errNoServer
	}
	lc, err := s.LocalClient()
	if err != nil {
		return err
	}
	ctx, c := context.WithTimeout(context.Background(), 15*time.Second)
	defer c()
	if _, err := lc.EditPrefs(ctx, &ipn.MaskedPrefs{
		Prefs:          ipn.Prefs{WantRunning: true, ControlURL: s.ControlURL, Hostname: s.Hostname},
		WantRunningSet: true, ControlURLSet: s.ControlURL != "", HostnameSet: true,
	}); err != nil {
		return err
	}
	return lc.StartLoginInteractive(ctx)
}

// Logout invalidates the node key at the control server and clears the stored state. The backend is then on a fresh
// profile without the control URL, hostname and "want running" tsnet set at Start (it would turn to Tailscale's default
// control server), so the node restarts with the same settings: it comes back in NeedsLogin with a fresh login URL. A
// logout the control server refused returns its error, and the node comes back as it was.
func Logout() (err error) {
	defer func() { err = exported(err) }()
	lc, err := localClient()
	if err != nil {
		return err
	}
	ctx, c := context.WithTimeout(context.Background(), 15*time.Second)
	defer c()
	logoutErr := lc.Logout(ctx)
	// Restart either way: after a failed logout the backend no longer wants to run (it set that before asking the
	// control server), and tsnet's Start brings the stored node back; after a good one it asks for a fresh login.
	mu.Lock()
	a := lastStart
	mu.Unlock()
	if err := Close(); err != nil {
		logf("logout: close: %v", err)
	}
	if err := Start(a.dir, a.hostname, a.controlURL, "", a.host); err != nil {
		return err
	}
	return logoutErr
}

// Close stops the node and keeps its state; the proxy keeps listening and holds new connections until the next Start.
func Close() (err error) {
	defer func() { err = exported(err) }()
	mu.Lock()
	s := srv
	srv = nil
	if cancel != nil {
		cancel()
	}
	ready = make(chan struct{})
	state = "Stopped"
	authURL = ""
	mu.Unlock()
	if s == nil {
		return nil
	}
	return s.Close()
}

func localClient() (interface {
	Logout(context.Context) error
}, error) {
	mu.Lock()
	s := srv
	mu.Unlock()
	if s == nil {
		return nil, errNoServer
	}
	return s.LocalClient()
}

// dialTailnet waits up to 30 s for a running server (the node restarts on foreground) and dials through it.
func dialTailnet(ctx context.Context, network, addr string) (net.Conn, error) {
	mu.Lock()
	r := ready
	mu.Unlock()
	select {
	case <-r:
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-time.After(30 * time.Second):
		return nil, errNoServer
	}
	mu.Lock()
	s := srv
	mu.Unlock()
	if s == nil {
		return nil, errNoServer
	}
	return s.Dial(ctx, network, addr)
}

// ProxyAddr is "127.0.0.1:<port>" ("" before the first Start).
func ProxyAddr() string {
	mu.Lock()
	defer mu.Unlock()
	if proxy == nil {
		return ""
	}
	return proxy.Addr()
}

// ProxyUser and ProxyPass are this process's random proxy credential.
func ProxyUser() string { u, _ := cred(); return u }
func ProxyPass() string { _, p := cred(); return p }

func cred() (string, string) {
	mu.Lock()
	defer mu.Unlock()
	if proxy == nil {
		return "", ""
	}
	return proxy.Credential()
}

// SetTargets sets the proxy allowlist: comma-separated "host:port".
func SetTargets(csv string) {
	mu.Lock()
	p := proxy
	mu.Unlock()
	if p != nil {
		p.SetTargets(strings.Split(csv, ","))
	}
}

// NetworkChanged tells the node the default network changed (Kotlin NetworkCallback): iface is the new default route's
// interface ("" = no network). netmon then re-reads the interfaces from Host.InterfacesJSON and rebinds (as
// tailscale-android's UpdateLastKnownDefaultRouteInterface + InjectEvent, libtailscale/net.go).
func NetworkChanged(iface string) {
	setDefaultRouteInterface(iface)
	mu.Lock()
	s := srv
	mu.Unlock()
	if s == nil {
		return
	}
	if nm := s.Sys().NetMon.Get(); nm != nil {
		nm.InjectEvent()
	}
}

// CloseProxyTunnels drops every open proxy tunnel and idle upstream connection; returns how many tunnels were open.
// Kotlin calls it when the default network really changed (other Network or interface): a tunnel bound to the old
// path otherwise stalls until the WebView gives up (real phone: Wi-Fi→cellular, an in-flight load hung 70 s). The
// WebView reconnects through the proxy, whose CONNECT dial retries until the node has rebound.
func CloseProxyTunnels(why string) int64 {
	mu.Lock()
	p := proxy
	mu.Unlock()
	if p == nil {
		return 0
	}
	n := p.CloseTunnels(why)
	logf("proxy: closed %d tunnels (%s)", n, why)
	return int64(n)
}

func minTime(a, b time.Time) time.Time {
	if a.Before(b) {
		return a
	}
	return b
}

// ProxyEventsJSON is the proxy's recent event log (JSON array, no secrets).
func ProxyEventsJSON() string {
	mu.Lock()
	p := proxy
	mu.Unlock()
	if p == nil {
		return "[]"
	}
	return p.EventsJSON()
}

// ProbeTarget dials hostport through the node (TCP only, closed at once) and retries until it connects or timeoutMs
// passed. Returns JSON {"ok":bool,"ms":n,"attempts":n,"err":"…"}. The shell calls it after a (re)start or a network
// change before reloading the page and shows 「重连中」 meanwhile.
func ProbeTarget(hostport string, timeoutMs int64) string {
	start := time.Now()
	deadline := start.Add(time.Duration(timeoutMs) * time.Millisecond)
	attempts := 0
	var last error
	backoff := 200 * time.Millisecond
	for {
		attempts++
		// at most 3 s per attempt: a SYN into a path that is not ready yet is retried with a fresh dial
		ctx, c := context.WithDeadline(context.Background(), minTime(deadline, time.Now().Add(3*time.Second)))
		conn, err := dialTailnet(ctx, "tcp", hostport)
		c()
		if err == nil {
			conn.Close()
			last = nil
			break
		}
		last = err
		if time.Now().Add(backoff).After(deadline) {
			break
		}
		time.Sleep(backoff)
		if backoff *= 2; backoff > 2*time.Second {
			backoff = 2 * time.Second
		}
	}
	out := map[string]any{"ok": last == nil, "ms": time.Since(start).Milliseconds(), "attempts": attempts}
	if last != nil {
		msg := last.Error()
		if len(msg) > 160 {
			msg = msg[:160]
		}
		out["err"] = msg
	}
	b, _ := json.Marshal(out)
	return string(b)
}

// StatusJSON describes the node and the proxy (no secrets).
func StatusJSON() string {
	mu.Lock()
	s, st, u, st0, run := srv, state, authURL, started, running
	p := proxy
	mu.Unlock()
	out := map[string]any{"state": st, "needsLogin": u != "", "goVersion": runtime.Version(), "goos": runtime.GOOS + "/" + runtime.GOARCH}
	if !st0.IsZero() {
		out["startedAgoMs"] = time.Since(st0).Milliseconds()
	}
	if run > 0 {
		out["startToRunningMs"] = run.Milliseconds()
	}
	if s != nil {
		ip4, ip6 := s.TailscaleIPs()
		out["ip4"], out["ip6"] = ip4.String(), ip6.String()
		if lc, err := s.LocalClient(); err == nil {
			ctx, c := context.WithTimeout(context.Background(), 2*time.Second)
			if ps, err := lc.StatusWithoutPeers(ctx); err == nil && ps.Self != nil {
				out["dnsName"] = ps.Self.DNSName
				if ps.Self.KeyExpiry != nil {
					out["keyExpiry"] = ps.Self.KeyExpiry.UTC().Format(time.RFC3339)
				}
				out["magicDNSSuffix"] = ps.MagicDNSSuffix
			}
			c()
		}
	}
	if p != nil {
		var stats map[string]any
		_ = json.Unmarshal([]byte(p.StatsJSON()), &stats)
		out["proxy"] = stats
	}
	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)
	out["goHeapInuseMB"] = fmt.Sprintf("%.1f", float64(ms.HeapInuse)/1e6)
	out["goSysMB"] = fmt.Sprintf("%.1f", float64(ms.Sys)/1e6)
	b, _ := json.Marshal(out)
	return string(b)
}

func logf(format string, a ...any) {
	if h := currentHost(); h != nil {
		h.Log(fmt.Sprintf(format, a...))
	}
}

// lastDefaultRoute is the interface of the last NetworkChanged ("" = none or no network).
var lastDefaultRoute atomic.Value

// DefaultRouteInterface is the interface the last NetworkChanged reported (diagnostics).
func DefaultRouteInterface() string { s, _ := lastDefaultRoute.Load().(string); return s }

// backendLogf drops tsnet's backend log (it names peers and endpoints); PF_TSBRIDGE_VERBOSE=1 (tests only) keeps it.
func backendLogf(format string, a ...any) {
	if os.Getenv("PF_TSBRIDGE_VERBOSE") == "1" {
		fmt.Fprintf(os.Stderr, "tsnet: "+format+"\n", a...)
	}
}

// exported makes an error safe to hand to gomobile, which keeps it in a map to throw it as a Java exception: an error
// whose dynamic type is not hashable (tailscale's local.httpStatusError holds an http.Header) panics the app process.
// Every exported function returning an error defers this (TestExportedErrorsAreHashable).
func exported(err error) error {
	if err == nil {
		return nil
	}
	return errors.New(err.Error())
}
