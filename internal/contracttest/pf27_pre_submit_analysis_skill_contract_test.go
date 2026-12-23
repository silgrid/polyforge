// carries: skills/ticket-talk/SKILL.md, skills/polyforge/verbs/submit.md, skills/polyforge/verbs/file.md, skills/polyforge/verbs/execute-intent.md, skills/polyforge/verbs/queue.md, skills/polyforge/SKILL.md, docs/contributing.md, docs/reference/commands.md, docs/reference/uds-routes.md, docs/user-guide.md, docs/bundles.md

package test

// pf27_pre_submit_analysis_skill_contract_test.go: a text contract.
// A ticket's plan is reviewed by the session that talked
// it through: ticket-talk owns the steps and the reviewer's checklist,
// verbs/submit.md the machine checks of `pf file review` and the `## 分析`
// format, and every other page names the verb and points there. No page
// teaches a host-scheduled analysis or a verb that went with it.

import (
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

func pf27Read(t *testing.T, rel string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(v1Root(t), rel))
	if err != nil {
		t.Fatalf("%s: %v", rel, err)
	}
	return string(b)
}

// pf27Section answers the text of doc between heading and the next heading of
// the same or a higher level, whitespace-flattened: the pages are hard-wrapped.
func pf27Section(doc, heading string) string {
	_, rest, ok := strings.Cut(doc, "\n"+heading+"\n")
	if !ok {
		return ""
	}
	level := strings.Index(heading, " ")
	if loc := regexp.MustCompile(`\n#{2,` + string(rune('0'+level)) + `} `).FindStringIndex(rest); loc != nil {
		rest = rest[:loc[0]]
	}
	return strings.Join(strings.Fields(rest), " ")
}

func TestPlanReviewTextContract(t *testing.T) {
	sections := []struct {
		rel, heading string
		wants        []string
	}{
		{"skills/ticket-talk/SKILL.md", "## 5. 审方案", []string{
			"每张要开发的票都审", "只读子代理", "最新代码", "不跑整套测试，不做原型", "「已定」是用户的决定，不推翻",
			"结论：通过｜改后通过｜退回", "审查方式：子代理｜会话自查", "不能有一级、二级标题", "没有子代理（例如 Antigravity）",
			"`pf file review <票> --content @<结论文件>`", "**第二次只核对上次提的点**", "两次还没过，把剩下的问题摆给用户定",
			"又改了「已定」或验收，就重新审一次", "`pf file review <票> --skip '<用户原话>'`", "没有用户的原话不能用它",
		}},
		{"skills/polyforge/verbs/submit.md", "## Before submitting: the plan review", []string{
			"pf file review <id> --content", "pf file review <id> --skip", "body and status as they were",
			"`needs_owner`", "`## 方案审查`", "「免审查（<date>，<who>）", "`default_workflow`", "only on `通过` or `--skip`",
			"`pf file analysis confirm <id> [--approve]`", "defined here and here only", "headed `### <n>. <标题>`",
			"改动范围", "组件：0 个", "底层：", "涉及路径：", "`.polyforge/verify-scope.conf`", "依赖：after #N",
			"断言旧行为的已有测试与文档", "`pf recall`", "风险", "`### 何时必须交回`",
		}},
		{"skills/polyforge/verbs/file.md", "### Plan review", []string{"`pf file review`", "`skills/ticket-talk/SKILL.md`", "defined once in `verbs/submit.md`"}},
		{"skills/polyforge/verbs/file.md", "### Acceptance at creation", []string{"the command that shows the criterion holds", "expect: <the result>", "— carried by build"}},
		{"docs/reference/commands.md", "### `pf file review` — record a ticket's plan review", []string{
			"POST /ticket/review", "REVIEW_CHECKS", "`needs_owner`", "`components` and `foundational`", "300 seconds",
			"only on `通过` or `--skip`", "`draft`, `needs_owner` or unclaimed `ready`", "`pf file analysis confirm <id> [--approve]`",
		}},
	}
	for _, s := range sections {
		text := pf27Section(pf27Read(t, s.rel), s.heading)
		if text == "" {
			t.Errorf("%s must carry the section %q", s.rel, s.heading)
			continue
		}
		for _, want := range s.wants {
			if !strings.Contains(text, want) {
				t.Errorf("%s's %q must carry %q", s.rel, s.heading, want)
			}
		}
	}

	pages := map[string][]string{
		"skills/polyforge/SKILL.md":                {"plan review", "`pf file review <id>`", "Nothing on the host prepares a ticket for you"},
		"skills/polyforge/verbs/file.md":           {"— carried by <step id>`", "the carrier, which stays last"},
		"skills/polyforge/verbs/execute-intent.md": {"`pf file review <id>`", "`skills/ticket-talk/SKILL.md`", "`verbs/submit.md`", "riding before the carrier"},
		"skills/polyforge/verbs/queue.md":          {"需要交互：未分析", "`\"analysis_missing\": true`", "`pf file review <id>`"},
		"docs/reference/commands.md":               {"--allow-no-acceptance", "需要交互：未分析", "\"analysis_missing\": true", "both marks when both are missing"},
		"docs/reference/uds-routes.md":             {"`/ticket/review`", "`verdict` one of `pass`, `revise`, `reject` and `waived`"},
		"docs/user-guide.md":                       {"pf file review demo#7", "「等你确认」", "「确认并开跑」", "--skip"},
		"docs/bundles.md":                          {"`pf file review`", "需要交互：未分析", "neither check runs"},
		"docs/contributing.md":                     {"`pf file review`", "需要交互：未分析"},
	}
	for rel, wants := range pages {
		flat := strings.Join(strings.Fields(pf27Read(t, rel)), " ")
		for _, want := range wants {
			if !strings.Contains(flat, want) {
				t.Errorf("%s must carry %q", rel, want)
			}
		}
	}
}

// pf27Retired matches what went with the host's own preparation and with the
// project's own butler session. The classes keep this file out of a plain search
// for the same words.
var pf27Retired = regexp.MustCompile(`suggest[-]lane|allow-no[-]analysis|analysis[ ](?:redo|answer)|历次[分]析|由分析[建]议|待人[回]答|免[分]析|分析待[确]认|analysis[_]unconfirmed|pf task[ ]queue` +
	`|(?i:project[ -]butler)|项目[管]家|等管家[验]收|--[a]ccept(?:[^a-z-]|$)|--role ticket[-]butler|butler[.]project|--idem(?:[^a-z]|$)`)

func TestRetiredPreparationIsNotTaught(t *testing.T) {
	for _, dir := range []string{"skills", "workflows", "docs"} {
		err := filepath.WalkDir(filepath.Join(v1Root(t), dir), func(p string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			// the upgrade notes and the design archive keep their history
			if d.IsDir() {
				if d.Name() == "upgrade.d" || d.Name() == "design" {
					return filepath.SkipDir
				}
				return nil
			}
			if !strings.HasSuffix(p, ".md") || d.Name() == "upgrade.md" {
				return nil
			}
			b, err := os.ReadFile(p)
			if err != nil {
				return err
			}
			flat := strings.Join(strings.Fields(string(b)), " ")
			if bad := pf27Retired.FindString(flat); bad != "" {
				t.Errorf("%s still teaches %q", p, bad)
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
}
