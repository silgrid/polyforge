// carries: packages/session/src/harness/concise.ts, packages/session/src/task/manager.ts, packages/execution/src/analysis/*

package test

import (
	"io/fs"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"unicode"
)

func TestConciseRuleSourceContract(t *testing.T) {
	const source = "packages/session/src/harness/concise.ts"
	var rule string
	for _, match := range regexp.MustCompile(`(?m)^  ['"](.+?)['"](?: \+|;)$`).FindAllStringSubmatch(w68Raw(t, source), -1) {
		rule += strings.ReplaceAll(match[1], `\n`, "\n")
	}
	lines := strings.Split(strings.TrimSuffix(rule, "\n"), "\n")
	if len(lines) < 7 || len(lines) > 10 || !strings.HasPrefix(lines[0], "## ") || lines[1] != "" {
		t.Fatalf("want a heading, blank line and five to eight bullets: %q", rule)
	}
	for _, line := range lines[2:] {
		if !strings.HasPrefix(line, "- ") {
			t.Errorf("not a bullet: %q", line)
		}
	}
	for _, r := range rule {
		if unicode.Is(unicode.Han, r) {
			t.Fatal("the shared rule must be English")
		}
	}
	for _, name := range []string{"polyforge", "aihub", "pi-web", "webui"} {
		if strings.Contains(strings.ToLower(rule), name) {
			t.Errorf("the shared rule names %s", name)
		}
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
			if err == nil && filepath.ToSlash(rel) != source && strings.Contains(w68Raw(t, rel), lines[0]) {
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
		"packages/execution/src/analysis/analysis_queue.ts",
		"packages/execution/src/analysis/lane_analysis.ts",
		"packages/execution/src/tools/start.ts",
	} {
		if !strings.Contains(w68Raw(t, path), "conciseRule()") {
			t.Errorf("%s must use the shared concise rule", path)
		}
	}
}
