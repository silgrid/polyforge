package main

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestHandoffParkPreservesReasonButCannotRequestReplan(t *testing.T) {
	r := projectRun{Step: "build"}
	for _, body := range []string{"env: disk full", "question: which format?", "waiting"} {
		r.Handoff.Body = body
		if got := r.parkReason(); got != body {
			t.Errorf("parked on %q instead of %q", got, body)
		}
	}
	r.Handoff.Body = "replan: change requested"
	if got := r.parkReason(); strings.HasPrefix(got, "replan: ") || !strings.Contains(got, r.Handoff.Body) {
		t.Fatalf("unverified replan: %q", got)
	}
}

func TestOnlyHubOutageDefersSpecCheck(t *testing.T) {
	for _, stderr := range []string{`{"code":"DAEMON-503","detail":"offline"}`, `{"code":"DAEMON-403"}`, "missing detail"} {
		err := &exec.ExitError{Stderr: []byte(stderr)}
		if got := hubUnavailable(err); got != strings.Contains(stderr, "DAEMON-503") {
			t.Errorf("deferred=%t for %s", got, stderr)
		}
	}
}

func TestReplanNeedsChangedGoalOrAcceptanceAtHandoff(t *testing.T) {
	t.Setenv("PF_BUTLER_PROJECT", "demo")
	wi := projectWake{WI: "wi_a"}
	dir := t.TempDir()
	write := func(name, text string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, name), []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write("work-item.md", "## Acceptance\n- a\n## Notes\nold")
	const current = `{"id":"wi_a","project":"demo","status":"running","goal":"build","content":"## 验收标准\n\n - a \n## Notes\nnew"}`
	if why, err := wi.replanReason(dir, []byte(current)); err == nil || why != "" {
		t.Fatalf("missing frozen goal: %q, %v", why, err)
	}
	write("work-item.goal", " build\n")
	for _, tc := range []struct {
		from, to, want string
		invalid        bool
	}{
		{"build", "build", "", false},
		{"build", "release", "replan: goal changed since claim", false},
		{"- a", "- b", "replan: acceptance changed since claim", false},
		{"demo", "other", "", true},
		{"wi_a", "wi_b", "", true},
		{"content", "summary", "", true},
	} {
		data := strings.Replace(current, tc.from, tc.to, 1)
		if why, err := wi.replanReason(dir, []byte(data)); why != tc.want || (err != nil) != tc.invalid {
			t.Errorf("%s: %q, %v", data, why, err)
		}
	}
	write("work-item.goal", "new goal")
	if why, err := wi.replanReason(dir, []byte(strings.Replace(current, "running", "wrapping", 1))); err != nil || why != "" {
		t.Fatalf("too late to replan: %q, %v", why, err)
	}
}

func TestFailedReviewAndEffectiveSkip(t *testing.T) {
	steps := parseSteps([]string{"fix", "review", "publish", "merge"})
	var r projectRun
	if err := json.Unmarshal([]byte(`{"step":"review","settings":{"step":{"publish":{"skip":true},"merge":{"skip":true}}}}`), &r); err != nil {
		t.Fatal(err)
	}
	if next := r.nextStep(steps, 2); next.name != "" {
		t.Fatalf("skipped tail: %s", next.name)
	}
	delete(r.Settings.Step, "merge")
	if next := r.nextStep(steps, 2); next.name != "merge" {
		t.Fatalf("after skip: %s", next.name)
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
	if flags, park := h.retry(r); len(flags) < 4 || !slices.Equal(flags[:4], []string{"--harness", "claude", "--model", "c"}) || !slices.Contains(flags, "--context") || park != "" {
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
	if flags, park := h.retry(r); len(flags) < 4 || !slices.Equal(flags[:4], []string{"--harness", "claude", "--model", "c"}) || !slices.Contains(flags, "--context") || park != "" {
		t.Errorf("model change: %v %q", flags, park)
	}
	h.model = "claude:c"
	if flags, park := h.retry(r); len(flags) != 0 || !strings.Contains(park, "model_wait") {
		t.Errorf("exhaustion: %v %q", flags, park)
	}
}

func TestNewClaimIsAnOpenedRunOrAnotherHostsCapsule(t *testing.T) {
	t.Setenv("FAKEPI_PLANS", t.TempDir())
	recovered := []projectWake{{Kind: "run.recovered"}}
	for i, tc := range []struct {
		dir    string
		events []projectWake
		want   bool
	}{{"/a/wi", []projectWake{{Kind: "run.opened"}}, true}, {"/a/wi", recovered, false}, {"/b/wi", recovered, true}, {"/b/wi", recovered, false}} {
		if got := claimedHere("wi", tc.dir, tc.events); got != tc.want {
			t.Errorf("wake %d in %s: new claim %t", i, tc.dir, got)
		}
	}
}

func TestRefusedDoneNamesTheOwingStep(t *testing.T) {
	dir := t.TempDir()
	lane := `{"lane":{"header":{"steps":[{"id":"fix","owes":[{"evidence":"loop"}]},{"id":"review","owes":[{"handoff":"verdict"}]}]}}}`
	if err := os.WriteFile(filepath.Join(dir, "run.json"), []byte(lane), 0600); err != nil {
		t.Fatal(err)
	}
	for refusal, want := range map[string]string{"- 缺 handoff:verdict：评审结论是 redo\n- 有 evidence:loop": "review", "- 缺 idle：步骤 fix 还在运行": ""} {
		if got, err := missingFrom(dir, refusal); err != nil || got != want {
			t.Errorf("%q: %q, %v; want %q", refusal, got, err, want)
		}
	}
}

func TestAnswerAfterAnOwnerPauseKeepsTheStepSession(t *testing.T) {
	dir := t.TempDir()
	started := `{"change":{"kind":"step.started","step":"fix","session":"s1"}}` + "\n"
	resumed := `{"change":{"kind":"run.resumed"}}` + "\n"
	paused := started + `{"change":{"kind":"step.ended","step":"fix","session":"s1","cause":"stopped"}}` + "\n" +
		`{"change":{"kind":"decision","action":"park","why":"owner 暂停"}}` + "\n" + resumed
	asked := started + `{"change":{"kind":"step.handed_off","step":"fix","session":"s1"}}` + "\n" +
		`{"change":{"kind":"decision","action":"park","why":"which one?"}}` + "\n" + resumed
	fresh, same := []string{"--context", "continue"}, []string{"--context", "continue", "--resume"}
	for _, tc := range []struct {
		name, ledger string
		newClaim     bool
		want         []string
	}{{"after a pause", paused, false, same}, {"after a pause, on another host", paused, true, fresh}, {"after a question", asked, false, fresh}} {
		if err := os.WriteFile(filepath.Join(dir, "ledger.jsonl"), []byte(tc.ledger), 0o600); err != nil {
			t.Fatal(err)
		}
		h, err := readDispatches(dir, "fix")
		if err != nil {
			t.Fatal(err)
		}
		if got := h.answerFlags("continue", tc.newClaim); !slices.Equal(got, tc.want) {
			t.Errorf("%s: %v, want %v", tc.name, got, tc.want)
		}
	}
}
