// carries: apps/station/src/engine/connect.ts, packages/workitem/src/jobs/laneclaim.ts

package test

import (
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func submitCapsule(d *v1Daemon, wi string) string {
	return filepath.Join(d.dataDir, "cells", "default", "capsules", wi)
}

// Hold the first claim before forwarding it, not its response. This keeps
// both submit prechecks ahead of either host's real AIHub CAS.
type submitClaimBarrier struct {
	url     string
	arm     func()
	arrived chan string
	release func()
}

func holdFirstClaim(t *testing.T, inst *v1Install) submitClaimBarrier {
	t.Helper()
	target, err := url.Parse(inst.url)
	if err != nil {
		t.Fatal(err)
	}
	proxy := &httputil.ReverseProxy{Rewrite: func(r *httputil.ProxyRequest) { r.SetURL(target) }}
	arrived := make(chan string, 1)
	resume := make(chan struct{})
	release := sync.OnceFunc(func() { close(resume) })
	var armed atomic.Bool
	var first sync.Once
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if armed.Load() && isSessionEndpoint(r) {
			first.Do(func() {
				arrived <- r.URL.Path
				select {
				case <-resume:
				case <-r.Context().Done():
				}
			})
		}
		proxy.ServeHTTP(w, r)
	}))
	t.Cleanup(server.Close)
	t.Cleanup(release)
	return submitClaimBarrier{server.URL, func() { armed.Store(true) }, arrived, release}
}

func (b submitClaimBarrier) wait(t *testing.T, wi string, deadline time.Time) {
	t.Helper()
	select {
	case path := <-b.arrived:
		if path != "/api/v1/work-items/"+wi+"/claim" {
			t.Fatalf("unexpected claim: %s, want %s", path, wi)
		}
	case <-time.After(time.Until(deadline)):
		t.Fatalf("project butler never reached AIHub claim for %s", wi)
	}
}
