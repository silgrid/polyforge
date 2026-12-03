package cli

// w286_workflows_show_test.go (polyforge#286, dev.28 workflow management):
// `pf workflows show <lane> [--cwd <dir>]` prints the lane as the one lane
// loader read it — every lane and step key the listing leaves out (skill
// and where it resolved, budget, resources, hub, acceptance, exclusive,
// landing_lock), every file of the lane directory with its sha256, and the
// effective chains (the Host catalog's alone, and each mapped project's
// with --cwd) — so Pi Web never parses a workflow.yaml itself. A lane
// directory is judged like `pf workflows validate` judges it: one under a
// <ws>/.polyforge/workflows/ is that workspace's user lane (a draft
// mirror included).

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/workflow"
)

// w286ShowFixture is newWfFixture with the notes user lane in its
// workspace and a Host [step_tiers] row for the notes tier.
func w286ShowFixture(t *testing.T) (wfFixture, string) {
	t.Helper()
	f := newWfFixture(t, "")
	notes := w286WriteNotes(t, filepath.Join(workflow.UserLanesRoot(f.ws), "notes"))
	cliToml := filepath.Join(f.env["XDG_CONFIG_HOME"], "polyforge", "cli.toml")
	raw, err := os.ReadFile(cliToml)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cliToml, append(raw, []byte("\n[step_tiers]\nstandard = [\"pi:host-std\"]\n")...), 0o600); err != nil {
		t.Fatal(err)
	}
	return f, notes
}

func decodeShow(t *testing.T, stdout string) showDoc {
	t.Helper()
	var doc showDoc
	if err := json.Unmarshal([]byte(stdout), &doc); err != nil {
		t.Fatalf("pf workflows show did not print one JSON document: %v\n%s", err, stdout)
	}
	return doc
}

