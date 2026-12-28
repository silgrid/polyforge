package api

import (
	"testing"
)

// A changed state word is a protocol change.
func TestLandingLockStates(t *testing.T) {
	if LeaseWaiting != "waiting" || LeaseNone != "none" ||
		LeaseStale != "stale" || LeaseUnavailable != "unavailable" {
		t.Fatalf("state vocabulary changed")
	}
	if (&LeaseProjection{State: LeaseNone}).Waiting() {
		t.Fatalf("fresh-none answers no wait")
	}
	if (&LeaseProjection{State: LeaseStale, Keys: []LeaseProjectionKey{{Position: 2}}}).Waiting() != true {
		t.Fatalf("a stale snapshot still shows the last known wait")
	}
}
