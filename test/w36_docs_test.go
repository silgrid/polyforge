// carries: workflows/develop/LANE.md, docs/reference/workflow-contract.md, docs/reference/config.md, docs/concepts.md, docs/reference/commands.md, docs/bundles.md, skills/polyforge/SKILL.md, skills/polyforge/verbs/ship.md

package test

// w36_docs_test.go (u10, AC8): the documents teach the develop lane's
// three merge routes — the lane merges, a person merges (the project
// declares `steps.<project>.merge.by: human`) and the skipped merge —
// which of them enter the integrate lane's pool, and which of GitHub's
// three merge methods the human merge's landing rules take. The upgrade
// note is appended at the end of docs/upgrade.md.

import (
	"strings"
	"testing"
)

func TestDocsTeachTheThreeMergeRoutes(t *testing.T) {
	need := func(path, body string, needles ...string) {
		t.Helper()
		norm := w254Norm(body)
		for _, n := range needles {
			if !strings.Contains(norm, n) {
				t.Errorf("%s does not say %q", path, n)
			}
		}
	}

	const lane = "workflows/develop/LANE.md"
	develop := w254Read(t, lane)
	need(lane, develop, "run: tool:merge", "`landed`（合入了）", "`published`（项目跳过合并")
	merge := w521Section(develop, "merge（工具）")
	need(lane, merge, "`pf run merge <票> --heads '{\"<仓名>\":\"<已验证的完整提交号>\"}'`", "按「验证过的 head」合入",
		"只有合并提交才能落地：选择 Create a merge commit，拒绝 Rebase and merge 和 Squash and merge",
		"合并提交须在目标分支历史中，第二父提交须为验证过的 head")
	// Both routes live under merge; keep each integration rule on its own bullet.
	for _, route := range []struct{ mode, action, reach string }{
		{"项目设了 `merge.by = \"human\"`", "工具不合并，只等人合入后核对内容并登记", "确认落地后与自动合入一样进入下一集成批次"},
		{"项目设了跳过 merge", "publish 之后直接收尾，票的结果是 `published`", "未落地的 PR 不进入集成批次"},
	} {
		_, body, ok := strings.Cut(merge, "- "+route.mode)
		if !ok {
			t.Errorf("%s lacks merge route %q", lane, route.mode)
			continue
		}
		bullet, _, _ := strings.Cut(body, "\n- ")
		need(lane+" ("+route.mode+")", bullet, route.action, route.reach)
	}

	config := w254Read(t, "docs/reference/config.md")
	need("docs/reference/config.md (project settings)", w521Section(config, "Project settings"),
		"| `workflows.<lane>.step.<id>.by` | `\"human\"` for a person's merge")
	need("docs/reference/config.md (Merge and skip)", w521Section(config, "Merge and skip"),
		"frozen on first claim", "The station refuses a step setting with both `skip` and `by`",
		"In develop, the default is automatic merge of the verified head",
		"`workflows.develop.step.merge.by = \"human\"`, wait for **Create a merge commit**",
		"only a merge commit lands a change",
		"**Rebase and merge** and **Squash and merge** fail the verified second-parent check",
		"A confirmed human merge, like an automatic one, is `landed` and enters the next integration batch",
		"`published`; an open PR never enters an integration batch", "For other", "lanes, consult the frozen lane's instructions and step IDs",
	)
	need("docs/concepts.md", w254Read(t, "docs/concepts.md"),
		"Automatic merge lands the verified head and enters the next integration batch",
		"Confirmed human merges enter the batch like the lane's own merges do",
		"With `workflows.develop.step.merge.skip = true`, the butler goes from publish to wrap and reports `published`. The open PR does not enter the integration batch.",
		"only a merge commit lands a change",
	)

	// the concepts page: the person's merge among the lane's ends
	need("docs/concepts.md", w254Read(t, "docs/concepts.md"),
		`workflows.develop.step.merge.by = "human"`,
		"Rebase and merge",
		"Squash and merge",
	)

	commands := w254Read(t, "docs/reference/commands.md")
	need("docs/reference/commands.md (pf run)", w521Section(commands, "`pf run`"),
		"freeze its lane and project settings", "pf run merge <wi> [--heads JSON]", "The station returns JSON for these tools",
		"`settings.step.merge.by = \"human\"`, merge returns `waiting` until the person merges",
		"verified head as second parent on the target", "reports `merged` with the repository's `commit`",
		"Otherwise merge the verified heads automatically", "`base-moved` sends the ticket back to sync and verification")
	policy := w521Section(w254Read(t, "docs/reference/workflow-contract.md"), "Merge policy")
	need("docs/reference/workflow-contract.md (Merge policy)", policy,
		"`pf run merge <wi> --heads @file` with the verified head for each repo",
		"**Human** (`settings.step.merge.by = \"human\"`): the same tool returns `waiting`",
		"check `merged` and the returned `commit` for each changed repository before reporting a landing",
	)

	// the bundles chapter and the routing skill: the person's merge is a
	// route of the develop lane
	need("docs/bundles.md", w254Read(t, "docs/bundles.md"),
		`workflows.develop.step.merge.by = "human"`,
	)
	need("skills/polyforge/SKILL.md", w254Read(t, "skills/polyforge/SKILL.md"),
		"With `workflows.<lane>.step.merge.by = \"human\"`, wait for a person to create the merge commit", "`verbs/ship.md`")
	ship := w254Read(t, "skills/polyforge/verbs/ship.md")
	if strings.Contains(w254Norm(ship), "The merge goes ahead unattended once publish passes") {
		t.Errorf("skills/polyforge/verbs/ship.md still says the merge always goes ahead unattended")
	}
	need("skills/polyforge/verbs/ship.md", ship,
		"Automatic merge lands the verified head", "`workflows.<lane>.step.merge.by = \"human\"`, the tool returns `waiting`",
		"**Create a merge commit**, not **Rebase and merge** or **Squash and merge**",
		"Both confirmed routes enter the next integration batch", "`workflows.<lane>.step.merge.skip = true`",
		"Report `published`, not `landed`", "The open PR does not enter an integration batch")

	// the upgrade note names the new key, the mode and the record's shape
	need("docs/upgrade.md", w254Read(t, "docs/upgrade.md"),
		"steps.<project>.merge.by: human",
		"exit 3",
	)
}