func TestW286WorkflowsShowUserLane(t *testing.T) {
	f, notes := w286ShowFixture(t)
	code, stdout, stderr := runPf(t, f.env, "--json", "workflows", "show", "notes", "--cwd", f.ws)
	if code != 0 {
		t.Fatalf("show notes: exit %d\n%s%s", code, stdout, stderr)
	}
	doc := decodeShow(t, stdout)
	if doc.Name != "notes" || doc.Dir != notes || doc.Source != workflow.SourceWorkspace || doc.Shared != filepath.Join(f.workflowsDir, workflow.SharedDir) ||
		!doc.OK || len(doc.Errors) != 0 || doc.WorkflowsDir != f.workflowsDir || doc.Contract != workflow.ContractVersion {
		t.Fatalf("lane identity: %+v", doc)
	}
	if doc.Workspace == nil || *doc.Workspace != f.ws || !reflect.DeepEqual(doc.Projects, []string{"alpha", "beta"}) || doc.Reason != "" {
		t.Fatalf("workspace: %v %v %q", doc.Workspace, doc.Projects, doc.Reason)
	}
	if doc.Description != "Draft, check and publish a note" || doc.Acceptance != workflow.AcceptanceRequired || doc.Exclusive || doc.MaxRewinds != 2 ||
		doc.LandingLock == nil || *doc.LandingLock != (showInterval{Enter: "check", Exit: "publish"}) || doc.UncountedRewinds != nil || doc.Epic {
		t.Fatalf("lane keys: %+v", doc)
	}
	if !reflect.DeepEqual(doc.Defaults.Tiers, map[string][]string{"standard": {"pi:example-gateway/model-a"}}) || len(doc.Defaults.ModelCandidates) != 0 {
		t.Fatalf("defaults: %+v", doc.Defaults)
	}
	if len(doc.Steps) != 3 {
		t.Fatalf("steps: %+v", doc.Steps)
	}
	draft, check, publish := doc.Steps[0], doc.Steps[1], doc.Steps[2]
	host := showChain{Models: []string{"pi:host-std"}, From: "step_tiers.standard"}
	if draft.ID != "draft" || draft.Index != 0 || draft.ModelTier != "standard" || !reflect.DeepEqual(draft.TierCandidates, []string{"pi:example-gateway/model-a"}) ||
		draft.Budget != (showBudget{WallMinutes: 20}) || !reflect.DeepEqual(draft.HostEffective, host) ||
		!reflect.DeepEqual(draft.Effective, map[string]showChain{"alpha": host, "beta": host}) ||
		draft.Definition != (showResolved{File: filepath.Join(notes, "steps", "draft.md"), From: "lane"}) || draft.Skill != nil {
		t.Fatalf("draft: %+v", draft)
	}
	if check.ID != "check" || !check.Gate || check.OnFail != "draft" || check.Budget.WallMinutes != 10 || check.Skill == nil ||
		check.Skill.Name != "lint" || check.Skill.From != "lane" || check.Skill.File != filepath.Join(notes, "skills", "lint.md") ||
		!reflect.DeepEqual(check.Skill.Commands, []string{"lint.py"}) || check.Skill.Description != "lint the note" ||
		check.FastCheckProof == nil || check.FastCheckProof.Command != "python3 scripts/lint.py {repo}" || check.FactsProof != nil {
		t.Fatalf("check: %+v (skill %+v)", check, check.Skill)
	}
	// a step on no tier and no list: the harness default runs
	if !reflect.DeepEqual(check.HostEffective, showChain{Models: []string{}, From: ""}) || len(check.Effective) != 0 {
		t.Fatalf("check chains: %+v %+v", check.HostEffective, check.Effective)
	}
	if !publish.ProtectedStop || !publish.HumanMergeable || !publish.Skippable || !reflect.DeepEqual(publish.Resources.Locks, []string{"merge"}) ||
		!reflect.DeepEqual(publish.Hub.Verbs, []string{"get"}) || !reflect.DeepEqual(publish.Hub.Allowed, []string{"get"}) || len(publish.Hub.Attrs) != 0 ||
		len(publish.WrapAttrs) != 0 || publish.Gate || publish.RewindOnly {
		t.Fatalf("publish: %+v", publish)
	}
	var paths []string
	for _, fl := range doc.Files {
		paths = append(paths, fl.Path)
	}
	want := []string{"README.md", "scripts/lint.py", "skills/lint.md", "steps/check.md", "steps/draft.md", "steps/publish.md", "tests/green.yaml", "workflow.yaml"}
	if !reflect.DeepEqual(paths, want) {
		t.Fatalf("files %v, want %v", paths, want)
	}
	sum := sha256.Sum256([]byte(w286NotesFiles["scripts/lint.py"]))
	if s := doc.Files[1]; s.Kind != "script" || s.SHA256 != hex.EncodeToString(sum[:]) || s.Size != int64(len(w286NotesFiles["scripts/lint.py"])) || s.Symlink {
		t.Fatalf("the script's entry: %+v", s)
	}
	kinds := map[string]string{}
	for _, fl := range doc.Files {
		kinds[fl.Path] = fl.Kind
	}
	if kinds["README.md"] != "readme" || kinds["workflow.yaml"] != "workflow" || kinds["steps/draft.md"] != "step" || kinds["skills/lint.md"] != "skill" || kinds["tests/green.yaml"] != "test" {
		t.Fatalf("file kinds: %v", kinds)
	}
	// JSON with or without --json, like the listing
	if code, stdout, _ := runPf(t, f.env, "workflows", "show", "notes", "--cwd", f.ws); code != 0 || decodeShow(t, stdout).Name != "notes" {
		t.Fatalf("show without --json: exit %d\n%s", code, stdout)
	}
}

