package cli

// w286_lane_fixture_test.go (polyforge#286, dev.28 workflow management):
// the custom lane the `pf workflows show / check / simulate` tests share —
// "notes": a draft step on a placeholder tier, a gate rewinding to it
// under max_rewinds 2 with its own skill and script and a fast-check proof
// naming the script, and a skippable, human-mergeable publish step holding
// the merge lock inside the landing-lock interval behind a protected stop.

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/silgrid/polyforge/internal/common/workflow"
	"github.com/silgrid/polyforge/internal/common/workflow/workflowtest"
)

// w286NotesYAML is the notes lane's workflow.yaml.
const w286NotesYAML = `contract: 1
name: notes
description: Draft, check and publish a note
max_rewinds: 2
landing_lock: { enter: check, exit: publish }
defaults:
  tiers:
    standard: [pi:example-gateway/model-a]
steps:
  - id: draft
    budget: { wall_minutes: 20 }
    model_tier: standard
  - id: check
    gate: true
    on_fail: { target: draft }
    budget: { wall_minutes: 10 }
    skill: lint
    fast_check_proof: { result: "artifacts/lint/{repo}.json", command: "python3 scripts/lint.py {repo}" }
  - id: publish
    budget: { wall_minutes: 10 }
    protected_stop: true
    human_mergeable: true
    skippable: true
    resources: { locks: [merge] }
    hub: { verbs: [get] }
`

// w286NotesFiles are the notes lane's files beside its workflow.yaml.
var w286NotesFiles = map[string]string{
	"README.md":        "# notes\n\nDraft, check and publish a note.\n",
	"steps/draft.md":   workflowtest.Definition("draft"),
	"steps/check.md":   workflowtest.Definition("check"),
	"steps/publish.md": workflowtest.Definition("publish"),
	"skills/lint.md":   "---\nname: lint\ndescription: lint the note\ncommands: [lint.py]\n---\n\nRun `python3 scripts/lint.py <repo>` and read its verdict.\n",
	"scripts/lint.py":  "print('lint ok')\n",
	"tests/green.yaml": "name: green\nwork_item:\n  goal: a note\n  body: |\n    ## Acceptance\n    - AC1 the note passes lint — carried by check\nexpect:\n  final: completed\n",
}

// w286WriteNotes writes the notes lane at dir (a user lane root's or a
// draft mirror's <lane> directory, or a built-in lanes root's) and
// answers dir.
func w286WriteNotes(t *testing.T, dir string) string {
	t.Helper()
	w286WriteFile(t, filepath.Join(dir, workflow.WorkflowFile), w286NotesYAML)
	for rel, body := range w286NotesFiles {
		w286WriteFile(t, filepath.Join(dir, filepath.FromSlash(rel)), body)
	}
	return dir
}

// w286Mirror answers a draft mirror's lane directory for name:
// <x>/ws/.polyforge/workflows/<name> under a fresh temp dir (<x>/ws is
// mapped by no cli.toml).
func w286Mirror(t *testing.T, name string) string {
	t.Helper()
	return filepath.Join(workflow.UserLanesRoot(filepath.Join(t.TempDir(), "drafts", "d1", "ws")), name)
}

func w286WriteFile(t *testing.T, path, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}
