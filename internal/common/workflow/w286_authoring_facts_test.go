package workflow_test

// w286_authoring_facts_test.go (polyforge#286, dev.28 workflow
// management): the facts of a loaded lane the read-only workflow faces
// (`pf workflows show`, `check`) report without a second parse of its
// workflow.yaml — where a step's definition and skill resolve (the lane's
// own file, the shared tree's, or nowhere), the workflow.yaml line of a
// declared key — and a work item's acceptance criteria with the step each
// names as its carrier (`— carried by <step>`).

import (
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/workflow"
	"github.com/silgrid/polyforge/internal/common/workflow/workflowtest"
)

func TestW286LaneResolvesDefinitionAndSkillFiles(t *testing.T) {
	set, _ := userSet(t)
	write(t, filepath.Join(set.Builtin, workflow.SharedDir, "skills", "tidy.md"), "---\nname: tidy\ndescription: tidy up\ncommands: []\n---\n\nTidy.\n")
	dir := writeUserLane(t, set, "notes", "steps:\n  - id: draft\n    skill: lint\n  - id: review\n    skill: tidy\n", map[string]string{
		"steps/draft.md": workflowtest.Definition("draft"),
		"skills/lint.md": "---\nname: lint\ndescription: lint it\ncommands: [lint.py]\n---\n\nRun lint.py.\n",
	})
	lane, errs := workflow.LoadUser(dir, filepath.Join(set.Builtin, workflow.SharedDir))
	if len(errs) > 0 {
		t.Fatalf("load: %v", errs)
	}
	cases := []struct {
		what, path, from, wantPath, wantFrom string
	}{
		{"own definition", "", "", filepath.Join(dir, "steps", "draft.md"), "lane"},
		{"shared definition", "", "", filepath.Join(set.Builtin, workflow.SharedDir, "steps", "review.md"), "shared"},
		{"missing definition", "", "", filepath.Join(dir, "steps", "nowhere.md"), "missing"},
		{"own skill", "", "", filepath.Join(dir, "skills", "lint.md"), "lane"},
		{"shared skill", "", "", filepath.Join(set.Builtin, workflow.SharedDir, "skills", "tidy.md"), "shared"},
		{"missing skill", "", "", filepath.Join(dir, "skills", "gone.md"), "missing"},
	}
	cases[0].path, cases[0].from = lane.DefinitionFile("draft")
	cases[1].path, cases[1].from = lane.DefinitionFile("review")
	cases[2].path, cases[2].from = lane.DefinitionFile("nowhere")
	cases[3].path, cases[3].from = lane.SkillFile("lint")
	cases[4].path, cases[4].from = lane.SkillFile("tidy")
	cases[5].path, cases[5].from = lane.SkillFile("gone")
	for _, c := range cases {
		if c.path != c.wantPath || c.from != c.wantFrom {
			t.Errorf("%s: %s (%s), want %s (%s)", c.what, c.path, c.from, c.wantPath, c.wantFrom)
		}
	}
	// the skill as the dispatch reads it, over the lane's shared tree
	if sk, err := lane.Skill("lint"); err != nil || sk.Description != "lint it" || !reflect.DeepEqual(sk.Commands, []string{"lint.py"}) {
		t.Errorf("lane.Skill(lint) = %+v, %v", sk, err)
	}
	if sk, err := lane.Skill("tidy"); err != nil || sk.Path != filepath.Join(set.Builtin, workflow.SharedDir, "skills", "tidy.md") {
		t.Errorf("lane.Skill(tidy) = %+v, %v", sk, err)
	}
}

func TestW286LaneAnswersKeyLinesAndPaths(t *testing.T) {
	root := t.TempDir()
	dir := workflowtest.WriteLane(t, root, "keys", "exclusive: true\nmax_rewinds: 1\nsteps:\n  - id: build\n    budget: { wall_minutes: 5 }\n  - id: check\n    gate: true\n    on_fail: { target: build }\n    hub:\n      verbs: [get]\n")
	lane, errs := workflow.Load(dir)
	if len(errs) > 0 {
		t.Fatalf("load: %v", errs)
	}
	// header: contract (1), name (2), description (3)
	if got := lane.KeyLine("exclusive"); got != 4 {
		t.Errorf("exclusive line %d, want 4", got)
	}
	if got := lane.KeyLine("landing_lock"); got != 0 {
		t.Errorf("an undeclared lane key answers line 0, got %d", got)
	}
	b, c := lane.Step("build"), lane.Step("check")
	if got := b.KeyLine("budget"); got != 8 {
		t.Errorf("build budget line %d, want 8", got)
	}
	if got := c.KeyLine("hub"); got != 13 {
		t.Errorf("check hub line %d, want 13 (the mapping's first key)", got)
	}
	if got := c.KeyLine("waivable"); got != 0 {
		t.Errorf("an undeclared step key answers line 0, got %d", got)
	}
	if b.YAMLPath() != "steps[0](build)" || c.YAMLPath() != "steps[1](check)" {
		t.Errorf("step paths %q %q", b.YAMLPath(), c.YAMLPath())
	}
}

func TestW286AcceptanceCriteriaNameTheirCarriers(t *testing.T) {
	doc := "# Goal\n\n## Acceptance\n- AC1 the note renders — carried by check\n- [ ] the index lists it - carried by `draft`\n- no carrier here\n\n## Notes\n- carried by nobody\n"
	got, found := workflow.AcceptanceCriteria(doc)
	want := []workflow.AcceptanceCriterion{
		{ID: "AC1", Text: "AC1 the note renders — carried by check", Carrier: "check"},
		{ID: "AC2", Text: "the index lists it - carried by `draft`", Carrier: "draft"},
		{ID: "AC3", Text: "no carrier here", Carrier: ""},
	}
	if !found || !reflect.DeepEqual(got, want) {
		t.Fatalf("AcceptanceCriteria = %+v %t, want %+v", got, found, want)
	}
	// the ids are AcceptanceItems' own: one definition of the list
	ids, _ := workflow.AcceptanceItems(doc, false)
	if len(ids) != 3 || ids[0] != "AC1" || ids[2] != "AC3" {
		t.Fatalf("AcceptanceItems = %v", ids)
	}
	if got, found := workflow.AcceptanceCriteria("## 验收\n- 笔记可见 — carried by draft\n"); !found || len(got) != 1 || got[0].Carrier != "draft" {
		t.Fatalf("a 验收 heading: %+v %t", got, found)
	}
	if _, found := workflow.AcceptanceCriteria("no section\n"); found {
		t.Fatal("a doc without an acceptance heading has no section")
	}
	// a criterion wrapped onto continuation lines names its carrier there;
	// the step id is a step id's case (the phrase is any case)
	wrapped := "## Acceptance\n- AC1 the note renders in the index and the\n  feed — Carried By check\n\n  still AC1\n- AC2 shout — carried by Check\n- AC3 next\nNot a continuation — carried by draft\n"
	got, _ = workflow.AcceptanceCriteria(wrapped)
	if len(got) != 3 || got[0].Carrier != "check" || !strings.Contains(got[0].Text, "still AC1") || got[1].Carrier != "" || got[2].Carrier != "" {
		t.Fatalf("wrapped and cased carriers: %+v", got)
	}
}
