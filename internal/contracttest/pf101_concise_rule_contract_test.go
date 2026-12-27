// carries: packages/session/src/harness/concise.ts, packages/session/src/task/manager.ts, packages/execution/src/analysis/*

package test

import (
	"io/fs"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

func TestConciseRuleSourceContract(t *testing.T) {
	const source = "packages/session/src/harness/concise.ts"
	heading := regexp.MustCompile(`(?m)^  ['"](## .+?)\\n`).FindStringSubmatch(w68Raw(t, source))
	if heading == nil {
		t.Fatalf("%s carries no heading", source)
	}
	for _, root := range []string{"internal", "cmd", "packages", "apps"} {
		err := filepath.WalkDir(filepath.Join(v1Root(t), root), func(path string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if d.IsDir() {
				switch d.Name() {
				case "node_modules", "test", "dist":
					return filepath.SkipDir
				}
				return nil
			}
			if filepath.Ext(path) != ".go" && filepath.Ext(path) != ".ts" {
				return nil
			}
			rel, err := filepath.Rel(v1Root(t), path)
			if err == nil && filepath.ToSlash(rel) != source && strings.Contains(w68Raw(t, rel), heading[1]) {
				t.Errorf("second copy of the concise rule in %s", rel)
			}
			return err
		})
		if err != nil {
			t.Fatal(err)
		}
	}
}

func TestConciseRuleReferencedByEveryPromptSite(t *testing.T) {
	for _, path := range []string{
		"packages/session/src/task/manager.ts",
		"packages/execution/src/analysis/lane_analysis.ts",
		"packages/execution/src/tools/start.ts",
	} {
		if !strings.Contains(w68Raw(t, path), "conciseRule()") {
			t.Errorf("%s must use the shared concise rule", path)
		}
	}
}
