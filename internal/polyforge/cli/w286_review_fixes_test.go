package cli

// w286_review_fixes_test.go (polyforge#286, dev.28 workflow management,
// the review of the show / check / simulate verbs): a lane directory whose
// workflow.yaml is missing, empty or no YAML still shows (ok false, its
// WFC-110, no steps, its files) — only a missing directory exits 1; the
// scenario paths check and simulate report are absolute whatever the
// flags named; a file deeper than one level under steps/, skills/,
// fragments/ or tests/ is kind other; S7 names a step that resolves to no
// model even when it declares none; S8 asks for a protected stop before a
// merge-class step, not on it; the listing's refusal names every
// subcommand.

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/workflow"
	"github.com/silgrid/polyforge/internal/common/workflow/workflowtest"
)

func TestW286ShowAnUnreadableLaneFile(t *testing.T) {
	f, _ := w286ShowFixture(t)
	for name, body := range map[string]*string{"empty": strPtr(""), "noyaml": strPtr("contract: [\n"), "missing": nil} {
		dir := w286Mirror(t, name)
		w286WriteFile(t, filepath.Join(dir, "README.md"), "# x\n")
		if body != nil {
			w286WriteFile(t, filepath.Join(dir, workflow.WorkflowFile), *body)
		}
		code, stdout, stderr := runPf(t, f.env, "--json", "workflows", "show", dir)
		if code != 0 {
			t.Fatalf("%s: a lane directory that exists shows (ok false): exit %d\n%s%s", name, code, stdout, stderr)
		}
		doc := decodeShow(t, stdout)
		if doc.OK || len(doc.Errors) == 0 || doc.Errors[0].Code != workflow.CodeLaneFile || doc.Steps == nil || len(doc.Steps) != 0 ||
			doc.Name != name || doc.Dir != dir || doc.Source != workflow.SourceWorkspace || doc.Shared != filepath.Join(f.workflowsDir, workflow.SharedDir) ||
			doc.Acceptance != workflow.AcceptanceRequired || doc.Defaults.Tiers == nil || len(doc.Files) == 0 || doc.Files[0].Path != "README.md" {
			t.Fatalf("%s: %+v", name, doc)
		}
	}
	// a built-in-shaped directory: the shared tree beside it
	plain := filepath.Join(t.TempDir(), "workflows", "plain")
	w286WriteFile(t, filepath.Join(plain, workflow.WorkflowFile), "")
	code, stdout, _ := runPf(t, f.env, "--json", "workflows", "show", plain)
	if doc := decodeShow(t, stdout); code != 0 || doc.OK || doc.Source != "" || doc.Shared != filepath.Join(filepath.Dir(plain), workflow.SharedDir) {
		t.Fatalf("a built-in-shaped unreadable lane: exit %d %+v", code, doc)
	}
	// only a missing directory exits 1
	if code, stdout, _ := runPf(t, f.env, "workflows", "show", filepath.Join(t.TempDir(), "nowhere")); code != 1 || stdout != "" {
		t.Fatalf("a missing directory: exit %d\n%s", code, stdout)
	}
}

func TestW286ShowFileKindsAreOneLevel(t *testing.T) {
	f, _ := w286ShowFixture(t)
	dir := w286WriteNotes(t, w286Mirror(t, "notes"))
	for _, rel := range []string{"steps/deep/x.md", "skills/a/b.md", "fragments/a/b.md", "tests/a/b.yaml", "scripts/lib/util.py"} {
		w286WriteFile(t, filepath.Join(dir, filepath.FromSlash(rel)), "x\n")
	}
	code, stdout, _ := runPf(t, f.env, "--json", "workflows", "show", dir)
	if code != 0 {
		t.Fatalf("show: exit %d", code)
	}
	kinds := map[string]string{}
	for _, fl := range decodeShow(t, stdout).Files {
		kinds[fl.Path] = fl.Kind
	}
	for rel, want := range map[string]string{"steps/deep/x.md": "other", "skills/a/b.md": "other", "fragments/a/b.md": "other", "tests/a/b.yaml": "other", "scripts/lib/util.py": "script", "steps/draft.md": "step", "tests/green.yaml": "test"} {
		if kinds[rel] != want {
			t.Errorf("%s: kind %q, want %q", rel, kinds[rel], want)
		}
	}
}

