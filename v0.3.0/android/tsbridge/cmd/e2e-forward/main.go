// Command e2e-forward is the Redroid end-to-end test's stand-in for `tailscale serve` in front of a real V station
// (S9 E2E, e2e/run_e2e_ts.py): a tsnet node on the private Headscale tailnet that forwards http on :80 to the station,
// keeping the Host header (the station's primary origin is then the tailnet name). With -allow-login it applies the
// station's D2 rule itself (V/workstation/service/origins.ts remoteRefusal): a caller whose Tailscale login (WhoIs) is
// not that login gets the station's 403 and its sentence, as `tailscale serve` + D2 do for the remote origin.
// With -tls-cert/-tls-key it serves https on :443 instead (as `tailscale serve` does for a ts.net name: the WebView then
// reaches it through the app's CONNECT tunnels), and -rate-file makes it a slow phone link (ANDLOAD, e2e/run_e2e_slow.py).
// Test tooling only: never used against a real tailnet.
package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"flag"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"tailscale.com/tsnet"
)

// remoteRefused is V/workstation/service/origins.ts remoteRefused, verbatim.
const remoteRefused = "对外访问只放行此主机登录的 Tailscale 账号。请用该账号的设备打开，或在主机的「设置 → 常规 → 对外访问」中放宽为 tailnet 所有成员。"

// remoteReconnecting is V/workstation/service/station.ts remoteReconnecting, verbatim.
const remoteReconnecting = "主机正在重新连接 Tailscale，请稍后重试。"

func main() {
	dir := flag.String("dir", "/tmp/e2e-forward", "tsnet state dir")
	hostname := flag.String("hostname", "station", "tailnet hostname")
	control := flag.String("control", "", "control URL (Headscale)")
	target := flag.String("to", "", "station base URL, e.g. http://172.31.226.1:30192")
	allow := flag.String("allow-login", "", "D2: only this Tailscale login passes (empty = no check)")
	// While this file exists every request gets the station's 503 remote-reconnecting with Retry-After 2
	// (V/workstation/service/station.ts, 对外访问 reconnecting during a version switch): AND4's retry E2E.
	unavailable := flag.String("unavailable-file", "", "answer 503 remote-reconnecting while this file exists")
	// ANDLOAD: the owner's phone loaded the host page at 12–25 KB/s. While this file holds N > 0, every response body
	// goes out at N bytes/s in total (all connections share one budget, like one radio link); N = 0 holds every body
	// (a stalled link); no file or an empty one: full speed. Read again every 250 ms, so a test changes it mid-load.
	rateFile := flag.String("rate-file", "", "response bytes per second, shared by all connections (see above)")
	certFile := flag.String("tls-cert", "", "serve https on :443 with this certificate (PEM) instead of http on :80")
	keyFile := flag.String("tls-key", "", "the certificate's key (PEM)")
	// A dev.27 host sends its page uncompressed (1.8 MB before the first screen); the station compresses since dev.28.
	identity := flag.Bool("identity", false, "ask the station for uncompressed bodies (drop Accept-Encoding), as a dev.27 host")
	flag.Parse()
	to, err := url.Parse(*target)
	if err != nil || to.Host == "" {
		log.Fatalf("-to: %v", err)
	}
	s := &tsnet.Server{Dir: *dir, Hostname: *hostname, ControlURL: *control, AuthKey: os.Getenv("TS_AUTHKEY"), Logf: func(string, ...any) {}}
	defer s.Close()
	lc, err := s.LocalClient()
	if err != nil {
		log.Fatal(err)
	}
	rp := &httputil.ReverseProxy{
		Rewrite: func(r *httputil.ProxyRequest) {
			r.SetURL(to)
			r.Out.Host = r.In.Host // the station matches its origin by Host
			if *identity {
				r.Out.Header.Del("Accept-Encoding")
			}
		},
		FlushInterval: -1, // SSE
	}
	var ln net.Listener
	if *certFile != "" {
		cert, err := tls.LoadX509KeyPair(*certFile, *keyFile)
		if err != nil {
			log.Fatalf("-tls-cert: %v", err)
		}
		raw, err := s.Listen("tcp", ":443")
		if err != nil {
			log.Fatal(err)
		}
		ln = tls.NewListener(raw, &tls.Config{Certificates: []tls.Certificate{cert}, NextProtos: []string{"http/1.1"}})
	} else if ln, err = s.Listen("tcp", ":80"); err != nil {
		log.Fatal(err)
	}
	link := &slowLink{file: *rateFile}
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if *rateFile != "" {
			w = &slowWriter{ResponseWriter: w, link: link, done: r.Context().Done()}
		}
		login := "?"
		if who, err := lc.WhoIs(r.Context(), r.RemoteAddr); err == nil && who.UserProfile != nil {
			login = who.UserProfile.LoginName
		}
		if *unavailable != "" {
			if _, err := os.Stat(*unavailable); err == nil {
				log.Printf("503 unavailable %s %s", r.Method, r.URL.Path)
				w.Header().Set("Content-Type", "application/json; charset=utf-8")
				w.Header().Set("Retry-After", "2")
				w.WriteHeader(http.StatusServiceUnavailable)
				json.NewEncoder(w).Encode(map[string]string{"error": remoteReconnecting, "code": "remote-reconnecting"})
				return
			}
		}
		if *allow != "" && login != *allow {
			log.Printf("D2 refused %s %s login=%s", r.Method, r.URL.Path, login)
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			w.WriteHeader(http.StatusForbidden)
			json.NewEncoder(w).Encode(map[string]string{"error": remoteRefused})
			return
		}
		log.Printf("%s %s host=%s login=%s", r.Method, r.URL.Path, r.Host, login)
		rp.ServeHTTP(w, r)
	})
	if st, err := s.Up(context.Background()); err == nil {
		log.Printf("running: %s %v", st.Self.DNSName, st.TailscaleIPs)
	}
	log.Fatal(http.Serve(ln, h))
}

