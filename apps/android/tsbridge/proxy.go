package tsbridge

// The local HTTP/CONNECT proxy the WebView and the native HTTP client use to reach tailnet hosts (plan-android §2.7.2).
// It listens on 127.0.0.1 only, requires a per-start random Basic credential (Proxy-Authorization) and forwards only to
// the host:port allowlist the app set; everything else gets 407 (no or wrong credential) or 403 (not allowed). Bytes of
// CONNECT tunnels are relayed as-is, so TLS stays end to end between the WebView and the tailnet host.
//
// Right after the node (re)starts the path to the peer is often not ready (real phone: first CONNECT after a background
// restart failed, a reload 14 s later worked), so a CONNECT dial is retried with backoff for up to retryWindow (8 s:
// Chromium on Android times a proxy tunnel out after 10 s, so we answer 502 before that). A client
// that goes away while we dial (WebView aborted the navigation) is counted as clientAborts, not as an upstream error.
// Per-target counters include live tunnel bytes (a reload usually reuses the tunnel and opens no new CONNECT), and the
// last proxyEventMax events (no secrets) are kept for the self-check / diagnostics. CloseTunnels drops every open
// tunnel and idle upstream connection (network change: stale paths would otherwise hang until the WebView times out).

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// dialFunc dials a tailnet address ("host:port"); in the app it is tsnet's Server.Dial.
type dialFunc func(ctx context.Context, network, addr string) (net.Conn, error)

// localProxy is the local proxy. The zero value is not usable; use newProxy.
type localProxy struct {
	user, pass string
	dial       dialFunc
	ln         net.Listener
	srv        *http.Server
	rp         *httputil.ReverseProxy

	mu      sync.RWMutex
	targets map[string]bool // lower-case "host:port"

	retryWindow time.Duration // CONNECT dial (all attempts) ends after this long: 8 s, below Chromium's 10 s tunnel timeout
	retryBase   time.Duration // first backoff (default 250 ms, doubles, max 2 s)
	transport   *http.Transport

	tmu     sync.Mutex
	tunnels map[*tunnel]struct{}
	per     map[string]*targetStats // lower-case "host:port"
	events  []proxyEvent            // ring, newest last

	stats proxyStats
}

type tunnel struct{ down, up net.Conn }

type targetStats struct {
	Connects, DialErrors, DialRetries, ClientAborts, PlainHTTP, Active int64
	BytesUp, BytesDown                                                 atomic.Int64
	LastError                                                          string
	LastDialMs                                                         int64
}

// proxyEvent is one line of the diagnostics log: no credentials, no paths (CONNECT has none; plain http keeps only host).
type proxyEvent struct {
	AtMs    int64  `json:"at"`      // unix ms
	Method  string `json:"method"`  // CONNECT, GET, …
	Target  string `json:"target"`  // host:port
	Outcome string `json:"outcome"` // 407, 403, ok, dial-error, client-abort, closed, http
	Ms      int64  `json:"ms"`      // dial time (CONNECT) or request time
	Retries int    `json:"retries,omitempty"`
	Up      int64  `json:"up,omitempty"`
	Down    int64  `json:"down,omitempty"`
	Err     string `json:"err,omitempty"`
}

const proxyEventMax = 64

type proxyStats struct {
	Authorized  atomic.Int64 // requests that passed the credential check
	Unauthed    atomic.Int64 // 407 answers
	Forbidden   atomic.Int64 // 403 answers (not on the allowlist)
	Connects    atomic.Int64 // CONNECT tunnels opened
	PlainHTTP   atomic.Int64 // absolute-URI requests forwarded
	DialErrors  atomic.Int64 // 502 answers
	DialRetries atomic.Int64 // extra dial attempts of CONNECTs
	Aborts      atomic.Int64 // client went away while we dialed
	Closed      atomic.Int64 // tunnels closed by CloseTunnels
	LastTargetN atomic.Value // string: last allowed target
}

