package c7xval

import (
	"bytes"
	"encoding/json"
	"io/fs"
	"math/rand"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/workflow"
	"github.com/silgrid/polyforge/internal/common/workflow/workflowtest"
	"github.com/silgrid/polyforge/internal/polyforge/simulate"
)

// vecPath is the pinned vector file (the test runs in conformance/go/c7xval).
var vecPath = filepath.Join("..", "..", "..", "conformance", "tables", "c7-scenario-vectors.json")

const regen = "PF_WRITE_C7_VECTORS=1 GOWORK=off go test ./conformance/go/c7xval (from the repository root)"

// laneFront is the lane every scenario is validated against: draft (a
// param) → check (a waivable gate rewinding to draft) → publish
// (skippable, human-mergeable, a protected stop holding the merge lock).
const laneFront = `max_rewinds: 2
landing_lock: { enter: check, exit: publish }
steps:
  - id: draft
    budget: { wall_minutes: 20 }
    params: { tone: plain }
  - id: check
    gate: true
    waivable: true
    on_fail: { target: draft }
    budget: { wall_minutes: 10 }
  - id: publish
    budget: { wall_minutes: 10 }
    protected_stop: true
    human_mergeable: true
    skippable: true
    resources: { locks: [merge] }
`

// handCases are the scenario texts written to pin one behaviour each.
var handCases = []string{
	"",
	"# only a comment\n",
	"name: n\ndescription: d\n",
	"bogus: 1\n",
	"name: [a]\n",
	"work_item:\n  goal: g\n  body: b\n  attrs: {k: v, n: 1}\n",
	"work_item: x\n",
	"work_item:\n  bdy: 1\n",
	"project:\n  steps:\n    publish: {skip: true, by: human, params: {}}\n",
	"project: 5\n",
	"project: ~\n",
	"project:\n",
	"project: []\n",
	"project:\n  stepz: {}\n",
	"project:\n  steps: []\n",
	"project:\n  steps:\n    draft: {skip: maybe}\n",
	"project:\n  steps:\n    draft: {by: [x]}\n",
	"project:\n  steps:\n    draft: {params: [x]}\n",
	"project:\n  steps:\n    draft: {params: {tone: loud, other: 1}}\n",
	"project:\n  steps:\n    draft: {color: red}\n",
	"project:\n  steps:\n    draft: {skip: true, skip: false}\n",
	"project:\n  steps: {draft: x}\n",
	"project:\n  steps:\n    draft:\n",
	"project: {steps: {}, steps: {}}\n",
	"script:\n  draft: [done]\n",
	"script:\n  draft: [nope]\n",
	"script:\n  draft: done\n",
	"script: [1]\n",
	"script:\n  check: [{fail: bad}, {fail: worse, owner: waive}, {fail: x, owner: rewind}, {fail: y, owner: cancel}, {fail: z, owner: who}]\n",
	"script:\n  draft: [{fail: x}]\n",
	"script:\n  draft: [{ask: ''}, {ask: q, answer: a}, {ask: '  '}]\n",
	"script:\n  draft: [{blocked: stuck}]\n",
	"script:\n  draft: [{done: ok, fail: no}]\n",
	"script:\n  draft: [{}]\n",
	"script:\n  draft: [{done: [x]}]\n",
	"script:\n  draft: [{done: a, done: b}]\n",
	"script:\n  draft: [{done: a, owner: me}]\n",
	"script:\n  draft: [~, done]\n",
	"script:\n  draft: [[done]]\n",
	"script:\n  nowhere: [done]\n",
	"script:\n  draft:\n",
	"expect:\n  steps: [draft, nope]\n  final: completed\n  asks: 1\n  rewinds: 0\n",
	"expect: {final: weird}\n",
	"expect: {asks: x}\n",
	"expect: {colour: 1}\n",
	"expect: x\n",
	"expect: {steps: draft}\n",
	"bogus: 1\nproject: 5\n",
	"project: 5\nbogus: 1\n",
	"script:\n  draft: [nope]\nproject: 5\n",
	"project: 5\nscript:\n  draft: [nope]\n",
	"base: &b\n  steps:\n    publish: {skip: true}\nproject: *b\n",
	"x: &o {fail: no}\nscript:\n  check: [*o]\n",
	"project: *nope\n",
	"name: a\n---\nname: b\n",
	"name: [\n",
	"project:\n  steps:\n    publish: {skip: true}\n    draft: {skip: true}\n    nope: {}\n    check: {by: robot}\n",
	"project:\n  steps:\n    check: {by: human}\n    draft: {params: {tone: x, missing: y}}\n",
	"name: n\nname: m\n",
	"script:\n  draft: [done]\n  draft: [done]\n",
	"project: !!str x\n",
	"work_item:\n  body: |\n    ## Acceptance\n    - it works — carried by draft\n",
	"<<: {name: m}\n",
	"project:\n  steps:\n    draft: &s {skip: true}\n    publish: *s\n",
	"script:\n  check: &l [done]\n  draft: *l\n",
	"project: {steps: {publish: {skip: yes}}}\n",
	"name: 1\ndescription: 2.5\n",
	"script:\n  check: [{fail: x, owner: ''}]\n",
	"script:\n  draft: [\"\"]\n",
}

