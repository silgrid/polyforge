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
	"tailscale.com/tsnet"
)

type Host interface {
	ReadState(id string) ([]byte, error)
	WriteState(id string, data []byte) error
	InterfacesJSON() string
	OnState(state, authURL, infoJSON string)
	Log(line string)
}

// read without mu: tsnet may log while Start holds mu
var hostRef atomic.Pointer[hostBox]

type hostBox struct{ h Host }

func currentHost() Host {
	if b := hostRef.Load(); b != nil {
		return b.h
	}
	return nil
}

var (
	mu        sync.Mutex
	srv       *tsnet.Server
	cancel    context.CancelFunc
	proxy     *localProxy
	ready     = make(chan struct{})
	state     = "NoState"
	authURL   string
	started   time.Time
	running   time.Duration
	info      nodeInfo
	lastStart struct {
		dir, hostname, controlURL string
		host                      Host
	}
)

type nodeInfo struct {
	State          string `json:"state"`
	LoginName      string `json:"loginName,omitempty"`
	Tailnet        string `json:"tailnet,omitempty"`
	MagicDNSSuffix string `json:"magicDNSSuffix,omitempty"`
	DNSName        string `json:"dnsName,omitempty"`
	IP4            string `json:"ip4,omitempty"`
	KeyExpiry      string `json:"keyExpiry,omitempty"`
	KeyExpired     bool   `json:"keyExpired,omitempty"`
}

// Must be called before the first Start.
func SetRootsFile(path string) {
	if path != "" {
		_ = os.Setenv("SSL_CERT_FILE", path)
	}
}

func Start(dir, hostname, controlURL, authKey string, h Host) (err error) {
	defer func() { err = exported(err) }()
	mu.Lock()
	defer mu.Unlock()
	if srv != nil {
		return nil
	}
	if currentHost() == nil {
		registerInterfacesFromHost()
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
		Logf:       backendLogf,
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

// An app process has no HOME/XDG dirs and no writable TMPDIR, and tailscale's logpolicy.LogsDir panics without them.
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
		if changed || n.SelfChange != nil || n.LoginFinished != nil {
			ni := readInfo(ctx, lc, st)
			mu.Lock()
			if srv != s {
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

func NodeJSON() string {
	mu.Lock()
	defer mu.Unlock()
	ni := info
	ni.State = state
	return ni.json()
}

// After Logout or a key expiry the backend is on a fresh profile with no control URL that does not want to run: set both
// back, as `tailscale up` does.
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

func Logout() (err error) {
	defer func() { err = exported(err) }()
	lc, err := localClient()
	if err != nil {
		return err
	}
	ctx, c := context.WithTimeout(context.Background(), 15*time.Second)
	defer c()
	logoutErr := lc.Logout(ctx)
	// Also after a failed logout: the backend refuses to run then, and tsnet's Start brings the stored node back.
	mu.Lock()
	a := lastStart
	mu.Unlock()
	if err := Close(); err != nil {
		logf("logout: close: %v", err)
	}
	// The fresh profile lacks the control URL and hostname: without this it turns to Tailscale's default server.
	if err := Start(a.dir, a.hostname, a.controlURL, "", a.host); err != nil {
		return err
	}
	return logoutErr
}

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

func ProxyAddr() string {
	mu.Lock()
	defer mu.Unlock()
	if proxy == nil {
		return ""
	}
	return proxy.Addr()
}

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

func SetTargets(csv string) {
	mu.Lock()
	p := proxy
	mu.Unlock()
	if p != nil {
		p.SetTargets(strings.Split(csv, ","))
	}
}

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

// A tunnel bound to the old path otherwise stalls until the WebView gives up (over a minute).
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

func ProxyStatsJSON() string {
	mu.Lock()
	p := proxy
	mu.Unlock()
	if p == nil {
		return "{}"
	}
	return p.StatsJSON()
}

func ProxyEventsJSON() string {
	mu.Lock()
	p := proxy
	mu.Unlock()
	if p == nil {
		return "[]"
	}
	return p.EventsJSON()
}

func ProbeTarget(hostport string, timeoutMs int64) string {
	start := time.Now()
	deadline := start.Add(time.Duration(timeoutMs) * time.Millisecond)
	attempts := 0
	var last error
	backoff := 200 * time.Millisecond
	for {
		attempts++
		// a SYN into a path that is not ready yet is retried with a fresh dial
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

var lastDefaultRoute atomic.Value

func DefaultRouteInterface() string { s, _ := lastDefaultRoute.Load().(string); return s }

func backendLogf(format string, a ...any) {
	if os.Getenv("PF_TSBRIDGE_VERBOSE") == "1" {
		fmt.Fprintf(os.Stderr, "tsnet: "+format+"\n", a...)
	}
}

// gomobile keeps a returned error in a map: one whose dynamic type is not hashable (local.httpStatusError holds an
// http.Header) panics.
func exported(err error) error {
	if err == nil {
		return nil
	}
	return errors.New(err.Error())
}
