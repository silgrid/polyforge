package test

// carries: skills/polyforge/verbs/doctor.md, docs/reference/commands.md, docs/install.md, docs/user-guide.md, docs/concepts.md, docs/reference/config.md, packages/host/src/verbs/doctor/ladder.ts

// w20_doctor_cells_texts_contract_test.go (polyforge#20, AC7): the
// shipped texts state the per-Cell doctor and the machine-wide ensure
// gate — doctor.md teaches the per-Cell examination (a section per named
// Cell, the cell field, the Host/Cell row division, --profile narrowing
// nothing, the per-Cell unbound mapping verdict, the per-Cell git root),
// and since polyforge#286 (owner ruling 2026-12-01) every text says a
// machine whose every Cell is unbound is legal — `pf daemon ensure` starts
// its daemon, which serves reads and executes nothing — and none still
// says ensure waits for a mapping in some Cell; the CLI's own wordings
// match. Every absence check is paired with a positive marker in the same
// file, so none passes vacuously.

import (
	"strings"
	"testing"
)

// w20Texts is one file's contract: the phrases it must carry and the
// phrases it must no longer carry (whitespace collapsed in both).
type w20Texts struct {
	rel  string
	want []string
	gone []string
}

// TestDoctorCellsTextsContract (AC7): the doctor skill, the docs and
// the CLI wordings teach the per-Cell world.
func TestDoctorCellsTextsContract(t *testing.T) {
	for _, c := range []w20Texts{
		{
			// the doctor skill: the per-Cell examination
			"skills/polyforge/verbs/doctor.md",
			[]string{
				// the intro: every Cell, once each, profile-routed reads
				"examines every Cell",
				"default connection and each named connection in `config.toml`",
				"An unbound hub still serves reads.",
				"Register and bind the workspace in Settings.",
				"one section per named Cell",
				"== Cell <profile>: <file> ==",
				// the JSON shape gains the cell field
				`"detail", "cell"`,
				// the Host-level / Cell-level division and --profile
				"Host-level",
				"Cell-level",
				"--profile` narrows nothing",
				// the mapping row's per-Cell unbound verdict
				"execution plane is closed",
				"a machine whose every Cell is unbound",
				// polyforge#286 dev.29: no `pf daemon ensure`, the
				// host's service manager runs the station
				"the station still starts",
				// the retention row's per-Cell git root
				"cells/<profile>/git",
			},
			[]string{
				// the retired pre-migration git root
				"<data-dir>/git/",
				// the retired failure-branch wordings
				"the daemon refuses to start without one",
				"while the config has no real `[workspace]` mapping",
				// the retired all-unbound failure (polyforge#286)
				"starts the daemon only once at least one Cell",
				"no Cell has a mapping",
				"the daemon refuses to start until a real one exists",
			},
		},
		{
			// the command reference's doctor entry examines every Cell
			"docs/reference/commands.md",
			[]string{"examines every Cell", "Every Cell of the machine may be unbound"},
			[]string{"the machine-wide mapping check still runs"},
		},
		{
			// dev.29 (polyforge#286): no host-installed pf — the install page
			// no longer teaches a daemon start at all
			"docs/install.md",
			[]string{"Since 0.3.0-dev.29 there is no host-installed `pf` any more"},
			[]string{"the daemon refuses to start", "does not start the daemon until at least one Cell"},
		},
		{
			// dev.29 (polyforge#286): no `pf daemon` — the station runs and
			// serves the reads of an all-unbound machine
			"docs/user-guide.md",
			[]string{"the station still serves the reads"},
			[]string{"the daemon refuses to start without a real mapping", "starts the daemon only once at least one Cell"},
		},
		{
			"docs/concepts.md",
			[]string{"the station runs all the same"},
			[]string{"the daemon refuses to start without a real mapping", "only once at least one Cell carries a real mapping"},
		},
		{
			"docs/reference/config.md",
			[]string{
				"a machine whose every Cell is unbound is legal too, and its station runs all the same",
				"Register an existing writable directory in Settings › Workspaces",
				"A hub with no enabled mappings is unbound: it serves reads but executes no tickets",
				"the serving Cell's loaded config, not another hub's mapping",
				"`memory_policy.record`, `memory_policy.skip`",
			},
			[]string{"the daemon refuses to start until a mapping exists", "starts the daemon only once at least one Cell"},
		},
		{
			"packages/host/src/verbs/doctor/ladder.ts",
			[]string{
				"its reads are served, it executes no work item (its execution plane is closed)",
				"bind a project in Settings › Workspaces to open it",
				"fix the api key (config api_key in ",
			},
			[]string{"config api_key / PF_API_KEY", "the daemon refuses to start until one exists", "starts the daemon only once at least one Cell has one"},
		},
	} {
		text := w68Flat(t, c.rel)
		for _, want := range c.want {
			if !strings.Contains(text, want) {
				t.Errorf("%s lacks %q", c.rel, want)
			}
		}
		for _, gone := range c.gone {
			if strings.Contains(text, gone) {
				t.Errorf("%s still carries the retired %q", c.rel, gone)
			}
		}
	}
}
