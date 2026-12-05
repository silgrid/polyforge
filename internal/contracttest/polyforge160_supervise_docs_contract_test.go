// carries: docs/reference/commands.md, docs/reference/uds-routes.md, skills/polyforge/verbs/ops.md, docs/upgrade.md, internal/polyforge/supervisor/supervise.go, internal/polyforge/daemon/upgradedrain.go

package test

// polyforge160_supervise_docs_contract_test.go (polyforge#160, AC2): the
// container-supervision change's documents follow the code — the commands
// reference names `pf supervise` (its Process-verb row and its own
// section, with the ensure no-op note), the doctor verb doc carries the
// container pass row and the tmux exemption, the ops verb doc names the
// drain action, the UDS route table names POST /ops/drain, and
// docs/upgrade.md carries the appended section after the cache-volume one
// (polyforge#286 dev.31 dropped the list of sections beside the upgrade.md
// pin it was also checked in).
// polyforge#286 dev.29 deletes `pf supervise` and `pf daemon` (the
// workstation launcher keeps the station running), so the routing skill's
// supervise fragment and the doctor's container-supervision row are gone
// and only the ops fragment's drain is pinned on the skill side.

import (
	"strings"
	"testing"
)

// pf160Read answers one repo file, whitespace collapsed.
func pf160Read(t *testing.T, rel string) string {
	t.Helper()
	return pf101Read(t, rel)
}

func TestPF160SuperviseDocsContract(t *testing.T) {
	// the commands reference: the ops row names the drain. dev.29 removed
	// `pf supervise` and `pf daemon` (plan-arch §4.2, polyforge#286): the
	// launcher keeps the station alive, so the commands reference and
	// docs/install.md no longer carry the verb, its section or the
	// container exception.
	commands := pf160Read(t, "docs/reference/commands.md")
	for _, want := range []string{
		"`drain` — `drain --upgrade [--force]`, the Host-level upgrade drain",
	} {
		if !strings.Contains(commands, want) {
			t.Errorf("docs/reference/commands.md lacks %q", want)
		}
	}

	// the ops verb doc: the drain action, its success and its refusal
	ops := pf160Read(t, "skills/polyforge/verbs/ops.md")
	for _, want := range []string{
		"pf ops drain --upgrade [--force]",
		"the upgrade refusal of new work covers every Cell and takes no `--profile`",
		"the drain IS set (new work is refused from now on)",
	} {
		if !strings.Contains(ops, want) {
			t.Errorf("skills/polyforge/verbs/ops.md lacks %q", want)
		}
	}

	// the UDS route table names the new Host route
	routes := pf160Read(t, "docs/reference/uds-routes.md")
	if !strings.Contains(routes, "| POST | `/ops/drain` |") {
		t.Error("docs/reference/uds-routes.md lacks the POST /ops/drain row")
	}

	// upgrade.md: the appended section comes after the one before it
	// (the append-only bar)
	upgrade := w68Raw(t, "docs/upgrade.md")
	heading := "## v0.2.4, the container supervisor and the upgrade drain (polyforge#160)"
	if !strings.Contains(upgrade, heading) {
		t.Errorf("docs/upgrade.md lacks the appended section %q", heading)
	}
	if strings.LastIndex(upgrade, heading) < strings.LastIndex(upgrade, "## v0.2.4, the per-clone-path cache volume (polyforge#153)") {
		t.Error("docs/upgrade.md is append-only — the new section must come after the cache-volume one")
	}
}
