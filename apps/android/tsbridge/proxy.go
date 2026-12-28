package tsbridge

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

type dialFunc func(ctx context.Context, network, addr string) (net.Conn, error)

type localProxy struct {
	user, pass string
	dial       dialFunc
	ln         net.Listener
	srv        *http.Server
	rp         *httputil.ReverseProxy

	mu      sync.RWMutex
	targets map[string]bool

	retryWindow time.Duration // below Chromium's 10 s tunnel timeout
	retryBase   time.Duration
	transport   *http.Transport

	tmu     sync.Mutex
	tunnels map[*tunnel]struct{}
	per     map[string]*targetStats
	events  []proxyEvent

	stats proxyStats
}

type tunnel struct{ down, up net.Conn }

type targetStats struct {
	Connects, DialErrors, DialRetries, ClientAborts, PlainHTTP, Active int64
	BytesUp, BytesDown                                                 atomic.Int64
	LastError                                                          string
	LastDialMs                                                         int64
}

type proxyEvent struct {
	AtMs    int64  `json:"at"`
	Method  string `json:"method"`
	Target  string `json:"target"`
	Outcome string `json:"outcome"`
	Ms      int64  `json:"ms"`
	Retries int    `json:"retries,omitempty"`
	Up      int64  `json:"up,omitempty"`
	Down    int64  `json:"down,omitempty"`
	Err     string `json:"err,omitempty"`
}

const proxyEventMax = 64

type proxyStats struct {
	Authorized  atomic.Int64
	Unauthed    atomic.Int64
	Forbidden   atomic.Int64
	Connects    atomic.Int64
	PlainHTTP   atomic.Int64
	DialErrors  atomic.Int64
	DialRetries atomic.Int64
	Aborts      atomic.Int64
	Closed      atomic.Int64
	LastTargetN atomic.Value
}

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
		ResponseHeaderTimeout: 0,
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

func (p *localProxy) Addr() string { return p.ln.Addr().String() }

func (p *localProxy) Credential() (string, string) { return p.user, p.pass }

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

func (p *localProxy) Close() error { return p.srv.Close() }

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

func (p *localProxy) EventsJSON() string {
	p.tmu.Lock()
	ev := append([]proxyEvent(nil), p.events...)
	p.tmu.Unlock()
	b, _ := json.Marshal(ev)
	return string(b)
}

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

type countingWriter struct {
	w           io.Writer
	total, mine *atomic.Int64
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
