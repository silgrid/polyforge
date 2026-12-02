package workspace

// w286_host_tier_resolve_test.go (polyforge#286, option A): every step
// resolves its model tier through the Host [step_tiers] catalog too. A
// step naming model_tier T: --models override > --tier override (the
// catalog expansion) > yaml steps.<project>.<step>.models > yaml
// tiers.<project>.T.models > the catalog's T row > the lane's
// defaults.tiers.T (a placeholder-only list is undeclared). A step naming
// no tier: overrides > yaml steps.<project>.<step>.models > the lane
// step's own model_candidates > yaml steps.<project>.default.models >
// the catalog's `default` row > the lane's defaults.model_candidates.
// Every level carries a distinct marker; the cases remove one level at
// a time, top down, so a lower level leaking through or a concatenation
// is red. Expected lists and labels come from this precedence, not from
// the implementation's output. The three faces — the dispatch's
// composition, the override view's source labels and the no-work-item
// resolution `pf workflows` and `pf doctor` read — must agree, because
// they are one resolver.

import (
	"reflect"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/capsule"
	"github.com/silgrid/polyforge/internal/common/workflow"
)

// w286Lane: t names the real lane tier cheap, m the placeholder tier mid
// (the shipped lanes' shape), own pins its own list, bare names nothing.
func w286Lane() *workflow.Lane {
	return &workflow.Lane{
		Defaults: &workflow.Defaults{
			ModelCandidates: []string{"pi:lane/default"},
			Tiers:           map[string][]string{"cheap": {"pi:lane/cheap"}, "mid": {"pi:example-gateway/model-mid"}},
		},
		Steps: []workflow.Step{
			{ID: "t", ModelTier: "cheap"},
			{ID: "m", ModelTier: "mid"},
			{ID: "own", ModelCandidates: []string{"pi:lane/own"}},
			{ID: "bare"},
		},
	}
}

// w286Levels is every yaml and catalog level filled with its marker.
type w286Levels struct {
	yamlStep, yamlTier, yamlDefault bool
	hostCheap, hostMid, hostDefault bool
}

func (l w286Levels) cfg() *Config {
	pm := map[string][]string{}
	if l.yamlStep {
		for _, s := range []string{"t", "m", "own", "bare"} {
			pm[s] = []string{"pi:ws/step-" + s}
		}
	}
	if l.yamlDefault {
		pm[DefaultKey] = []string{"pi:ws/default"}
	}
	pt := map[string][]string{}
	if l.yamlTier {
		pt["cheap"] = []string{"pi:ws/cheap"}
		pt["mid"] = []string{"pi:ws/mid"}
	}
	return &Config{Models: map[string]map[string][]string{"p": pm}, Tiers: map[string]map[string][]string{"p": pt}}
}

func (l w286Levels) catalog() map[string][]string {
	c := map[string][]string{"unused": {"pi:host/unused"}}
	if l.hostCheap {
		c["cheap"] = []string{"pi:host/cheap", "claude:host-cheap"}
	}
	if l.hostMid {
		c["mid"] = []string{"pi:host/mid"}
	}
	if l.hostDefault {
		c[DefaultTierName] = []string{"pi:host/default"}
	}
	return c
}

type w286Want struct {
	models []string
	from   string
}

// w286Resolve answers one step through all three faces and fails when
// they disagree.
func w286Resolve(t *testing.T, cfg *Config, catalog map[string][]string, manual []string, ov capsule.StepOverrides, step string) w286Want {
	t.Helper()
	composed, _ := ComposeCandidatesWithTier(w286Lane(), cfg, "p", manual, ov, catalog)
	view := StepModelSourcesWithTier(w286Lane(), cfg, "p", manual, ov, catalog)[step]
	if !reflect.DeepEqual(composed[step], view.Models) {
		t.Fatalf("%s: the dispatch composes %v, the override view shows %v", step, composed[step], view.Models)
	}
	if len(ov.Steps) == 0 {
		for _, r := range ResolveSteps("lane", w286Lane(), cfg, "p", manual, catalog) {
			if r.Step == step && !reflect.DeepEqual(r.Models, composed[step]) {
				t.Fatalf("%s: the dispatch composes %v, the workflows/doctor resolution %v (%s)", step, composed[step], r.Models, r.ModelsFrom)
			}
		}
	}
	return w286Want{models: composed[step], from: view.Source}
}

