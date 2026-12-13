package server

import (
	"net/http"
	"testing"
)

func TestDevReleaseNotMounted(t *testing.T) {
	e := newSrvEnv(t)
	for _, method := range []string{http.MethodGet, http.MethodHead} {
		for _, path := range []string{"eligibility", "manifest/fixture", "artifact/fixture"} {
			endpoint := "/api/v1/release/dev/" + path
			for _, key := range []string{e.key, ""} {
				if code, body := e.doRaw(t, method, endpoint, key, nil, nil); code != http.StatusNotFound {
					t.Errorf("%s %s (key %v): %d %s, want 404", method, endpoint, key != "", code, body)
				}
			}
		}
	}
}
