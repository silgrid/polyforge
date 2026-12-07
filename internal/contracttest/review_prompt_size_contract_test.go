package test

// review_prompt_size_contract_test.go: the develop lane's review prompt —
// its rendered step definition and its skill's body, the text the step's
// model reads beside the shared header every step carries — stays at most
// 70% of the size it had before the review judged only the five blocking
// classes and stopped repeating the hand-off gate's subset. The baseline is
// the bytes the same render gave on that tree.

import (
	"path/filepath"
	"testing"

	"github.com/silgrid/polyforge/internal/common/workflow"
)

const reviewPromptBaselineBytes = 42027

func reviewPromptBytes(t *testing.T) int {
	t.Helper()
	dir := filepath.Join(v1Root(t), "workflows", "develop")
	lane, errs := workflow.Load(dir)
	if len(errs) > 0 || lane == nil {
		t.Fatalf("the develop lane does not load: %v", errs)
	}
	for _, s := range lane.Steps {
		if s.ID != "review" {
			continue
		}
		def, err := workflow.RenderDefinition(dir, s.ID, s.Vars, s.Params)
		if err != nil {
			t.Fatal(err)
		}
		sk, err := lane.Skill(s.Skill)
		if err != nil {
			t.Fatal(err)
		}
		return len(def) + len(sk.Body)
	}
	t.Fatal("the develop lane has no review step")
	return 0
}

func TestReviewPromptIsAtMostSeventyPercentOfItsBaseline(t *testing.T) {
	got := reviewPromptBytes(t)
	t.Logf("review prompt: %d bytes (baseline %d)", got, reviewPromptBaselineBytes)
	if got*10 > reviewPromptBaselineBytes*7 {
		t.Errorf("the review prompt is %d bytes, over 70%% of its %d-byte baseline", got, reviewPromptBaselineBytes)
	}
}
