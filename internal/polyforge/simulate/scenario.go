// Package simulate runs a lane's test scenarios through the real execution
// driver (polyforge#286, dev.28 workflow management): `pf workflows
// simulate`. A scenario (a lane's tests/<name>.yaml) names a sample work
// item, the project's step switches (skip, by: human, params) and, per
// step, the outcome of each of its dispatches; the engine stages the lane
// into a temporary capsule, runs driver.New + Run over an in-process stub
// step agent that hands those outcomes off, and records the timeline the
// driver's own events and the stub's hand-offs make. Every execution.json
// write rides the driver's single transition entry point — there is no
// second model of the workflow to drift from it.
//
// Nothing outside the temporary capsule is touched: no daemon is started,
// no aihub is reached, no repository is cloned, and no lane script, proof
// or command is ever run — a step's result is the scenario's word (done
// when it says nothing). The `pf step handoff` graph rules the daemon
// applies (a fail is a gate's, a spent rewind budget needs the owner's
// word, a waive is a waivable gate's) are judged by the stub through the
// same driver functions the daemon calls.
//
// Reachability: the `pf workflows` CLI only; it adds no daemon or aihub
// entry point, and a step agent is refused the verb like every management
// verb.
package simulate

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/silgrid/polyforge/internal/common/workflow"
	"gopkg.in/yaml.v3"
)

// The outcomes a scripted dispatch hands off.
const (
	OutcomeDone    = "done"
	OutcomeFail    = "fail"
	OutcomeBlocked = "blocked"
	OutcomeAsk     = "ask"
)

// The owner's words a gate's fail on a spent rewind budget is carried out
// by (Outcome.Owner).
const (
	OwnerWaive  = "waive"
	OwnerRewind = "rewind"
	OwnerCancel = "cancel"
)

// The final states of a run (Run.Final).
const (
	FinalCompleted     = "completed"
	FinalFailedGate    = "failed_gate"
	FinalCancelled     = "cancelled"
	FinalBlocked       = "blocked"
	FinalAwaitingOwner = "awaiting_owner"
	FinalLimit         = "limit"
)

// expectFinals are the final states an expect may name.
var expectFinals = []string{FinalCompleted, FinalFailedGate, FinalCancelled, FinalBlocked, FinalAwaitingOwner}

// Scenario is one test scenario of a lane.
type Scenario struct {
	Name        string               `yaml:"name"`
	Description string               `yaml:"description"`
	WorkItem    WorkItem             `yaml:"work_item"`
	Project     Project              `yaml:"project"`
	Script      map[string][]Outcome `yaml:"script"`
	Expect      *Expect              `yaml:"expect"`

	// File is the scenario's file ("" for a generated one) and Auto the
	// generator's kind ("" for a file's).
	File string `yaml:"-"`
	Auto string `yaml:"-"`
}

// WorkItem is the scenario's sample work item.
type WorkItem struct {
	Goal  string         `yaml:"goal"`
	Body  string         `yaml:"body"`
	Attrs map[string]any `yaml:"attrs"`
}

// Project is the scenario's project switches: the workspace yaml's
// steps.<project>.<step> keys a claim fixes, under `project.steps`.
type Project struct {
	Steps map[string]ProjectStep `yaml:"-"`
}

// ProjectStep is one step's switches.
type ProjectStep struct {
	Skip   bool              `yaml:"skip"`
	By     string            `yaml:"by"`
	Params map[string]string `yaml:"params"`
}

// UnmarshalYAML reads `project`: a mapping whose one key, `steps`, maps
// each step id to its switches (skip, by, params) — strictly, an unknown
// key at either level is an error. It walks the nodes itself: a
// scenario's project block is no lane, and no lane key is decoded here.
func (p *Project) UnmarshalYAML(n *yaml.Node) error {
	top, err := strictMapping(n, "project", "steps")
	if err != nil {
		return err
	}
	steps, ok := top["steps"]
	if !ok {
		return nil
	}
	if steps.Kind != yaml.MappingNode {
		return fmt.Errorf("line %d: project.steps maps each step id to its switches", steps.Line)
	}
	p.Steps = map[string]ProjectStep{}
	for i := 0; i+1 < len(steps.Content); i += 2 {
		id, v := steps.Content[i].Value, steps.Content[i+1]
		keys, err := strictMapping(v, "project.steps."+id, "skip", "by", "params")
		if err != nil {
			return err
		}
		var ps ProjectStep
		for k, node := range keys {
			var err error
			switch k {
			case "skip":
				err = node.Decode(&ps.Skip)
			case "by":
				err = node.Decode(&ps.By)
			case "params":
				err = node.Decode(&ps.Params)
			}
			if err != nil {
				return fmt.Errorf("line %d: project.steps.%s.%s: %w", node.Line, id, k, err)
			}
		}
		p.Steps[id] = ps
	}
	return nil
}