func TestW286TieredStepTakesTheHostCatalogBelowTheWorkspace(t *testing.T) {
	all := w286Levels{yamlStep: true, yamlTier: true, yamlDefault: true, hostCheap: true, hostMid: true, hostDefault: true}
	cases := []struct {
		name   string
		levels w286Levels
		want   w286Want
	}{
		{"the step's own yaml key outranks every tier level", all,
			w286Want{[]string{"pi:ws/step-t"}, "steps.p.t.models"}},
		{"without it, the workspace yaml tier list", w286Levels{yamlTier: true, yamlDefault: true, hostCheap: true, hostDefault: true},
			w286Want{[]string{"pi:ws/cheap"}, "tiers.p.cheap.models"}},
		{"without the yaml tier, the Host catalog's row of the tier — above the lane tier and every default", w286Levels{yamlDefault: true, hostCheap: true, hostDefault: true},
			w286Want{[]string{"pi:host/cheap", "claude:host-cheap"}, "step_tiers.cheap"}},
		{"without the catalog row, the lane's own tier", w286Levels{yamlDefault: true, hostDefault: true},
			w286Want{[]string{"pi:lane/cheap"}, "bundle  step t model_tier cheap (defaults.tiers)"}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := w286Resolve(t, c.levels.cfg(), c.levels.catalog(), nil, capsule.StepOverrides{}, "t"); !reflect.DeepEqual(got, c.want) {
				t.Fatalf("t = %+v, want %+v", got, c.want)
			}
		})
	}
}

// A placeholder lane tier is undeclared: with no catalog row of its own
// the step continues down the default chain — the yaml default, then
// the catalog's default row, then the lane default.
func TestW286PlaceholderTierFallsThroughTheCatalogDefault(t *testing.T) {
	cases := []struct {
		name   string
		levels w286Levels
		want   w286Want
	}{
		{"the catalog's mid row outranks the yaml default", w286Levels{yamlDefault: true, hostMid: true, hostDefault: true},
			w286Want{[]string{"pi:host/mid"}, "step_tiers.mid"}},
		{"no mid row: the yaml default", w286Levels{yamlDefault: true, hostDefault: true},
			w286Want{[]string{"pi:ws/default"}, "steps.p.default.models"}},
		{"no yaml default: the catalog's default row", w286Levels{hostDefault: true},
			w286Want{[]string{"pi:host/default"}, "step_tiers.default"}},
		{"no catalog: the lane default", w286Levels{},
			w286Want{[]string{"pi:lane/default"}, "bundle  defaults.model_candidates"}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := w286Resolve(t, c.levels.cfg(), c.levels.catalog(), nil, capsule.StepOverrides{}, "m"); !reflect.DeepEqual(got, c.want) {
				t.Fatalf("m = %+v, want %+v", got, c.want)
			}
		})
	}
	// a nil catalog (no [step_tiers] at all) is the same as an empty one
	if got := w286Resolve(t, (w286Levels{}).cfg(), nil, nil, capsule.StepOverrides{}, "m"); !reflect.DeepEqual(got.models, []string{"pi:lane/default"}) {
		t.Fatalf("a nil catalog: %+v", got)
	}
}

func TestW286DefaultChainTakesTheCatalogDefault(t *testing.T) {
	cases := []struct {
		name   string
		levels w286Levels
		step   string
		want   w286Want
	}{
		{"the step's own yaml key first", w286Levels{yamlStep: true, yamlDefault: true, hostDefault: true}, "bare",
			w286Want{[]string{"pi:ws/step-bare"}, "steps.p.bare.models"}},
		{"then the workspace yaml default", w286Levels{yamlDefault: true, hostDefault: true}, "bare",
			w286Want{[]string{"pi:ws/default"}, "steps.p.default.models"}},
		{"then the Host catalog's default row", w286Levels{hostDefault: true, hostCheap: true}, "bare",
			w286Want{[]string{"pi:host/default"}, "step_tiers.default"}},
		{"then the lane default", w286Levels{hostCheap: true}, "bare",
			w286Want{[]string{"pi:lane/default"}, "bundle  defaults.model_candidates"}},
		{"a lane step's own list outranks the catalog default (polyforge#164)", w286Levels{hostDefault: true}, "own",
			w286Want{[]string{"pi:lane/own"}, "bundle  step own model_candidates"}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := w286Resolve(t, c.levels.cfg(), c.levels.catalog(), nil, capsule.StepOverrides{}, c.step); !reflect.DeepEqual(got, c.want) {
				t.Fatalf("%s = %+v, want %+v", c.step, got, c.want)
			}
		})
	}
}

