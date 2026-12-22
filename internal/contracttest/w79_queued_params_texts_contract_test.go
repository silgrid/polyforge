// carries: docs/reference/config.md, docs/reference/uds-routes.md, docs/reference/commands.md, skills/polyforge/verbs/override.md, internal/contracttest/w79_queued_params_texts_contract_test.go
package test

// The reserved attrs key is not a way around the local capsule requirement.

import (
	"strings"
	"testing"
)

func TestQueuedParamsDocsContract(t *testing.T) {
	t.Run("config reference", func(t *testing.T) {
		const rel = "docs/reference/config.md"
		text := w68Flat(t, rel)
		w79Has(t, rel, text,
			"`pf file create --attr step_params=…` is refused",
			"The ticket workflow's project step settings are frozen on first claim.",
			"A re-claim or `pf answer` keeps the snapshot.",
			"`pf override <wi>` to inspect values and sources.",
		)
	})

	t.Run("override skill fragment", func(t *testing.T) {
		const rel = "skills/polyforge/verbs/override.md"
		text := w68Flat(t, rel)
		w79Has(t, rel, text,
			"# override — inspect or change one ticket's step settings",
			"With no action this is a read.",
			"final parameter values and their sources, not just the ticket overlay.",
			"`steps[].params` (`name`, `value`, `source`, and `by` for an override)",
			"Read back `pf override <id>` and report the selected step, value and source.",
			"no matching run on this host. Check placement and status.",
		)
	})

	t.Run("uds route table", func(t *testing.T) {
		const rel = "docs/reference/uds-routes.md"
		text := w68Flat(t, rel)
		w79Has(t, rel, text,
			"| GET | `/jobs/{wi}/overrides` | `pf override <id>` first reads the local run's overlay",
			"| GET | `/jobs/{wi}/params` | `pf override <id>` then reads the composed params view from the same connection.",
			"each final value and its source: `step override` (ticket), `step` (the project's AIHub step settings frozen at claim) or `lane` (the lane header default). No local capsule: `CORE-404`.",
			"| POST | `/jobs/{wi}/overrides` | `pf override <id> --step …` changes the local ticket, not project settings.",
			"While waiting for the owner without a session, changes stay `pending` in a local record for the next claim",
			"`published` reports whether this revision was published. No local capsule: `CORE-404`.",
		)
	})

	t.Run("command reference", func(t *testing.T) {
		const rel = "docs/reference/commands.md"
		text := w68Flat(t, rel)
		w79Has(t, rel, text,
			"`pf override <wi>` without a write action lists step overrides and each parameter's final value and source.",
			"`pf --json override <wi>` keeps the work item, posture and steps",
			"`steps[].params` entries include `name`, `value` and `source`, plus `by` for a ticket override.",
		)
	})
}

// w79Has asserts every marker is in the flattened text of rel.
func w79Has(t *testing.T, rel, text string, markers ...string) {
	t.Helper()
	for _, m := range markers {
		if !strings.Contains(text, m) {
			t.Errorf("%s must carry the queued-params marker %q", rel, m)
		}
	}
}
