// Command b2composexval is the Go side of the model-candidate composition
// cross-implementation test (polyforge#286 dev.29 B2):
// packages/pf-core's test/config-compose-xval.test.ts builds it, feeds it a
// JSON list of operations on stdin — compositions over lanes and
// workspace yaml files the test wrote into its temp dir (and the built-in
// lanes under workflows/) — and compares every answer with the TS port's
// answer to the same operation.
//
// It calls only the exported API of internal/polyforge/workspace,
// internal/common/workflow and internal/common/capsule. It refuses to run
// unless HOME, XDG_CONFIG_HOME and POLYFORGE_DATA_DIR lie inside the temp
// dir. It is deleted with the Go engine it exercises.
package main

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/silgrid/polyforge/internal/common/capsule"
	"github.com/silgrid/polyforge/internal/common/workflow"
	"github.com/silgrid/polyforge/internal/polyforge/workspace"
)

// op is one requested operation; the fields an op does not use stay zero.
type op struct {
	Op        string              `json:"op"`
	Lane      string              `json:"lane"`    // lane dir ("" = no lane)
	WS        string              `json:"ws"`      // workspace root ("" = no yaml)
	Project   string              `json:"project"` // claimed project
	Bundle    string              `json:"bundle"`  // the label / the named bundle
	Manual    []string            `json:"manual"`
	Overlay   json.RawMessage     `json:"overlay"` // capsule.StepOverrides
	Catalog   map[string][]string `json:"catalog"`
	Builtin   string              `json:"builtin"`
	Models    []string            `json:"models"`
	Candidate string              `json:"candidate"`
	Step      string              `json:"step"`
	From      string              `json:"from"`
}

type result map[string]any

type laneLoad struct {
	lane *workflow.Lane
	errs int
}

var lanes = map[string]laneLoad{}

func loadLane(dir string) laneLoad {
	if l, ok := lanes[dir]; ok {
		return l
	}
	lane, errs := workflow.Load(dir)
	l := laneLoad{lane: lane, errs: len(errs)}
	lanes[dir] = l
	return l
}

func errText(err error) any {
	if err == nil {
		return nil
	}
	return err.Error()
}

func compose(o op) result {
	var fm *workflow.Lane
	laneErrs := 0
	if o.Lane != "" {
		l := loadLane(o.Lane)
		fm, laneErrs = l.lane, l.errs
	}
	var cfg *workspace.Config
	if o.WS != "" {
		c, err := workspace.Load(o.WS)
		if err != nil {
			return result{"lane_errors": laneErrs, "cfg_err": err.Error()}
		}
		cfg = c
	}
	var ov capsule.StepOverrides
	if len(o.Overlay) > 0 {
		if err := json.Unmarshal(o.Overlay, &ov); err != nil {
			return result{"overlay_err": err.Error()}
		}
	}
	lists, fallbacks := workspace.ComposeCandidatesWithTier(fm, cfg, o.Project, o.Manual, ov, o.Catalog)
	var fb []any
	for _, f := range fallbacks {
		fb = append(fb, result{"step": f.Step, "tier": f.Tier, "reason": f.Reason, "next_source": f.NextSource, "scope": f.Scope})
	}
	var sources map[string]any
	if src := workspace.StepModelSourcesWithTier(fm, cfg, o.Project, o.Manual, ov, o.Catalog); src != nil {
		sources = map[string]any{}
		for id, s := range src {
			sources[id] = result{"models": s.Models, "source": s.Source, "from_overlay": s.FromOverlay, "tier_governs": s.TierGoverns, "tier_fallback": s.TierFallback}
		}
	}
	var resolve []any
	if rs := workspace.ResolveSteps(o.Bundle, fm, cfg, o.Project, o.Manual, o.Catalog); rs != nil {
		resolve = []any{}
		for _, r := range rs {
			resolve = append(resolve, resolution(r))
		}
	}
	var paramSources map[string]any
	if ps := workspace.StepParamSources(o.Bundle, fm, cfg, o.Project); ps != nil {
		paramSources = map[string]any{}
		for id, params := range ps {
			m := map[string]any{}
			for name, p := range params {
				m[name] = result{"value": p.Value, "source": p.Source}
			}
			paramSources[id] = m
		}
	}
	task, from := workspace.TaskModels(cfg, o.Project, o.Catalog)
	return result{
		"lane_errors":   laneErrs,
		"lists":         lists,
		"fallbacks":     fb,
		"plain":         workspace.ComposeCandidates(fm, cfg, o.Project, o.Manual),
		"sources":       sources,
		"resolve":       resolve,
		"params":        workspace.ComposeStepParams(fm, cfg, o.Project),
		"params_ov":     workspace.ComposeStepParamsWithOverlay(fm, cfg, o.Project, ov),
		"param_sources": paramSources,
		"task":          result{"list": task, "from": from},
	}
}

