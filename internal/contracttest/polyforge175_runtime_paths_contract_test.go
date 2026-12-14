// carries: docs/reference/commands.md, docs/upgrade.md,
// internal/polyforge/supervisor/supervise.go

package test

// polyforge175_runtime_paths_contract_test.go:
// the runtime-paths change's documents follow the code — the supervise
// verb doc and the commands reference name the 75 semantics and the
// components volume's current pf, the doctor verb doc's layout rows name
// the image's components current (and the standing refusal), and
// docs/upgrade.md's appended section comes after the component-seed one.
// `pf supervise`, the doctor's install-layout
// rows and `--fix-install-layout` are gone (the
// host's service manager keeps the station running), so the
// routing skill's supervise fragment and doctor layout rows are not
// pinned here.

import (
	"strings"
	"testing"
)

func TestRuntimePathsContract(t *testing.T) {
	// `pf supervise`, `pf components` and the doctor's
	// install-layout fix are gone:
	// the commands reference carries none of their sections or rows.
	commands := pf101Read(t, "docs/reference/commands.md")
	for _, gone := range []string{"## `pf supervise`", "## `pf components`", "--fix-install-layout"} {
		if strings.Contains(commands, gone) {
			t.Errorf("docs/reference/commands.md still carries %q, which dev.29 removed", gone)
		}
	}

	// upgrade.md: the appended section comes after the one before it
	// (the append-only bar)
	upgrade := w68Raw(t, "docs/upgrade.md")
	heading := "## v0.2.4, the runtime paths and the upgrade-restart exit (polyforge#175)"
	if !strings.Contains(upgrade, heading) {
		t.Errorf("docs/upgrade.md lacks the appended section %q", heading)
	}
	if strings.LastIndex(upgrade, heading) < strings.LastIndex(upgrade, "## v0.2.4, the component seed and install transaction (polyforge#162)") {
		t.Error("docs/upgrade.md is append-only — the runtime-paths section must come after the component-seed one")
	}
}
