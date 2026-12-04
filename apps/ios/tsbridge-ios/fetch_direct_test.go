//go:build !android

package tsbridge

// Loopback-only tests of FetchDirect (run under `unshare -n` with lo up; V/ios/scripts/check-tsbridge-ios.sh).

import (
	"crypto/x509"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func directReply(t *testing.T, s string) fetchReply {
	t.Helper()
	var r fetchReply
	if err := json.Unmarshal([]byte(s), &r); err != nil {
		t.Fatalf("bad JSON %q: %v", s, err)
	}
	return r
}

func TestFetchDirectAllowlistedHost(t *testing.T) {
	var gotCookie, gotOrigin, gotBody string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/devices/login":
			gotCookie, gotOrigin = r.Header.Get("Cookie"), r.Header.Get("Origin")
			b, _ := io.ReadAll(r.Body)
			gotBody = string(b)
			w.Header().Add("Set-Cookie", "pi_web_session=abc; HttpOnly; SameSite=Strict; Path=/")
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(200)
			io.WriteString(w, `{"ok":true}`)
		case "/redirect":
			http.Redirect(w, r, "http://elsewhere.example/", http.StatusFound)
		case "/big":
			io.WriteString(w, strings.Repeat("x", fetchMax+1))
		case "/slow":
			time.Sleep(500 * time.Millisecond)
		}
	}))
	defer srv.Close()
	hostport := strings.TrimPrefix(srv.URL, "http://")
	SetDirectTargets(" , not-a-target, " + strings.ToUpper(hostport))
	t.Cleanup(func() { SetDirectTargets("") })

	r := directReply(t, FetchDirect("POST", srv.URL+"/api/devices/login", `{"Cookie":"pi_web_session=old","Content-Type":"application/json"}`, []byte(`{"deviceId":"x"}`), 5000))
	if r.Kind != "" || r.Status != 200 || r.Body != `{"ok":true}` {
		t.Fatalf("reply %+v", r)
	}
	if got := r.Headers["set-cookie"]; len(got) != 1 || !strings.HasPrefix(got[0], "pi_web_session=abc") {
		t.Fatalf("set-cookie %v (header names must be lowercase)", r.Headers)
	}
	if gotCookie != "pi_web_session=old" || gotOrigin != "" || gotBody != `{"deviceId":"x"}` {
		t.Fatalf("request: cookie %q origin %q body %q", gotCookie, gotOrigin, gotBody)
	}
	if r := directReply(t, FetchDirect("GET", srv.URL+"/redirect", "", nil, 5000)); r.Status != http.StatusFound {
		t.Fatalf("redirect followed: %+v", r)
	}
	if r := directReply(t, FetchDirect("GET", srv.URL+"/big", "", nil, 5000)); r.Kind != "too-large" {
		t.Fatalf("big: %+v", r)
	}
	if r := directReply(t, FetchDirect("GET", srv.URL+"/slow", "", nil, 100)); r.Kind != "timeout" {
		t.Fatalf("slow: %+v", r)
	}
}

func TestFetchDirectRefusals(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { t.Errorf("reached %s", r.URL) }))
	defer srv.Close()
	SetDirectTargets("127.0.0.1:1")
	t.Cleanup(func() { SetDirectTargets("") })
	for _, u := range []string{srv.URL + "/api/web-auth", "ftp://127.0.0.1:1/", "http://u:p@127.0.0.1:1/", "not a url"} {
		if r := directReply(t, FetchDirect("GET", u, "", nil, 1000)); r.Kind != "refused" {
			t.Fatalf("%s: %+v", u, r)
		}
	}
	if r := directReply(t, FetchDirect("GET", "http://127.0.0.1:1/", "not json", nil, 1000)); r.Kind != "refused" {
		t.Fatalf("bad headers: %+v", r)
	}
	if r := directReply(t, FetchDirect("GET", "http://127.0.0.1:1/", "", nil, 1000)); r.Kind != "unreachable" {
		t.Fatalf("closed port: %+v", r)
	}
}

func TestFetchDirectVerifiesTLS(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, `{}`) }))
	defer srv.Close()
	SetDirectTargets(strings.TrimPrefix(srv.URL, "https://"))
	t.Cleanup(func() { SetDirectTargets(""); fetchRoots = nil })
	fetchRoots = x509.NewCertPool() // trusts nothing
	if r := directReply(t, FetchDirect("GET", srv.URL+"/", "", nil, 5000)); r.Kind != "tls" {
		t.Fatalf("untrusted certificate accepted: %+v", r)
	}
	fetchRoots = x509.NewCertPool()
	fetchRoots.AddCert(srv.Certificate())
	if r := directReply(t, FetchDirect("GET", srv.URL+"/", "", nil, 5000)); r.Status != 200 {
		t.Fatalf("trusted: %+v", r)
	}
}