// newProxy listens on 127.0.0.1 with a random port and a random credential.
func newProxy(dial dialFunc) (*localProxy, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	p := &localProxy{user: "pf-" + randHex(4), pass: randHex(16), dial: dial, ln: ln, targets: map[string]bool{},
		retryWindow: 8 * time.Second, retryBase: 250 * time.Millisecond,
		tunnels: map[*tunnel]struct{}{}, per: map[string]*targetStats{}}
	transport := &http.Transport{
		DialContext:           func(ctx context.Context, network, addr string) (net.Conn, error) { return p.dial(ctx, network, addr) },
		Proxy:                 nil,
		ForceAttemptHTTP2:     false,
		MaxIdleConnsPerHost:   4,
		IdleConnTimeout:       60 * time.Second,
		ResponseHeaderTimeout: 0, // SSE and long polls
	}
	p.transport = transport
	p.rp = &httputil.ReverseProxy{
		Rewrite: func(r *httputil.ProxyRequest) {
			r.Out.URL = r.In.URL
			r.Out.Host = r.In.Host
			r.Out.Header.Del("Proxy-Authorization")
			r.Out.Header.Del("Proxy-Connection")
		},
		Transport:     transport,
		FlushInterval: -1,
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			if r.Context().Err() != nil {
				p.stats.Aborts.Add(1)
				p.event(proxyEvent{Method: r.Method, Target: r.URL.Host, Outcome: "client-abort"})
				return
			}
			p.stats.DialErrors.Add(1)
			p.event(proxyEvent{Method: r.Method, Target: r.URL.Host, Outcome: "upstream-error", Err: shortErr(err)})
			http.Error(w, "polyforge proxy: upstream error", http.StatusBadGateway)
		},
	}
	p.srv = &http.Server{Handler: p, ReadHeaderTimeout: 15 * time.Second}
	go p.srv.Serve(ln)
	return p, nil
}

// Addr is "127.0.0.1:<port>".
func (p *localProxy) Addr() string { return p.ln.Addr().String() }

// Credential returns the Basic user and password of this proxy instance.
func (p *localProxy) Credential() (string, string) { return p.user, p.pass }

// SetTargets replaces the allowlist. Entries are "host:port" (port required); case-insensitive.
func (p *localProxy) SetTargets(list []string) {
	m := make(map[string]bool, len(list))
	for _, t := range list {
		t = strings.ToLower(strings.TrimSpace(t))
		if t == "" {
			continue
		}
		if _, _, err := net.SplitHostPort(t); err != nil {
			continue
		}
		m[t] = true
	}
	p.mu.Lock()
	p.targets = m
	p.mu.Unlock()
}

func (p *localProxy) allowed(hostport string) bool {
	p.mu.RLock()
	defer p.mu.RUnlock()
	return p.targets[strings.ToLower(hostport)]
}

// Close stops the listener and open handlers.
func (p *localProxy) Close() error { return p.srv.Close() }

// StatsJSON is a snapshot of the counters (no secrets). "targets" has per host:port counters incl. live tunnel bytes.
func (p *localProxy) StatsJSON() string {
	last, _ := p.stats.LastTargetN.Load().(string)
	p.tmu.Lock()
	per := make(map[string]any, len(p.per))
	for k, t := range p.per {
		per[k] = map[string]any{"connects": t.Connects, "dialErrors": t.DialErrors, "dialRetries": t.DialRetries,
			"clientAborts": t.ClientAborts, "plainHttp": t.PlainHTTP, "active": t.Active, "bytesUp": t.BytesUp.Load(),
			"bytesDown": t.BytesDown.Load(), "lastError": t.LastError, "lastDialMs": t.LastDialMs}
	}
	active := len(p.tunnels)
	p.tmu.Unlock()
	b, _ := json.Marshal(map[string]any{
		"authorized": p.stats.Authorized.Load(), "unauthed407": p.stats.Unauthed.Load(),
		"forbidden403": p.stats.Forbidden.Load(), "connects": p.stats.Connects.Load(),
		"plainHttp": p.stats.PlainHTTP.Load(), "upstreamErrors": p.stats.DialErrors.Load(), "lastTarget": last,
		"dialRetries": p.stats.DialRetries.Load(), "clientAborts": p.stats.Aborts.Load(),
		"closedTunnels": p.stats.Closed.Load(), "activeTunnels": active, "targets": per,
	})
	return string(b)
}

// EventsJSON is the recent event log (oldest first, at most proxyEventMax; no secrets).
func (p *localProxy) EventsJSON() string {
	p.tmu.Lock()
	ev := append([]proxyEvent(nil), p.events...)
	p.tmu.Unlock()
	b, _ := json.Marshal(ev)
	return string(b)
}

