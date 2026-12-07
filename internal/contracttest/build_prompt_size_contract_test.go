package test

// build_prompt_size_contract_test.go: the develop lane's build prompt —
// its step definition as dispatch renders it, fragments included, plus
// the build skill — stays at most 70% of the size it had before the
// step and the skill were cut to one copy of each rule. The header every
// step shares is outside the measure.

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/silgrid/polyforge/internal/common/workflow"
)

// buildPromptBaseline is the measure at the integration base the cut
// started from (rendered definition 48209 + skill 22335 bytes).
const buildPromptBaseline = 70544

func TestBuildPromptIsAtMostSeventyPercentOfItsBaseline(t *testing.T) {
	vars, params := testQualityStepVars(t, "develop", "build")
	def, err := workflow.RenderDefinition(filepath.Join(v1Root(t), "workflows", "develop"), "build", vars, params)
	if err != nil {
		t.Fatalf("render develop/build: %v", err)
	}
	skill, err := os.ReadFile(filepath.Join(v1Root(t), "workflows", "_shared", "skills", "build.md"))
	if err != nil {
		t.Fatal(err)
	}
	got := len(def) + len(skill)
	limit := buildPromptBaseline * 7 / 10
	t.Logf("build prompt: definition %d + skill %d = %d bytes (limit %d, baseline %d)", len(def), len(skill), got, limit, buildPromptBaseline)
	if got > limit {
		t.Errorf("the build prompt is %d bytes, over %d (70%% of %d): cut a repeated rule, not a rule", got, limit, buildPromptBaseline)
	}
}
