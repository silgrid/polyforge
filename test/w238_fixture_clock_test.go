package test

import (
	"testing"
)

func TestEndToEndFixturesCarryDistinctBases(t *testing.T) {
	// With a shared base SHA, a scenario that reused another fixture's base would pass unnoticed. A pinned date
	// (CI, a git hook, a bisect) must not cause that.
	t.Setenv("GIT_AUTHOR_DATE", "2026-01-02T03:04:05Z")
	t.Setenv("GIT_COMMITTER_DATE", "2026-01-02T03:04:05Z")
	files := map[string]string{
		"go.mod":     "module fixture.test/wi238\n\ngo 1.21\n",
		"lib/lib.go": "package lib\n\nfunc Value() int { return 1 }\n",
		"docs/x.md":  "# x\n",
	}
	first, base1 := w25e2eFixture(t, files)
	second, base2 := w25e2eFixture(t, files)
	if base1 == base2 {
		t.Fatalf("two same-content fixtures share base %s: a scenario cannot tell a stale --base from its own (first %s, second %s)",
			base1, first, second)
	}
}
