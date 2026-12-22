package test

// w534_doc_impact_texts_test.go: the lane texts check the
// documents a change affects, by judgment — no new step, script or
// mechanical test. Whitespace-flattened, so a rewrap keeps them pinned.
//
//  1. TestReviewChecksTheDocImpact — the shared review's one
//     **Stale docs** item carries the doc-impact check: its condition, the
//     documents, the blocking rule and its classes, and the record in
//     artifacts/review.md; the review brief lists that record; the
//     concepts page calls no such document non-blocking.
//  2. TestReleaseChecksTheDocsSinceTheLastTag — the release step reads
//     the README, install and upgrade docs against the range since the
//     previous release tag, after the already-released check and before the
//     procedure, edits nothing and asks the owner on a mismatch.

import (
	"strings"
	"testing"
)

func TestReviewChecksTheDocImpact(t *testing.T) {
	step := w68Flat(t, "workflows/_shared/steps/review.md")
	for _, want := range []string{
		"用户可见行为、配置键、命令或步骤定义变化时，相关文档须在同一差异中更新",
		"逐一比对命令、配置、步骤、README、参考、升级说明和技能是否同步",
		"升级说明只追加或按仓规写入，不重写",
		"文档不同步须阻断，指明文档和遗漏",
		"`AGENTS.md` 指定的耦合文档记 `project_rule`，其他记 `bug`",
		"写 `artifacts/review.md`：核验的提交、各 AC、证据号、文档清单",
		"能拦的只有：没修好的旧问题；这次修复弄坏的；验收不成立；会丢数据",
	} {
		if !strings.Contains(step, want) {
			t.Errorf("the review checklist must state %q", want)
		}
	}
	if n := strings.Count(step, "**Stale docs**"); n != 1 {
		t.Errorf("the doc-impact check must live in the one **Stale docs** item, found %d", n)
	}
	if old := "`guarantee` for user-visible wording that contradicts the behaviour) Docs not updated with the code they describe."; strings.Contains(step, old) {
		t.Errorf("the old Stale docs wording must be gone (one fact, one place): %q", old)
	}
	if bad := "任何真实 bug"; strings.Contains(step, bad) {
		t.Errorf("the review brief must not keep the non-converging rule %q", bad)
	}

	lane := w68Flat(t, "workflows/develop/LANE.md")
	if !strings.Contains(lane, "brief: _shared/steps/review.md") || !strings.Contains(lane, "file: artifacts/review.md") {
		t.Error("develop must use the shared review brief and require its review record")
	}
	if want := "文档清单列出每份核对过的文档"; !strings.Contains(step, want) {
		t.Errorf("the review brief's review.md contents must list %q", want)
	}

	concepts := w68Flat(t, "docs/concepts.md")
	if want := "A document a user-visible change leaves out of sync does block (the checklist's doc-impact check: `project_rule` for a coupling `AGENTS.md` names, `bug` for any other)"; !strings.Contains(concepts, want) {
		t.Errorf("the concepts page must state %q", want)
	}
	if old := "stale docs outside the couplings `AGENTS.md` names do not block"; strings.Contains(concepts, old) {
		t.Errorf("the concepts page must no longer state %q", old)
	}
}

func TestReleaseChecksTheDocsSinceTheLastTag(t *testing.T) {
	rel := w68Flat(t, "workflows/release/steps/release.md")
	const item = "首发对照上次发布到该提交的变化检查 README、安装和升级说明"
	for _, want := range []string{
		item, "续发跳过此项",
		"`git describe --tags --abbrev=0 --match 'v*' <pin>`",
		"`git log --first-parent --oneline <prev>..<pin>` 和该范围的差异",
		"无上次发布标签时按当前树核对",
		"文档须与变化一致，不得引用已删除的命令或配置键",
		"不在这里改文档",
		"只有已定中指明文件和行的【照发】可例外，记录原话",
		"其他不符项在认领前停止，交接 `ask`",
		"记录 `<prev>`、范围和读过的文档",
	} {
		if !strings.Contains(rel, want) {
			t.Errorf("release.md must state %q", want)
		}
	}
	guard := strings.Index(rel, "已完整发布的版本直接采用，未完成只允许由原规程续同一版本，不能另发")
	docs := strings.Index(rel, item)
	run := strings.Index(rel, "## 执行与交接")
	if guard < 0 || docs < 0 || run < 0 || guard > docs || docs > run || run > strings.Index(rel, ".polyforge/release.sh [增量] --pins") {
		t.Errorf("the docs check must come after the already-released check and before the procedure (guard=%d docs=%d run=%d)", guard, docs, run)
	}

	ref := w68Flat(t, "docs/reference/release.md")
	if want := "on a first run, a read of the README, install and upgrade docs against the changes since the previous release tag"; !strings.Contains(ref, want) {
		t.Errorf("the release reference must state %q", want)
	}
}
