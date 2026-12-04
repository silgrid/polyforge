package cli

// w286_workflows_simulate_test.go (polyforge#286, dev.28 workflow
// management): `pf workflows simulate <lane-dir> --scenario <file|dir>
// [--auto]` runs a lane's test scenarios through the real driver over
// in-process stub steps (internal/polyforge/simulate) and prints each
// run's timeline; a scenario whose expect does not hold exits 1 with the
// document still printed. It never runs a lane script or a proof command:
// a script that would leave a marker leaves none.

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/workflow"
)

func decodeSimulate(t *testing.T, stdout string) simulateDoc {
	t.Helper()
	var doc simulateDoc
	if err := json.Unmarshal([]byte(stdout), &doc); err != nil {
		t.Fatalf("pf workflows simulate did not print one JSON document: %v\n%s", err, stdout)
	}
	return doc
}

func TestW286WorkflowsSimulateRunsScenarios(t *testing.T) {
	f, notes := w286ShowFixture(t)
	// a script that would leave a marker if anything ran it
	marker := filepath.Join(t.TempDir(), "ran")
	w286WriteFile(t, filepath.Join(notes, "scripts", "lint.py"), "open("+`"`+marker+`"`+", 'w').write('ran')\n")
	code, stdout, stderr := runPf(t, f.env, "--json", "workflows", "simulate", notes, "--scenario", filepath.Join(notes, "tests"))
	if code != 0 {
		t.Fatalf("simulate: exit %d\n%s%s", code, stdout, stderr)
	}
	doc := decodeSimulate(t, stdout)
	if !doc.OK || doc.Lane != "notes" || doc.Dir != notes || doc.Source != workflow.SourceWorkspace || doc.Contract != workflow.ContractVersion || len(doc.Scenarios) != 1 {
		t.Fatalf("document: %+v", doc)
	}
	sc := doc.Scenarios[0]
	if sc.Name != "green" || sc.File != filepath.Join(notes, "tests", "green.yaml") || sc.Auto != "" || !sc.OK || sc.Final != "completed" ||
		strings.Join(sc.Steps, ",") != "draft,check,publish" || len(sc.Timeline) == 0 || sc.Expect == nil || sc.Expect.Final != "completed" {
		t.Fatalf("the green scenario: %+v", sc)
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatalf("a lane script ran: %v", err)
	}
	// --auto adds the generated scenarios after the file's
	code, stdout, _ = runPf(t, f.env, "workflows", "simulate", notes, "--scenario", filepath.Join(notes, "tests", "green.yaml"), "--auto")
	doc = decodeSimulate(t, stdout)
	var names []string
	for _, s := range doc.Scenarios {
		names = append(names, s.Name)
	}
	if code != 0 || !doc.OK || strings.Join(names, ",") != "green,auto:all-green,auto:gate-fail:check,auto:rewinds-exhausted:check,auto:skip:publish,auto:human:publish" {
		t.Fatalf("--auto: exit %d %v", code, names)
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatalf("a lane script ran: %v", err)
	}
	// an expect that does not hold: exit 1, the document printed
	bad := filepath.Join(t.TempDir(), "bad.yaml")
	w286WriteFile(t, bad, "script:\n  check: [{fail: red}]\nexpect:\n  rewinds: 0\n")
	code, stdout, _ = runPf(t, f.env, "--json", "workflows", "simulate", notes, "--scenario", bad)
	doc = decodeSimulate(t, stdout)
	if code != 1 || doc.OK || len(doc.Scenarios) != 1 || doc.Scenarios[0].OK || len(doc.Scenarios[0].Mismatches) != 1 || doc.Scenarios[0].Mismatches[0] != "rewinds: want 0, got 1" {
		t.Fatalf("a failing expect: exit %d %+v", code, doc)
	}
}

func TestW286WorkflowsSimulateRefusals(t *testing.T) {
	f, notes := w286ShowFixture(t)
	broken := w286WriteNotes(t, w286Mirror(t, "notes"))
	w286WriteFile(t, filepath.Join(broken, workflow.WorkflowFile), strings.Replace(w286NotesYAML, "  - id: draft\n", "  - id: draft\n    context_policy: fresh\n", 1))
	for _, c := range []struct {
		args []string
		want string
	}{
		{[]string{"workflows", "simulate", notes}, "--scenario"},
		{[]string{"workflows", "simulate"}, "one lane directory"},
		{[]string{"workflows", "simulate", broken, "--auto"}, workflow.CodeUnknownKey},
		{[]string{"workflows", "simulate", notes, "--scenario", filepath.Join(t.TempDir(), "nowhere.yaml")}, "nowhere.yaml"},
		{[]string{"workflows", "simulate", notes, "--auto", "--cwd", f.ws}, "--cwd"},
	} {
		code, stdout, stderr := runPf(t, f.env, c.args...)
		if code != 1 || stdout != "" || !strings.Contains(stderr, c.want) {
			t.Errorf("%v: want exit 1, no document and %q, got %d\n%s%s", c.args, c.want, code, stdout, stderr)
		}
	}
}
