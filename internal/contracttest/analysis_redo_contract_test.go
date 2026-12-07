// carries: docs/reference/commands.md, docs/reference/uds-routes.md, docs/reference/workflow-contract.md, docs/bundles.md, docs/contributing.md, docs/user-guide.md, skills/polyforge/verbs/file.md, skills/polyforge/verbs/submit.md

package test

// analysis_redo_contract_test.go (polyforge#233, u6 — AC4): the redo verb is
// documented where the owner finds it — the CLI reference, the filing and
// submit skill fragments, the route table and the mechanism pages — with its
// use cases (old format, stale base, changed scope), its eligible states
// (in preparation or parked), where the old analysis goes (`## 历次分析`), the
// unconfirmed/confirm flow and the one-round-per-ticket guarantee across the
// machines sharing one AIHub.

import (
	"path/filepath"
	"strings"
	"testing"
)

func TestPF233AnalysisRedoDocumentation(t *testing.T) {
	docs := map[string][]string{
		filepath.Join("docs", "reference", "commands.md"): {
			"pf file analysis redo <id>",
			"in preparation or parked",
			"## 历次分析",
			"unconfirmed",
			"at most one analysis round",
			"held by machine",
			"lapses after 5 minutes",
			"upgrade the AIHub before the machines",
			"old format",
			"stale base",
			"materially changed scope",
		},
		filepath.Join("docs", "reference", "uds-routes.md"): {
			"`/analysis/redo`",
			"step and task tokens refused",
		},
		filepath.Join("docs", "reference", "workflow-contract.md"): {
			"pf file analysis redo",
			"## 历次分析",
		},
		filepath.Join("docs", "bundles.md"): {
			"pf file analysis redo",
			"## 历次分析",
		},
		filepath.Join("docs", "contributing.md"): {
			"pf file analysis redo",
			"## 历次分析",
		},
		filepath.Join("docs", "user-guide.md"): {
			"pf file analysis redo",
			"## 历次分析",
		},
		filepath.Join("skills", "polyforge", "verbs", "file.md"): {
			"pf file analysis redo",
			"in preparation or parked",
			"## 历次分析",
			"unconfirmed",
			"old format",
			"stale base",
			"materially changed scope",
			"pending analysis request",
			"local execution job",
			"at most one analysis round",
			"upgrade the AIHub before the machines",
		},
		filepath.Join("skills", "polyforge", "verbs", "submit.md"): {
			"pf file analysis redo",
			"## 历次分析",
			"old format",
			"stale base",
			"materially changed scope",
		},
	}
	for rel, wants := range docs {
		flat := pf27Flat(pf27Read(t, rel))
		for _, want := range wants {
			if !strings.Contains(flat, want) {
				t.Errorf("%s must carry %q — the redo verb's use cases, eligible states, archive section and confirm flow are the owner's documentation of polyforge#233 (AC4)", rel, want)
			}
		}
	}

	// `pf help file` is the fourth entry AC4 names: the one usage source
	// (the TS pf's file verb, polyforge#286 dev.29) carries the same line.
	usage := pf27Flat(pf27Read(t, filepath.Join("packages", "pf-cli", "src", "verbs", "file", "cli.ts")))
	for _, want := range []string{
		"pf file analysis redo <id>",
		"旧分析",
		"## 历次分析",
		"old format",
		"stale base",
		"materially changed scope",
		"pending analysis request",
		"local execution job",
		"at most one analysis",
		"Upgrade the AIHub before the machines",
	} {
		if !strings.Contains(usage, want) {
			t.Errorf("the `pf help file` usage source must carry %q", want)
		}
	}

	// The local-only guarantee is gone from every page that stated it.
	for _, rel := range []string{
		filepath.Join("docs", "reference", "commands.md"),
		filepath.Join("docs", "reference", "uds-routes.md"),
		filepath.Join("skills", "polyforge", "verbs", "file.md"),
		filepath.Join("packages", "pf-cli", "src", "verbs", "file", "cli.ts"),
	} {
		flat := pf27Flat(pf27Read(t, rel))
		for _, old := range []string{"this machine's daemon only", "guarantee is this machine's daemon's", "The strong guarantee is this daemon's"} {
			if strings.Contains(flat, old) {
				t.Errorf("%s still states the local-only guarantee %q", rel, old)
			}
		}
	}

	// The upgrade note is append-only; its own pin test proves the bytes and
	// the section list, and this pin proves the redo section is there.
	upgrade := pf27Flat(pf27Read(t, filepath.Join("docs", "upgrade.md")))
	if !strings.Contains(upgrade, "pf file analysis redo") || !strings.Contains(upgrade, "## 历次分析") {
		t.Errorf("docs/upgrade.md must carry the redo upgrade section (the verb, the archive and the confirm flow)")
	}
}
