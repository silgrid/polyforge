package main

import (
	"slices"
	"strings"
	"testing"
)

func TestRetryUsesOnlyTheReportedEndCause(t *testing.T) {
	r := projectRun{Step: "build"}
	r.Settings.Models = []string{"pi:a/b", "claude:c"}
	h := dispatchHistory{model: r.Settings.Models[0], session: "first", failures: 3}
	for _, cause := range []string{"rate_limited", "upstream_transient", "exit_other", "station_restart"} {
		h.cause = cause
		flags, park := h.retry(r)
		if !slices.Equal(flags, []string{"--resume"}) || park != "" {
			t.Errorf("%s: flags=%v park=%q", cause, flags, park)
		}
	}
	h.cause = "ended_without_result"
	if flags, park := h.retry(r); len(flags) != 0 || !strings.Contains(park, "3") {
		t.Errorf("unanswered turns: %v %q", flags, park)
	}
	h.cause = "exit_model_class"
	if flags, park := h.retry(r); len(flags) < 2 || flags[0] != "--model" || flags[1] != "claude:c" || park != "" {
		t.Errorf("model change: %v %q", flags, park)
	}
	h.model = "claude:c"
	if flags, park := h.retry(r); len(flags) != 0 || !strings.Contains(park, "model_wait") {
		t.Errorf("exhaustion: %v %q", flags, park)
	}
}
