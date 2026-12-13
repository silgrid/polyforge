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
)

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
