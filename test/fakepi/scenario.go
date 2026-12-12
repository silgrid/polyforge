package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
)

// The test assembly knows the dispatch count; a replay has no driver spawn journal.
func scenarioDrive(step string) (*driveEnv, error) {
	wi := os.Getenv("PF_WI_ID")
	n, err := strconv.Atoi(os.Getenv("FAKEPI_STEP_N"))
	if wi == "" || err != nil || n < 1 {
		return nil, fmt.Errorf("scenario requires PF_WI_ID and a positive FAKEPI_STEP_N")
	}
	pl, path := loadPlan(wi)
	if pl == nil {
		return nil, fmt.Errorf("cannot load scenario plan %q", path)
	}
	if _, ok := pl.StepDefaults[step]; !ok && n > len(pl.ByStep[step]) {
		return nil, fmt.Errorf("no scenario action for %s step %s dispatch %d", wi, step, n)
	}
	act := pl.stepAction(step, n)
	// Only a scripted command can hand off. An empty action finishes without one.
	act.EndTurn = true
	transcript := filepath.Join("session", fmt.Sprintf("%s-%d.jsonl", step, n))
	d := &driveEnv{
		wi: wi, spawnN: n, plan: pl, stepAct: &act,
		transcript: transcriptPathOf(spawnJournalEntry{Transcript: transcript}),
		resumed:    hasSessionArg(),
	}
	d.journal("by_step", map[string]any{"step": step, "step_n": n, "wi": wi, "resume": d.resumed})
	return d, nil
}
