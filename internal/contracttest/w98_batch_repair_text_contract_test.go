// carries: workflows/integrate/workflow.yaml, workflows/integrate/steps/repair.md, workflows/integrate/steps/review.md, workflows/integrate/skills/repair.md, workflows/integrate/skills/full-gate.md, workflows/integrate/skills/land.md, workflows/_shared/scripts/land.py, internal/contracttest/w98_batch_repair_text_contract_test.go

package test

// w98_batch_repair_text_contract_test.go (polyforge#98): the integration
// lane's in-batch repair. The lane's `steps:` list is the only execution
// order, so the shape is pinned where it lives: two `rewind_only` steps
// (the repair step and its review) sit between collect and land, the
// review gates the repair (its FAIL rewinds there), and the full gate's
// on_fail target is the repair step — the gate's red, once every new red
// unit is attributed and fixable by touching only tests or documentation,
// hands the batch back there instead of filing a fix ticket, and the fix
// lands as a PR the land step merges under the merge lock. The step id is never `fix` (a workspace's per-step model
// key of that name governs another lane's bounds step), and the new
// step definition and skill texts name no project, component, lane or
// ticket (workflows/ stays project-neutral, the pf62 rule). The texts
// are read through the yaml where a key's presence is the fact, never
// as a substring, so a key of another name cannot satisfy the pin.
//
// Red on the base tree: the lane carries four steps and neither the
// repair step nor its review exists — the first order assertion fails.
//
// Run (targeted): GOWORK=off go test ./internal/contracttest/ -run '^TestBatch' -count=1 -v

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

// w98Step is one step of the integration lane's yaml as this contract
// reads it.
type w98Step struct {
	Id         string `yaml:"id"`
	Skill      string `yaml:"skill"`
	Gate       bool   `yaml:"gate"`
	RewindOnly bool   `yaml:"rewind_only"`
	ModelTier  string `yaml:"model_tier"`
	OnFail     *struct {
		Target string `yaml:"target"`
	} `yaml:"on_fail"`
}

// w98Lane reads the integration lane's workflow.yaml.
func w98Lane(t *testing.T) (steps []w98Step, maxRewinds int) {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(v1Root(t), "workflows", "integrate", "workflow.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		MaxRewinds int       `yaml:"max_rewinds"`
		Steps      []w98Step `yaml:"steps"`
	}
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("workflows/integrate/workflow.yaml does not parse: %v", err)
	}
	return doc.Steps, doc.MaxRewinds
}

// TestBatchRepairLaneShape: the lane's own steps list carries the
// repair route — collect, the repair step, its review, land, the full
// gate, close — with the two new steps rewind_only, the review a
// gate over the repair, and the full gate's FAIL rewinding to the repair
// step; no step id is `fix`; the lane's one rewind budget stays 3.
func TestBatchRepairLaneShape(t *testing.T) {
	steps, maxRewinds := w98Lane(t)
	var order []string
	by := map[string]w98Step{}
	for _, s := range steps {
		order = append(order, s.Id)
		by[s.Id] = s
	}
	if got := strings.Join(order, ","); got != "collect,repair,review,land,full-gate,close,wrap" {
		t.Fatalf("the lane's order must be collect → repair → review → land → full-gate → close → wrap, got %v", got)
	}
	if maxRewinds != 3 {
		t.Errorf("max_rewinds %d, want 3 (the repair rounds share the lane's one budget)", maxRewinds)
	}
	for _, id := range []string{"repair", "review", "land", "full-gate", "close"} {
		if strings.Contains(id, "fix") {
			t.Fatalf("the step id %q is the bounds step's name another lane's model key governs", id)
		}
	}
	r, ok := by["repair"]
	if !ok {
		t.Fatal("no step repair")
	}
	if !r.RewindOnly {
		t.Errorf("repair declares no rewind_only: its first round must be skipped — it runs only after the gate's FAIL covers it")
	}
	if r.Gate || r.OnFail != nil {
		t.Errorf("repair is no gate (it hands off done): gate %v on_fail %+v", r.Gate, r.OnFail)
	}
	if r.Skill != "repair" {
		t.Errorf("repair declares skill %q, want repair (the lane's own skill)", r.Skill)
	}
	if r.ModelTier != "" {
		t.Errorf("repair declares model_tier %q: it runs on its own per-step key, else the project default, like a build session", r.ModelTier)
	}
	v, ok := by["review"]
	if !ok {
		t.Fatal("no step review")
	}
	if !v.RewindOnly {
		t.Errorf("review declares no rewind_only: its first round must be skipped with the repair's")
	}
	if !v.Gate || v.OnFail == nil || v.OnFail.Target != "repair" {
		t.Errorf("review must gate the repair (gate: true, on_fail target repair), got gate %v on_fail %+v", v.Gate, v.OnFail)
	}
	g, ok := by["full-gate"]
	if !ok {
		t.Fatal("no step full-gate")
	}
	if !g.Gate || g.OnFail == nil || g.OnFail.Target != "repair" {
		t.Errorf("the full gate's on_fail must target repair (a red the batch can fix in-batch rewinds there), got gate %v on_fail %+v", g.Gate, g.OnFail)
	}
}

