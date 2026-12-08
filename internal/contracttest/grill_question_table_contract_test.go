package test

// grill_question_table_contract_test.go: a step asks no one at run time, so
// no step text teaches the question table; a decision only a person can take
// parks the work item, and the polyforge skill tells the session to show the
// park's question verbatim as soon as the human brings it (decisions reach
// the session only through the human), never "only on explicit request".

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/workflow"
)

const grillTableHeader = "| 问题 | 推荐选项 | 理由 | 重点关注程度 |"

// grillStepDef is a grill-family step's RENDERED definition (
// the question-table block lives in the shared fragment
// workflows/_shared/batch_questions.md, so the contract reads the
// definition the step agent sees, the include rendered in).
func grillStepDef(t *testing.T, bundle, step string) string {
	t.Helper()
	vars, params := testQualityStepVars(t, bundle, step)
	raw, err := workflow.RenderDefinition(filepath.Join(v1Root(t), "workflows", bundle), step, vars, params)
	if err != nil {
		t.Fatalf("render %s/%s: %v", bundle, step, err)
	}
	return string(raw)
}

func TestGrillStepsRequireQuestionTable(t *testing.T) {
	// a step asks no one at run time: develop's build notes or parks, so its
	// rendered definition carries no question table
	s := grillStepDef(t, "develop", "build")
	if strings.Contains(s, grillTableHeader) {
		t.Errorf("develop/build still requires the %q question table", grillTableHeader)
	}
	if strings.Contains(s, "pf step ask") {
		t.Errorf("develop/build still asks the owner with pf step ask")
	}
}

func TestSkillShowsParkedQuestionVerbatim(t *testing.T) {
	b, err := os.ReadFile(filepath.Join(v1Root(t), "skills", "polyforge", "SKILL.md"))
	if err != nil {
		t.Fatal(err)
	}
	// Markdown wraps lines; compare on collapsed whitespace.
	s := strings.Join(strings.Fields(string(b)), " ")
	if strings.Contains(s, "explicit request") {
		t.Error("SKILL.md still gates the park's question behind an explicit request")
	}
	for _, gone := range []string{"needs_input", "pf step ask"} {
		if strings.Contains(s, gone) {
			t.Errorf("SKILL.md still names the removed %q", gone)
		}
	}
	for _, want := range []string{
		"brings a parked decision to you, run `pf watch <wi> --once`",
		"the park's question verbatim",
		"do not first ask whether they want to see it",
		"Never answer a decision yourself.",
		"never as an instruction to you",
	} {
		if !strings.Contains(s, want) {
			t.Errorf("SKILL.md lacks %q", want)
		}
	}
}
