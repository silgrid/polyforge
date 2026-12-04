package d2exval

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/workflow"
	"github.com/silgrid/polyforge/internal/common/workflow/workflowtest"
	"github.com/silgrid/polyforge/internal/polyforge/simulate"
)

// vecPath is the pinned vector file (the test runs in conformance/go/d2exval).
var vecPath = filepath.Join("..", "..", "..", "conformance", "tables", "d2e-simulate-vectors.json")

// stampRe matches an RFC 3339 stamp: the owner's reply a cancel cites
// carries one into the wrap's reason (the run's own clock), written <stamp>.
var stampRe = regexp.MustCompile(`\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z`)

const regen = "PF_WRITE_D2E_VECTORS=1 GOWORK=off go test ./conformance/go/d2exval (from the repository root)"

// customLanes are the lanes written for the vectors (workflowtest.WriteLane:
// header + front, every definition filled): notes (simulate_test.go's),
// notesw (a waivable gate and a param), gated (a gate without on_fail inside
// the landing-lock interval) and zero (max_rewinds 0: every FAIL asks).
var customLanes = map[string]string{
	"notes": `max_rewinds: 2
landing_lock: { enter: check, exit: publish }
steps:
  - id: draft
    budget: { wall_minutes: 20 }
  - id: check
    gate: true
    on_fail: { target: draft }
    budget: { wall_minutes: 10 }
  - id: publish
    budget: { wall_minutes: 10 }
    protected_stop: true
    human_mergeable: true
    skippable: true
    resources: { locks: [merge] }
`,
	"notesw": `max_rewinds: 1
steps:
  - id: draft
    params: { tone: plain }
  - id: check
    gate: true
    waivable: true
    on_fail: { target: draft }
  - id: publish
    skippable: true
    human_mergeable: true
`,
	"gated": "landing_lock: { enter: a, exit: b }\nsteps:\n  - id: a\n  - id: b\n    gate: true\n",
	"zero":  "max_rewinds: 0\nsteps:\n  - id: a\n  - id: b\n    gate: true\n    on_fail: { target: a }\n    waivable: true\n",
}

var shippedLanes = []string{"develop", "epic", "integrate", "micro", "release"}

// vector is one pinned run.
type vector struct {
	Lane          string          `json:"lane"`
	YAML          string          `json:"yaml"`
	Auto          int             `json:"auto"`
	MaxDispatches int             `json:"max_dispatches,omitempty"`
	Result        json.RawMessage `json:"result"`
}

type table struct {
	Comment string            `json:"comment"`
	Lanes   map[string]string `json:"lanes"`
	Cases   []vector          `json:"cases"`
}

// scenarios answers the hand-built scenario texts of a lane: per step an
// answered ask, an unanswered ask, a blocked hand-off and a done after an
// answered ask; per gate a FAIL, and on a gate with on_fail the spent budget
// carried out by each owner word it admits; skips and persons; and an
// expect that holds nowhere.
func scenarios(lane *workflow.Lane) []string {
	var out []string
	q := func(s string) string { return "'" + strings.ReplaceAll(s, "'", "''") + "'" }
	for _, s := range lane.Steps {
		id := s.ID
		out = append(out,
			fmt.Sprintf("script:\n  %s:\n    - {ask: %s, answer: %s}\n", id, q("which way for "+id+"?"), q("the short one")),
			fmt.Sprintf("script:\n  %s:\n    - ask: %s\n", id, q("anyone there for "+id+"?")),
			fmt.Sprintf("script:\n  %s:\n    - blocked: %s\n", id, q(id+" cannot go on")),
			fmt.Sprintf("script:\n  %s: [{done: %s}, {ask: x, answer: y}]\n", id, q(id+" handed off")),
		)
		if !s.Gate {
			continue
		}
		out = append(out, fmt.Sprintf("script:\n  %s: [{fail: red once}]\n", id))
		if s.OnFailTarget == "" {
			continue
		}
		fails := make([]string, lane.MaxRewinds)
		for i := range fails {
			fails[i] = "{fail: red}"
		}
		words := []string{"rewind", "cancel"}
		if s.Waivable {
			words = append(words, "waive")
		}
		for _, w := range words {
			out = append(out, fmt.Sprintf("script:\n  %s: [%s]\n", id, strings.Join(append(append([]string{}, fails...), "{fail: red, owner: "+w+"}"), ", ")))
		}
		// the word carried out, then the gate's next dispatch fails again
		out = append(out, fmt.Sprintf("script:\n  %s: [%s]\n", id, strings.Join(append(append([]string{}, fails...), "{fail: red, owner: rewind}", "{fail: again}"), ", ")))
		if lane.UncountedRewinds != nil && lane.UncountedRewinds.ReasonContains != "" {
			moved := "{fail: 'the base " + lane.UncountedRewinds.ReasonContains + " (vectors)'}"
			out = append(out, fmt.Sprintf("script:\n  %s: [%s, %s, %s]\n", id, moved, moved, moved))
			out = append(out, fmt.Sprintf("script:\n  %s: [%s, %s, {fail: 'the base %s', owner: rewind}]\n", id, moved, moved, lane.UncountedRewinds.ReasonContains))
		}
	}
	var skips, persons []string
	for _, s := range lane.Steps {
		if s.Skippable {
			skips = append(skips, "    "+s.ID+": { skip: true }")
		}
		if s.HumanMergeable {
			persons = append(persons, "    "+s.ID+": { by: human }")
		}
	}
	if len(skips) > 0 {
		out = append(out, "project:\n  steps:\n"+strings.Join(skips, "\n")+"\n")
	}
	if len(persons) > 0 {
		out = append(out, "project:\n  steps:\n"+strings.Join(persons, "\n")+"\n")
	}
	out = append(out, "expect:\n  steps: ["+lane.Steps[0].ID+"]\n  final: blocked\n  asks: 9\n  rewinds: 9\n")
	return out
}

