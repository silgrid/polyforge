// carries: workflows/develop/*, workflows/develop/fragments/*, workflows/_shared/steps/*, docs/concepts.md, docs/contributing.md, skills/polyforge/*

package test

// w403_develop_grill_e2e_contract_test.go (A1, rewritten by
// workflow contract v2 PR 1 and PR 12 — the stops are build's asks and
// no daemon check judges the build; workflow contract 4: the ask is
// `pf step ask`, the owner's replies are quoted in build's section headers
// and build's reading of them is its hand-off's 关键决定和理由): the texts
// that state when the develop lane's
// build asks the owner — only on a surprise, right after the plan, never
// at completion; no grill, the requirement having been grilled in the
// session that filed the ticket — e2e authoring inside build (an e2e
// scenario is a unit, its suite's `carries:` covers what the build
// touched) and review's e2e quality and owner-reply checks agree with
// each other and with what review now judges. Whitespace-flattened,
// so a rewrap keeps them pinned.

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// developStale are the texts the develop lane's files (its workflow.yaml,
// its review's judge fragment and its README.md) no longer carry.
var developStale = []string{"**Clarify**", "**Grill**", "a fixed delay or timeout", "`## Clarity`", "`build-grill`", "stops: [grill, acceptance]",
	// workflow contract v2 PR 12
	"checks: [", "sweep: {", "evidence: { mode: notarized }", "facts: build-facts", "`build-dead-end`", "the driver also refuses a completion"}