// w98NoNames is what the new step texts may not carry — a project,
// component, lane or ticket identifier (the pf62 rule, extended to the
// integration lane's new texts: workflows/ stays project-neutral).
var w98NoNames = regexp.MustCompile(`polyforge|pi-web|spec-superflow|e2e-parallel|develop lane|micro lane|#[0-9]`)

// TestBatchNewStepTextsNameNoProject (AC7): the repair step's definition,
// the review's and the repair skill carry no project, component, lane or
// ticket name, and each of the two definitions carries the two sections
// every step text owes (what it reads before it starts, what its
// hand-off carries).
func TestBatchNewStepTextsNameNoProject(t *testing.T) {
	rel := []string{
		"workflows/integrate/steps/repair.md",
		"workflows/integrate/steps/review.md",
		"workflows/integrate/skills/repair.md",
	}
	for _, p := range rel {
		raw, err := os.ReadFile(filepath.Join(v1Root(t), filepath.FromSlash(p)))
		if err != nil {
			t.Fatalf("%s: %v (the lane's new texts ship with the release)", p, err)
		}
		text := string(raw)
		if bad := w98NoNames.FindString(text); bad != "" {
			t.Errorf("%s names %q — workflows/ stays project-neutral", p, bad)
		}
		if strings.Contains(p, "skills/") {
			continue // the skill's sections are the shared skill contract's to check
		}
		flat := strings.Join(strings.Fields(text), " ")
		for _, heading := range []string{"before you start: what you read and check", "what your hand-off carries"} {
			if !strings.Contains(flat, strings.Join(strings.Fields(heading), " ")) {
				t.Errorf("%s carries no section %q", p, heading)
			}
		}
	}
}

// w98Flat reads a repository file with its whitespace folded (the w52
// rule: a rewrap keeps the pin).
func w98Flat(t *testing.T, rel string) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(v1Root(t), filepath.FromSlash(rel)))
	if err != nil {
		t.Fatalf("%s: %v", rel, err)
	}
	return strings.Join(strings.Fields(string(raw)), " ")
}

// TestBatchFullGateRepairRouteText: the gate's own routing text — the red
// it hands back to the repair step (the brief's schema, the charged FAIL,
// the human-merge read that switches the route off, the hand-back it reads
// back). Whitespace-flattened, so a rewrap keeps them pinned.
func TestBatchFullGateRepairRouteText(t *testing.T) {
	flat := w98Flat(t, "workflows/integrate/skills/full-gate.md")
	for _, want := range []string{
		"the fix of every one touches only tests or documentation",
		"the frozen step modes (`runtime-state/step-modes.json`) name `merge` `human`",
		"a project whose PRs await a person merges none by machine",
		"`artifacts/integrate/repair.json`: `{\"round\": <$PF_ROUND, a number>, \"heads\": {\"<repo>\": \"<sha>\"}, \"units\": [{\"repo\", \"unit\", \"item\", \"file\", \"log\", \"excerpt\", \"rerun\"}]}`",
		"hand off `--status fail` — charged",
		"`land.json`'s `details.fixes` names a repair that did not land",
		"a red the dependency audit raised",
	} {
		if !strings.Contains(flat, strings.Join(strings.Fields(want), " ")) {
			t.Errorf("workflows/integrate/skills/full-gate.md must state %q", want)
		}
	}
}

