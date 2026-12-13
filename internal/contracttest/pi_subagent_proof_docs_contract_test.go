package test

import (
	"strings"
	"testing"
)

func TestPiSubagentProofDocs(t *testing.T) {
	// concepts.md and bundles.md: none + the reason (owner ruling A on the
	// #193 residual #10).
	for _, rel := range []string{"docs/concepts.md", "docs/bundles.md"} {
		doc := w68Flat(t, rel)
		if !strings.Contains(doc, "polyforge#228 adds no") || !strings.Contains(doc, "`none`") {
			t.Errorf("%s must state polyforge#228's none with its reason", rel)
		}
		if !strings.Contains(doc, "daemon-owned step agent") && !strings.Contains(doc, "daemon-owned step agent directory") {
			t.Errorf("%s must give the reason: the daemon-owned step agent is reused, not a new concept/bundle shape", rel)
		}
	}

	// v2-converge §2.7: the code's credential rule (#193 residual #13).
	converge := w68Flat(t, "docs/design/polyforge-vnext/v2-converge.md")
	for _, want := range []string{
		"a source configured explicitly",
		"`auth.json` is missing refuses",
		"implicit default source without `auth.json` only warns",
	} {
		if !strings.Contains(converge, want) {
			t.Errorf("v2-converge §2.7 must document %q", want)
		}
	}

	// the workflow contract: every resume shape restates the verified
	// capability and revokes the earlier fact (#215 Q3).
	contract := w68Flat(t, "docs/reference/workflow-contract.md")
	for _, want := range []string{
		"every resume shape",
		"restates the capability this dispatch verified",
		"replaces the one stated earlier",
	} {
		if !strings.Contains(contract, want) {
			t.Errorf("workflow-contract.md's prompt facts must document %q", want)
		}
	}
}
