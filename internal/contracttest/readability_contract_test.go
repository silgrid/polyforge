package test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// readabilityCardRules is the question card's rule set (AC1): the first line
// states the decision in one short sentence, then the evidence is itemized,
// then the four-column table; one thing per sentence; a supplement gets its
// own sentence; identifiers and paths take code format; one evidence item a
// line within 120 characters; facts checkable from the repo, tools and memory
// are checked first, and the card asks only for a decision.
var readabilityCardRules = []string{
	"第一行用一句短句说明本次要定的决定",
	"接着逐条列出证据",
	"没有证据时直接从表格开始",
	"每句表达一件事",
	"单句控制在 40 字以内",
	"英文句控制在 20 词以内",
	"需要补充说明时另起一句",
	"括号里只放一句完整说明",
	"标识符、路径和命令用反引号代码格式标注",
	"证据一条一行",
	"单条控制在 120 字以内",
	"能从仓库、工具和记忆查到的事实先查清并写进证据",
	"问题卡只承载需要 owner 决定的取舍",
}

// TestQuestionCardReadabilityContract: the skill's envelope face carries the
// positive readability rules of a question card.
func TestQuestionCardReadabilityContract(t *testing.T) {
	flat := w68Flat(t, "skills/output-format/SKILL.md")
	for _, want := range readabilityCardRules {
		if !strings.Contains(flat, want) {
			t.Errorf("skills/output-format/SKILL.md lacks the question-card rule %q", want)
		}
	}
}

// readabilityChecklistRules are the advisory checklist's mechanical items and
// its advisory-only statement (AC3): the length hints, the semicolon and the
// evidence-line hints, the threshold rule, and the fact that no gate reads it.
var readabilityChecklistRules = []string{
	"只提示，不阻断",
	"中文单句 40 字以内",
	"英文单句 20 词以内",
	"单条 120 字以内",
	"`;` 或 `；`",
	"长度等于阈值时不提示，超过阈值才提示",
	"没有脚本读取它",
	"没有步骤因它失败",
}

func TestReadabilityChecklistIsAdvisory(t *testing.T) {
	root := v1Root(t)
	raw, err := os.ReadFile(filepath.Join(root, "workflows", "_shared", "readability_checklist.md"))
	if err != nil {
		t.Fatalf("workflows/_shared/readability_checklist.md: %v — the advisory fragment must exist", err)
	}
	body := strings.TrimSpace(string(raw))
	flat := strings.Join(strings.Fields(body), " ")
	for _, want := range readabilityChecklistRules {
		if !strings.Contains(flat, want) {
			t.Errorf("workflows/_shared/readability_checklist.md lacks %q", want)
		}
	}

}