// The per-ticket layers stay on top of every catalog level: --models
// governs every step, an overlay chain and an overlay tier their step;
// `--tier default` expands nothing and leaves the step's chain — the
// catalog levels included — governing, with no fallback diagnostic; a
// missing overlay tier names the catalog level that now governs.
func TestW286OverridesOutrankTheCatalogLevels(t *testing.T) {
	levels := w286Levels{hostCheap: true, hostDefault: true}
	cfg, catalog := levels.cfg(), levels.catalog()
	catalog["main"] = []string{"pi:host/main"}
	for _, step := range []string{"t", "m", "own", "bare"} {
		if got := w286Resolve(t, cfg, catalog, []string{"pi:manual/x"}, capsule.StepOverrides{}, step); !reflect.DeepEqual(got, w286Want{[]string{"pi:manual/x"}, "pf submit --models"}) {
			t.Fatalf("--models must govern %s over the catalog: %+v", step, got)
		}
	}
	ov := capsule.StepOverrides{Steps: map[string]*capsule.StepOverride{
		"t":    {Models: []string{"pi:ov/chain"}, Tier: "main"},
		"bare": {Tier: "main"},
		"own":  {Tier: DefaultTierName},
		"m":    {Tier: "nosuch"},
	}}
	if got := w286Resolve(t, cfg, catalog, []string{"pi:manual/x"}, ov, "t"); !reflect.DeepEqual(got.models, []string{"pi:ov/chain"}) {
		t.Fatalf("an overlay chain outranks the overlay tier and the catalog: %+v", got)
	}
	if got := w286Resolve(t, cfg, catalog, []string{"pi:manual/x"}, ov, "bare"); !reflect.DeepEqual(got, w286Want{[]string{"pi:host/main"}, "step override tier main"}) {
		t.Fatalf("an overlay tier expands over --models and the catalog default: %+v", got)
	}
	// without --models: `default` unsets the overlay, the step's own chain governs
	if got := w286Resolve(t, cfg, catalog, nil, ov, "own"); !reflect.DeepEqual(got, w286Want{[]string{"pi:lane/own"}, "bundle  step own model_candidates"}) {
		t.Fatalf("--tier default leaves the step's chain governing: %+v", got)
	}
	ovBare := capsule.StepOverrides{Steps: map[string]*capsule.StepOverride{"bare": {Tier: DefaultTierName}}}
	if got := w286Resolve(t, cfg, catalog, nil, ovBare, "bare"); !reflect.DeepEqual(got, w286Want{[]string{"pi:host/default"}, "step_tiers.default"}) {
		t.Fatalf("--tier default on a step without a tier: its chain reaches the catalog's default row: %+v", got)
	}
	_, diags := ComposeCandidatesWithTier(w286Lane(), cfg, "p", nil, ov, catalog)
	if len(diags) != 1 || diags[0].Step != "m" || diags[0].Reason != "missing" || diags[0].NextSource != "step_tiers.default" {
		t.Fatalf("one fallback (m's missing tier) naming the catalog default as the next layer: %+v", diags)
	}
}