// CloseTunnels closes every open CONNECT tunnel and idle upstream http connection; returns the number of tunnels.
func (p *localProxy) CloseTunnels(why string) int {
	p.tmu.Lock()
	ts := make([]*tunnel, 0, len(p.tunnels))
	for t := range p.tunnels {
		ts = append(ts, t)
	}
	p.tmu.Unlock()
	for _, t := range ts {
		t.down.Close()
		t.up.Close()
	}
	p.transport.CloseIdleConnections()
	p.stats.Closed.Add(int64(len(ts)))
	p.event(proxyEvent{Method: "-", Target: "*", Outcome: "closed", Err: fmt.Sprintf("%s: %d tunnels", why, len(ts))})
	return len(ts)
}

func (p *localProxy) target(hostport string) *targetStats {
	k := strings.ToLower(hostport)
	t := p.per[k]
	if t == nil {
		t = &targetStats{}
		p.per[k] = t
	}
	return t
}

func (p *localProxy) event(e proxyEvent) {
	e.AtMs = time.Now().UnixMilli()
	p.tmu.Lock()
	p.events = append(p.events, e)
	if len(p.events) > proxyEventMax {
		p.events = p.events[len(p.events)-proxyEventMax:]
	}
	p.tmu.Unlock()
}

func shortErr(err error) string {
	s := err.Error()
	if len(s) > 160 {
		s = s[:160]
	}
	return s
}

func (p *localProxy) authorized(r *http.Request) bool {
	h := r.Header.Get("Proxy-Authorization")
	const prefix = "Basic "
	if len(h) < len(prefix) || !strings.EqualFold(h[:len(prefix)], prefix) {
		return false
	}
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(h[len(prefix):]))
	if err != nil {
		return false
	}
	want := p.user + ":" + p.pass
	return subtle.ConstantTimeCompare(raw, []byte(want)) == 1
}

func (p *localProxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if !p.authorized(r) {
		p.stats.Unauthed.Add(1)
		p.event(proxyEvent{Method: r.Method, Target: r.Host, Outcome: "407"})
		w.Header().Set("Proxy-Authenticate", `Basic realm="polyforge"`)
		http.Error(w, "proxy authentication required", http.StatusProxyAuthRequired)
		return
	}
	p.stats.Authorized.Add(1)
	if r.Method == http.MethodConnect {
		p.connect(w, r)
		return
	}
	if r.URL == nil || !r.URL.IsAbs() || r.URL.Scheme != "http" {
		p.stats.Forbidden.Add(1)
		p.event(proxyEvent{Method: r.Method, Target: r.Host, Outcome: "403", Err: "not absolute http"})
		http.Error(w, "polyforge proxy: absolute http URI or CONNECT only", http.StatusForbidden)
		return
	}
	target := r.URL.Host
	if _, _, err := net.SplitHostPort(target); err != nil {
		target = net.JoinHostPort(r.URL.Hostname(), "80")
	}
	if !p.allowed(target) {
		p.stats.Forbidden.Add(1)
		p.event(proxyEvent{Method: r.Method, Target: target, Outcome: "403"})
		http.Error(w, "polyforge proxy: target not allowed", http.StatusForbidden)
		return
	}
	p.stats.PlainHTTP.Add(1)
	p.stats.LastTargetN.Store(target)
	p.tmu.Lock()
	p.target(target).PlainHTTP++
	p.tmu.Unlock()
	t0 := time.Now()
	p.rp.ServeHTTP(w, r)
	p.event(proxyEvent{Method: r.Method, Target: target, Outcome: "http", Ms: time.Since(t0).Milliseconds()})
}

// dialRetry dials target, retrying failed attempts with backoff until retryWindow has passed. aborted reports that
// the client went away (request context done) — not an upstream problem.
func (p *localProxy) dialRetry(r *http.Request, target string) (up net.Conn, retries int, aborted bool, err error) {
	start := time.Now()
	backoff := p.retryBase
	for {
		ctx, cancel := context.WithDeadline(r.Context(), start.Add(p.retryWindow))
		up, err = p.dial(ctx, "tcp", target)
		cancel()
		if err == nil {
			return up, retries, false, nil
		}
		if r.Context().Err() != nil {
			return nil, retries, true, err
		}
		left := p.retryWindow - time.Since(start)
		if left <= 0 {
			return nil, retries, false, err
		}
		select {
		case <-time.After(min(backoff, left)):
		case <-r.Context().Done():
			return nil, retries, true, err
		}
		retries++
		p.stats.DialRetries.Add(1)
		if backoff *= 2; backoff > 2*time.Second {
			backoff = 2 * time.Second
		}
	}
}