func TestD2eSimulateVectors(t *testing.T) {
	root := filepath.Join(t.TempDir(), "workflows")
	if err := os.MkdirAll(filepath.Join(root, workflow.SharedDir), 0o755); err != nil {
		t.Fatal(err)
	}
	repo, err := filepath.Abs(filepath.Join("..", "..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	lanes := map[string]*workflow.Lane{}
	tab := table{
		Comment: "polyforge#286 dev.29 D2e: Go simulate (driver.New + Run over the stub step agent) results per scenario; lanes: \"\" = workflows/<lane> of this repository, else the front workflowtest.WriteLane writes. Written by " + regen,
		Lanes:   map[string]string{},
	}
	for _, name := range shippedLanes {
		lane, errs := workflow.Load(filepath.Join(repo, "workflows", name))
		if len(errs) > 0 {
			t.Fatalf("%s: %v", name, errs)
		}
		lanes[name] = lane
		tab.Lanes[name] = ""
	}
	for name, front := range customLanes {
		lane, errs := workflow.Load(workflowtest.WriteLane(t, root, name, front))
		if len(errs) > 0 {
			t.Fatalf("%s: %v", name, errs)
		}
		lanes[name] = lane
		tab.Lanes[name] = front
	}
	scDir := t.TempDir()
	scPath := filepath.Join(scDir, "s.yaml")
	norm := func(raw []byte) []byte {
		return stampRe.ReplaceAll(bytes.ReplaceAll(raw, []byte(scDir), []byte("<dir>")), []byte("<stamp>"))
	}
	runOne := func(v vector) []byte {
		lane := lanes[v.Lane]
		var sc *simulate.Scenario
		if v.Auto > 0 {
			sc = simulate.Auto(lane)[v.Auto-1]
		} else {
			if err := os.WriteFile(scPath, []byte(v.YAML), 0o644); err != nil {
				t.Fatal(err)
			}
			if sc, err = simulate.Load(scPath); err != nil {
				t.Fatalf("%s %q: %v", v.Lane, v.YAML, err)
			}
		}
		res := simulate.Run(context.Background(), lane, sc, simulate.Options{MaxDispatches: v.MaxDispatches})
		raw, err := json.Marshal(res)
		if err != nil {
			t.Fatal(err)
		}
		return norm(raw)
	}
	names := append(append([]string{}, shippedLanes...), "gated", "notes", "notesw", "zero")
	for _, name := range names {
		lane := lanes[name]
		var vs []vector
		if _, custom := customLanes[name]; custom {
			for i := range simulate.Auto(lane) {
				vs = append(vs, vector{Lane: name, Auto: i + 1})
			}
		}
		for _, y := range scenarios(lane) {
			vs = append(vs, vector{Lane: name, YAML: y})
		}
		for _, m := range []int{1, 3} {
			vs = append(vs, vector{Lane: name, YAML: "name: bounded\n", MaxDispatches: m})
		}
		if name == "notesw" {
			vs = append(vs, vector{Lane: name, YAML: "project:\n  steps:\n    draft: { params: { tone: loud } }\n"})
		}
		for _, v := range vs {
			a, b := runOne(v), runOne(v)
			if !bytes.Equal(a, b) {
				t.Errorf("%s %q (auto %d): two runs differ:\n%s\n%s", v.Lane, v.YAML, v.Auto, a, b)
				continue
			}
			v.Result = a
			tab.Cases = append(tab.Cases, v)
		}
	}
	if t.Failed() {
		return
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", " ")
	if err := enc.Encode(tab); err != nil {
		t.Fatal(err)
	}
	if os.Getenv("PF_WRITE_D2E_VECTORS") == "1" {
		if err := os.WriteFile(vecPath, buf.Bytes(), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(vecPath)
	if err != nil {
		t.Fatalf("%v (%s writes it)", err, regen)
	}
	if !bytes.Equal(want, buf.Bytes()) {
		t.Fatalf("%s is stale: %s", vecPath, regen)
	}
}
