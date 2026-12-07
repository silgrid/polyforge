// carries: workflows/_shared/skills/review.md, workflows/_shared/skills/build.md, workflows/develop/steps/build.md

package test

// w131_review_static_facts_round_contract_test.go (polyforge#131, AC5):
// the review skill's round contract keeps a bypassed hand-off gate
// blocking in every round: the gate's items (a unit's resolution and
// commits, a carries problem) are non-blocking while the gate's result
// carried them, and blocking `project_rule` when it did not. Whitespace-flattened, so a rewrap keeps
// them pinned; the fixtures' behaviour is the Python suite's under
// workflows/_shared/scripts/tests/.

import (
	"strings"
	"testing"
)

func TestW131ReviewStaticFactsBlockEveryRound(t *testing.T) {
	flat := w68Flat(t, "workflows/_shared/skills/review.md")
	for _, w := range []string{
		// the round contract: a bypassed hand-off gate blocks every round
		"From the second round on, a blocking finding is one of: a residual; a new defect on the fix surface; a `bug` anywhere in the change; a `project_rule` violation anywhere (a bypassed hand-off gate included)",
		// the classing names the gate's items and the bypass condition once
		"are non-blocking unless the gate's result at the judged HEAD did not carry them (blocking `project_rule`)",
		"`carries.json`'s problems",
	} {
		if !strings.Contains(flat, strings.Join(strings.Fields(w), " ")) {
			t.Errorf("workflows/_shared/skills/review.md must state %q", w)
		}
	}
}
