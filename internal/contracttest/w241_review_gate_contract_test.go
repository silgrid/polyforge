// carries: workflows/_shared/steps/review.md, workflows/develop/fragments/review-judge.md, workflows/_shared/skills/review.md, docs/concepts.md, workflows/develop/README.md, internal/contracttest/w241_review_gate_contract_test.go

package test

// w241_review_gate_contract_test.go (polyforge#241, AC3): review's step
// text, its judge fragment and its skill agree that the mechanical items
// the build's done gate already judges (`facts_proof`) are not, on their
// own, a blocking finding — review recomputes them and records a hit as
// non-blocking, naming the gate that should have refused it — and that a
// hit the gate's result did not carry (the gate was bypassed or its result
// forged) is blocking `project_rule`. The five blocking classes are the
// first round's whole blocking set. The negative half is the ticket's own
// counterexample: a text that writes a gate-covered item as blocking on its
// own turns this test red, because the old sentences are named and refused.
// Whitespace-flattened, so a rewrap keeps the sentences pinned.

import (
	"strings"
	"testing"
)

func TestW241ReviewGateContract(t *testing.T) {
	for rel, wants := range map[string][]string{
		"workflows/_shared/steps/review.md": {
			"**`bug`**", "**`ac_gap`**", "**`regression`**", "**`ruling`**", "**`project_rule`**",
			"From the first round on, only these block",
		},
		"workflows/develop/fragments/review-judge.md": {
			"the hand-off gate should have refused this",
			"blocking `project_rule`, naming the item",
			// the semantic item stays blocking on its own (the gate judges none of it)
			"with no reason in 关键决定和理由 is `regression` when the behaviour it caught is no longer caught",
		},
		"workflows/_shared/skills/review.md": {
			"are non-blocking unless the gate's result at the judged HEAD did not carry them (blocking `project_rule`)",
			// the pre_existing_red replay follows the same gate item
			"a replay that exited 0 there (the test was green before the change, so it was not already red) is the same gate item",
		},
		"docs/concepts.md": {
			"are recomputed fresh but recorded non-blocking on their own",
			"blocking `project_rule` (the gate was bypassed or its result forged)",
		},
		"workflows/develop/README.md": {
			"The hand-off gate's items among those facts are non-blocking unless the gate was bypassed (`project_rule`)",
		},
	} {
		flat := w68Flat(t, rel)
		for _, want := range wants {
			if !strings.Contains(flat, strings.Join(strings.Fields(want), " ")) {
				t.Errorf("%s must state %q", rel, want)
			}
		}
	}

	// The old wording — a gate-covered item written as blocking on its own
	// — is refused: the ticket's counterexample ("write any of D1–D6 as
	// 'blocking … on its own' and the contract test fails").
	stale := map[string][]string{
		"workflows/_shared/steps/review.md": {
			"**`test_weakened`**",
			"**`guarantee`**",
		},
		"workflows/develop/fragments/review-judge.md": {
			"or whose replay exited 0 — a test that passes on the old code, never red or weakened since — is blocking `test_weakened`",
			"a replay that exited 0 there (the test was green before the change) is blocking `test_weakened`",
			"neither red nor a pass: blocking `test_weakened`, naming the unit and its `rule`",
			"is a blocking `test_weakened` finding naming the entry",
			"So is a deleted or relaxed assertion, a new skip, a changed `carries:` header, a changed helper or fixture the test relies on, or an input changed so the assertion holds trivially, with no finding cited for it in build's 关键决定和理由.",
		},
		"workflows/_shared/skills/review.md": {
			"The resolution and commits facts are static — the same ones build's close ran without the replay (`facts.py build`) — and they block in every round",
			"each `problems` entry is blocking `test_weakened`, in every round",
			"is blocking `test_weakened` too",
		},
		"docs/concepts.md": {
			"its red evidence is missing, `test_weakened` too",
			"a red entry is a blocking `test_weakened` finding naming it",
		},
		"workflows/develop/README.md": {
			"every entry it fails is a blocking `test_weakened` finding naming the entry",
		},
	}
	for rel, olds := range stale {
		flat := w68Flat(t, rel)
		for _, old := range olds {
			if strings.Contains(flat, strings.Join(strings.Fields(old), " ")) {
				t.Errorf("%s still writes a gate-covered item as blocking on its own: %q", rel, old)
			}
		}
	}
}