// pools are the fragments the generated cases combine (at most one per pool, shuffled).
var pools = [][]string{
	{"name: x\n", "name: [a]\n", "description: d\n"},
	{"work_item:\n  body: |\n    ## Acceptance\n    - it works — carried by draft\n", "work_item: x\n", "work_item:\n  bdy: 1\n", "work_item:\n  attrs: [1]\n"},
	{"project:\n  steps:\n    publish: {skip: true}\n", "project: 5\n", "project:\n  steps:\n    draft: {skip: maybe}\n", "project:\n  stepz: {}\n", "project: ~\n", "project:\n  steps:\n    draft: {skip: true, by: human}\n"},
	{"script:\n  check: [{fail: no, owner: waive}]\n", "script:\n  draft: [nope]\n", "script:\n  draft: done\n", "script: [1]\n", "script:\n  check: [done, {ask: q, answer: a}]\n", "script:\n  draft: [{fail: x}, {done: a, owner: b}]\n"},
	{"expect: {final: weird}\n", "expect: {asks: x}\n", "expect: {steps: [nope]}\n", "expect: {final: blocked, rewinds: 2}\n"},
	{"bogus: 1\n", "other: [1, 2]\n"},
}

// generated answers n cases drawn with a fixed seed (the table pins them).
func generated(n int) []string {
	r := rand.New(rand.NewSource(286))
	out := make([]string, 0, n)
	for len(out) < n {
		var parts []string
		for _, p := range pools {
			if k := r.Intn(len(p) + 1); k < len(p) {
				parts = append(parts, p[k])
			}
		}
		r.Shuffle(len(parts), func(i, j int) { parts[i], parts[j] = parts[j], parts[i] })
		out = append(out, strings.Join(parts, ""))
	}
	return out
}

type outcomeV struct {
	Kind      string `json:"kind"`
	Text      string `json:"text"`
	Owner     string `json:"owner"`
	Answer    string `json:"answer"`
	HasAnswer bool   `json:"has_answer"`
}

type projectStepV struct {
	Skip   bool              `json:"skip"`
	By     string            `json:"by"`
	Params map[string]string `json:"params"`
}

type expectV struct {
	Steps   []string `json:"steps"`
	Final   string   `json:"final"`
	Asks    *int     `json:"asks"`
	Rewinds *int     `json:"rewinds"`
}

type scenarioV struct {
	Name        string                  `json:"name"`
	Description string                  `json:"description"`
	Goal        string                  `json:"goal"`
	Body        string                  `json:"body"`
	Attrs       []string                `json:"attrs"`
	Project     map[string]projectStepV `json:"project"`
	Script      map[string][]outcomeV   `json:"script"`
	Expect      *expectV                `json:"expect"`
}

type caseV struct {
	YAML     string     `json:"yaml"`
	Error    string     `json:"error"`
	Scenario *scenarioV `json:"scenario"`
	Problems []string   `json:"problems"`
}

type table struct {
	Comment string            `json:"comment"`
	Lane    map[string]string `json:"lane"`
	Cases   []caseV           `json:"cases"`
}

func summarize(sc *simulate.Scenario) *scenarioV {
	v := &scenarioV{Name: sc.Name, Description: sc.Description, Goal: sc.WorkItem.Goal, Body: sc.WorkItem.Body, Project: map[string]projectStepV{}}
	for k := range sc.WorkItem.Attrs {
		v.Attrs = append(v.Attrs, k)
	}
	sort.Strings(v.Attrs)
	for id, ps := range sc.Project.Steps {
		v.Project[id] = projectStepV{Skip: ps.Skip, By: ps.By, Params: ps.Params}
	}
	if sc.Script != nil {
		v.Script = map[string][]outcomeV{}
		for id, list := range sc.Script {
			var os []outcomeV
			if list != nil {
				os = []outcomeV{}
			}
			for _, o := range list {
				os = append(os, outcomeV{o.Kind, o.Text, o.Owner, o.Answer, o.HasAnswer})
			}
			v.Script[id] = os
		}
	}
	if e := sc.Expect; e != nil {
		v.Expect = &expectV{Steps: e.Steps, Final: e.Final, Asks: e.Asks, Rewinds: e.Rewinds}
	}
	return v
}

func TestScenarioVectors(t *testing.T) {
	root := filepath.Join(t.TempDir(), "workflows")
	if err := os.MkdirAll(filepath.Join(root, workflow.SharedDir), 0o755); err != nil {
		t.Fatal(err)
	}
	dir := workflowtest.WriteLane(t, root, "lane", laneFront)
	lane, errs := workflow.Load(dir)
	if len(errs) > 0 {
		t.Fatalf("load: %v", errs)
	}
	tab := table{Comment: "simulate.Load + Validate per scenario text (" + regen + "); <dir> is the scenario's directory, its file s.yaml", Lane: map[string]string{}}
	if err := filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		raw, err := os.ReadFile(p)
		rel, _ := filepath.Rel(dir, p)
		tab.Lane[filepath.ToSlash(rel)] = string(raw)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	cases := append(append([]string{}, handCases...), generated(300)...)
	for i, text := range cases {
		cdir := filepath.Join(t.TempDir(), "c")
		if err := os.MkdirAll(cdir, 0o755); err != nil {
			t.Fatal(err)
		}
		path := filepath.Join(cdir, "s.yaml")
		if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
		c := caseV{YAML: text}
		sc, err := simulate.Load(path)
		if err != nil {
			c.Error = strings.ReplaceAll(err.Error(), cdir, "<dir>")
		} else {
			c.Scenario = summarize(sc)
			c.Problems = sc.Validate(lane)
			if c.Problems == nil {
				c.Problems = []string{}
			}
		}
		_ = i
		tab.Cases = append(tab.Cases, c)
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(tab); err != nil {
		t.Fatal(err)
	}
	if os.Getenv("PF_WRITE_C7_VECTORS") == "1" {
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
