package driver

// polyforge#287: every dispatch's spawn-journal line records the step
// round it ran in (the PF_ROUND of the dispatch), so the transcript read
// face can select a step's round.

import (
	"context"
	"testing"

	"github.com/silgrid/polyforge/internal/common/harness"
)

func TestW287JournalLineRecordsTheRound(t *testing.T) {
	ad, sp, _ := spawnEnv(t)
	for i, tc := range []struct{ spawn, round int64 }{{spawn: 1, round: 1}, {spawn: 2, round: 2}} {
		if _, err := ad.SpawnStep(context.Background(), StepSpawn{StepID: "grill", SpawnN: tc.spawn, Round: tc.round, Harness: harness.Pi}); err != nil {
			t.Fatalf("SpawnStep grill#%d: %v", tc.spawn, err)
		}
		p, _ := sp.last()
		if err := p.Journal(100+i, nowStampX()); err != nil {
			t.Fatalf("journal grill#%d: %v", tc.spawn, err)
		}
		if e := lastJournal(t, ad.WI.CapsuleDir); int64(e.SpawnN) != tc.spawn || e.Round != tc.round {
			t.Fatalf("journal line of grill#%d: spawn %d round %d, want round %d", tc.spawn, e.SpawnN, e.Round, tc.round)
		}
	}
}
