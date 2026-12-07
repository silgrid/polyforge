package test

// build_brief_relaxations_contract_test.go: the build reads the same brief
// review judges with (the ticket's goal, decided rulings and approved
// plan, written by facts.py brief), and review gives each relaxed gate the
// hand-off gate lists its own judgment of the stated reason, leaving the
// sign-off to the maintainer.

import (
	"strings"
	"testing"
)

func TestBuildReadsTheBriefAndReviewJudgesEachRelaxation(t *testing.T) {
	brief := `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/facts.py" brief --json --out artifacts/facts/brief.json`
	for rel, wants := range map[string][]string{
		"workflows/develop/steps/build.md":  {brief, "`artifacts/brief.md`"},
		"workflows/_shared/skills/build.md": {"`artifacts/brief.md`"},
		"workflows/develop/fragments/review-judge.md": {
			"`details.relaxations`",
			"gets its own line in your record: whether its reason holds",
			"the sign-off it cites is the maintainer's, never yours",
		},
	} {
		flat := w68Flat(t, rel)
		for _, w := range wants {
			if !strings.Contains(flat, w) {
				t.Errorf("%s must state %q", rel, w)
			}
		}
	}
}
