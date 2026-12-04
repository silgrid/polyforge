package cli

// w286_workflows_check_test.go (polyforge#286, dev.28 workflow
// management): `pf workflows check <lane-dir>` is the authoring lint of a
// custom lane — rules stricter than the contract, WFL-* codes outside it,
// the validate report's shape plus a severity per finding and the review
// list: every script of the lane with its sha256 and the steps that
// reference it (custom lanes may carry scripts; a person reads each before
// it is published), every high-risk key. Only an error-level finding
// exits 1; a lane the loader refuses is one WFL-100 and nothing else.

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/workflow"
	"github.com/silgrid/polyforge/internal/common/workflow/workflowtest"
)

func decodeCheck(t *testing.T, stdout string) checkReport {
	t.Helper()
	var rep checkReport
	if err := json.Unmarshal([]byte(stdout), &rep); err != nil {
		t.Fatalf("pf --json workflows check did not print one JSON document: %v\n%s", err, stdout)
	}
	return rep
}

// findingCodes answers each finding as `code/severity/rule`.
func findingCodes(l checkLane) []string {
	var out []string
	for _, f := range l.Errors {
		out = append(out, f.Code+"/"+f.Severity+"/"+f.Rule)
	}
	return out
}

func hasFinding(l checkLane, code, severity string) bool {
	for _, f := range l.Errors {
		if f.Code == code && f.Severity == severity {
			return true
		}
	}
	return false
}

func TestW286WorkflowsCheckPassesTheNotesLane(t *testing.T) {
	f, notes := w286ShowFixture(t)
	// a Host default row: the notes steps that name no tier resolve to it (S7)
	cliToml := filepath.Join(f.env["XDG_CONFIG_HOME"], "polyforge", "cli.toml")
	raw, err := os.ReadFile(cliToml)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cliToml, []byte(strings.Replace(string(raw), "[step_tiers]\n", "[step_tiers]\ndefault = [\"pi:host-main\"]\n", 1)), 0o600); err != nil {
		t.Fatal(err)
	}
	code, stdout, stderr := runPf(t, f.env, "--json", "workflows", "check", notes)
	if code != 0 {
		t.Fatalf("check notes: exit %d\n%s%s", code, stdout, stderr)
	}
	rep := decodeCheck(t, stdout)
	if !rep.OK || rep.Profile != "authoring" || rep.Contract != workflow.ContractVersion || len(rep.Lanes) != 1 {
		t.Fatalf("report: %+v", rep)
	}
	l := rep.Lanes[0]
	if l.Name != "notes" || l.Dir != notes || l.Source != workflow.SourceWorkspace || !l.OK || l.Scenarios != filepath.Join(notes, "tests") {
		t.Fatalf("lane: %+v", l)
	}
	for _, f := range l.Errors {
		if f.Severity == "error" || f.Severity == "warning" {
			t.Fatalf("the notes lane carries no error or warning: %v", findingCodes(l))
		}
	}
	if !hasFinding(l, "WFL-140", "info") {
		t.Fatalf("the rewind bound is reported: %v", findingCodes(l))
	}
	// the review list: the script with its sha256 and every reference, then the high-risk keys
	var script *checkReview
	keys := map[string]bool{}
	for i, r := range l.Review {
		switch r.Kind {
		case "script":
			script = &l.Review[i]
		case "key":
			keys[r.Step+":"+r.Key] = true
		}
	}
	sum := sha256.Sum256([]byte(w286NotesFiles["scripts/lint.py"]))
	if script == nil || script.Path != "scripts/lint.py" || script.File != filepath.Join(notes, "scripts", "lint.py") || script.SHA256 != hex.EncodeToString(sum[:]) || script.Size != int64(len(w286NotesFiles["scripts/lint.py"])) {
		t.Fatalf("the script review item: %+v", script)
	}
	refs := map[string]bool{}
	for _, r := range script.ReferencedBy {
		refs[r.Step+":"+r.Via] = true
	}
	for _, want := range []string{"check:skill.commands", "check:fast_check_proof.command", "check:skill"} {
		if !refs[want] {
			t.Errorf("the script's references %v lack %s", refs, want)
		}
	}
	for _, want := range []string{":landing_lock", "publish:resources.locks", "publish:human_mergeable", "publish:hub.verbs", "check:fast_check_proof.command"} {
		if !keys[want] {
			t.Errorf("the high-risk keys %v lack %s", keys, want)
		}
	}
	for _, r := range l.Review {
		if r.Kind == "key" && r.Key == "resources.locks" && (r.Value != "merge" || r.Line == 0 || r.Path != "steps[2](publish).resources.locks") {
			t.Errorf("the resources.locks item: %+v", r)
		}
	}
	// human text: one ok line
	if code, stdout, _ := runPf(t, f.env, "workflows", "check", notes); code != 0 || !strings.Contains(stdout, "ok    notes  "+notes) {
		t.Fatalf("human text: exit %d\n%s", code, stdout)
	}
}

