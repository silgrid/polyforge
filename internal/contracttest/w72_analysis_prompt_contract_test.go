// carries: packages/pf-station/src/analysis/analysis_prompt.md

package test

// w72_analysis_prompt_contract_test.go (polyforge#72, u5 — AC7;
// polyforge#89 AC3; polyforge#213 AC1): the
// analysis task's prompt template — embedded into the daemon binary
// with go:embed and read here from the repository source (the embedded
// copy IS this file at compile time; the daemon package fails to build
// without it). The contract: the ticket's 9-item report format defined
// by skills/polyforge/verbs/submit.md, with each item's heading shape
// fixed (`### <n>. <标题>`), the question split and the five triggers
// the station's decision parses, the plan section above the size
// threshold, the narrow write command the task writes through, and no
// project or component name anywhere (the template ships with the
// binary and serves any project); the estimate line's fixed form, the
// decidability requirement, the per-acceptance test case and the
// hand-back section.

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestW72AnalysisPromptTemplateContract(t *testing.T) {
	rel := filepath.Join("packages", "pf-station", "src", "analysis", "analysis_prompt.md")
	raw, err := os.ReadFile(filepath.Join(v1Root(t), rel))
	if err != nil {
		t.Fatalf("%s must exist — the analysis prompt template the daemon embeds: %v", rel, err)
	}
	doc := string(raw)
	flat := strings.Join(strings.Fields(doc), " ")

	// The 9-item report format, one heading shape for every item.
	for _, want := range []string{
		"### <n>. <标题>",
		"改动范围",
		"动作 + 精确命令 + 可观察结果",
		"断言旧行为的已有测试与文档",
		"依赖或冲突",
		"相关记忆",
		"风险",
		"问人清单",
		"不拍板",
	} {
		if !strings.Contains(flat, want) {
			t.Errorf("%s must carry %q — the 7-item report format and its heading shape (AC7)", rel, want)
		}
	}

	// The write path the task uses, and the continue-don't-restart rule
	// (AC10's prompt side).
	for _, want := range []string{
		"pf task analysis-write",
		"接着写",
		"不从头",
	} {
		if !strings.Contains(flat, want) {
			t.Errorf("%s must carry %q — the narrow write command and the continuation rule (AC7/AC10)", rel, want)
		}
	}

	// The preparation's rules: questions split into prototype-answered
	// and person-answered ones, the five triggers a question must name,
	// the fixed question line, and the plan an independent review reads
	// above the size threshold — size never sends a question to a person.
	for _, want := range []string{
		"先原型再问",
		"跑一次就能回答",
		"scratch 目录",
		"与已有裁定冲突",
		"改变产品行为",
		"删除数据或对外写入",
		"凭据或权限",
		"验收写不清",
		"### 7. 已定（原型验证）",
		"### 8. 问人清单",
		"### 9. 建议车道",
		"建议车道：<车道名>",
		"涉及路径：<仓库>:<路径>",
		"- [<触发>] <问题>；选项：<A …／B …>；推荐：<…>",
		"组件：N 个（<组件名>、…）",
		"(proof: <命令>, run in <运行目录>; expect: <可观察的结果>)",
		"[能失败]",
		"[人工核对: <明确的人工步骤>]",
		"[需要能力: <名>]",
		"### 方案",
		"超过 20 个",
		"达到 3 个",
		"独立的审查代理",
		"## 方案审查",
		"规模大小不是问人的理由",
	} {
		if !strings.Contains(flat, want) {
			t.Errorf("%s must carry %q — the preparation's question split, triggers and plan rule", rel, want)
		}
	}
	for _, gone := range []string{"升级 epic 建议", "> 30 个文件", "3 / 8 / 30"} {
		if strings.Contains(doc, gone) {
			t.Errorf("%s still carries %q — size no longer recommends an epic; it only calls for a reviewed plan", rel, gone)
		}
	}

	// polyforge#213 (AC1): the analysis's output requirements — the fixed
	// estimate line (its own line, no list marker, no backticks), the
	// decidability requirement, the per-acceptance test case and the
	// hand-back section.
	for _, want := range []string{
		"估算：<仓库> 新增 N 个文件、修改 M 个文件、单元 K 个",
		"每个仓库一行",
		"单独成行",
		"不加列表符号",
		"不加反引号",
		"可判定",
		"边界情况",
		"做不到时怎么办",
	} {
		if !strings.Contains(flat, want) {
			t.Errorf("%s must carry %q — polyforge#213 AC1's estimate line and decidability requirement", rel, want)
		}
	}

	// The test-case record sits in item 2's own line: the name and file,
	// the input, the independently derived expected value and at least one
	// counterexample (polyforge#213 AC1; scoped, so moving the words to
	// another item is red).
	item2 := ""
	for _, line := range strings.Split(doc, "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "2. ") {
			item2 = strings.Join(strings.Fields(line), " ")
			break
		}
	}
	if item2 == "" {
		t.Fatalf("%s carries no 2. item line — the test-case record belongs there (polyforge#213 AC1)", rel)
	}
	for _, want := range []string{"测试用例", "输入", "独立推导的期望值", "反例"} {
		if !strings.Contains(item2, want) {
			t.Errorf("the 2. item line of %s must carry %q — the per-acceptance test case (polyforge#213 AC1)", rel, want)
		}
	}

	// The hand-back section, scoped from its heading to the next level-2
	// heading: the analysis's own heading and the three situations the
	// ticket names (polyforge#213 AC1).
	handBack := strings.Join(strings.Fields(pf118Section(t, doc, "## 何时必须交回", "## ")), " ")
	for _, want := range []string{
		"### 何时必须交回",
		"分析与代码对不上",
		"测试用例看起来不对",
		"分析没提到的接口",
	} {
		if !strings.Contains(handBack, want) {
			t.Errorf("the hand-back section of %s must carry %q (polyforge#213 AC1)", rel, want)
		}
	}

	// No project or component name: the template ships with the binary
	// and serves any project (AC7).
	for _, banned := range []string{"polyforge", "aihub", "pi-web", "webui"} {
		if strings.Contains(strings.ToLower(doc), banned) {
			t.Errorf("%s names the project/component %q — the template text is project-neutral (AC7)", rel, banned)
		}
	}
}