// countingWriter adds written bytes to a live counter (tunnel bytes are visible while the tunnel is open).
type countingWriter struct {
	w           io.Writer
	total, mine *atomic.Int64 // per target, per tunnel
}

func (c countingWriter) Write(b []byte) (int, error) {
	n, err := c.w.Write(b)
	c.total.Add(int64(n))
	c.mine.Add(int64(n))
	return n, err
}

func (p *localProxy) connect(w http.ResponseWriter, r *http.Request) {
	target := r.Host
	if _, _, err := net.SplitHostPort(target); err != nil || !p.allowed(target) {
		p.stats.Forbidden.Add(1)
		p.event(proxyEvent{Method: "CONNECT", Target: target, Outcome: "403"})
		http.Error(w, "polyforge proxy: target not allowed", http.StatusForbidden)
		return
	}
	t0 := time.Now()
	up, retries, aborted, err := p.dialRetry(r, target)
	ms := time.Since(t0).Milliseconds()
	p.tmu.Lock()
	ts := p.target(target)
	ts.DialRetries += int64(retries)
	ts.LastDialMs = ms
	switch {
	case err == nil:
	case aborted:
		ts.ClientAborts++
	default:
		ts.DialErrors++
		ts.LastError = shortErr(err)
	}
	p.tmu.Unlock()
	if err != nil {
		if aborted {
			p.stats.Aborts.Add(1)
			p.event(proxyEvent{Method: "CONNECT", Target: target, Outcome: "client-abort", Ms: ms, Retries: retries, Err: shortErr(err)})
			return
		}
		p.stats.DialErrors.Add(1)
		p.event(proxyEvent{Method: "CONNECT", Target: target, Outcome: "dial-error", Ms: ms, Retries: retries, Err: shortErr(err)})
		http.Error(w, "polyforge proxy: dial failed", http.StatusBadGateway)
		return
	}
	hj, ok := w.(http.Hijacker)
	if !ok {
		up.Close()
		http.Error(w, "polyforge proxy: no hijack", http.StatusInternalServerError)
		return
	}
	down, buf, err := hj.Hijack()
	if err != nil {
		up.Close()
		return
	}
	p.stats.Connects.Add(1)
	p.stats.LastTargetN.Store(target)
	tn := &tunnel{down: down, up: up}
	p.tmu.Lock()
	ts = p.target(target)
	ts.Connects++
	ts.Active++
	p.tunnels[tn] = struct{}{}
	p.tmu.Unlock()
	p.event(proxyEvent{Method: "CONNECT", Target: target, Outcome: "ok", Ms: ms, Retries: retries})
	var myUp, myDown atomic.Int64
	_, _ = down.Write([]byte("HTTP/1.1 200 Connection established\r\n\r\n"))
	done := make(chan struct{})
	go func() {
		defer close(done)
		// bytes the client already sent after the CONNECT head
		if n := buf.Reader.Buffered(); n > 0 {
			b, _ := buf.Reader.Peek(n)
			_, _ = countingWriter{up, &ts.BytesUp, &myUp}.Write(b)
		}
		_, _ = io.Copy(countingWriter{up, &ts.BytesUp, &myUp}, down)
		closeWrite(up)
	}()
	_, _ = io.Copy(countingWriter{down, &ts.BytesDown, &myDown}, up)
	closeWrite(down)
	select {
	case <-done:
	case <-time.After(5 * time.Second):
	}
	up.Close()
	down.Close()
	p.tmu.Lock()
	delete(p.tunnels, tn)
	ts.Active--
	p.tmu.Unlock()
	p.event(proxyEvent{Method: "CONNECT", Target: target, Outcome: "tunnel-end", Ms: time.Since(t0).Milliseconds(),
		Up: myUp.Load(), Down: myDown.Load()})
}

func closeWrite(c net.Conn) {
	type cw interface{ CloseWrite() error }
	if x, ok := c.(cw); ok {
		_ = x.CloseWrite()
		return
	}
	_ = c.Close()
}

func randHex(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b)
}

var errNoServer = errors.New("tsbridge: node not running")