func TestW286WorkflowsShowBuiltinMirrorAndRefusals(t *testing.T) {
	f, _ := w286ShowFixture(t)
	// a built-in lane by name, no workspace: the Host chain alone
	code, stdout, stderr := runPf(t, f.env, "--json", "workflows", "show", "feature-full")
	if code != 0 {
		t.Fatalf("show feature-full: exit %d\n%s%s", code, stdout, stderr)
	}
	doc := decodeShow(t, stdout)
	if doc.Source != workflow.SourceBuiltin || doc.Workspace != nil || len(doc.Projects) != 0 || len(doc.Steps) != 4 || doc.Dir != filepath.Join(f.workflowsDir, "feature-full") {
		t.Fatalf("built-in lane: %+v", doc)
	}
	if grill := doc.Steps[0]; !reflect.DeepEqual(grill.HostEffective, showChain{Models: []string{"pi:ff-grill"}, From: "bundle feature-full step grill model_candidates"}) || len(grill.Effective) != 0 {
		t.Fatalf("grill chains: %+v", grill)
	}
	// a user lane is not in the set without its workspace
	if code, _, stderr := runPf(t, f.env, "--json", "workflows", "show", "notes"); code != 1 || !strings.Contains(stderr, "not in the lane set") {
		t.Fatalf("notes without --cwd: exit %d %s", code, stderr)
	}
	// a draft mirror directory: that workspace's user lane over the built-in shared tree
	mirror := w286WriteNotes(t, w286Mirror(t, "notes"))
	code, stdout, stderr = runPf(t, f.env, "--json", "workflows", "show", mirror)
	if code != 0 {
		t.Fatalf("show mirror: exit %d\n%s%s", code, stdout, stderr)
	}
	if doc := decodeShow(t, stdout); doc.Source != workflow.SourceWorkspace || doc.Dir != mirror || doc.Shared != filepath.Join(f.workflowsDir, workflow.SharedDir) || !doc.OK {
		t.Fatalf("mirror: %+v", doc)
	}
	// a relative directory answers its absolute path
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	rel, err := filepath.Rel(wd, mirror)
	if err != nil {
		t.Fatal(err)
	}
	if code, stdout, _ := runPf(t, f.env, "workflows", "show", rel); code != 0 || decodeShow(t, stdout).Dir != mirror || decodeShow(t, stdout).Steps[0].Definition.File != filepath.Join(mirror, "steps", "draft.md") {
		t.Fatalf("a relative lane directory: exit %d\n%s", code, stdout)
	}
	// a lane with contract errors still shows, ok false with every defect
	broken := w286WriteNotes(t, w286Mirror(t, "broken"))
	w286WriteFile(t, filepath.Join(broken, workflow.WorkflowFile), strings.Replace(strings.Replace(w286NotesYAML, "name: notes", "name: broken", 1), "  - id: draft\n", "  - id: draft\n    context_policy: fresh\n", 1))
	code, stdout, _ = runPf(t, f.env, "--json", "workflows", "show", broken)
	if doc := decodeShow(t, stdout); code != 0 || doc.OK || len(doc.Errors) == 0 || doc.Errors[0].Code != workflow.CodeUnknownKey || len(doc.Steps) != 3 {
		t.Fatalf("broken lane: exit %d %+v", code, doc)
	}
	// refusals: no lane, two lanes, a missing directory, a foreign flag
	for _, args := range [][]string{
		{"workflows", "show"},
		{"workflows", "show", "notes", "feature-full"},
		{"workflows", "show", filepath.Join(t.TempDir(), "nowhere")},
		{"workflows", "show", "feature-full", "--workspace", f.ws},
		{"workflows", "show", "feature-full", "--cwd", filepath.Join(t.TempDir(), "nowhere")},
	} {
		if code, stdout, _ := runPf(t, f.env, args...); code != 1 || stdout != "" {
			t.Errorf("%v: want exit 1 and no document, got %d\n%s", args, code, stdout)
		}
	}
}

// Every shipped lane shows as the loader reads it: ok, its steps in the
// loader's order, each definition resolved (the lane's own file or the
// shared tree's), every file listed with a sha256.
func TestW286WorkflowsShowShippedLanes(t *testing.T) {
	root, err := filepath.Abs(filepath.Join("..", "..", "..", "workflows"))
	if err != nil {
		t.Fatal(err)
	}
	dirs, err := workflow.LaneDirs(root)
	if err != nil || len(dirs) == 0 {
		t.Fatalf("the shipped lanes: %v %v", dirs, err)
	}
	for _, dir := range dirs {
		code, stdout, stderr := runPf(t, nil, "--json", "workflows", "show", dir)
		if code != 0 {
			t.Fatalf("show %s: exit %d %s", dir, code, stderr)
		}
		doc := decodeShow(t, stdout)
		lane, _ := workflow.Load(dir)
		if !doc.OK || doc.Dir != dir || doc.Shared != filepath.Join(root, workflow.SharedDir) || len(doc.Steps) != len(lane.Steps) || len(doc.Files) == 0 {
			t.Fatalf("show %s: %+v", dir, doc)
		}
		for i, s := range doc.Steps {
			if s.ID != lane.Steps[i].ID || s.Definition.From == "missing" || (s.Skill != nil && s.Skill.From == "missing") {
				t.Fatalf("show %s step %d: %+v", dir, i, s)
			}
		}
		for _, f := range doc.Files {
			if !f.Symlink && len(f.SHA256) != 64 {
				t.Fatalf("show %s: file %+v", dir, f)
			}
		}
	}
}
