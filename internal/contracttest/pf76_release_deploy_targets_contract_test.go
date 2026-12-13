package test

// pf76_release_deploy_targets_contract_test.go (polyforge#76): one release
// work item deploys every deploy target of the machine - one per Cell
// whose deploy configuration file exists - one after another. The release
// lane's deploy step copies every target's `target:` line and the run's
// summary last line verbatim, names a run that deployed some targets but
// not all `partial` (still a FAIL), and runs under a 60-minute window; the
// shared texts state the multi-target rules and the all-Cells variable a
// step process carries - naming no project, host or Cell.

import (
	"regexp"
	"strings"
	"testing"
)

// TestReleaseDeployTargetsDocs: each text states the facts its reader
// needs, and none names a concrete host.
func TestReleaseDeployTargetsDocs(t *testing.T) {
	for file, wants := range map[string][]string{
		"workflows/release/steps/deploy.md": {
			"仅退出 0 且全部目标为 deployed 或 already_deployed 并服务 V 才成功",
			"部分成功记 partial", "逐项列失败和 not_attempted", "都不是通过",
		},
		"workflows/release/LANE.md": {
			"brief: steps/deploy.md budget: 60m",
		},
		"docs/reference/release.md": {
			"Use a heavy slot for the deploy command within the step's 60-minute budget.",
			"every Cell whose deploy configuration file exists is one deploy target",
			"must point at its own Cell's server",
			"the work item's Cell must be one of the targets",
			"the work item's Cell first, the rest by name",
			"`not_attempted`",
			"`already_deployed`",
			"the same `BACKUP_ROOT`",
			"a foreign version line",
		},
		"docs/reference/workflow-contract.md": {
			"| `PF_CELL_TARGETS` | every serving Cell of this machine, one line each: its profile, its server and its deploy configuration file, tab-separated |",
			"and every serving Cell's facts: `PF_CELL_TARGETS`",
		},
	} {
		text := w68Flat(t, file)
		for _, want := range wants {
			if !strings.Contains(text, want) {
				t.Errorf("%s must state %q", file, want)
			}
		}
		if ip := regexp.MustCompile(`\b[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+\b`).FindString(text); ip != "" {
			t.Errorf("%s names a concrete host %q: the shared rules carry placeholders, never a place", file, ip)
		}
	}
}
