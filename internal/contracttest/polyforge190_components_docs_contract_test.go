// carries: docs/upgrade.md
//
// `pf components` is gone (the launcher switches the
// Bundle), so the routing skill's components fragment is not
// pinned here.
package test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestComponentsUpgradeDocs(t *testing.T) {
	// `pf components` is gone: the
	// commands reference carries none of its section; upgrade.md's
	// history keeps the record.
	root := filepath.Join("..", "..")
	checks := map[string][]string{
		"docs/upgrade.md": {"polyforge#190", "SHA256SUMS", "harness", "Podman", "previous"},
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
