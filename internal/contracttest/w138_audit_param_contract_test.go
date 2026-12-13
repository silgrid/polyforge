package test

import (
	"strings"
	"testing"
)

func TestAuditParamDocs(t *testing.T) {
	t.Run("config.md documents the audit parameter beside image", func(t *testing.T) {
		flat := w68Flat(t, "docs/reference/config.md")
		for _, marker := range []string{
			"steps.<project>.verification.params.audit",
			"steps.<project>.full-gate.params.audit",
			"`pf override <id> --step <step-id> --param audit=off`",
			"pf-audit-param-invalid",
			"the project owner's decision, not the repository's",
		} {
			if !strings.Contains(flat, marker) {
				t.Errorf("docs/reference/config.md must document the audit parameter: %q", marker)
			}
		}
	})
}