// slowLink is the shared budget of -rate-file: a byte at a time slot, one queue for all connections.
type slowLink struct {
	file   string
	mu     sync.Mutex
	next   time.Time // when the link is free again
	read   time.Time
	rateBs int // < 0: no limit
}

// rate is the current N of the rate file (-1: no limit), read at most every 250 ms.
func (l *slowLink) rate() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	if time.Since(l.read) > 250*time.Millisecond {
		l.read = time.Now()
		l.rateBs = -1
		if b, err := os.ReadFile(l.file); err == nil {
			if n, err := strconv.Atoi(strings.TrimSpace(string(b))); err == nil && n >= 0 {
				l.rateBs = n
			}
		}
	}
	return l.rateBs
}

// reserve books n bytes at rate on the link and returns when they may go out.
func (l *slowLink) reserve(n, rate int) time.Time {
	l.mu.Lock()
	defer l.mu.Unlock()
	if now := time.Now(); l.next.Before(now) {
		l.next = now
	}
	l.next = l.next.Add(time.Duration(n) * time.Second / time.Duration(rate))
	return l.next
}

// slowWriter sends a response body through the slow link in 1 KiB pieces, flushing each (the client sees bytes trickle).
type slowWriter struct {
	http.ResponseWriter
	link *slowLink
	done <-chan struct{}
}

func (w *slowWriter) Write(p []byte) (int, error) {
	sent := 0
	for len(p) > 0 {
		rate := w.link.rate()
		if rate < 0 {
			n, err := w.ResponseWriter.Write(p)
			return sent + n, err
		}
		var wait time.Duration
		chunk := min(len(p), 1024)
		if rate == 0 {
			wait, chunk = 250*time.Millisecond, 0
		} else {
			wait = time.Until(w.link.reserve(chunk, rate))
		}
		select {
		case <-time.After(wait):
		case <-w.done:
			return sent, context.Canceled
		}
		if chunk == 0 {
			continue
		}
		n, err := w.ResponseWriter.Write(p[:chunk])
		sent += n
		if err != nil {
			return sent, err
		}
		w.Flush()
		p = p[chunk:]
	}
	return sent, nil
}

func (w *slowWriter) Flush() {
	if f, ok := w.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}
