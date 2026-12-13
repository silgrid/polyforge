package test

import (
	"strings"
	"testing"
)

func TestHistoricalHandoffUpgradeNote(t *testing.T) {
	for rel, wants := range map[string][]string{
		"docs/upgrade.md": {
			"polyforge#241",
			"`facts_proof`",
		},
	} {
		flat := w68Flat(t, rel)
		for _, want := range wants {
			if !strings.Contains(flat, strings.Join(strings.Fields(want), " ")) {
				t.Errorf("%s must state %q", rel, want)
			}
		}
	}
}
