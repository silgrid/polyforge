package test

import (
	"strings"
	"testing"
)

// pf64DocsHas asserts every marker is in the flattened text of rel.
func pf64DocsHas(t *testing.T, rel string, markers ...string) {
	t.Helper()
	flat := w68Flat(t, rel)
	for _, m := range markers {
		if !strings.Contains(flat, m) {
			t.Errorf("%s must carry the prepared-image marker %q", rel, m)
		}
	}
}

func TestGateIDDocs(t *testing.T) {
	pf64DocsHas(t, "docs/reference/release.md", "tools/gate-id [--show] [--image <digest>] [<rev>]", "line follows the dockerfile one", "the dockerfile line is left out")
}
