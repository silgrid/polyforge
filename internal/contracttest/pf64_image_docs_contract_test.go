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
	pf64DocsHas(t, "docs/reference/release.md", "`tools/green-tag latest` and `tools/gate-id` are read-only inspection tools.", "The batch record, not a plan digest or tag, identifies the verified commits.")
}
