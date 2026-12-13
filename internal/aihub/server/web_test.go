package server

import (
	"encoding/base64"
	"io"
	"net/http"
	"testing"
)

func webReq(t *testing.T, e *srvEnv, method, path, authz string) (int, http.Header, string) {
	t.Helper()
	req, err := http.NewRequest(method, e.ts.URL+path, nil)
	if err != nil {
		t.Fatal(err)
	}
	if authz != "" {
		req.Header.Set("Authorization", authz)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read %s %s: %v", method, path, err)
	}
	return resp.StatusCode, resp.Header, string(raw)
}

func webBasic(user, pass string) string {
	return "Basic " + base64.StdEncoding.EncodeToString([]byte(user+":"+pass))
}

func TestConsolePathsAnswerLikeUnknownPaths(t *testing.T) {
	e := newSrvEnv(t)
	refCode, refH, refBody := webReq(t, e, "GET", "/w105-nope", webBasic("u", e.key))
	if refCode != http.StatusNotFound {
		t.Fatalf("unknown path = %d, want 404", refCode)
	}
	for _, p := range []string{"/view", "/view/", "/view/alpha", "/view/alpha/mem_1", "/web", "/web/", "/web/api/context", "/web/assets/app.js"} {
		code, h, body := webReq(t, e, "GET", p, webBasic("u", e.key))
		if code >= 300 && code < 400 {
			t.Fatalf("GET %s = %d Location %q: the old prefix must not redirect", p, code, h.Get("Location"))
		}
		if code != refCode || body != refBody {
			t.Fatalf("GET %s = %d %.100q; unknown path = %d %.100q: must be identical", p, code, body, refCode, refBody)
		}
		if h.Get("Content-Type") != refH.Get("Content-Type") {
			t.Fatalf("GET %s content type %q != %q", p, h.Get("Content-Type"), refH.Get("Content-Type"))
		}
	}
}
