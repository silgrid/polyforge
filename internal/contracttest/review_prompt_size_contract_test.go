package test

// review_prompt_size_contract_test.go: the develop lane's review prompt —
// its rendered step definition and its skill's body, the text the step's
// model reads beside the shared header every step carries — stays at most
// 70% of the size it had before the review judged only the five blocking
// classes and stopped repeating the hand-off gate's subset. The baseline is
// the bytes the same render gave on that tree.

import (
	"path/filepath"
	"strings"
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

// TestReviewTakesHeavySlotsPerCommand: the develop and epic reviews take
// no heavy-run admission for the whole dispatch, and the shared review
// skill wraps exactly its two heavy lines — the replay and the analysis —
// in `pf step heavy --`, never a static one.
func TestReviewTakesHeavySlotsPerCommand(t *testing.T) {
	for _, laneName := range []string{"develop", "epic"} {
		lane, errs := workflow.Load(filepath.Join(v1Root(t), "workflows", laneName))
		if len(errs) > 0 || lane == nil {
			t.Fatalf("the %s lane does not load: %v", laneName, errs)
		}
		for _, s := range lane.Steps {
			if s.ID == "review" && s.Resources != nil && s.Resources.Heavy() {
				t.Errorf("%s's review takes the heavy-run admission for its whole dispatch", laneName)
			}
		}
	}
	var heavy []string
	for _, line := range strings.Split(w80Read(t, "workflows/_shared/skills/review.md"), "\n") {
		if i := strings.Index(line, "`pf step heavy -- \"$PF_PYTHON\" \"$PF_SHARED_DIR/scripts/facts.py\" "); i >= 0 {
			heavy = append(heavy, strings.Fields(line[i+len("`pf step heavy -- \"$PF_PYTHON\" \"$PF_SHARED_DIR/scripts/facts.py\" "):])[0])
		}
	}
	if strings.Join(heavy, " ") != "build analysis" {
		t.Errorf("the review skill's pf step heavy lines are %v, want exactly the replay (build) and the analysis", heavy)
	}
}
