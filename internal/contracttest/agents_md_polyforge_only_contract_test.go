package test

// agents_md_polyforge_only_contract_test.go: the rules only polyforge
// itself follows stay out of the shipped workflows (they are generic
// tools) and live in the repository's AGENTS.md, which CLAUDE.md imports.
// It moved here from the Go driver's principles_test.go when the Go pf
// was deleted (polyforge#286 dev.29): it only ever read repository files.

import (
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestPolyforgeOnlyRulesInAgentsMD(t *testing.T) {
	root := v1Root(t)
	banned := []string{"backward-compatibility", "backward compatibility", "compat shim", "daemon or aihub", "daemon/aihub"}
	err := filepath.WalkDir(filepath.Join(root, "workflows"), func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || filepath.Ext(p) != ".md" {
			return err
		}
		raw, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		flat := strings.ToLower(strings.Join(strings.Fields(string(raw)), " "))
		for _, b := range banned {
			if strings.Contains(flat, b) {
				t.Errorf("%s carries the polyforge-only rule %q (it belongs in AGENTS.md)", p, b)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	agents, err := os.ReadFile(filepath.Join(root, "AGENTS.md"))
	if err != nil {
		t.Fatal(err)
	}
	for _, w := range []string{"No backward-compatibility code.", "state the\n  condition under which it is deleted", "A new station or aihub entry point states whether a step agent\n  can reach it"} {
		if !strings.Contains(string(agents), w) {
			t.Errorf("AGENTS.md lacks %q", w)
		}
	}
	if claude, err := os.ReadFile(filepath.Join(root, "CLAUDE.md")); err != nil || string(claude) != "@AGENTS.md\n" {
		t.Errorf("CLAUDE.md must be the one-line import of AGENTS.md: %q, %v", claude, err)
	}
}