// strictMapping answers the value nodes of the mapping n keyed by name,
// refusing a non-mapping, a duplicate key and a key outside allowed.
func strictMapping(n *yaml.Node, where string, allowed ...string) (map[string]*yaml.Node, error) {
	if n.Kind != yaml.MappingNode {
		return nil, fmt.Errorf("line %d: %s is a mapping", n.Line, where)
	}
	out := map[string]*yaml.Node{}
	for i := 0; i+1 < len(n.Content); i += 2 {
		k := n.Content[i]
		if !contains(allowed, k.Value) {
			return nil, fmt.Errorf("line %d: %s takes %s, not %s", k.Line, where, strings.Join(allowed, ", "), k.Value)
		}
		if _, dup := out[k.Value]; dup {
			return nil, fmt.Errorf("line %d: %s repeats %s", k.Line, where, k.Value)
		}
		out[k.Value] = n.Content[i+1]
	}
	return out, nil
}

// Expect is what a run must come to; an unset field is not judged.
type Expect struct {
	Steps   []string `yaml:"steps" json:"steps,omitempty"`
	Final   string   `yaml:"final" json:"final,omitempty"`
	Asks    *int     `yaml:"asks" json:"asks,omitempty"`
	Rewinds *int     `yaml:"rewinds" json:"rewinds,omitempty"`
}

// Outcome is one scripted dispatch: done (Text = the hand-off summary),
// fail (Text = the reason; Owner = the owner's word once the rewind budget
// is spent), blocked (Text = the reason) or ask (Text = the question;
// Answer = the owner's reply when HasAnswer).
type Outcome struct {
	Kind      string
	Text      string
	Owner     string
	Answer    string
	HasAnswer bool
}

// UnmarshalYAML reads `done`, or a one-outcome mapping: {done: <summary>},
// {fail: <reason>[, owner: waive|rewind|cancel]}, {blocked: <reason>},
// {ask: <question>[, answer: <reply>]}.
func (o *Outcome) UnmarshalYAML(n *yaml.Node) error {
	if n.Kind == yaml.ScalarNode {
		if n.Value != OutcomeDone {
			return fmt.Errorf("line %d: %q is no outcome (a bare outcome is done; the others are mappings: {fail: <reason>}, {blocked: <reason>}, {ask: <question>})", n.Line, n.Value)
		}
		o.Kind = OutcomeDone
		return nil
	}
	if n.Kind != yaml.MappingNode {
		return fmt.Errorf("line %d: an outcome is done or a mapping", n.Line)
	}
	keys := map[string]string{}
	for i := 0; i+1 < len(n.Content); i += 2 {
		k, v := n.Content[i], n.Content[i+1]
		if v.Kind != yaml.ScalarNode {
			return fmt.Errorf("line %d: %s takes one line of text", v.Line, k.Value)
		}
		if _, dup := keys[k.Value]; dup {
			return fmt.Errorf("line %d: duplicate key %s", k.Line, k.Value)
		}
		keys[k.Value] = v.Value
	}
	var kinds []string
	for _, k := range []string{OutcomeDone, OutcomeFail, OutcomeBlocked, OutcomeAsk} {
		if _, ok := keys[k]; ok {
			kinds = append(kinds, k)
		}
	}
	if len(kinds) != 1 {
		return fmt.Errorf("line %d: an outcome names exactly one of done, fail, blocked, ask (got %s)", n.Line, strings.Join(sortedKeys(keys), ", "))
	}
	o.Kind, o.Text = kinds[0], keys[kinds[0]]
	allowed := map[string]bool{o.Kind: true}
	switch o.Kind {
	case OutcomeFail:
		allowed["owner"] = true
		o.Owner = keys["owner"]
	case OutcomeAsk:
		allowed["answer"] = true
		o.Answer, o.HasAnswer = keys["answer"]
	}
	for k := range keys {
		if !allowed[k] {
			return fmt.Errorf("line %d: %s is no key of a %s outcome", n.Line, k, o.Kind)
		}
	}
	return nil
}

