package tsbridge

// Fetch is the native client's way to a tailnet host (the shell's HostApi: probe, claim, device login; plan §2.7.2
// step 7). It dials through the node itself instead of the local proxy: Android's HttpURLConnection does not send a
// proxy credential on an https CONNECT (Redroid E2E: one 407, then IOException), and the WebView-only proxy keeps its
// one job. The same allowlist applies, TLS is verified here against the system roots (end to end, as the WebView does),
// redirects are not followed, the reply is capped at 64 KiB. The result is JSON, never a Go error (gomobile).

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// fetchRoots overrides the system roots (tests only; nil = system roots, SSL_CERT_FILE via SetRootsFile on Redroid).
var fetchRoots *x509.CertPool

const fetchMax = 64 << 10

type fetchReply struct {
	Status  int                 `json:"status,omitempty"`
	Headers map[string][]string `json:"headers,omitempty"`
	Body    string              `json:"body,omitempty"`
	// Kind of failure: "refused" (not allowed / bad URL), "tls", "timeout", "unreachable", "too-large".
	Kind  string `json:"kind,omitempty"`
	Error string `json:"error,omitempty"`
}

// Fetch sends one request to an allowlisted tailnet host:port. headersJSON is {"Name":"value",…}. Returns fetchReply
// as JSON.
func Fetch(method, rawURL, headersJSON string, body []byte, timeoutMs int64) string {
	return fetch(method, rawURL, headersJSON, body, timeoutMs).json()
}

func (r fetchReply) json() string {
	b, _ := json.Marshal(r)
	return string(b)
}

func fetch(method, rawURL, headersJSON string, body []byte, timeoutMs int64) fetchReply {
	u, err := url.Parse(rawURL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.User != nil || u.Host == "" {
		return fetchReply{Kind: "refused", Error: "only http(s) URLs without credentials"}
	}
	port := u.Port()
	if port == "" {
		port = map[string]string{"http": "80", "https": "443"}[u.Scheme]
	}
	target := net.JoinHostPort(u.Hostname(), port)
	mu.Lock()
	p := proxy
	mu.Unlock()
	if p == nil || !p.allowed(target) {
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
		DialContext:       dialTailnet,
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

func classify(err error) string {
	var cv *tls.CertificateVerificationError
	var rec tls.RecordHeaderError
	var ua x509.UnknownAuthorityError
	var hn x509.HostnameError
	var ci x509.CertificateInvalidError
	switch {
	case errors.As(err, &cv), errors.As(err, &rec), errors.As(err, &ua), errors.As(err, &hn), errors.As(err, &ci):
		return "tls"
	case errors.Is(err, context.DeadlineExceeded):
		return "timeout"
	}
	var ne net.Error
	if errors.As(err, &ne) && ne.Timeout() {
		return "timeout"
	}
	return "unreachable"
}
