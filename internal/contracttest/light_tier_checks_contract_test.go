// carries: .polyforge/verify-scope.conf, tools/gate/groups.tsv

package test

// The light tier runs, before the merge, what the gate alone would find
// red: the rule checks a changed path reaches, and the changed tests over
// and over.

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// scopedCommands answers the conf's scoped_command= lines a path selects.
func scopedCommands(t *testing.T, root string) func(path string) []string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(root, ".polyforge", "verify-scope.conf"))
	if err != nil {
		t.Fatal(err)
	}
	return func(path string) []string {
		var out []string
		for _, line := range strings.Split(string(raw), "\n") {
			value, ok := strings.CutPrefix(line, "scoped_command=")
			if !ok {
				continue
			}
			globs, cmd, _ := strings.Cut(value, "|")
			if slices.ContainsFunc(strings.Split(globs, ","), func(g string) bool { return confGlob(g).MatchString(path) }) {
				out = append(out, cmd)
			}
		}
		return out
	}
}

func TestLightTierRunsTheRuleChecksAPathReaches(t *testing.T) {
	selected := scopedCommands(t, v1Root(t))
	rules := map[string]string{
		"arch-lint":    "node tools/archlint/archlint.mjs",
		"knob-audit":   "knob-audit.py inventory",
		"comment-lint": "go run ./tools/commentlint",
		"docs-pins":    "TestDocSet",
		"sql-frozen":   "tools/gate/lib/sql-frozen.sh",
		"handbook":     "./conformance/go/handbook/",
		"lanes":        "packages/workflow/test/lane.test.ts",
		"kit-lists":    "tools/release/test/repo-checks.sh",
		"gate-tests":   "tools/gate/test/*.test.mjs",
		"typecheck":    "npm run typecheck",
	}
	for path, want := range map[string][]string{
		"workflows/_butler/ticket.md":         {"arch-lint", "docs-pins", "handbook", "lanes"},
		"workflows/develop/steps/build.md":    {"arch-lint", "docs-pins", "lanes"},
		"docs/install.md":                     {"docs-pins"},
		"README.md":                           {"docs-pins"},
		"tools/release/lib/verify-items.sh":   {"arch-lint", "comment-lint", "kit-lists"},
		"apps/station/test/lanes.test.ts":     {"arch-lint", "comment-lint", "kit-lists", "knob-audit", "typecheck"},
		".polyforge/verify-scope.conf":        {"comment-lint", "kit-lists"},
		"deploy/sql/v0.9.0/upgrade.sql":       {"comment-lint", "sql-frozen"},
		"tools/gate/groups.tsv":               {"arch-lint", "comment-lint", "gate-tests"},
		"packages/kernel/src/atomicfile/x.ts": {"arch-lint", "comment-lint", "knob-audit", "typecheck"},
		"LICENSE":                             nil,
	} {
		var got []string
		for name, part := range rules {
			if slices.ContainsFunc(selected(path), func(cmd string) bool { return strings.Contains(cmd, part) }) {
				got = append(got, name)
			}
		}
		slices.Sort(got)
		if !slices.Equal(got, want) {
			t.Errorf("a change to %s selects the rule checks %q, want %q", path, got, want)
		}
	}
}

func TestLightTierDeclaresEveryQuickGateItem(t *testing.T) {
	root := v1Root(t)
	raw, err := os.ReadFile(filepath.Join(root, ".polyforge", "verify-scope.conf"))
	if err != nil {
		t.Fatal(err)
	}
	conf := string(raw)
	for name, cmd := range gateItems(t, root) {
		if !strings.HasPrefix(name, "Q.") {
			continue
		}
		cmd = strings.ReplaceAll(cmd, "$GATE_BASE", "$PF_CHANGE_BASE")
		declared := false
		for _, line := range strings.Split(conf, "\n") {
			_, own, _ := strings.Cut(line, "|")
			declared = declared || strings.HasPrefix(line, "scoped_command=") && own == cmd
		}
		if !declared {
			t.Errorf("%s has no scoped_command= line of its command, so only the gate finds it red: %s", name, cmd)
		}
	}
}

// The checks run in checkouts that never installed the npm dependencies.
func TestLightTierInstallsTheDependenciesFirst(t *testing.T) {
	selected := scopedCommands(t, v1Root(t))
	for _, path := range []string{"workflows/develop/steps/build.md", "internal/docfrag/docfrag.go", "tools/test-unit.sh", "tools/repeat-tests/repeat.mjs", "docs/reference/workflow-contract.md"} {
		if got := selected(path); len(got) == 0 || !strings.Contains(got[0], "npm ci") {
			t.Errorf("a change to %s must install the npm dependencies before its other checks: %q", path, got)
		}
	}
}

func TestLightTierRepeatsTheChangedTests(t *testing.T) {
	selected := scopedCommands(t, v1Root(t))
	for _, path := range []string{"apps/desktop/test/app.spec.ts", "packages/kernel/test/lock.test.ts", "test/step_plan_test.go"} {
		if !slices.Contains(selected(path), `node tools/repeat-tests/repeat.mjs "$PF_CHANGE_BASE"`) {
			t.Errorf("a change to %s must run its tests repeatedly", path)
		}
	}
}