func resolution(r workspace.StepResolution) result {
	out := result{"project": r.Project, "bundle": r.Bundle, "step": r.Step, "models": r.Models, "models_from": r.ModelsFrom}
	if hs, err := r.Harnesses(); err != nil {
		out["harness_err"] = err.Error()
	} else {
		out["harnesses"] = hs
	}
	return out
}

func bundles(o op) result {
	set := workflow.ForWorkspace(o.Builtin, o.WS)
	got, bad, err := workspace.Bundles(set, o.Bundle)
	if err != nil {
		return result{"err": err.Error()}
	}
	ls := map[string]any{}
	for k, l := range got {
		ls[k] = result{"name": l.Name, "dir": l.Dir, "steps": len(l.Steps)}
	}
	bs := map[string]any{}
	for k, e := range bad {
		bs[k] = e.Error()
	}
	return result{"lanes": ls, "bad": bs}
}

func run(o op) result {
	switch o.Op {
	case "compose":
		return compose(o)
	case "bundles":
		return bundles(o)
	case "normalize":
		got, err := workspace.NormalizeModels(o.Models)
		return result{"models": got, "err": errText(err)}
	case "missing":
		return result{"err": errText(workspace.MissingTaskModelsError(o.Project))}
	case "placeholder":
		return result{"is": workspace.IsPlaceholder(o.Candidate)}
	case "harnesses":
		return resolution(workspace.StepResolution{Project: o.Project, Bundle: o.Bundle, Step: o.Step, Models: o.Models, ModelsFrom: o.From})
	}
	return result{"unknown_op": o.Op}
}

func main() {
	if err := guardTemp(); err != nil {
		fmt.Fprintln(os.Stderr, "b2composexval:", err)
		os.Exit(3)
	}
	raw, err := io.ReadAll(os.Stdin)
	if err != nil {
		fmt.Fprintln(os.Stderr, "b2composexval: read stdin:", err)
		os.Exit(3)
	}
	var ops []op
	if err := json.Unmarshal(raw, &ops); err != nil {
		fmt.Fprintln(os.Stderr, "b2composexval: request:", err)
		os.Exit(3)
	}
	out := make([]result, 0, len(ops))
	for _, o := range ops {
		out = append(out, run(o))
	}
	enc := json.NewEncoder(os.Stdout)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(out); err != nil {
		os.Exit(3)
	}
}

func guardTemp() error {
	tmp, err := filepath.EvalSymlinks(os.TempDir())
	if err != nil {
		return err
	}
	for _, k := range []string{"HOME", "XDG_CONFIG_HOME", "POLYFORGE_DATA_DIR"} {
		v := os.Getenv(k)
		if v == "" {
			return fmt.Errorf("%s is unset: refusing to run outside a temp dir", k)
		}
		r, err := filepath.EvalSymlinks(v)
		if err != nil {
			return fmt.Errorf("%s=%s: %v", k, v, err)
		}
		if !strings.HasPrefix(r, tmp+string(os.PathSeparator)) {
			return fmt.Errorf("%s=%s is not under %s: refusing to touch a real configuration", k, v, tmp)
		}
	}
	return nil
}