func TestW286WorkflowsCheckRules(t *testing.T) {
	f, _ := w286ShowFixture(t)
	w286WriteFile(t, filepath.Join(f.workflowsDir, workflow.SharedDir, "steps", "review.md"), workflowtest.Definition("review"))
	const budget = "    budget: { wall_minutes: 5 }\n"
	cases := []struct {
		name     string
		yaml     string            // after the header
		files    map[string]string // beside it (tests/ok.yaml is added unless a case writes tests/)
		code     string
		severity string
		exit     int
	}{
		{"loader", "steps:\n  - id: a\n    context_policy: fresh\n", nil, "WFL-100", "error", 1},
		{"bound", "max_rewinds: 2\nsteps:\n  - id: a\n" + budget + "  - id: b\n    gate: true\n    on_fail: { target: a }\n" + budget, nil, "WFL-140", "info", 0},
		{"overlap", "max_rewinds: 1\nsteps:\n  - id: a\n" + budget + "  - id: b\n    gate: true\n" + budget + "  - id: c\n    gate: true\n    on_fail: { target: a }\n" + budget, nil, "WFL-141", "warning", 0},
		{"gate-no-on-fail", "steps:\n  - id: a\n    gate: true\n" + budget, nil, "WFL-142", "info", 0},
		{"zero-budget", "max_rewinds: 0\nsteps:\n  - id: a\n" + budget + "  - id: b\n    gate: true\n    on_fail: { target: a }\n" + budget, nil, "WFL-143", "warning", 0},
		{"all-skippable", "steps:\n  - id: a\n    skippable: true\n" + budget, nil, "WFL-150", "error", 1},
		{"no-criterion", "steps:\n  - id: a\n" + budget, map[string]string{"tests/s.yaml": "work_item:\n  goal: g\n"}, "WFL-160", "error", 1},
		{"no-carrier", "steps:\n  - id: a\n" + budget, map[string]string{"tests/s.yaml": "work_item:\n  body: |\n    ## Acceptance\n    - it works\n"}, "WFL-161", "error", 1},
		{"bad-carrier", "steps:\n  - id: a\n" + budget, map[string]string{"tests/s.yaml": "work_item:\n  body: |\n    ## Acceptance\n    - it works — carried by nowhere\n"}, "WFL-162", "error", 1},
		{"bad-scenario", "steps:\n  - id: a\n" + budget, map[string]string{"tests/s.yaml": "scirpt: {}\n"}, "WFL-163", "error", 1},
		{"invalid-script", "steps:\n  - id: a\n" + budget, map[string]string{"tests/s.yaml": "work_item:\n  body: |\n    ## Acceptance\n    - it works — carried by a\nscript:\n  a: [{fail: x}]\n"}, "WFL-163", "error", 1},
		{"no-scenario", "steps:\n  - id: a\n" + budget, map[string]string{"README.md": "# x\n"}, "WFL-164", "warning", 0},
		{"tier", "defaults:\n  tiers: { deep: [pi:example-gateway/model-a] }\nsteps:\n  - id: a\n    model_tier: deep\n" + budget, nil, "WFL-170", "warning", 0},
		{"placeholder-defaults", "defaults:\n  model_candidates: [pi:example-gateway/model-a]\nsteps:\n  - id: a\n" + budget, nil, "WFL-170", "warning", 0},
		{"exclusive", "exclusive: true\nsteps:\n  - id: a\n" + budget, nil, "WFL-180", "info", 0},
		{"merge-no-stop", "steps:\n  - id: a\n    resources: { locks: [merge] }\n" + budget, nil, "WFL-181", "info", 0},
		{"epic", "epic: true\nchildren_branch: \"epic/{seq}\"\nresume_reset: a\nsteps:\n  - id: a\n" + budget, nil, "WFL-190", "error", 1},
		{"no-budget", "steps:\n  - id: a\n", nil, "WFL-191", "error", 1},
		{"layout", "steps:\n  - id: a\n" + budget, map[string]string{"notes.txt": "x\n"}, "WFL-192", "error", 1},
		{"layout-script", "steps:\n  - id: a\n" + budget, map[string]string{"scripts/run.sh": "echo\n"}, "WFL-192", "error", 1},
		{"orphan-script", "steps:\n  - id: a\n" + budget, map[string]string{"scripts/orphan.py": "pass\n"}, "WFL-194", "warning", 0},
		{"override", "steps:\n  - id: review\n" + budget, map[string]string{"steps/review.md": workflowtest.Definition("review"), "tests/ok.yaml": "work_item:\n  body: |\n    ## Acceptance\n    - it works — carried by review\n"}, "WFL-195", "info", 0},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			dir := w286Mirror(t, "lane")
			w286WriteFile(t, filepath.Join(dir, workflow.WorkflowFile), workflowtest.Header("lane")+c.yaml)
			hasTests := false
			for rel, body := range c.files {
				w286WriteFile(t, filepath.Join(dir, filepath.FromSlash(rel)), body)
				hasTests = hasTests || strings.HasPrefix(rel, "tests/") || rel == "README.md"
			}
			if !hasTests {
				w286WriteFile(t, filepath.Join(dir, "tests", "ok.yaml"), "work_item:\n  body: |\n    ## Acceptance\n    - it works — carried by a\n")
			}
			workflowtest.FillMissing(t, dir)
			code, stdout, stderr := runPf(t, f.env, "--json", "workflows", "check", dir)
			rep := decodeCheck(t, stdout)
			if code != c.exit || len(rep.Lanes) != 1 || !hasFinding(rep.Lanes[0], c.code, c.severity) || rep.OK != (c.exit == 0) {
				t.Fatalf("want %s/%s and exit %d, got exit %d %v\n%s", c.code, c.severity, c.exit, code, findingCodes(rep.Lanes[0]), stderr)
			}
			if c.code == "WFL-100" && len(rep.Lanes[0].Errors) != 1 {
				t.Fatalf("a lane the loader refuses is one WFL-100 and nothing else: %v", findingCodes(rep.Lanes[0]))
			}
		})
	}
}

