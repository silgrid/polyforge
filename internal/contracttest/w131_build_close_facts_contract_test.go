// carries: workflows/develop/steps/build.md, workflows/_shared/skills/build.md, workflows/epic/steps/build.md, workflows/develop/README.md, docs/concepts.md, docs/bundles.md

package test

// w131_build_close_facts_contract_test.go (polyforge#131, AC3;
// re-pinned by polyforge#181): the texts that state the build close's
// own facts wiring agree with what the close now keeps — the develop
// close runs them through the hand-off gate's one line; the epic fix
// build runs review's own lines before the hand-off:
// plan-conformance and build with the replay (the line review runs,
// --isolation host included, so the close replays each unit's run red
// on the tree of its test commit in the same environment review
// judges in), a red fixed before the hand-off, an exit 2 re-run
// at once at most twice more and, still 2, disclosed in the
// hand-off for review to re-run — never judged blocked; a plan the
// lane inherited (the epic fix build's) skips the plan-conformance
// line and runs only the replay; the skill's units.json template takes
// each unit's commit ids from git rev-parse's own output, never a
// hand copy; the lane's narratives (the README's build entry,
// concepts, bundles) state the same close; every new sentence names
// no project, lane or concrete suite. Whitespace-flattened, so a
// rewrap keeps them pinned; the wiring's behaviour on real fixtures
// is pinned by the Python tests under workflows/_shared/scripts/tests/,
// not here.

import (
	"regexp"
	"strings"
	"testing"
)

// w131NoNames: what a close-wiring text may not carry — a project,
// lane or concrete-suite identifier (a ticket reference included);
// facts.py and the artifacts paths are the mechanism's own names.
var w131NoNames = regexp.MustCompile(`polyforge|pi-web|spec-superflow|e2e-parallel|develop lane|micro lane|#[0-9]`)

func TestW131BuildCloseFactsTexts(t *testing.T) {
	planLine := `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/facts.py" plan-conformance --json --out artifacts/facts/plan-conformance.json`
	replayLine := `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/facts.py" build --replay --isolation host --json --out artifacts/facts/build.json`
	carriesLine := `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/facts.py" carries --json --out artifacts/facts/carries.json`
	handoffLine := `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/facts.py" handoff --json --out artifacts/build/handoff-facts/<repo>.json`
	for rel, wants := range map[string][]string{
		// the develop close runs the facts once, through the hand-off
		// gate's line, which judges the same kinds in-process
		"workflows/develop/steps/build.md": {
			handoffLine,
			"It replays every unit and runs plan-conformance, carries and the change analysis's check",
			"A sub-item it cannot judge is a hit too",
			"no file here is review's evidence",
			"`done` only when every item below holds on its own branch; each names the set it covers and the file, field or command that shows it",
			"has exactly one row in the plan's `## Coverage` table, kind `test`, `existing` or `doc`",
			"`artifacts/build/fast-checks/<repo>.json` and `artifacts/build/handoff-facts/<repo>.json` (the daemon's rules; 3c produces both)",
		},
		"workflows/_shared/skills/build.md": {
			"Both commit ids are the full output of `git -C repos/<repo> rev-parse <ref>`, taken right after each commit is made",
			"never hand-copied from a transcript or a log",
			"a `pre_existing_red` unit reports only `impl_commit`, taken the same way",
			"`artifacts/build/handoff-facts/<repo>.json`",
		},
		"workflows/epic/steps/build.md": {
			// the epic's fix build runs the shared skill's close over its increment
			"the close's facts checks (`facts.py build` with the replay and `carries`, and `plan-conformance` beside them when the plan is this lane's own — an inherited plan skips that line; the lines below) run over it too, a red fixed before the hand-off",
			planLine,
			replayLine,
			carriesLine,
		},
		"workflows/develop/README.md": {
			"facts, run once through the gate's own line: `facts.py handoff` judges `build --replay --isolation host` (each unit's run replayed red at its test commit), `plan-conformance`, `carries` and the change analysis in-process, the same engine review judges with, a red naming the unit, the plan's undeclared or lapsed obligation, or the repo, suite and reason and fixed before the hand-off",
		},
		"docs/concepts.md": {
			"Its close runs the same facts first, in one line — `facts.py handoff` judges `plan-conformance`, `build` with the replay (each unit's run red at its test commit) and `carries` in-process, beside the gate's own items — and hands off only on green.",
		},
		"docs/bundles.md": {
			"its close running the `build` replay, `plan-conformance` and `carries` facts first, in the hand-off gate's one `facts.py handoff` line",
		},
	} {
		flat := w68Flat(t, rel)
		for _, w := range wants {
			if m := w131NoNames.FindString(w); m != "" {
				t.Errorf("a close-wiring text must name no project, component or concrete suite: %q carries %q", w, m)
			}
			if !strings.Contains(flat, strings.Join(strings.Fields(w), " ")) {
				t.Errorf("%s must state %q", rel, w)
			}
		}
	}
}
