// carries: skills/polyforge/verbs/file.md, skills/polyforge/verbs/followup.md, skills/ticket-talk/SKILL.md

package test

// w461_acceptance_at_creation_skill_contract_test.go: a text contract.
//
// Filing a ticket whose requirement is already clear enough — what to do, why,
// what it does not do and how each changed behavior is verified are settled,
// nothing is left for "we'll see when we build it", and the owner confirms the
// three-sentence restatement — writes `## Acceptance` at creation (each item
// verifiable in the carrier slot's shape, marked `— carried by build`), so the
// ticket passes the submit-time acceptance check — it is submitted once it
// passes the acceptance and the analysis checks (the pre-submit analysis,
// verbs/submit.md, still stands before submit); otherwise it is filed without
// acceptance and settled through skills/ticket-talk/SKILL.md before submit. A
// follow-up claim whose completion standard can be settled from the wrap's
// evidence is that case. Filing still does not grill (TestW460 pins that line).
// Sections are located by heading, never by position; this test pins the
// prompt text, the only mechanical contract a session agent's skill has.

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestAcceptanceAtCreationSkillContract(t *testing.T) {
	fileRel := filepath.Join("skills", "polyforge", "verbs", "file.md")
	raw, err := os.ReadFile(filepath.Join(v1Root(t), fileRel))
	if err != nil {
		t.Fatalf("read %s: %v", fileRel, err)
	}
	file := string(raw)
	const heading = "\n### Acceptance at creation\n"
	section := ""
	if _, after, ok := strings.Cut(file, heading); ok {
		section = after
		for _, next := range []string{"\n## ", "\n### "} {
			if i := strings.Index(section, next); i >= 0 {
				section = section[:i]
			}
		}
		section = strings.Join(strings.Fields(section), " ")
	} else {
		t.Errorf("%s must carry the subsection %q — when filing writes `## Acceptance`", fileRel, strings.TrimSpace(heading))
	}
	for _, want := range []string{
		"`## Acceptance`",
		"`Acceptance carrier` slot's shape",
		"the command that shows the criterion holds and the directory that command runs in",
		"— carried by build",
		"passes the submit-time acceptance check",
		"pre-submit analysis",
		"verbs/submit.md",
		"follow-up",
		"wrap",
		"skills/ticket-talk/SKILL.md",
	} {
		if section != "" && !strings.Contains(section, want) {
			t.Errorf("%s's \"Acceptance at creation\" must carry %q — only a requirement already clear enough gets `## Acceptance` at creation, each item verifiable and marked `— carried by build`, so it passes the submit-time acceptance check and is submitted once the pre-submit analysis is there too (polyforge#49 AC3); otherwise it is filed without one and settled through ticket-talk before submit; a follow-up whose completion standard the wrap's evidence settles is this case", fileRel, want)
		}
	}
	for _, gone := range []string{"submitted directly", "requirement is **very clear**"} {
		if strings.Contains(section, gone) {
			t.Errorf("%s's \"Acceptance at creation\" must not say %q — acceptance alone does not pass submit (the pre-submit analysis check stands too), and the clarity standard lives once in skills/ticket-talk/SKILL.md", fileRel, gone)
		}
	}
	if !strings.Contains(file, "Filing does not grill") {
		t.Errorf("%s must keep %q — an idea may be filed as-is; the acceptance is settled through ticket-talk before submit", fileRel, "Filing does not grill")
	}

	talkRel := filepath.Join("skills", "ticket-talk", "SKILL.md")
	talkRaw, err := os.ReadFile(filepath.Join(v1Root(t), talkRel))
	if err != nil {
		t.Fatalf("read %s: %v", talkRel, err)
	}
	talk := string(talkRaw)
	for _, want := range []string{
		"**聊清的标准**",
		"做什么、为什么、不做什么都定了",
		"每个改变行为的地方都知道怎么验证",
		"没有「先这样，做的时候再看」",
		"你用三句话复述，用户认可",
		"事实由你查",
		"取舍问用户",
		"一轮只问现在就能定的，并且一次问完",
		"每题都有推荐答案",
		"用户没回答的题不算同意",
		"**做什么：**",
		"**做完后：**",
		"proof: <命令>, run in <目录>; expect: <可观察的结果>",
		"— carried by <步骤>",
		"9 项格式",
		"verbs/submit.md",
		"用户明确同意才转就绪",
	} {
		if !strings.Contains(talk, want) {
			t.Errorf("%s must carry %q — the clarity standard, the question rounds (facts by the agent, trade-offs asked with a recommendation), the three-sentence brief, acceptance shape and the owner's explicit go live here (polyforge#49 AC3)", talkRel, want)
		}
	}

	claim := w152Section(w152Read(t, w152Fragment), "Claim")
	if claim == "" {
		t.Fatalf("%s lost its `## Claim` section", w152Fragment)
	}
	if strings.Contains(claim, "submitted directly") {
		t.Errorf("%s's Claim must not say the ticket can be submitted directly — it is submitted after the acceptance and the analysis checks pass (polyforge#49 AC3)", w152Fragment)
	}
	for _, want := range []string{"Acceptance at creation", "wrap", "evidence", "`## Acceptance`", "pre-submit analysis"} {
		if !strings.Contains(claim, want) {
			t.Errorf("%s's Claim must carry %q — a claimed item whose completion standard the wrap's evidence settles is filed with `## Acceptance` at creation (verbs/file.md, \"Acceptance at creation\")", w152Fragment, want)
		}
	}
}
