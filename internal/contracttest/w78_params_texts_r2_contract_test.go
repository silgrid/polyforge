// carries: skills/polyforge/verbs/doctor.md, docs/reference/commands.md, docs/reference/workflow-contract.md, internal/contracttest/w78_params_texts_r2_contract_test.go
package test

import (
	"strings"
	"testing"
)

func TestParamsDocsRound2(t *testing.T) {
	t.Run("doctor skill", func(t *testing.T) {
		const rel = "skills/polyforge/verbs/doctor.md"
		text := w68Flat(t, rel)
		w78Has(t, rel, text,
			"`workspace yaml` | This report name identifies the project step settings check in AIHub project settings; `skip` when AIHub is unreachable.",
			"`project.<name>.workflows.<lane>.step.<id>.params.<key>` with the effective lane header",
			"An unknown step, undeclared parameter or placeholder first candidate is a warning.",
			"declare the parameter in the lane header or remove its project value in Settings.",
			"configured step keys are unchecked, not validated.",
			"one line of at most 256 bytes",
		)
	})

	t.Run("command reference", func(t *testing.T) {
		const rel = "docs/reference/commands.md"
		text := w68Flat(t, rel)
		w78Has(t, rel, w78Between(text, "## `pf override`", " ## "),
			"A write takes `--step <id>` and exactly one action:",
			"the lane must declare the name.",
			"A terminal run refuses changes. Do not change a running step's skip or parameter.",
			"A ticket override does not update Settings or another ticket.",
		)
	})

	t.Run("workflow contract", func(t *testing.T) {
		const rel = "docs/reference/workflow-contract.md"
		text := w68Flat(t, rel)
		w78Has(t, rel, text, "| `PF_PARAM_<NAME>` |")
		if old := "static text substitution at load"; strings.Contains(text, old) {
			t.Errorf("%s still calls placeholders %q: a param takes its value at dispatch time", rel, old)
		}
	})
}
