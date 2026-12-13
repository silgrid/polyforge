// carries: docs/reference/config.md, docs/reference/commands.md, packages/execution/src/analysis/analysis_prompt.md

package test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestComponentRulesTextsContract(t *testing.T) {
	root := v1Root(t)
	read := func(rel string) string {
		t.Helper()
		raw, err := os.ReadFile(filepath.Join(root, rel))
		if err != nil {
			t.Fatalf("%s must exist: %v", rel, err)
		}
		return string(raw)
	}
	configMD := strings.Join(strings.Fields(read(filepath.Join("docs", "reference", "config.md"))), " ")
	commandsMD := strings.Join(strings.Fields(read(filepath.Join("docs", "reference", "commands.md"))), " ")
	promptMD := strings.Join(strings.Fields(read(filepath.Join("packages", "execution", "src", "analysis", "analysis_prompt.md"))), " ")

	// The config reference's key table: the declaration, the three
	// thresholds, the defaults and the reader split (the engine reads
	// none of these keys).
	for _, want := range []string{
		"`component`",
		"`<name>\\|<path>[,<path>…]`",
		"`epic_components`",
		"`epic_units`",
		"`epic_files`",
		"the longest prefix",
		"the first declaration wins",
		"accepts the line without the unknown-key diagnostic",
	} {
		if !strings.Contains(configMD, want) {
			t.Errorf("docs/reference/config.md must carry %q — the epic-rule conf keys in the verify-scope table (AC4)", want)
		}
	}

	// The component definition: the generic division of a repository,
	// its nests, its exclusions and its documentation marking.
	for _, want := range []string{
		"nested engine root",
		"each nest at its outermost",
		"first-level directory",
		"root files forming one component",
		"testdata, node_modules or vendor",
		"listed but never counted",
	} {
		if !strings.Contains(configMD, want) {
			t.Errorf("docs/reference/config.md must carry %q — the component definition (AC4)", want)
		}
	}

	// The commands reference: the tool itself and the analysis's use
	// of it.
	for _, want := range []string{
		"the ticket's reserved attrs `components` and `foundational`",
		"a report without both lines writes neither",
		"detached at the clone's `origin/<default branch>`, else its HEAD",
		"a repository that cannot be cloned is logged and left out",
		"a change of more than 20 files or 3+ components → an independent plan review task",
		"the component division of the ticket's repositories",
		"answers one fallback line and the dispatch proceeds",
	} {
		if !strings.Contains(commandsMD, want) {
			t.Errorf("docs/reference/commands.md must carry %q — the tool and the analysis's use of it (AC4)", want)
		}
	}

	// One value set where the defaults are named: the config reference
	// states 3 / 8 / 30 (the tool's behaviour values are pinned to the same
	// numbers by the workflow's own tests); the analysis prompt no longer
	// reads them — its plan rule is fixed.
	if strings.Contains(promptMD, "3 / 8 / 30") {
		t.Errorf("packages/execution/src/analysis/analysis_prompt.md still names the epic-rule defaults — size calls for a reviewed plan on a fixed rule")
	}
	for _, doc := range []struct {
		rel  string
		body string
	}{
		{"docs/reference/config.md", configMD},
	} {
		for _, want := range []string{"3 / 8 / 30"} {
			if !strings.Contains(doc.body, want) {
				t.Errorf("%s must state the epic-rule defaults %s — every place that names them names the same set (AC4)", doc.rel, want)
			}
		}
	}
}
