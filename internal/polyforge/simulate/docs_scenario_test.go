package simulate_test

// docs_scenario_test.go (polyforge#286, dev.28 workflow management): the
// test scenario docs/bundles.md documents ("Checking and simulating a
// custom lane") is a real scenario of the chapter's worked apidocs lane:
// planted the way a reader copies the chapter's fenced files out, it
// loads, validates and runs green, so the documented scenario format
// cannot drift from the simulator's.

import (
	"context"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/workflow"
	"github.com/silgrid/polyforge/internal/polyforge/simulate"
)

func TestDocsScenarioExampleRuns(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "docs", "bundles.md"))
	if err != nil {
		t.Fatal(err)
	}
	var fences []string
	var cur []string
	in := false
	for _, l := range strings.Split(string(raw), "\n") {
		if strings.HasPrefix(strings.TrimSpace(l), "```") {
			if in {
				fences = append(fences, strings.Join(cur, "\n")+"\n")
				cur = nil
			}
			in = !in
			continue
		}
		if in {
			cur = append(cur, l)
		}
	}
	root := filepath.Join(t.TempDir(), "workflows")
	lane := filepath.Join(root, "apidocs")
	for _, d := range []string{filepath.Join(lane, "steps"), filepath.Join(root, workflow.SharedDir)} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(root, workflow.SharedDir, workflow.PrinciplesFile), []byte("principles\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	steps, contract, scriptRe := regexp.MustCompile(`(?m)^steps:`), regexp.MustCompile(`(?m)^contract:`), regexp.MustCompile(`(?m)^script:`)
	defName := regexp.MustCompile(`(?m)^name:\s*([a-z][a-z0-9-]*)\s*$`)
	var scenario string
	for _, f := range fences {
		front, _, hasFront := workflow.SplitFrontmatter([]byte(f))
		switch {
		case !hasFront && steps.MatchString(f) && contract.MatchString(f) && strings.Contains(f, "name: apidocs"):
			if err := os.WriteFile(filepath.Join(lane, workflow.WorkflowFile), []byte(f), 0o644); err != nil {
				t.Fatal(err)
			}
		case hasFront:
			if m := defName.FindSubmatch(front); m != nil {
				if err := os.WriteFile(filepath.Join(lane, "steps", string(m[1])+".md"), []byte(f), 0o644); err != nil {
					t.Fatal(err)
				}
			}
		case scriptRe.MatchString(f) && strings.Contains(f, "expect:"):
			scenario = f
		}
	}
	if scenario == "" {
		t.Fatal("docs/bundles.md documents no test scenario (a fenced block with script: and expect:)")
	}
	loaded, errs := workflow.Load(lane)
	if len(errs) > 0 {
		t.Fatalf("the chapter's apidocs lane: %v", errs)
	}
	path := filepath.Join(t.TempDir(), "verify-fails-once.yaml")
	if err := os.WriteFile(path, []byte(scenario), 0o644); err != nil {
		t.Fatal(err)
	}
	sc, err := simulate.Load(path)
	if err != nil {
		t.Fatalf("the documented scenario does not load: %v", err)
	}
	items, _ := workflow.AcceptanceCriteria(sc.WorkItem.Body)
	for _, it := range items {
		if loaded.Step(it.Carrier) == nil {
			t.Fatalf("the documented criterion %s names the carrier %q, no step of apidocs", it.ID, it.Carrier)
		}
	}
	res := simulate.Run(context.Background(), loaded, sc, simulate.Options{})
	if !res.OK {
		t.Fatalf("the documented scenario must run green: %+v", res)
	}
}
