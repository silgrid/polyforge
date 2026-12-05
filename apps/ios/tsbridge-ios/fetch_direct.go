//go:build !android

package tsbridge

// iOS overlay of the shared tsbridge package (V/android/tsbridge): staged next to it by V/ios/scripts/stage-tsbridge.sh,
// never part of the Android build (!android; AND4 owns V/android). Move it into tsbridge/ once both apps are stable
// (V/ios/README.md §tsbridge).
//
// FetchDirect is the iPhone app's native client for hosts the embedded node does not carry: direct IP/LAN hosts, and
// every host in the 「使用 iPhone 上的 Tailscale App」 mode (plan-ios §2.6, I5). App Transport Security only allows plain
// http inside WKWebView (NSAllowsArbitraryLoadsInWebContent); it does not apply to Go's own sockets, so the pairing,
// device-login and probe requests go through here on the system network. The same rules as Fetch (fetch.go): only
// allowlisted host:ports (SetDirectTargets, the shell's host list), TLS verified against the system roots, no
// redirects followed, no proxy, the reply capped at 64 KiB, the result JSON and never a Go error (gomobile).

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

var (
	directMu      sync.RWMutex
	directTargets = map[string]bool{}
	// directDial is replaced in tests only.
	directDial = (&net.Dialer{Timeout: 10 * time.Second, KeepAlive: -1}).DialContext
)

// SetDirectTargets sets FetchDirect's allowlist: comma-separated "host:port" (IPv6 in brackets).
func SetDirectTargets(csv string) {
	m := map[string]bool{}
	for _, t := range strings.Split(csv, ",") {
		t = strings.ToLower(strings.TrimSpace(t))
		if t == "" {
			continue
		}
		if _, _, err := net.SplitHostPort(t); err != nil {
			continue
		}
		m[t] = true
	}
	directMu.Lock()
	directTargets = m
	directMu.Unlock()
}

func directAllowed(hostport string) bool {
	directMu.RLock()
	defer directMu.RUnlock()
	return directTargets[strings.ToLower(hostport)]
}

// FetchDirect sends one request to an allowlisted host:port over the system network. headersJSON is
// {"Name":"value",…}. Returns fetchReply as JSON (fetch.go: status/headers/body, or kind/error).
func FetchDirect(method, rawURL, headersJSON string, body []byte, timeoutMs int64) string {
	return fetchDirect(method, rawURL, headersJSON, body, timeoutMs).json()
}

func fetchDirect(method, rawURL, headersJSON string, body []byte, timeoutMs int64) fetchReply {
	u, err := url.Parse(rawURL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.User != nil || u.Host == "" {
		return fetchReply{Kind: "refused", Error: "only http(s) URLs without credentials"}
	}
	port := u.Port()
	if port == "" {
		port = map[string]string{"http": "80", "https": "443"}[u.Scheme]
	}
	if !directAllowed(net.JoinHostPort(u.Hostname(), port)) {
		return fetchReply{Kind: "refused", Error: "target not allowed"}
	}
	var hdr map[string]string
	if headersJSON != "" {
		if err := json.Unmarshal([]byte(headersJSON), &hdr); err != nil {
			return fetchReply{Kind: "refused", Error: "bad headers"}
		}
	}
	if timeoutMs <= 0 {
		timeoutMs = 10_000
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(timeoutMs)*time.Millisecond)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, method, rawURL, bytes.NewReader(body))
	if err != nil {
		return fetchReply{Kind: "refused", Error: shortErr(err)}
	}
	if body == nil {
		req.Body = http.NoBody
	}
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	tr := &http.Transport{
		Proxy:             nil, // never a system or environment proxy
		DialContext:       directDial,
		TLSClientConfig:   &tls.Config{RootCAs: fetchRoots, MinVersion: tls.VersionTLS12},
		ForceAttemptHTTP2: false,
		DisableKeepAlives: true,
	}
	defer tr.CloseIdleConnections()
	cl := &http.Client{Transport: tr, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := cl.Do(req)
	if err != nil {
		return fetchReply{Kind: classify(err), Error: shortErr(err)}
	}
	defer res.Body.Close()
	b, err := io.ReadAll(io.LimitReader(res.Body, fetchMax+1))
	if err != nil {
		return fetchReply{Kind: classify(err), Error: shortErr(err)}
	}
	if len(b) > fetchMax {
		return fetchReply{Kind: "too-large", Error: "reply too large"}
	}
	h := map[string][]string{}
	for k, v := range res.Header {
		h[strings.ToLower(k)] = v
	}
	return fetchReply{Status: res.StatusCode, Headers: h, Body: string(b)}
}
