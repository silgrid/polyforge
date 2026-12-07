// carries: docs/reference/config.md, docs/reference/uds-routes.md, docs/reference/commands.md, skills/polyforge/verbs/override.md, internal/contracttest/w79_queued_params_texts_contract_test.go
package test

// w79_queued_params_texts_contract_test.go (polyforge#79): a text
// contract. A QUEUED work item's per-ticket step params ride the reserved
// `step_params` attrs key (owner ruling 2026-11-17): any machine's daemon
// writes them on its machine-signed attrs route, any machine and any Cell
// that claims the ticket sees them, and the claim merges the declared,
// legal entries into the capsule's overlay record and clears the key once
// that publish succeeded. The composed final values and their sources
// read back through `pf params`. The acceptance (AC4)
// is the documentation itself, so the shipped text is the behaviour
// pinned here: the config reference's queued-params section, the override
// skill fragment's queued posture and its failure-table row, the UDS
// route table's params face and the queued write and the command
// reference's verb descriptions (Pi Web's panel note and component lines
// went with pi-web/ in polyforge#286 dev.30). Every marker is lane-neutral:
// no lane, step or param name is required text.
//
// Red on the base tree: none of these texts names the queued params yet —
// the first must-contain marker (the config reference's queued-params
// section) fails.
//
// Run (targeted): GOWORK=off go test ./internal/contracttest/ -run '^TestW79QueuedParamsDocsContract$' -count=1

import (
	"strings"
	"testing"
)

func TestW79QueuedParamsDocsContract(t *testing.T) {
	t.Run("config reference", func(t *testing.T) {
		const rel = "docs/reference/config.md"
		text := w68Flat(t, rel)
		w79Has(t, rel, text,
			// the queued-params section
			"#### Queued work items — params before the claim (polyforge#79)",
			// the reserved key and its one writer
			"ride the reserved `step_params`",
			"the daemon's machine-signed attrs route",
			"`pf file create --attr step_params=…` is refused",
			// the claim's consumption
			"the claim merges them into the capsule and",
			"clears the key once that publish succeeded",
			// the read face
			"`pf params <id>` reads every",
		)
	})

	t.Run("override skill fragment", func(t *testing.T) {
		const rel = "skills/polyforge/verbs/override.md"
		text := w68Flat(t, rel)
		w79Has(t, rel, text,
			// the verb's reach names the queued posture
			"# override — a work item's per-step overlay: the model chain, the skip switch and the step params",
			"A work item **in preparation** (polyforge#79; posture `preparation`): the params only",
			"ride the reserved `step_params`",
			// the claim's re-judgment and the race note
			"the claim merged the params into its capsule",
			"set the param on the running ticket again",
			"never a refused claim",
			// the composed read face and the queued layer's label
			"read back with `pf params <id>`",
			// the failure table's queued row
			"a work item in preparation whose lane does not load on this daemon",
		)
	})

	t.Run("uds route table", func(t *testing.T) {
		const rel = "docs/reference/uds-routes.md"
		text := w68Flat(t, rel)
		w79Has(t, rel, text,
			// the new read face's row
			"| GET | `/jobs/{wi}/params` |",
			"the composed params view",
			// the queued posture the write takes
			"has its param changes ride the reserved `step_params` attrs key",
			"whole-key read-merge-write",
			"one `attrs_written` event at aihub the record",
		)
	})

	t.Run("command reference", func(t *testing.T) {
		const rel = "docs/reference/commands.md"
		text := w68Flat(t, rel)
		w79Has(t, rel, text,
			// the new verb
			"`params` (a work item's composed params read:",
			// the queued reach of the override verb
			"a work item in preparation has its params included, riding the reserved `step_params` attrs key until its claim",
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
