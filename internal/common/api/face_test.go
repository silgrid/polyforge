package api

import (
	"testing"
)

func TestNewErrorStatuses(t *testing.T) {
	for code, want := range map[string]int{
		ErrCoreTooLarge: 413, ErrCoreSecret: 422, ErrCoreTooMany: 429,
		ErrCoreUnsupported: 501, ErrCoreUpstream: 503, ErrCoreStaleHolder: 504,
	} {
		if got := (&Error{Code: code}).HTTPStatus(); got != want {
			t.Fatalf("%s status = %d, want %d", code, got, want)
		}
	}
}
