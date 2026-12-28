package main

import "testing"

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
