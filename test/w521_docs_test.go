// carries: docs/reference/workflow-contract.md, docs/reference/config.md, docs/reference/commands.md, docs/bundles.md, skills/polyforge/SKILL.md, skills/polyforge/verbs/doctor.md, skills/polyforge/verbs/override.md, workflows/develop/LANE.md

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
		"`workflows.<lane>.step.merge.skip = true`", "`pf run decide", "Decisions go in the ledger and on the work item",
		"`pf run publish` pushes forward and opens or updates the PR",
		"go from publish to wrap without calling merge. Record `published`, not `landed`", "`pf run wrap` records close-out attributes",
		"`workflows.<lane>.step.merge.skip = true` is frozen on first claim. Neither a re-claim nor `pf answer` changes that set",
		"Record the route and its evidence with `pf run decide` on the work item",
	)

	config := w254Read(t, "docs/reference/config.md")
	need("docs/reference/config.md (project settings)", w521Section(config, "Project settings"),
		"| `workflows.<lane>.step.<id>.skip` | Boolean project skip. Cannot be combined with `by`",
		"A step entry's keys are `models`, `skip`, `by` and `params`")
	if strings.Contains(config, "next claim") {
		t.Errorf("docs/reference/config.md says \"next claim\"")
	}
	need("docs/reference/config.md (Merge and skip)", w521Section(config, "Merge and skip"),
		"frozen on first claim. A re-claim or `pf answer` keeps the snapshot",
		"refuses a step setting with both `skip` and `by`, even when skip is false",
		"A ticket cannot undo a project-level skip",
		"`workflows.develop.step.merge.skip = true` the butler goes from publish to wrap",
		"The result is `published`; an open PR never enters an integration batch")

	commands := w254Read(t, "docs/reference/commands.md")
	wf := w521Section(commands, "`pf workflows`")
	need("docs/reference/commands.md (pf workflows)", wf, "`header`", "`files` maps `LANE.md` and each referenced brief")
	need("docs/reference/commands.md (pf override)", w521Section(commands, "`pf override`"),
		"`--skip` or `--unskip`: a session step only", "A ticket cannot undo a project skip",
		"This is not a way to change a merge tool's policy")
	need("docs/reference/commands.md (pf run)", w521Section(commands, "`pf run`"),
		"pf run show <wi>", "freeze its lane and project settings", "pf run publish <wi>", "pf run wrap <wi>", "Write the wrap report and follow-ups",
		"With `settings.step.merge.skip = true`, go from publish to wrap and record `published` instead of landing")

	// The lane's narrative and the bundles chapter.
	need("workflows/develop/LANE.md", w521Section(w254Read(t, "workflows/develop/LANE.md"), "merge（工具）"),
		"项目设了跳过 merge：publish 之后直接收尾，票的结果是 `published`")
	need("docs/bundles.md", w254Read(t, "docs/bundles.md"),
		"For a publish-only result set `workflows.develop.step.merge.skip = true`", "from publish to wrap and record `published`, not a landing", "frozen at first claim, not written into the lane file")

	// The routing skill and the doctor verb say no step entry has
	// one key.
	for _, p := range []string{"skills/polyforge/SKILL.md", "skills/polyforge/verbs/doctor.md"} {
		body := w254Read(t, p)
		if strings.Contains(w254Norm(body), "`models` its one key") {
			t.Errorf("%s still says `models` is a step entry's one key", p)
		}
	}
	skill := w254Read(t, "skills/polyforge/SKILL.md")
	need("skills/polyforge/SKILL.md", skill, "`verbs/override.md`", "A claim freezes its settings",
		"With `workflows.<lane>.step.merge.skip = true`, publish and wrap without landing")
	need("skills/polyforge/verbs/doctor.md", w254Read(t, "skills/polyforge/verbs/doctor.md"),
		"This report name identifies the check of this host's project step settings; it reads each mapped project's own file and does not ask AIHub.",
		"`project.<name>.workflows.<lane>.step.<id>`",
		"An unknown step, undeclared parameter or placeholder first candidate is a warning")
	need("skills/polyforge/verbs/override.md", w254Read(t, "skills/polyforge/verbs/override.md"),
		"--skip", "--unskip", "An unskip cannot undo a project-level skip",
		"The tool step `merge` uses the frozen project policy, not the ticket skip action")
	if strings.Contains(skill, "next claim") {
		t.Errorf("skills/polyforge/SKILL.md says \"next claim\"")
	}

}
