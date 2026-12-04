// carries: docs/upgrade.md, docs/workstation.md
//
// polyforge#286 dev.29 deletes `pf components` (the launcher switches the
// Bundle), so the routing skill's components fragment is gone and not
// pinned here.
package test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestComponentsUpgradeDocs(t *testing.T) {
	// dev.29 removed `pf components` (plan-arch §4.2, polyforge#286): the
	// commands reference no longer carries its section; the v0.2.x image
	// page (docs/workstation.md) keeps the record.
	root := filepath.Join("..", "..")
	checks := map[string][]string{
		"docs/upgrade.md":     {"polyforge#190", "SHA256SUMS", "harness", "Podman", "previous"},
		"docs/workstation.md": {"pf components", "upgrade-status.json"},
	}
	for file, words := range checks {
		body, err := os.ReadFile(filepath.Join(root, file))
		if err != nil {
			t.Errorf("读取 %s: %v", file, err)
			continue
		}
		for _, word := range words {
			if !strings.Contains(string(body), word) {
				t.Errorf("%s 缺少约定 %q", file, word)
			}
		}
	}
}