func TestW403DevelopGrillAndE2EContract(t *testing.T) {
	root := v1Root(t)
	for rel, c := range map[string]struct{ wants, stale []string }{
		"workflows/develop/steps/build.md": {wants: []string{
			"Do not grill it again: no clarity checklist, no batched round of questions; what the ticket, the code and recalled memory settle, you decide and record.",
			"**What you note, what parks**: the four cases your skill names — (a) a dead end or a contradiction, (b) a deviation, (c) `confirm_plan: true` with no approved plan, (d) a missing or incomplete acceptance list — a choice that keeps the ticket's rulings is a `pf step note`, the rest parks the work item right after the plan (`blocked --park question`), never at the end of your work.",
			"for a user-visible criterion its e2e scenario or one line why a unit test suffices",
			"an e2e scenario is a unit like any other",
			"never a fixed delay instead of polling; a bounded poll deadline is fine — and measures only once the state has settled",
			"every suite file opens with a `carries:` header (`// carries: <glob>, ...`, `#` where comments start with `#`); in a suite you add, or whose run a unit records, its globs, relative to the suite's project root",
		}, stale: []string{"build-clarify", "enum: [clarify,", "enum: [grill,", "never a fixed delay or timeout", "## Clarity", "`build-grill`", "3a. Grill", "pf step ask",
			// workflow contract v2 PR 12: the stops are pf asks, the runs the build's own
			"`needs_input`", "`question_id`", "pf bar-run", "## Bindings", "## What the driver checks", "acceptance_missing"}},
		"workflows/_shared/skills/build.md": {wants: []string{
			"(a) the code reveals something the ticket did not decide (a dead end, a contradiction): a reading that keeps the ticket's rulings and acceptance is a `pf step note --kind decision`; none is case 4",
			"(b) the plan diverges from the ticket: a detail of how is a `decision`; behaviour, an interface or a stored format the ticket does not ask for is case 4;",
			"(c) `confirm_plan: true` with no approved plan in the brief: case 4, right after `artifacts/plan.md`, before the first test, with the acceptance list and the units;",
			"(d) no acceptance section, or an incomplete one: case 4, right after the plan, with the list you propose.",
			"The person's message that wakes you (\"按你的建议来\", \"ok but drop AC3\", a list) is the decision, whatever its words",
			"**关键决定和理由**: every choice you noted (`pf step note`) and why; every owner message you acted on — its `at`, the words verbatim and how you read them (`review` checks your reading against the words the daemon quotes in your header)",
			"never judge against a list only you wrote.",
		}, stale: []string{"`build-grill`", "`## Clarity`", "`needs_input`", "pf bar-run"}},
		"workflows/develop/workflow.yaml": {wants: []string{
			"skill: build", "skill: review", "resources: { admission: heavy }",
		}, stale: developStale},
		"workflows/develop/fragments/review-judge.md": {wants: []string{
			"**The brief's rulings (`ruling`).**",
			"a deviation from the ticket that changes behaviour, or an acceptance list `build` wrote itself, needs an owner message quoted in build's section headers (the one that resumed its park), read faithfully in its 关键决定和理由 (an \"ok but drop AC3\" is no plain yes)",
			"a user-visible criterion with neither an e2e scenario nor a reason a unit test suffices is `undetermined` until you run what shows it",
		}, stale: developStale},
		"workflows/develop/README.md": {wants: []string{
			"It asks no one: when the code reveals something the ticket did not decide or the plan diverges from the ticket, a choice that keeps the ticket's rulings is a run note (`pf step note`)",
			"1. **A decision in build** — a dead end or a contradiction no ruling settles, a deviation that changes behaviour, `confirm_plan: true` with no approved plan, a missing or incomplete acceptance list: once, right after the plan.",
			"No step asks a question while it runs.",
		}, stale: developStale},
		"workflows/_shared/steps/review.md": {wants: []string{
			"the change departs, in meaning, from a decided ruling, the approved plan or an owner's message on record (the brief, and the messages quoted in `{{rework_step}}`'s section headers); or `{{rework_step}}` took, as a noted choice, a decision that was the owner's",
		}, stale: []string{"a fixed delay or timeout", "`build-grill`", "`## Clarity`", "text-only sweep"}},
		"workflows/_shared/build_subagents.md": {wants: []string{
			"one sub-agent reproduces and locates a reported defect and writes `artifacts/plan.md` — not you.",
			"It works from the ticket as settled before it was filed: the clarity checklist and the batched question round belong to the session that filed it.",
			"You note or park — a sub-agent cannot stop the step — only in the cases 3a names, right after the plan; folding the owner's answer into the plan is the sub-agent's, when you dispatch it again with the owner's words.",
		}, stale: []string{"grills the work item", "`## Clarity`", "`artifacts/grill-qa.md`", "recorded #<n>", "`needs_input`"}},
		"docs/concepts.md": {wants: []string{
			"`build` does not grill the ticket (the requirement was grilled in the session that filed it, and `pf submit` refuses an execution ticket without an acceptance section) and asks no one: a choice that keeps the ticket's rulings is a run note, and it parks the work item only right after the plan, never at completion",
			"the ticket carries `confirm_plan: true` with no approved plan (one park right after the plan, before the first test), or the ticket has no acceptance list or an incomplete one (never self-written: `build` proposes it in the park)",
			"The owner's message that resumes it is free text, which `build` reads: its hand-off states each choice and each owner message with its reading, and review checks the reading against the words",
			"No daemon check judges what `build` reports",
			"the test-quality bar (`workflows/_shared/test_quality.md`) is the build's and its hand-off gate's",
		}, stale: []string{"`build` asks once for a batched clarification when the ticket is ambiguous", "`build` grills the ticket first", "`build-grill`", "`## Clarity`", "bare approval word", "`build-acceptance`", "one `confirm-plan` stop"}},
		"docs/contributing.md": {wants: []string{
			"`build` does not grill the ticket and asks no one: a choice that keeps the ticket's rulings is a run note (`pf step note`), and it parks the work item only on a person's decision, right after the plan and never at completion.",
			"Parks: a dead end or a contradiction the code reveals that no ruling settles (a defect `build` cannot reproduce included); the plan diverging from the ticket in behaviour; `confirm_plan` with no approved plan (one park right after the plan, before the first test)",
			"No daemon check settles `build`",
			"every e2e suite the build adds or changes declaring a well-formed `carries:` — matching a path it touched under the suite's project root when the build added it or a unit's run names it — (the engine's suites: an npm, python or rust root's `suite_glob=`, else its default discovery)",
			"review's `facts.py carries` lists a suite it adds or whose run a unit records whose `carries:` is missing, malformed, or matches none of the paths the build touched under the suite's project root that are not test, documentation or forced-full paths, and a suite it only edits whose `carries:` is missing or malformed",
			"the test-quality bar — a unit's test-quality record, the settle duty, an e2e scenario timed by a fixed delay — is the build's and its hand-off gate's",
		}, stale: []string{"Human stops: a batched clarification at `build`", "Human stops: the grill", "`build-grill`", "`## Clarity`", "`build-dead-end`", "`build-deviation`"}},
		"docs/user-guide.md": {wants: []string{
			"ticket (that happened in the session that filed it) and asks you nothing while it runs",
		}, stale: []string{"`build-grill`", "--question build-dead-end"}},
		"skills/polyforge/SKILL.md": {wants: []string{
			"as are a develop build's parks (after the plan: the owner resumes it in free text that the build reads)",
		}, stale: []string{"`build-grill`", "`build-acceptance`"}},
		"skills/polyforge/verbs/execute-intent.md": {wants: []string{
			"and so are a develop build's parks (after the plan: the owner resumes it in free text that the build reads)",
		}, stale: []string{"`build-grill`", "`build-acceptance`"}},
		"skills/polyforge/verbs/file.md": {wants: []string{
			"`build` does not grill the ticket (that is this session's job, before `pf submit`) and asks no one: a choice that keeps the ticket's rulings is a run note, and it parks only right after the plan, never at completion",
			"The parks are human-only — never resume them for the owner, who answers in free text the build reads",
			"`develop`'s other parks: a defect it cannot reproduce (a dead end)",
		}, stale: []string{"other human stops: a batched clarification", "`build-grill`", "`## Clarity`", "`build-acceptance`"}},
	} {
		raw, err := os.ReadFile(filepath.Join(root, rel))
		if err != nil {
			t.Fatalf("%s: %v", rel, err)
		}
		flat := strings.Join(strings.Fields(string(raw)), " ")
		for _, w := range c.wants {
			if !strings.Contains(flat, w) {
				t.Errorf("%s must state %q", rel, w)
			}
		}
		for _, s := range c.stale {
			if strings.Contains(flat, s) {
				t.Errorf("%s still states %q (develop stopped grilling with workflow contract v2 PR 1)", rel, s)
			}
		}
	}
}
