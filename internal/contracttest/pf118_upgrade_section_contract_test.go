package test

// carries: docs/upgrade.md, internal/contracttest/pf118_upgrade_section_contract_test.go

// pf118_upgrade_section_contract_test.go (polyforge#118, AC3): the
// epic-split change appends ONE section at the end of docs/upgrade.md —
// append-only is TestW254UpgradeAppendOnly's own bar; this test pins the
// section exists and comes after the one before it (polyforge#286 dev.31
// dropped the list of sections beside the upgrade.md pin it was also
// checked in).

import (
	"strings"
	"testing"
)

// TestPF118UpgradeSectionContract pins the appended upgrade section.
func TestPF118UpgradeSectionContract(t *testing.T) {
	upgrade := w68Raw(t, "docs/upgrade.md")
	heading := "## v0.2.3, the epic split filing procedure and the split metrics (polyforge#118)"
	if !strings.Contains(upgrade, heading) {
		t.Errorf("docs/upgrade.md must carry the appended section %q (polyforge#118 AC3: docs/upgrade.md 末尾追加一节同步更新)", heading)
	}
	// append-only: the new section lands at the END, after the epic
	// lane's section (the last one before this change).
	if strings.LastIndex(upgrade, heading) < strings.LastIndex(upgrade, "## v0.2.3, the epic lane (polyforge#117)") {
		t.Error("docs/upgrade.md is append-only — the new section must come after the epic lane's, never before it (polyforge#118 AC3)")
	}
}
