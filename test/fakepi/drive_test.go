package main

// w241 proof of the scripted agent's done-gate proof (polyforge#241): the
// e2e fake agent must write the mechanical facts proof a real build writes
// (artifacts/build/handoff-facts/<repo>.json) before it hands off done, or
// every existing e2e times out on the new gate (polyforge#211's lesson).
// The proof is one pf-step-result/1 document carrying verdict pass and each
// task repo at its HEAD; the expected head comes from git, independently of
// the writer.

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func gitIn(t *testing.T, dir string, args ...string) string {
	t.Helper()
	out, err := exec.Command("git", append([]string{"-C", dir}, args...)...).CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
	return string(out)
}

func TestWriteProofsWritesAPassAtEveryHead(t *testing.T) {
	root := t.TempDir()
	repo := filepath.Join(root, "repos", "app")
	if err := os.MkdirAll(repo, 0o755); err != nil {
		t.Fatal(err)
	}
	gitIn(t, repo, "init", "-q")
	if err := os.WriteFile(filepath.Join(repo, "a.txt"), []byte("one\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	gitIn(t, repo, "add", ".")
	gitIn(t, repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "one")
	head := gitIn(t, repo, "rev-parse", "HEAD")
	head = head[:len(head)-1] // trim git's newline

	const dir = "artifacts/build/handoff-facts"
	if err := writeProofs(root, dir); err != nil {
		t.Fatalf("writeProofs: %v", err)
	}
	raw, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(dir), "app.json"))
	if err != nil {
		t.Fatalf("no proof at %s/app.json: %v", dir, err)
	}
	var res struct {
		Schema  string            `json:"schema"`
		Verdict string            `json:"verdict"`
		Heads   map[string]string `json:"heads"`
	}
	if err := json.Unmarshal(raw, &res); err != nil {
		t.Fatalf("the proof is not JSON: %v\n%s", err, raw)
	}
	if res.Schema != "pf-step-result/1" || res.Verdict != "pass" {
		t.Errorf("the proof is %s/%s, want pf-step-result/1/pass", res.Schema, res.Verdict)
	}
	if res.Heads["app"] != head {
		t.Errorf("the proof's head for app is %q, want %q", res.Heads["app"], head)
	}
}

// A by-step plan (plan.ByStep) picks each dispatch's action by its step and
// the step's dispatch count, never by the work item's spawn ordinal: the
// parity runs script a lane without presuming the order the driver
// dispatches its steps in (test/pf286_simulate_parity_test.go).
func TestByStepPlanPicksTheStepsKthAction(t *testing.T) {
	pl := plan{
		ByStep: map[string][]planAction{
			"review": {{Outcome: "gate_failed"}, {ID: "review", Outcome: "completed", Output: map[string]any{"summary": "second"}}},
		},
		StepDefaults: map[string]planAction{"merge": {Output: map[string]any{"landing": map[string]any{"state": "recorded"}}}},
	}
	if !pl.byStep() || (&plan{}).byStep() {
		t.Fatal("byStep: a plan with ByStep or StepDefaults is by-step, an empty one is not")
	}
	cases := []struct {
		step    string
		n       int
		outcome string
		landing bool
	}{
		{"review", 1, "gate_failed", false},
		{"review", 2, "completed", false},
		{"review", 3, "completed", false}, // past the list: a plain completed
		{"merge", 1, "completed", true},   // the step's default
		{"build", 1, "completed", false},  // a step the plan does not name
	}
	for _, c := range cases {
		act := pl.stepAction(c.step, c.n)
		if act.Do != "envelope" || act.ID != c.step || act.Outcome != c.outcome || (act.Output["landing"] != nil) != c.landing {
			t.Errorf("stepAction(%s, %d) = %+v, want an envelope of %s with outcome %s (landing %v)", c.step, c.n, act, c.step, c.outcome, c.landing)
		}
	}

	// the step's dispatch count: the journal's distinct spawn ordinals of
	// the same step up to this one (a re-derived spawn line repeats its
	// ordinal and counts once)
	journal := []spawnJournalEntry{
		{Step: "build", SpawnN: 1}, {Step: "review", SpawnN: 2}, {Step: "build", SpawnN: 3},
		{Step: "review", SpawnN: 4}, {Step: "review", SpawnN: 4}, {Step: "review", SpawnN: 5},
	}
	for _, c := range []struct {
		self spawnJournalEntry
		want int
	}{
		{spawnJournalEntry{Step: "build", SpawnN: 1}, 1},
		{spawnJournalEntry{Step: "review", SpawnN: 2}, 1},
		{spawnJournalEntry{Step: "build", SpawnN: 3}, 2},
		{spawnJournalEntry{Step: "review", SpawnN: 4}, 2},
		{spawnJournalEntry{Step: "review", SpawnN: 5}, 3},
	} {
		if got := countStepSpawns(journal, c.self); got != c.want {
			t.Errorf("countStepSpawns(%+v) = %d, want %d", c.self, got, c.want)
		}
	}
}
