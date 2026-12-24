package test

import (
	"strings"
	"testing"
)

func TestTargetBranchDocsContract(t *testing.T) {
	for file, markers := range map[string][]string{
		"docs/reference/workflow-contract.md": {"`branch` | no | Child branch template", "`epic/{seq}`", "A new claim takes the lane as this host has it; a name the host does not have is refused.", "Execution always uses the frozen claim snapshot, and changing or deleting the installed lane cannot change a running item.", "`lane_pin` contains `{source, name, version, hash}`"},
		"docs/bundles.md":                     {"`branch: epic/{seq}` sets the target for children", "The fixed branch is the sub-ticket's steps' base", "their sync and PR target that branch, not the default branch"},
	} {
		body := w68Flat(t, file)
		for _, marker := range markers {
			if !strings.Contains(body, marker) {
				t.Errorf("%s must state %q", file, marker)
			}
		}
	}
}
