package test

import (
	"strings"
	"testing"
)

func TestAuditParamDocs(t *testing.T) {
	t.Run("the lane must declare audit and only the owner may disable it", func(t *testing.T) {
		flat := w68Flat(t, "docs/reference/config.md")
		for _, marker := range []string{
			"`workflows.<lane>.step.<id>.params` | String parameters keyed by names declared in the lane.",
			"Only set a parameter the lane declares. For example, `audit` controls the planner's dependency audit where declared.",
			"`pf override <id> --step <step-id> --param audit=off`",
			"changes one ticket; it does not waive release checks.",
			"the project owner's decision, not the repository's",
		} {
			if !strings.Contains(flat, marker) {
				t.Errorf("docs/reference/config.md must document the audit parameter: %q", marker)
			}
		}
	})
}
