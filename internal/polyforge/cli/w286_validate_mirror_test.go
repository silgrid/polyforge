package cli

// w286_validate_mirror_test.go (polyforge#286, dev.28 workflow
// management): Pi Web keeps a custom lane's draft in a mirror of a
// workspace — <station-data>/workflows/drafts/<id>/ws/.polyforge/
// workflows/<lane>/ — so that `pf --json workflows validate <mirror>`
// judges it as the user lane it will become: over the built-in shared
// tree, and refused WFC-122 when a built-in lane carries its name. The
// judgement reads the directory's path shape alone (userLaneWorkspace);
// the mirror's workspace is mapped by no Cell. This pins that shape.

import (
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/workflow"
	"github.com/silgrid/polyforge/internal/common/workflow/workflowtest"
)

func TestW286ValidateJudgesADraftMirrorAsAUserLane(t *testing.T) {
	f := newWfFixture(t, "")
	w286WriteFile(t, filepath.Join(f.workflowsDir, workflow.SharedDir, "principles.md"), "Principles.\n")
	// a definition only the built-in shared tree completes: a lane judged
	// as a built-in one (its sibling _shared, absent here) is refused
	mirrorLane := func(name string) string {
		dir := w286Mirror(t, name)
		w286WriteFile(t, filepath.Join(dir, workflow.WorkflowFile), workflowtest.Header(name)+"steps:\n  - id: draft\n    budget: { wall_minutes: 5 }\n")
		w286WriteFile(t, filepath.Join(dir, "steps", "draft.md"), workflowtest.Definition("draft")+"{{principles}}\n")
		return dir
	}
	notes := mirrorLane("notes")
	code, stdout, stderr := runPf(t, f.env, "--json", "workflows", "validate", notes)
	var rep validateReport
	if err := json.Unmarshal([]byte(stdout), &rep); err != nil || code != 0 || !rep.OK || len(rep.Lanes) != 1 ||
		rep.Lanes[0].Dir != notes || rep.Lanes[0].Source != workflow.SourceWorkspace || !rep.Lanes[0].OK {
		t.Fatalf("a draft mirror is judged as a user lane over the built-in shared tree: exit %d %v %+v\n%s", code, err, rep, stderr)
	}
	shadow := mirrorLane("feature-full")
	code, stdout, _ = runPf(t, f.env, "--json", "workflows", "validate", shadow)
	rep = validateReport{}
	if err := json.Unmarshal([]byte(stdout), &rep); err != nil || code != 1 || rep.OK || len(rep.Lanes) != 1 || rep.Lanes[0].Source != workflow.SourceWorkspace ||
		len(rep.Lanes[0].Errors) == 0 || rep.Lanes[0].Errors[0].Code != workflow.CodeShadowsBuiltin {
		t.Fatalf("a draft mirror named like a built-in lane is WFC-122: exit %d %v %+v", code, err, rep)
	}
	// the same lane outside a mirror is a built-in-shaped lane: its
	// definition's {{principles}} resolves nowhere
	plain := filepath.Join(t.TempDir(), "notes")
	w286WriteFile(t, filepath.Join(plain, workflow.WorkflowFile), workflowtest.Header("notes")+"steps:\n  - id: draft\n    budget: { wall_minutes: 5 }\n")
	w286WriteFile(t, filepath.Join(plain, "steps", "draft.md"), workflowtest.Definition("draft")+"{{principles}}\n")
	if code, stdout, _ := runPf(t, f.env, "workflows", "validate", plain); code != 1 || !strings.Contains(stdout, workflow.CodePlaceholder) {
		t.Fatalf("outside a mirror the lane is judged as a built-in one: exit %d\n%s", code, stdout)
	}
}