// The catalog is the caller's snapshot: the composition holds no copy of
// its own, so the next call with a reloaded catalog composes from it — the
// daemon passes its live snapshot at every dispatch. A returned list is
// the caller's to keep: mutating it never reaches the catalog.
func TestW286NextCompositionSeesAReloadedCatalog(t *testing.T) {
	cfg := (w286Levels{}).cfg()
	before := map[string][]string{"cheap": {"pi:host/cheap-1"}}
	got, _ := ComposeCandidatesWithTier(w286Lane(), cfg, "p", nil, capsule.StepOverrides{}, before)
	if !reflect.DeepEqual(got["t"], []string{"pi:host/cheap-1"}) || !reflect.DeepEqual(got["bare"], []string{"pi:lane/default"}) {
		t.Fatalf("before the reload: %v", got)
	}
	got["t"][0] = "pi:mutated"
	if before["cheap"][0] != "pi:host/cheap-1" {
		t.Fatalf("a composed list aliases the catalog: %v", before)
	}
	after := map[string][]string{"cheap": {"pi:host/cheap-2"}, DefaultTierName: {"pi:host/default-2"}}
	got, _ = ComposeCandidatesWithTier(w286Lane(), cfg, "p", nil, capsule.StepOverrides{}, after)
	if !reflect.DeepEqual(got["t"], []string{"pi:host/cheap-2"}) || !reflect.DeepEqual(got["bare"], []string{"pi:host/default-2"}) || !reflect.DeepEqual(got["m"], []string{"pi:host/default-2"}) {
		t.Fatalf("after the reload: %v", got)
	}
	// a row removed by the next reload governs nothing
	got, _ = ComposeCandidatesWithTier(w286Lane(), cfg, "p", nil, capsule.StepOverrides{}, map[string][]string{})
	if !reflect.DeepEqual(got["t"], []string{"pi:lane/cheap"}) || !reflect.DeepEqual(got["bare"], []string{"pi:lane/default"}) {
		t.Fatalf("after the rows' removal: %v", got)
	}
}

// The task lane (pf task, pf msg analyze/prompt, the pre-submit
// analysis) takes the same default-chain tail as a step naming no tier:
// its own task key, then the workspace yaml's project default, then the
// Host catalog's `default` row — there is no lane below it, so with none
// of the three the spawn refuses naming all of them. A declared-but-empty
// yaml list still governs (no fall-through to the catalog), in the task
// lane and in a step's chain alike.
func TestW286TaskLaneTakesTheCatalogDefault(t *testing.T) {
	catalog := map[string][]string{DefaultTierName: {"pi:host/default"}, "cheap": {"pi:host/cheap"}}
	cfg := &Config{Models: map[string]map[string][]string{
		"both":    {TaskKey: {"pi:ws/task"}, DefaultKey: {"pi:ws/default"}},
		"default": {DefaultKey: {"pi:ws/default"}},
		"other":   {"code": {"pi:ws/code"}},
		"emptyd":  {DefaultKey: {}},
	}}
	cases := []struct {
		project string
		catalog map[string][]string
		want    []string
		from    string
	}{
		{"both", catalog, []string{"pi:ws/task"}, "steps.both.task.models"},
		{"default", catalog, []string{"pi:ws/default"}, "steps.default.default.models"},
		{"other", catalog, []string{"pi:host/default"}, "step_tiers.default"},
		{"unlisted", catalog, []string{"pi:host/default"}, "step_tiers.default"},
		{"other", map[string][]string{"cheap": {"pi:host/cheap"}}, nil, ""},
		{"other", nil, nil, ""},
	}
	for _, c := range cases {
		got, from := TaskModels(cfg, c.project, c.catalog)
		if !reflect.DeepEqual(got, c.want) || from != c.from {
			t.Fatalf("%s (catalog %v): %v from %q, want %v from %q", c.project, c.catalog, got, from, c.want, c.from)
		}
	}
	// no workspace yaml at all: the catalog's default row still serves
	if got, from := TaskModels(nil, "p", catalog); !reflect.DeepEqual(got, []string{"pi:host/default"}) || from != "step_tiers.default" {
		t.Fatalf("no yaml: %v from %q", got, from)
	}
	// a declared-but-empty project default governs: no catalog fall-through
	if got, from := TaskModels(cfg, "emptyd", catalog); got == nil || len(got) != 0 || from != "steps.emptyd.default.models" {
		t.Fatalf("present-empty default must govern the task lane: %#v from %q", got, from)
	}
	r := w286Resolve(t, &Config{Models: map[string]map[string][]string{"p": {DefaultKey: {}}}}, catalog, nil, capsule.StepOverrides{}, "bare")
	if len(r.models) != 0 || r.from != "steps.p.default.models" {
		t.Fatalf("present-empty default must govern a step's chain too: %+v", r)
	}
	// the refusal names every key that could have served
	err := MissingTaskModelsError("demo")
	for _, want := range []string{"steps.demo.task.models", "steps.demo.default.models", "step_tiers.default"} {
		if err == nil || !strings.Contains(err.Error(), want) {
			t.Fatalf("the refusal must name %q: %v", want, err)
		}
	}
}
