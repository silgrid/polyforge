// carries: docs/reference/workflow-contract.md, docs/reference/config.md, docs/reference/commands.md, docs/bundles.md, skills/polyforge/SKILL.md, skills/polyforge/verbs/doctor.md, workflows/develop/LANE.md

package test

// A project skip belongs to the frozen settings, not the lane header.

import (
	"strings"
	"testing"
)

// w521Section answers the body of the first heading of page whose text
// starts with heading, up to the next heading of the same or a higher
// level ("" when absent).
func w521Section(page, heading string) string {
	lines := strings.Split(page, "\n")
	for i, l := range lines {
		m := w254HeadingRe.FindStringSubmatch(l)
		if m == nil || !strings.HasPrefix(m[2], heading) {
			continue
		}
		level := len(m[1])
		var b strings.Builder
		for _, l2 := range lines[i+1:] {
			if m2 := w254HeadingRe.FindStringSubmatch(l2); m2 != nil && len(m2[1]) <= level {
				break
			}
			b.WriteString(l2)
			b.WriteByte('\n')
		}
		return b.String()
	}
	return ""
}

func TestDocsTeachTheProjectSkip(t *testing.T) {
	need := func(path, body string, needles ...string) {
		t.Helper()
		norm := w254Norm(body)
		for _, n := range needles {
			if !strings.Contains(norm, n) {
				t.Errorf("%s does not say %q", path, n)
			}
		}
	}

	contract := w521Section(w254Read(t, "docs/reference/workflow-contract.md"), "Butler decisions")
	need("docs/reference/workflow-contract.md", contract,
		"`pf run start <wi>` claims and snapshots", "`pf run show <wi>`",
		"`step.merge.skip = true`", "`pf run decide", "Decisions go in the ledger and on the work item",
		"`pf run publish` pushes forward and opens or updates the PR",
		"go from publish to wrap without calling merge. Record `published`, not `landed`", "`pf run wrap` records close-out attributes",
		"`step.merge.skip = true` is frozen on first claim. Neither a re-claim nor `pf answer` changes that set",
		"Record the route and its evidence with `pf run decide` on the work item",
	)

	// The config reference: the key, its class, the refusal, the ignored
	// hand-written skip, the per-lane reach — and never the retired phrase.
	config := w254Read(t, "docs/reference/config.md")
	need("docs/reference/config.md", config,
		"steps.<project>.<step-id>.skip",
		"next-claim",
		"`skippable: true`",
		"ignored",
		"micro",
	)
	if strings.Contains(config, "next claim") {
		t.Errorf("docs/reference/config.md says \"next claim\"")
	}
	skipSec := w521Section(config, "`steps.<project>.<step-id>.skip`")
	if skipSec == "" {
		t.Fatalf("docs/reference/config.md has no `steps.<project>.<step-id>.skip` section")
	}
	need("docs/reference/config.md (skip section)", skipSec, "next-claim", "pf config set", "refuse", "micro")

	commands := w254Read(t, "docs/reference/commands.md")
	wf := w521Section(commands, "`pf workflows`")
	need("docs/reference/commands.md (pf workflows)", wf, "`header`", "`files` maps `LANE.md` and each referenced brief")
	need("docs/reference/commands.md", commands, "steps.<project>.<step-id>.skip")
	need("docs/reference/commands.md (pf run)", w521Section(commands, "`pf run`"),
		"pf run show <wi>", "freeze its lane and project settings", "pf run publish <wi>", "pf run wrap <wi>", "Write the wrap report and follow-ups")

	// The lane's narrative and the bundles chapter.
	need("workflows/develop/LANE.md", w521Section(w254Read(t, "workflows/develop/LANE.md"), "merge（工具）"),
		"项目设了跳过 merge：publish 之后直接 wrap，票的结果是 `published`")
	need("docs/bundles.md", w254Read(t, "docs/bundles.md"),
		"For a publish-only result set `step.merge.skip = true`", "from publish to wrap and record `published`, not a landing", "frozen at first claim, not written into the lane file")

	// The routing skill and the doctor verb no longer say a step entry has
	// one key.
	for _, p := range []string{"skills/polyforge/SKILL.md", "skills/polyforge/verbs/doctor.md"} {
		body := w254Read(t, p)
		if strings.Contains(w254Norm(body), "`models` its one key") {
			t.Errorf("%s still says `models` is a step entry's one key", p)
		}
		need(p, body, "skip: true")
	}
	if strings.Contains(w254Read(t, "skills/polyforge/SKILL.md"), "next claim") {
		t.Errorf("skills/polyforge/SKILL.md says \"next claim\"")
	}

}