// Load reads one scenario file: strict YAML (every unknown key is an
// error); the name defaults to the file's stem.
func Load(path string) (*Scenario, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	dec := yaml.NewDecoder(bytes.NewReader(raw))
	dec.KnownFields(true)
	sc := &Scenario{}
	if err := dec.Decode(sc); err != nil && !errors.Is(err, io.EOF) {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	sc.File = path
	if sc.Name == "" {
		sc.Name = strings.TrimSuffix(filepath.Base(path), filepath.Ext(path))
	}
	return sc, nil
}

// LoadDir reads the scenarios of a directory: its *.yaml files, by name.
// A missing directory holds none.
func LoadDir(dir string) ([]string, error) {
	ents, err := os.ReadDir(dir)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var out []string
	for _, e := range ents {
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".yaml") {
			out = append(out, filepath.Join(dir, e.Name()))
		}
	}
	sort.Strings(out)
	return out, nil
}

// Validate judges the scenario against the lane it runs on: every step
// it names is a step of the lane, a fail is a gate's, an owner's word is
// one of waive, rewind and cancel on a gate with on_fail (waive on a
// waivable one), skip is a skippable step's, by is human on a
// human-mergeable step, a param is one the step declares, and expect
// names steps of the lane and a known final state. It answers every
// problem.
func (sc *Scenario) Validate(lane *workflow.Lane) []string {
	var out []string
	bad := func(format string, args ...any) { out = append(out, fmt.Sprintf(format, args...)) }
	for _, id := range sortedKeys(sc.Script) {
		s := lane.Step(id)
		if s == nil {
			bad("script.%s: %s is no step of lane %s", id, id, lane.Name)
			continue
		}
		for i, o := range sc.Script[id] {
			where := fmt.Sprintf("script.%s[%d]", id, i)
			switch o.Kind {
			case OutcomeFail:
				if !s.Gate {
					bad("%s: fail is a gate's verdict and %s is no gate (a step that cannot go on hands off blocked)", where, id)
				}
				switch o.Owner {
				case "":
				case OwnerWaive, OwnerRewind, OwnerCancel:
					if s.OnFailTarget == "" {
						bad("%s: owner applies to a gate with on_fail (its rewind budget can be spent); %s declares none — its fail ends the work item", where, id)
					}
					if o.Owner == OwnerWaive && !s.Waivable {
						bad("%s: owner: waive needs a waivable gate and %s is not one", where, id)
					}
				default:
					bad("%s: owner %q is none of waive, rewind, cancel", where, o.Owner)
				}
			case OutcomeAsk:
				if strings.TrimSpace(o.Text) == "" {
					bad("%s: the ask has no question", where)
				}
			}
		}
	}
	for _, id := range sortedKeys(sc.Project.Steps) {
		ps := sc.Project.Steps[id]
		s := lane.Step(id)
		if s == nil {
			bad("project.steps.%s: %s is no step of lane %s", id, id, lane.Name)
			continue
		}
		if ps.Skip && !s.Skippable {
			bad("project.steps.%s.skip: %s is not skippable in lane %s", id, id, lane.Name)
		}
		switch {
		case ps.By == "":
		case ps.By != "human":
			bad("project.steps.%s.by: %q is not a step mode (want human)", id, ps.By)
		case !s.HumanMergeable:
			bad("project.steps.%s.by: %s is not human_mergeable in lane %s", id, id, lane.Name)
		}
		for _, name := range sortedKeys(ps.Params) {
			if _, ok := s.Params[name]; !ok {
				bad("project.steps.%s.params.%s: step %s declares no param %s", id, name, id, name)
			}
		}
	}
	if e := sc.Expect; e != nil {
		for i, id := range e.Steps {
			if lane.Step(id) == nil {
				bad("expect.steps[%d]: %s is no step of lane %s", i, id, lane.Name)
			}
		}
		if e.Final != "" && !contains(expectFinals, e.Final) {
			bad("expect.final: %q is none of %s", e.Final, strings.Join(expectFinals, ", "))
		}
	}
	return out
}

func sortedKeys[V any](m map[string]V) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}
