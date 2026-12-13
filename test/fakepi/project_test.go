package main

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
)

func TestFailedReviewAndEffectiveSkip(t *testing.T) {
	steps := []string{"fix", "review", "publish", "merge"}
	var r projectRun
	if err := json.Unmarshal([]byte(`{"step":"review","settings":{"step":{"publish":{"skip":true},"merge":{"skip":true}}}}`), &r); err != nil {
		t.Fatal(err)
	}
	if next := r.nextStep(steps, 2); next != "" {
		t.Fatalf("skipped tail: %s", next)
	}
	delete(r.Settings.Step, "merge")
	if next := r.nextStep(steps, 2); next != "merge" {
		t.Fatalf("after skip: %s", next)
	}
	for _, outcome := range []string{"completed", "gate_failed"} {
		act := planAction{ID: "review", Outcome: outcome, Output: map[string]any{"verdict": "fail", "fail_reason": "red check", "back": "fix"}}
		status, body := sessionResult(act)
		if status != "fail" || !strings.Contains(body, "red check") || !strings.Contains(body, "back: fix") {
			t.Fatalf("%s: %q %q", outcome, status, body)
		}
	}
	r.Handoff.Header = map[string]string{"back": "fix"}
	if back := r.reworkTarget(steps, 1); back != "fix" {
		t.Fatalf("target: %q", back)
	}
	r.Handoff.Header["back"] = "missing"
	if back := r.reworkTarget(steps, 1); back != "" {
		t.Fatalf("unknown target %q", back)
	}
}

func TestTurnRetryDistinguishesOvertimeAndModelHang(t *testing.T) {
	r := projectRun{Step: "build"}
	r.Settings.Models = []string{"pi:a/b", "claude:c"}
	h := dispatchHistory{model: "pi:a/b", session: "previous", cause: "model_hung"}
	if flags, park := h.retry(r); len(flags) < 2 || flags[0] != "--model" || flags[1] != "claude:c" || park != "" {
		t.Errorf("hang: %v, %s", flags, park)
	}
	h.cause = "ended_without_result"
	if flags, _ := h.retry(r); !slices.Contains(flags, "--resume") || !strings.Contains(strings.Join(flags, " "), "ended without `pf step handoff`") {
		t.Errorf("missing feedback: %v", flags)
	}
	for _, cause := range []string{"step.overtime", "exit_other"} {
		for n := 1; n <= 2; n++ {
			h = dispatchHistory{cause: cause}
			if cause == "step.overtime" {
				h.overtime = n
			} else {
				h.exits = n
			}
			flags, park := h.retry(r)
			if n == 1 && !slices.Equal(flags, []string{"--resume"}) || n == 2 && (len(flags) != 0 || park == "") {
				t.Fatalf("%s %d: %v %q", cause, n, flags, park)
			}
		}
	}
}

func TestProjectExitLimitOnlyChangesRepeatedExits(t *testing.T) {
	for _, tc := range []struct {
		plan   string
		limit  int
		reason string
	}{
		{`{}`, 2, "after one resume"},
		{`{"project_exit_limit":3}`, 3, "after two resumes"},
	} {
		var script plan
		if err := json.Unmarshal([]byte(tc.plan), &script); err != nil {
			t.Fatal(err)
		}
		h := dispatchHistory{cause: "exit_other", exitLimit: script.ProjectExitLimit}
		for i := 1; i <= tc.limit; i++ {
			h.exits, h.resumes = i, i-1
			flags, why := h.retry(projectRun{Step: "work"})
			if i < tc.limit && (!slices.Equal(flags, []string{"--resume"}) || why != "") {
				t.Errorf("early park: %s %d: %v %q", tc.plan, i, flags, why)
			}
			if i == tc.limit && (len(flags) != 0 || !strings.Contains(why, tc.reason)) {
				t.Errorf("missing park: %s %d: %v %q", tc.plan, i, flags, why)
			}
		}
	}
}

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
