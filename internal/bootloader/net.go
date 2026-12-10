package bootloader

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
)

// The proxy variables are read the way Node's http(s).Agent `proxyEnv` reads
// them, as stage 1 does (launcher/segfetch.mjs): https_proxy then HTTPS_PROXY for
// https: targets, http_proxy then HTTP_PROXY for http: ones; a proxy URL that is
// not http(s) is ignored; no_proxy, else NO_PROXY, lists `*`, host, host:port,
// `.suffix`, `*.suffix` and IPv4 ranges that go directly. Unlike Go's own
// ProxyFromEnvironment, loopback targets are proxied too.

type proxyConfig struct {
	url    *url.URL
	bypass []string
}

var errProxyInvalid = errors.New("download-proxy-invalid")

func firstSet(names ...string) string {
	for _, n := range names {
		if v := os.Getenv(n); v != "" {
			return v
		}
	}
	return ""
}

// proxyFor is the proxy of a scheme's requests, nil for none; an unparseable one
// is errProxyInvalid (its text, which may carry user:pass, is never shown).
func proxyFor(scheme string) (*proxyConfig, error) {
	raw := firstSet("http_proxy", "HTTP_PROXY")
	if scheme == "https" {
		raw = firstSet("https_proxy", "HTTPS_PROXY")
	}
	if raw == "" {
		return nil, nil
	}
	if strings.ContainsAny(raw, "\r\n") {
		return nil, errProxyInvalid
	}
	if !strings.HasPrefix(raw, "http://") && !strings.HasPrefix(raw, "https://") {
		return nil, nil
	}
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" || strings.ContainsAny(u.Host, " \t") {
		return nil, errProxyInvalid
	}
	if p := u.Port(); p != "" {
		if n, err := strconv.Atoi(p); err != nil || n > 65535 {
			return nil, errProxyInvalid
		}
	}
	cfg := &proxyConfig{url: u}
	if list := firstSet("no_proxy", "NO_PROXY"); list != "" {
		for _, entry := range strings.Split(list, ",") {
			cfg.bypass = append(cfg.bypass, strings.ToLower(strings.TrimSpace(entry)))
		}
	}
	return cfg, nil
}

func ipv4(s string) (uint32, bool) {
	ip := net.ParseIP(s)
	if ip == nil || ip.To4() == nil || strings.Contains(s, ":") {
		return 0, false
	}
	b := ip.To4()
	return uint32(b[0])<<24 | uint32(b[1])<<16 | uint32(b[2])<<8 | uint32(b[3]), true
}

// direct reports whether a NO_PROXY entry matches host (and the URL's own port).
func (p *proxyConfig) direct(target *url.URL) bool {
	host := strings.ToLower(target.Hostname())
	withPort := host
	if target.Port() != "" {
		withPort = host + ":" + target.Port()
	}
	for _, entry := range p.bypass {
		switch {
		case entry == "*", entry == host, entry == withPort:
			return true
		case strings.HasPrefix(entry, ".") && (host == entry[1:] || strings.HasSuffix(host, entry)):
			return true
		case strings.HasPrefix(entry, "*.") && strings.HasSuffix(host, entry[1:]):
			return true
		}
		if from, to, ok := strings.Cut(entry, "-"); ok {
			to, _, _ = strings.Cut(to, "-")
			h, okH := ipv4(host)
			a, okA := ipv4(strings.TrimSpace(from))
			b, okB := ipv4(strings.TrimSpace(to))
			if okH && okA && okB && h >= a && h <= b {
				return true
			}
		}
	}
	return false
}

// proxyRefusal is a proxy's final answer to a CONNECT tunnel.
type proxyRefusal struct{ status int }

func (e *proxyRefusal) Error() string { return fmt.Sprintf("proxy refused the tunnel: %d", e.status) }

// finalStatus: a 4xx other than 408 and 429 will not change on a retry.
func finalStatus(code int) bool { return code >= 400 && code < 500 && code != 408 && code != 429 }

// newClient is one HTTP/1.1 client whose every request is its own TCP connection
// (through a proxy: its own tunnel) and never follows a redirect.
func newClient() (*http.Client, error) {
	configs := map[string]*proxyConfig{}
	for _, scheme := range []string{"http", "https"} {
		cfg, err := proxyFor(scheme)
		if err != nil {
			return nil, err
		}
		configs[scheme] = cfg
	}
	transport := &http.Transport{
		Proxy: func(r *http.Request) (*url.URL, error) {
			cfg := configs[r.URL.Scheme]
			if cfg == nil || cfg.direct(r.URL) {
				return nil, nil
			}
			return cfg.url, nil
		},
		OnProxyConnectResponse: func(_ context.Context, _ *url.URL, _ *http.Request, res *http.Response) error {
			if res.StatusCode != http.StatusOK {
				return &proxyRefusal{res.StatusCode}
			}
			return nil
		},
		DialContext:        (&net.Dialer{Timeout: 30 * time.Second}).DialContext,
		DisableKeepAlives:  true,
		DisableCompression: true,
		ForceAttemptHTTP2:  false,
		TLSNextProto:       map[string]func(string, *tls.Conn) http.RoundTripper{},
		TLSClientConfig:    &tls.Config{NextProtos: []string{"http/1.1"}},
	}
	return &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}, nil
}

// refusedByProxy: the proxy refused the CONNECT tunnel with a final 4xx (407 above all).
func refusedByProxy(err error) bool {
	var r *proxyRefusal
	return errors.As(err, &r) && finalStatus(r.status)
}
