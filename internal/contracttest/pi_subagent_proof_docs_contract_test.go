package test

import (
	"strings"
	"testing"
)

func TestPiSubagentProofDocs(t *testing.T) {
	for path, markers := range map[string][]string{
		"docs/design/polyforge-vnext/v2-converge.md": {"a source configured explicitly", "`auth.json` is missing refuses", "implicit default source without `auth.json` only warns"},
		"docs/reference/workflow-contract.md":        {"Dispatch permissions", "allowlisted environment", "local dispatch token, not the AIHub key", "A step cannot make a run decision"},
	} {
		body := w68Flat(t, path)
		for _, marker := range markers {
			if !strings.Contains(body, marker) {
				t.Errorf("%s must state %q", path, marker)
			}
		}
	}
}
