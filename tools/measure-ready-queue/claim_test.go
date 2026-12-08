package main

import (
	"strings"
	"testing"
	"time"
)

// smallShape keeps the test quick while every hold still occurs: in-flight
// work items take components, a foundational ready one shares some, and
// the cap is reachable.
var smallShape = claimShape{total: 60, ready: 12, running: 2, wrapping: 1, paused: 1, maxRunning: 8, reposPerScale: 1, others: 1}

func TestClaimQueriesAgreeWithTheModelAndTheClaim(t *testing.T) {
	done := make(chan struct{})
	go func() {
		defer close(done)
		rep, err := measureClaim(t.TempDir(), smallShape, 2, 256, 48, claimOptions{})
		if err != nil {
			t.Error(err)
			return
		}
		for _, l := range rep.lines {
			if l.mismatches > 0 {
				t.Errorf("%s disagrees on %d of %d samples", l.name, l.mismatches, l.samples)
			}
		}
		if rep.outcomes["component"] == 0 || rep.outcomes["free"] == 0 {
			t.Errorf("the seed should both hold and free some claims: %v", rep.outcomes)
		}
		if len(rep.lines) != 1+len(claimQueries) {
			t.Errorf("lines %d, want the claim read and %d queries", len(rep.lines), len(claimQueries))
		}
	}()
	select {
	case <-done:
	case <-time.After(2 * time.Minute):
		t.Fatal("timeout")
	}
}

// A formulation that answers other rows than the model must show as a
// disagreement, or "agrees" proves nothing.
func TestClaimQueryDisagreementIsReported(t *testing.T) {
	saved := claimQueries[0].sql
	claimQueries[0].sql = strings.Replace(saved, "'running','wrapping','paused'", "'running'", 1)
	defer func() { claimQueries[0].sql = saved }()
	done := make(chan struct{})
	go func() {
		defer close(done)
		rep, err := measureClaim(t.TempDir(), smallShape, 2, 256, 48, claimOptions{index: true})
		if err != nil {
			t.Error(err)
			return
		}
		if rep.lines[1].name != "component taken" || rep.lines[1].mismatches == 0 {
			t.Errorf("a query that drops wrapping and paused work items still agrees: %+v", rep.lines[1])
		}
	}()
	select {
	case <-done:
	case <-time.After(2 * time.Minute):
		t.Fatal("timeout")
	}
}