func TestW286WorkflowsCheckSymlinkAndRefusals(t *testing.T) {
	f, notes := w286ShowFixture(t)
	dir := w286WriteNotes(t, w286Mirror(t, "notes"))
	if err := os.Symlink(filepath.Join(notes, "README.md"), filepath.Join(dir, "steps", "extra.md")); err != nil {
		t.Fatal(err)
	}
	code, stdout, _ := runPf(t, f.env, "--json", "workflows", "check", dir)
	if rep := decodeCheck(t, stdout); code != 1 || !hasFinding(rep.Lanes[0], "WFL-193", "error") {
		t.Fatalf("a symlink in a custom lane: exit %d %v", code, findingCodes(rep.Lanes[0]))
	}
	// --scenarios names another directory
	other := t.TempDir()
	w286WriteFile(t, filepath.Join(other, "s.yaml"), "work_item:\n  goal: g\n")
	code, stdout, _ = runPf(t, f.env, "--json", "workflows", "check", notes, "--scenarios", other)
	if rep := decodeCheck(t, stdout); code != 1 || rep.Lanes[0].Scenarios != other || !hasFinding(rep.Lanes[0], "WFL-160", "error") {
		t.Fatalf("--scenarios: exit %d %+v", code, rep.Lanes[0])
	}
	for _, args := range [][]string{
		{"workflows", "check"},
		{"workflows", "check", notes, notes},
		{"workflows", "check", filepath.Join(t.TempDir(), "nowhere")},
		{"workflows", "check", notes, "--workspace", f.ws},
	} {
		if code, stdout, _ := runPf(t, f.env, args...); code != 1 || stdout != "" {
			t.Errorf("%v: want exit 1 and no document, got %d\n%s", args, code, stdout)
		}
	}
}