// TestBatchRepairFreshnessAndHandBack: the repair route's freshness never
// compares a file's round with a step's own — the brief carries the gate's
// round and the plan and the hand-back carry the brief round they answer —
// and a fix out of the tests-or-documentation scope is handed back with a
// plain done and no plan left to land.
func TestBatchRepairFreshnessAndHandBack(t *testing.T) {
	repair := w98Flat(t, "workflows/integrate/skills/repair.md")
	for _, want := range []string{
		"The brief's `round` is the gate's, never yours — no comparison with your own round decides anything",
		"`\"brief_round\": <the brief's round>`",
		"an existing plan answering this very brief is kept: check its branch out as it stands (never `checkout -B`, never rewritten history)",
		"hand the units back: write `artifacts/integrate/repair-refused.json`",
		"remove the repair plan file",
		"hand off `done`",
	} {
		if !strings.Contains(repair, strings.Join(strings.Fields(want), " ")) {
			t.Errorf("workflows/integrate/skills/repair.md must state %q", want)
		}
	}
	if strings.Contains(repair, "--status rewind") {
		t.Errorf("workflows/integrate/skills/repair.md hands off a rewind — to the later step the daemon always refuses it")
	}
	review := w98Flat(t, "workflows/integrate/steps/review.md")
	for _, want := range []string{
		"whose `brief_round` equals the brief's `round`",
		"the refusal of this brief, a plan answering an older brief, or no plan at all: nothing to judge",
	} {
		if !strings.Contains(review, strings.Join(strings.Fields(want), " ")) {
			t.Errorf("workflows/integrate/steps/review.md must state %q", want)
		}
	}
}

// TestBatchLandDescribesThePlanItLands: the land step's script describes the
// plan the round-decoupled repair writes — keyed by brief_round — and the
// landing semantics: a merged PR counts as landed only when the branch head
// it names is in its merge.
func TestBatchLandDescribesThePlanItLands(t *testing.T) {
	doc := w98Flat(t, "workflows/_shared/scripts/land.py")
	for _, want := range []string{
		"{\"brief_round\": <the brief's round>, \"repos\": [{\"name\", \"branch\", \"base\", \"head\", \"units\", \"items\"}]}",
		"A merged PR counts as this round's landing only when the branch head it names is already in its merge",
	} {
		if !strings.Contains(doc, strings.Join(strings.Fields(want), " ")) {
			t.Errorf("workflows/_shared/scripts/land.py must state %q", want)
		}
	}
	skill := w98Flat(t, "workflows/integrate/skills/land.md")
	if !strings.Contains(skill, "its `brief_round` equals `artifacts/integrate/repair.json`'s `round`") {
		t.Errorf("workflows/integrate/skills/land.md must take this round's plan by its brief_round")
	}
}

// TestBatchFullGateHonorsTheHandBack: the repair's hand-back is honored on
// the gate's next run — the hand-back always answers an earlier run's
// brief, so this round hands the red over and writes no new brief. A
// hand-back scoped to "this brief" would send the batch around the repair
// route again until the rewind budget is spent.
func TestBatchFullGateHonorsTheHandBack(t *testing.T) {
	flat := w98Flat(t, "workflows/integrate/skills/full-gate.md")
	want := "never take the repair route over an `artifacts/integrate/repair-refused.json`: the hand-back always answers an earlier run's brief — the repair found those units out of the tests-or-documentation scope, so this round hands the red over and writes no new brief"
	if !strings.Contains(flat, strings.Join(strings.Fields(want), " ")) {
		t.Errorf("workflows/integrate/skills/full-gate.md must state %q", want)
	}
	for _, banned := range []string{"answers this round's brief", "A refusal of an older brief is history"} {
		if strings.Contains(flat, strings.Join(strings.Fields(banned), " ")) {
			t.Errorf("workflows/integrate/skills/full-gate.md must not scope the hand-back to this brief: %q", banned)
		}
	}
}
