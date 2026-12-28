package tsbridge

// Not through the local proxy: Android's HttpURLConnection does not send a proxy credential on an https CONNECT.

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
	"sync/atomic"
	"time"
)

var fetchRoots *x509.CertPool

var fetchDial dialFunc = dialTailnet

const fetchRetryBase, fetchRetryMax = 250 * time.Millisecond, 2 * time.Second

const fetchMax = 64 << 10

type fetchReply struct {
	Status  int                 `json:"status,omitempty"`
	Headers map[string][]string `json:"headers,omitempty"`
	Body    string              `json:"body,omitempty"`
	Kind    string              `json:"kind,omitempty"`
	Error   string              `json:"error,omitempty"`
}

// Never a Go error (gomobile): the reply is JSON.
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
	var lastDial atomic.Value
	tr := &http.Transport{
		DialContext:       dialRetrying(ctx, &lastDial),
		TLSClientConfig:   &tls.Config{RootCAs: fetchRoots, MinVersion: tls.VersionTLS12},
		ForceAttemptHTTP2: false,
		DisableKeepAlives: true,
	}
	defer tr.CloseIdleConnections()
	cl := &http.Client{Transport: tr, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := cl.Do(req)
	if err != nil {
		msg := shortErr(err)
		if d, _ := lastDial.Load().(string); d != "" && !strings.Contains(msg, d) {
			msg += " (last dial: " + d + ")"
		}
		return fetchReply{Kind: classify(err), Error: msg}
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

func dialRetrying(stop context.Context, last *atomic.Value) dialFunc {
	return func(dialCtx context.Context, network, addr string) (net.Conn, error) {
		ctx, cancel := context.WithCancel(dialCtx)
		defer cancel()
		// net/http hands DialContext a context without the request's deadline: stop is what bounds the retrying.
		defer context.AfterFunc(stop, cancel)()
		pause := fetchRetryBase
		for {
			c, err := fetchDial(ctx, network, addr)
			if err == nil {
				return c, nil
			}
			last.Store(shortErr(err))
			if ctx.Err() != nil {
				return nil, err
			}
			select {
			case <-time.After(pause):
			case <-ctx.Done():
				return nil, err
			}
			pause = min(pause*2, fetchRetryMax)
		}
	}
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
