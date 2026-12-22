// carries: skills/polyforge/verbs/submit.md, skills/polyforge/SKILL.md, skills/polyforge/verbs/file.md, skills/ticket-talk/SKILL.md

package test

// w460_submit_acceptance_skill_contract_test.go: a text contract.
//
// The routing skill's submit action checks the ticket for acceptance before
// `pf submit` runs: no criterion under `## Acceptance` or `## 验收` means stop,
// tell the user the ticket needs interaction first, and settle it through the
// ticket-talk skill. The chat rules — facts checked by the agent, trade-offs
// asked in one round with a recommendation each, the clarity standard, the
// three-sentence brief and the acceptance, and the owner's explicit 「可以跑」
// (small tickets too, one round) — live once in skills/ticket-talk/SKILL.md.
// `pf submit`'s own refusal (AC2) is the mechanical backstop; this test pins
// the prompt text, the only mechanical contract a session agent's skill has
// (the w205/w202 convention).

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestSubmitAcceptanceSkillContract(t *testing.T) {
	root := v1Root(t)
	read := func(rel string) string {
		t.Helper()
		b, err := os.ReadFile(filepath.Join(root, rel))
		if err != nil {
			t.Fatalf("%s is routing-skill text the acceptance check must extend: %v", rel, err)
		}
		return string(b)
	}

	// verbs/submit.md owns the acceptance check itself and points at ticket-talk.
	submitRel := filepath.Join("skills", "polyforge", "verbs", "submit.md")
	submit := read(submitRel)
	const heading = "## Before submitting: the acceptance check"
	hi := strings.Index(submit, heading)
	si := strings.Index(submit, "\n## Success")
	switch {
	case hi < 0:
		t.Errorf("%s must carry the section %q — the acceptance check runs before `pf submit`", submitRel, heading)
	case si < 0 || hi > si:
		t.Errorf("%s's %q must come before `## Success` (the check runs before `pf submit`)", submitRel, heading)
	}
	section := ""
	if hi >= 0 {
		section = submit[hi+len(heading):]
		if end := strings.Index(section, "\n## "); end >= 0 {
			section = section[:end]
		}
	}
	for _, want := range []string{
		"`## Acceptance` or `## 验收`",
		"这张票需要先交互、补齐验收才能提交",
		"ticket-talk",
		"--allow-no-acceptance",
	} {
		if !strings.Contains(section, want) {
			t.Errorf("%s's acceptance-check section must carry %q — no criterion means stop, tell the user 「这张票需要先交互、补齐验收才能提交」, settle it through ticket-talk; `--allow-no-acceptance` only on the owner's explicit say-so", submitRel, want)
		}
	}
	for _, gone := range []string{"then grill in the", "what it does, why, its scope", "Survey the code with a read-only subagent"} {
		if strings.Contains(submit, gone) {
			t.Errorf("%s still carries the old grill step %q — the chat procedure lives once in skills/ticket-talk/SKILL.md", submitRel, gone)
		}
	}
	paras := strings.Split(section, "\n\n")
	paraWith := func(marker string) (string, bool) {
		for _, p := range paras {
			if strings.Contains(p, marker) {
				return p, true
			}
		}
		return "", false
	}
	if p, ok := paraWith("code or tests"); !ok || !strings.Contains(p, "`develop`") {
		t.Errorf("%s's acceptance-check section must state the lane rule in one paragraph: a change to code or tests goes to `develop`", submitRel)
	}
	submitFlat := strings.Join(strings.Fields(submit), " ")
	for _, want := range []string{
		"waiting on a person in `needs_owner`",
		"each item is its own subsection headed `### <n>. <标题>`",
		"Submitting counts as the owner's confirmation",
		"Present → the check passes.",
		"Pass the ticket's lane again in the same edit",
		"Then the owner confirms",
	} {
		if !strings.Contains(submitFlat, want) {
			t.Errorf("%s must carry %q — the analysis waits in needs_owner, the report items are ### subsections, submitting equals the owner's confirmation, and a draft is decided when its lane is passed again", submitRel, want)
		}
	}
	// No-compat: the old sentence calling a ticket without the section legal
	// to submit is rewritten, not kept.
	for _, p := range strings.Split(submit, "\n\n") {
		if strings.Contains(p, "Acceptance") && strings.Contains(p, "is legal") {
			t.Errorf("%s still says a ticket without an acceptance section is legal to submit; `pf submit` now refuses it:\n%s", submitRel, p)
		}
	}

	// The chat skill owns the whole procedure, once.
	talkRel := filepath.Join("skills", "ticket-talk", "SKILL.md")
	talk := read(talkRel)
	for _, want := range []string{
		"按顺序走：问清 → 写成方案 → 拆分 → 用户说可以跑 → 就绪",
		"事实由你查",
		"取舍问用户",
		"要读很多文件时派只读子代理",
		"一轮只问现在就能定的，并且一次问完",
		"用表格问，每题都有推荐答案，用户回「按推荐」就能全部接受",
		"用户没回答的题不算同意",
		"用户推翻了前面的决定，就重新检查依赖它的决定",
		"**聊清的标准**",
		"做什么、为什么、不做什么都定了",
		"每个改变行为的地方都知道怎么验证",
		"没有「先这样，做的时候再看」",
		"你用三句话复述，用户认可",
		"小票也要用户说「可以跑」，只问一轮：查完事实，给出三句说明和验收，直接问「可以跑吗？」",
		"**做什么：**",
		"**为什么：**",
		"**做完后：**",
		"proof: <命令>, run in <目录>; expect: <可观察的结果>",
		"— carried by <步骤>",
		"9 项格式",
		"第 8 项只留还没定的",
		"执行表",
		"同一波里的单元不改同一个文件",
		"依赖写到单元",
		"needs_owner",
		"没有设置就用 `develop`",
		"会话建的票记为 AI 发起，需要加 `--approve`",
		"否则票会一直停在草稿",
		"不要求验收的车道，绑定的那一刻就会就绪",
		"用户明确同意才转就绪",
		"看起来不错",
		"先这样",
		"pf file analysis confirm",
		"提交就等于确认",
		"没有用户的同意不能用它",
		"pf file analysis answer",
		"整理存量票",
		"pf cancel",
	} {
		if !strings.Contains(talk, want) {
			t.Errorf("%s must carry %q — the chat procedure, clarity standard, plan, split, filing, confirmation and existing-ticket flow live here", talkRel, want)
		}
	}
	for _, want := range []string{"跑一次就能知道的事，在 scratch 目录里跑一次", "关键前提要试过", "先试，再推荐"} {
		if !strings.Contains(talk, want) {
			t.Errorf("%s must carry %q — experiments and feasibility checks happen before filing, only their conclusion goes into the ticket", talkRel, want)
		}
	}
	for _, gone := range []string{"【小票", "写法 B", "（B）", "永不无人值守", "expected diff size", "lane risk surface"} {
		if strings.Contains(talk, gone) {
			t.Errorf("%s still carries the retired small-ticket alternative or size vocabulary %q", talkRel, gone)
		}
	}

	// SKILL.md points from inside rule 7 (no new heading).
	skillRel := filepath.Join("skills", "polyforge", "SKILL.md")
	skill := read(skillRel)
	r7 := strings.Index(skill, "7. **Execution work routes into the lifecycle")
	r8 := strings.Index(skill, "8. **Sync the session clone")
	if r7 < 0 || r8 < 0 || r8 < r7 {
		t.Fatalf("%s lost session rule 7 or 8", skillRel)
	}
	rule7 := skill[r7:r8]
	for _, want := range []string{"acceptance check", "verbs/submit.md", "Filing does not grill", "ticket-talk", "skills/ticket-talk/SKILL.md"} {
		if !strings.Contains(rule7, want) {
			t.Errorf("%s session rule 7 must carry %q — submit runs the acceptance check of verbs/submit.md first; filing does not grill; the chat is ticket-talk", skillRel, want)
		}
	}
	if !strings.Contains(skill, "| 聊票 / 把这件事聊清楚") {
		t.Errorf("%s's routing table must map 聊票 / 把这件事聊清楚 / 整理一下存量票 to ticket-talk", skillRel)
	}

	// verbs/file.md: creation may record a bare idea and points at ticket-talk.
	fileRel := filepath.Join("skills", "polyforge", "verbs", "file.md")
	if !strings.Contains(read(fileRel), "Filing does not grill") {
		t.Errorf("%s must say %q — an idea may be filed as-is; the chat happens through ticket-talk before submit", fileRel, "Filing does not grill")
	}
	if !strings.Contains(read(fileRel), "ticket-talk") {
		t.Errorf("%s must point at the ticket-talk skill", fileRel)
	}

	// AC7 reverse: the old rule flags must not come back to the routing files.
	for _, rel := range []string{submitRel, fileRel, skillRel, filepath.Join("skills", "polyforge", "verbs", "execute-intent.md")} {
		text := read(rel)
		for _, bad := range []string{"then grill in the", "The pre-submit confirmation rule", "requirement is **very clear**", "small ticket is submitted directly", "belongs to the grill", "expected diff size", "lane risk surface"} {
			if strings.Contains(text, bad) {
				t.Errorf("%s still carries the moved rule phrase %q — the grill rules live only in %s", rel, bad, talkRel)
			}
		}
	}
}
