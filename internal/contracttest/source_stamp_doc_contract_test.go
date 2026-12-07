package test

// source_stamp_doc_contract_test.go: the station stamps a work item's
// `source`, and two sections state the rule to readers — the upgrade
// notes' "Where a work item came from" entry and the reference
// page's `pf queue --source` entry. A create the page makes never
// crosses the proxy and is filed `human`; a create through the
// station's `/aihub` proxy is `ai` whatever its body says, because the
// station cannot tell a person typing `pf file create` in a terminal
// from a session agent or a script — it stamps every proxied create the
// same (packages/pf-station/src/cells/proxy.ts). Both sections must
// state that and must not reverse it.

import (
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/docfrag"
)

// sourceStampDocs: the two documents that state the source stamp, the
// phrases each must carry — the page's create `human`, a proxied create
// `ai` with the terminal `pf file create` named — and the reversed
// claim each once made and must never carry again. Phrases are matched
// on the whitespace-normalized body, so line wrapping stays free and
// the invariant does not.
var sourceStampDocs = []struct {
	path    string
	must    []string
	mustNot []string
}{
	{
		path: "docs/upgrade.md",
		must: []string{
			"a create the page makes is `human`",
			"a create through the station's `/aihub` proxy is `ai`",
			"a `pf file create` too, run by a person in a terminal",
		},
		mustNot: []string{
			"a page or `pf file create` is `human`",
		},
	},
	{
		path: "docs/reference/commands.md",
		must: []string{
			"a create the page makes is `human`",
			"a create through the station's `/aihub` proxy is `ai`",
			"a `pf file create` too, run by a person in a terminal",
		},
		mustNot: []string{
			"a person's create is `human`",
		},
	},
}

// TestSourceStampDocsMatchTheCode: both sections state the source stamp
// as the station stamps it.
func TestSourceStampDocsMatchTheCode(t *testing.T) {
	root := v1Root(t)
	for _, d := range sourceStampDocs {
		t.Run(d.path, func(t *testing.T) {
			// the upgrade notes are read as a release assembles them, so the
			// check holds before and after the fragments are appended
			raw, err := docfrag.Compose(root, d.path)
			if err != nil {
				t.Fatalf("the source-stamp sections live in %s: %v", d.path, err)
			}
			body := strings.Join(strings.Fields(string(raw)), " ")
			for _, s := range d.must {
				if !strings.Contains(body, s) {
					t.Errorf("%s must state %q — the docs say what the code stamps", d.path, s)
				}
			}
			for _, s := range d.mustNot {
				if strings.Contains(body, s) {
					t.Errorf("%s must not state %q — a create through the proxy is `ai` whatever it says", d.path, s)
				}
			}
		})
	}
}