func TestW286ScenarioPathsAreAbsolute(t *testing.T) {
	f, notes := w286ShowFixture(t)
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	tests := filepath.Join(notes, "tests")
	rel, err := filepath.Rel(wd, tests)
	if err != nil {
		t.Fatal(err)
	}
	code, stdout, _ := runPf(t, f.env, "--json", "workflows", "simulate", notes, "--scenario", rel)
	if doc := decodeSimulate(t, stdout); code != 0 || len(doc.Scenarios) != 1 || doc.Scenarios[0].File != filepath.Join(tests, "green.yaml") {
		t.Fatalf("simulate --scenario <relative dir>: exit %d %+v", code, doc)
	}
	relFile, _ := filepath.Rel(wd, filepath.Join(tests, "green.yaml"))
	code, stdout, _ = runPf(t, f.env, "--json", "workflows", "simulate", notes, "--scenario", relFile)
	if doc := decodeSimulate(t, stdout); code != 0 || len(doc.Scenarios) != 1 || doc.Scenarios[0].File != filepath.Join(tests, "green.yaml") {
		t.Fatalf("simulate --scenario <relative file>: exit %d %+v", code, doc)
	}
	other := t.TempDir()
	w286WriteFile(t, filepath.Join(other, "s.yaml"), "work_item:\n  goal: g\n")
	relOther, _ := filepath.Rel(wd, other)
	code, stdout, _ = runPf(t, f.env, "--json", "workflows", "check", notes, "--scenarios", relOther)
	rep := decodeCheck(t, stdout)
	if code != 1 || rep.Lanes[0].Scenarios != other {
		t.Fatalf("check --scenarios <relative>: exit %d scenarios %q", code, rep.Lanes[0].Scenarios)
	}
	for _, fd := range rep.Lanes[0].Errors {
		if fd.Code == "WFL-160" && fd.File != filepath.Join(other, "s.yaml") {
			t.Fatalf("the finding's file is absolute: %+v", fd)
		}
	}
}

func TestW286CheckModelsAndProtectedStops(t *testing.T) {
	f, _ := w286ShowFixture(t)
	const budget = "    budget: { wall_minutes: 5 }\n"
	run := func(yaml string) checkLane {
		t.Helper()
		dir := w286Mirror(t, "lane")
		w286WriteFile(t, filepath.Join(dir, workflow.WorkflowFile), workflowtest.Header("lane")+yaml)
		w286WriteFile(t, filepath.Join(dir, "tests", "ok.yaml"), "work_item:\n  body: |\n    ## Acceptance\n    - it works — carried by a\n")
		workflowtest.FillMissing(t, dir)
		_, stdout, _ := runPf(t, f.env, "--json", "workflows", "check", dir)
		return decodeCheck(t, stdout).Lanes[0]
	}
	// a step that names no tier and no list, with no Host default row: the harness default runs
	l := run("steps:\n  - id: a\n" + budget)
	found := false
	for _, fd := range l.Errors {
		if fd.Code == "WFL-170" && strings.Contains(fd.Message, "[step_tiers] default") && fd.Path == "steps[0](a)" {
			found = true
		}
	}
	if !found {
		t.Fatalf("an undeclared step resolving to no model: %v", findingCodes(l))
	}
	// the stop must come before the merge-class step, not on it
	if l := run("steps:\n  - id: a\n    protected_stop: true\n    resources: { locks: [merge] }\n" + budget); !hasFinding(l, "WFL-181", "info") {
		t.Fatalf("a protected stop on the merge-class step itself: %v", findingCodes(l))
	}
	if l := run("steps:\n  - id: a\n    protected_stop: true\n" + budget + "  - id: b\n    resources: { locks: [merge] }\n" + budget); hasFinding(l, "WFL-181", "info") {
		t.Fatalf("a protected stop before the merge-class step: %v", findingCodes(l))
	}
}

func TestW286ListingRefusalNamesTheSubcommands(t *testing.T) {
	code, _, stderr := runPf(t, nil, "workflows", "bogus")
	if code != 1 || !strings.Contains(stderr, "`validate`, `show`, `check` or `simulate`") {
		t.Fatalf("exit %d %s", code, stderr)
	}
}
