package workspace

// compose.go: the model-candidate precedence chain as a PURE function
// over the bundle's workflow.yaml, the parsed workspace yaml, the claimed
// project and the Host [step_tiers] catalog the caller passes — no I/O,
// no state, fully table-testable. The runtime computes
// it at EVERY dispatch (polyforge#33: the driver's compose closure re-reads
// the yaml and bundle each time and passes the daemon's live catalog
// snapshot), so an edit governs the next dispatch;
// nothing is snapshotted at claim or persisted in the daemon's record.
//
// The chain, outermost first (ten levels; the outermost is the work
// item's step-overlay record, polyforge#25 — see
// ComposeCandidatesWithTier, which the dispatch composition calls):
//
//	step overlay models/chain (runtime-state/step-overrides.json) >
//	step overlay capability tier, expanded through the Host [step_tiers]
//	catalog (polyforge#81) >
//	manual `pf submit --models` > yaml steps.<project>.<step-id>.models >
//	yaml tiers.<project>.<tier>.models (a step naming model_tier <tier>) >
//	the Host catalog's row of that tier ([step_tiers].<tier>) >
//	bundle step-level model_candidates, or the bundle's defaults.tiers list
//	of the step's model_tier > yaml steps.<project>.default.models >
//	the Host catalog's `default` row ([step_tiers].default) >
//	bundle defaults.model_candidates
//
// A step's own list outranks the project yaml `default` (polyforge#164,
// H10): the yaml default is the project's fallback for steps that make
// no choice of their own, so a bundle step that pins its model (e.g. an
// Opus-first root-cause, a flash-first verification) keeps it. A yaml
// step-id list still overrides the step — it is the project's explicit
// per-step decision. The Host catalog (polyforge#286) sits right below
// the workspace's own list at both of its places: configured once on
// the machine, it serves every workspace that names no list of its own,
// and a workspace list still outranks it. Its rows are read live — the
// daemon passes its hot-reloaded snapshot at every dispatch.
//
// The manual list is the per-work-item level: when present it is the
// candidate chain of EVERY step of that work item.
//
// The key is the step id: a `fix` list governs the `fix` step of every
// bundle that has one (no key is a sub-definition's own —
// the daemon actions that dispatched them left with workflow contract v2
// change 16). Resolution is non-merge: the first
// PRESENT level wholly replaces the others. Presence is "declared": a
// declared-but-empty list is a PRESENT level that governs — it yields no
// switchable chain (the harness adapter's default model stays in
// effect) and NEVER a silent fall-through. A project the yaml does not
// list leaves the bundle alone.

import (
	"fmt"
	"strings"

	"github.com/silgrid/polyforge/internal/common/capsule"
	"github.com/silgrid/polyforge/internal/common/harness"
	"github.com/silgrid/polyforge/internal/common/workflow"
)

// TaskModels answers the one-shot task lane's effective candidate list
// of project: the bundle-less `steps.<project>.task.models`
// list when declared, else the default chain's shared tail
// (projectDefault: `steps.<project>.default.models`, else the Host
// [step_tiers] catalog's `default` row, polyforge#286 — the same place a
// workflow step's default chain takes it, with no lane below). It is
// PURE over the parsed workspace yaml and the catalog the caller passes
// (nil = none); the daemon reads both live at every spawn (the runtime
// accessor, runtime.TaskModels — no snapshot).
//
// list is non-nil exactly when a level governs (a declared-but-empty
// list answers empty, non-nil — present-empty governs and dispatches
// nothing); from names the level it came from ("" when none is
// declared). The named refusal for the none case is
// MissingTaskModelsError.
func TaskModels(cfg *Config, project string, catalog map[string][]string) (list []string, from string) {
	var pm map[string][]string
	if cfg != nil {
		pm = cfg.Models[project]
	}
	if l, ok := pm[TaskKey]; ok {
		return l, fmt.Sprintf("steps.%s.%s.models", project, TaskKey)
	}
	return projectDefault(pm, catalog, project)
}

// MissingTaskModelsError names every configuration key a task spawn of
// project needs one of: the task list is absent, and so are the project
// default and the Host catalog's `default` row. There is no hardcoded
// model — the refusal is the whole answer.
func MissingTaskModelsError(project string) error {
	return fmt.Errorf("task model candidates for project %q are not configured: set steps.%s.%s.models or fall back to steps.%s.%s.models or the Host catalog's %s (`pf config set %s '[\"<harness>:<model>\"]' --host`; there is no default model)",
		project, project, TaskKey, project, DefaultKey, catalogSource(DefaultTierName), catalogSource(DefaultTierName))
}

// projectDefault is the default chain's shared tail (polyforge#286), the
// one place both the workflow steps' chain (composeStepFrom, above the
// lane's defaults.model_candidates) and the task lane (TaskModels) read
// it: the workspace yaml's `steps.<project>.default.models` — a
// declared-but-empty list governs —, else the Host [step_tiers]
// catalog's `default` row (never empty: the config parser refuses one),
// else nothing (list nil, from "").
func projectDefault(pm, catalog map[string][]string, project string) (list []string, from string) {
	if l, ok := pm[DefaultKey]; ok {
		return l, fmt.Sprintf("steps.%s.%s.models", project, DefaultKey)
	}
	if l := catalog[DefaultTierName]; len(l) > 0 {
		return append([]string(nil), l...), catalogSource(DefaultTierName)
	}
	return nil, ""
}

// DefaultSummarizeLanguage is the summarize lane's narration language
// when cli.toml's [summarize] table declares no `language` (polyforge#243).
const DefaultSummarizeLanguage = "中文"

// The summarize lane's per-WI call-start spacing bounds and default, in
// seconds (polyforge#250): a declared [summarize] interval_sec must lie in
// MinSummarizeIntervalSec..MaxSummarizeIntervalSec inclusive;
// DefaultSummarizeIntervalSec governs when the key is absent and is the
// reading of a job record written without one.
const (
	MinSummarizeIntervalSec     = 10
	MaxSummarizeIntervalSec     = 3600
	DefaultSummarizeIntervalSec = 60
)

// SummarizeSettings is the machine-level summarize lane configuration —
// cli.toml's [summarize] table: Models is mandatory in a
// declared table (canonical `<harness>:<model>` candidates); an empty
// Language or a zero IntervalSec is an absent optional key (Lane resolves
// the documented defaults).
type SummarizeSettings struct {
	Models      []string
	Language    string
	IntervalSec int
}

// Lane answers the lane's effective configuration: nil models when the
// table is absent (the lane is off), else the declared models and the
// language/interval with the documented defaults for an absent key.
func (s *SummarizeSettings) Lane() (models []string, language string, intervalSec int) {
	if s == nil {
		return nil, DefaultSummarizeLanguage, DefaultSummarizeIntervalSec
	}
	language, intervalSec = s.Language, s.IntervalSec
	if language == "" {
		language = DefaultSummarizeLanguage
	}
	if intervalSec == 0 {
		intervalSec = DefaultSummarizeIntervalSec
	}
	return append([]string{}, s.Models...), language, intervalSec
}

// ComposeCandidates answers the per-step effective candidate lists of
// one claim of project, keyed by step id, with no per-ticket overlay and
// no Host catalog (ComposeCandidatesWithTier is the dispatch's
// composition). An entry exists for every step
// whose composed list is non-nil (including present-empty lists); a step
// absent from the map (or a nil map) means no list applies anywhere. fm
// may be nil (no bundle workflow.yaml — no steps to key on); cfg may be
// nil (no yaml — the bundle alone).
// manual is the work item's `pf submit --models` list (nil/empty = none).
func ComposeCandidates(fm *workflow.Lane, cfg *Config, project string, manual []string) map[string][]string {
	out, _ := ComposeCandidatesWithTier(fm, cfg, project, manual, capsule.StepOverrides{}, nil)
	return out
}

// DefaultTierName is the catalog's conventional mainline tier: the
// catalog row a step without a tier of its own, and the task lane, fall
// to when the workspace yaml names no list for it (projectDefault). In the
// per-ticket overlay it means "unset" (polyforge#81 Q7 B): the overlay
// expands nothing and the step composes from its usual chain below.
const DefaultTierName = "default"

// TierFallback names one step whose overlay tier did not expand at
// composition time: the tier is absent from the Host catalog
// ("missing") or its candidate list is empty ("empty"), and the step
// composes from NextSource instead. Scope names where the fallback was
// observed ("composition": a dispatch's own composition, never a view
// read).
type TierFallback struct {
	Step       string
	Tier       string
	Reason     string
	NextSource string
	Scope      string
}

// overlayTier answers one step's overlay tier: the catalog-expanded
// candidate list when the tier governs (governs=true), else the reason
// it did not ("missing"/"empty"), else nothing (no tier, a cleared
// tier, or the `default` name, which means unset). The one place the
// tier rule lives — the dispatch composition and the view both call it.
func overlayTier(e *capsule.StepOverride, catalog map[string][]string) (list []string, governs bool, fallback string) {
	if e == nil || e.TierCleared || e.Tier == "" || e.Tier == DefaultTierName {
		return nil, false, ""
	}
	if list, ok := catalog[e.Tier]; ok && len(list) > 0 {
		return append([]string(nil), list...), true, ""
	}
	if _, ok := catalog[e.Tier]; ok {
		return nil, false, "empty"
	}
	return nil, false, "missing"
}

// ComposeCandidatesWithTier is the dispatch-time composition with the
// Host [step_tiers] catalog (polyforge#81): an overlay tier the catalog
// declares and fills expands into that tier's candidates as the step's
// whole effective list — below an explicit overlay Models chain and above
// the manual `pf submit --models` list and every yaml/catalog/bundle
// level. The name `default` means "unset" and expands nothing; a tier the catalog
// does not declare (or declares empty) falls through to the next layer
// and is answered as a TierFallback, one per affected step. Below the
// overlay the same catalog is a level of the chain too (composeStepFrom).
func ComposeCandidatesWithTier(fm *workflow.Lane, cfg *Config, project string, manual []string, ov capsule.StepOverrides, catalog map[string][]string) (map[string][]string, []TierFallback) {
	if fm == nil || len(fm.Steps) == 0 {
		return nil, nil
	}
	pm, pt := projectLists(cfg, project)
	out := make(map[string][]string, len(fm.Steps))
	var fallbacks []TierFallback
	for _, s := range fm.Steps {
		e := ov.Steps[s.ID]
		if e != nil && len(e.Models) > 0 {
			out[s.ID] = append([]string(nil), e.Models...)
			continue
		}
		if list, governs, fallback := overlayTier(e, catalog); governs {
			out[s.ID] = list
			continue
		} else if fallback != "" {
			list, from := composeBelow(fm, pm, pt, catalog, s, project, manual)
			if list != nil {
				out[s.ID] = list
			}
			fallbacks = append(fallbacks, TierFallback{Step: s.ID, Tier: e.Tier, Reason: fallback, NextSource: from, Scope: "composition"})
			continue
		}
		if list, _ := composeBelow(fm, pm, pt, catalog, s, project, manual); list != nil {
			out[s.ID] = list
		}
	}
	if len(out) == 0 {
		return nil, fallbacks
	}
	return out, fallbacks
}

// TieredModelSource is one step's effective chain with the layer it came
// from (the override view, polyforge#81): FromOverlay is the per-ticket
// overlay aspect that governed (an explicit chain, or an expanded tier
// when TierGoverns); TierFallback names why a set tier did not expand.
type TieredModelSource struct {
	Models       []string
	Source       string
	FromOverlay  bool
	TierGoverns  bool
	TierFallback string
}

// StepModelSourcesWithTier is the override view's source labelling: the
// effective chain and its source, overlay aspects first — an explicit
// chain, then an expanded tier, then the manual/yaml/bundle layers. A
// tier the catalog does not declare falls through with the reason named;
// `default` expands nothing and names no fallback.
func StepModelSourcesWithTier(fm *workflow.Lane, cfg *Config, project string, manual []string, ov capsule.StepOverrides, catalog map[string][]string) map[string]TieredModelSource {
	if fm == nil || len(fm.Steps) == 0 {
		return nil
	}
	pm, pt := projectLists(cfg, project)
	out := make(map[string]TieredModelSource, len(fm.Steps))
	for _, s := range fm.Steps {
		e := ov.Steps[s.ID]
		if e != nil && len(e.Models) > 0 {
			out[s.ID] = TieredModelSource{Models: append([]string(nil), e.Models...), Source: "step override", FromOverlay: true}
			continue
		}
		if list, governs, fallback := overlayTier(e, catalog); governs {
			out[s.ID] = TieredModelSource{Models: list, Source: "step override tier " + e.Tier, FromOverlay: true, TierGoverns: true}
			continue
		} else if fallback != "" {
			list, from := composeBelow(fm, pm, pt, catalog, s, project, manual)
			out[s.ID] = TieredModelSource{Models: list, Source: from, TierFallback: fallback}
			continue
		}
		list, from := composeBelow(fm, pm, pt, catalog, s, project, manual)
		out[s.ID] = TieredModelSource{Models: list, Source: from}
	}
	return out
}

// composeBelow composes one step from the layers below the overlay: the
// manual `--models` list first, then the yaml/catalog/bundle levels
// (composeStepFrom), naming the level.
func composeBelow(fm *workflow.Lane, pm, pt, catalog map[string][]string, s workflow.Step, project string, manual []string) ([]string, string) {
	if len(manual) > 0 {
		return append([]string(nil), manual...), "pf submit --models"
	}
	return composeStepFrom(fm, pm, pt, catalog, s, project, "")
}

// ComposeStepParams answers, per step of lane that declares params, the
// step's params of one claim of project: each declared name to its lane
// default, overridden by the project's steps.<project>.<step>.params value
// of that name. A project value of a name the step does not declare
// governs nothing. A step that declares no params is absent.
func ComposeStepParams(lane *workflow.Lane, cfg *Config, project string) map[string]map[string]string {
	src := StepParamSources("", lane, cfg, project)
	if src == nil {
		return nil
	}
	out := make(map[string]map[string]string, len(src))
	for id, params := range src {
		out[id] = make(map[string]string, len(params))
		for name, p := range params {
			out[id][name] = p.Value
		}
	}
	return out
}

// ComposeStepParamsWithOverlay is ComposeStepParams with the work item's
// step-overlay record (polyforge#25/#78) on top: a param the overlay sets
// takes the overlay's value; a cleared one keeps the level below. An
// overlay value of a param the step does not declare governs nothing.
// The dispatch's final values.
func ComposeStepParamsWithOverlay(lane *workflow.Lane, cfg *Config, project string, ov capsule.StepOverrides) map[string]map[string]string {
	out := ComposeStepParams(lane, cfg, project)
	for id, params := range out {
		e := ov.Steps[id]
		if e == nil {
			continue
		}
		for name, p := range e.Params {
			if _, declared := params[name]; declared && p != nil && !p.Cleared {
				params[name] = p.Value
			}
		}
	}
	return out
}

// StepParamSources is ComposeStepParams naming, per param, the level its
// value came from (the model chain's labels: steps.<project>.<step>.params.<name>
// for the project, `bundle <lane> step <step> params.<name>` for the lane
// default) — `pf workflows`' view.
func StepParamSources(bundle string, lane *workflow.Lane, cfg *Config, project string) map[string]map[string]StepParamSource {
	if lane == nil {
		return nil
	}
	var pp map[string]map[string]string
	if cfg != nil {
		pp = cfg.Params[project]
	}
	var out map[string]map[string]StepParamSource
	for _, s := range lane.Steps {
		if len(s.Params) == 0 {
			continue
		}
		params := make(map[string]StepParamSource, len(s.Params))
		for name, def := range s.Params {
			if v, ok := pp[s.ID][name]; ok {
				params[name] = StepParamSource{Value: v, Source: fmt.Sprintf("steps.%s.%s.params.%s", project, s.ID, name)}
			} else {
				params[name] = StepParamSource{Value: def, Source: fmt.Sprintf("bundle %s step %s params.%s", bundle, s.ID, name)}
			}
		}
		if out == nil {
			out = map[string]map[string]StepParamSource{}
		}
		out[s.ID] = params
	}
	return out
}

// StepParamSource is one param's value and the level it came from.
type StepParamSource struct {
	Value  string
	Source string
}

// projectLists answers the claimed project's yaml lists: its step entries
// (steps.<project>) and its tier lists (tiers.<project>); nil when the
// yaml declares none.
func projectLists(cfg *Config, project string) (pm, pt map[string][]string) {
	if cfg == nil {
		return nil, nil
	}
	return cfg.Models[project], cfg.Tiers[project]
}

// composeStepFrom is the one resolver of a step below the per-ticket
// overlay and the manual list, naming the level the list came from (""
// when none applies); project/bundle only label the source; pm is the
// claimed project's yaml step entries, pt its yaml tier lists (nil when
// it has none) and catalog the Host [step_tiers] catalog (nil = none).
// A step naming a `model_tier` takes, below its own yaml key, the
// project's yaml list of that tier (tiers.<project>.<tier>.models: the
// workspace's tier→model table), then the Host catalog's row of that
// tier, then the lane's own (`defaults.tiers`); the yaml project default
// ranks below them all, and the catalog's `default` row below it, above
// the lane's `defaults.model_candidates` (polyforge#286). The bundle step
// level is the step's own `model_candidates`, or that lane tier list. A
// bundle list that is placeholders only (every candidate
// `<harness>:example-…`) is undeclared: a shipped placeholder never
// outranks the project default. A catalog row is never empty (the
// config parser refuses one); an empty one would govern nothing.
func composeStepFrom(fm *workflow.Lane, pm, pt, catalog map[string][]string, s workflow.Step, project, bundle string) ([]string, string) {
	if list, ok := pm[s.ID]; ok {
		return list, fmt.Sprintf("steps.%s.%s.models", project, s.ID)
	}
	if s.ModelTier != "" {
		if list, ok := pt[s.ModelTier]; ok {
			return list, fmt.Sprintf("%s.%s.%s.models", TiersKey, project, s.ModelTier)
		}
		if list := catalog[s.ModelTier]; len(list) > 0 {
			return append([]string(nil), list...), catalogSource(s.ModelTier)
		}
	}
	if list := fm.TierCandidates(&s); list != nil && !placeholdersOnly(list) {
		return list, fmt.Sprintf("bundle %s step %s model_tier %s (defaults.tiers)", bundle, s.ID, s.ModelTier)
	}
	if s.ModelCandidates != nil && !placeholdersOnly(s.ModelCandidates) {
		return s.ModelCandidates, fmt.Sprintf("bundle %s step %s model_candidates", bundle, s.ID)
	}
	if list, from := projectDefault(pm, catalog, project); from != "" {
		return list, from
	}
	if fm.Defaults != nil && fm.Defaults.ModelCandidates != nil {
		return fm.Defaults.ModelCandidates, fmt.Sprintf("bundle %s defaults.model_candidates", bundle)
	}
	return nil, ""
}

// catalogSource is the source label of a list the Host [step_tiers]
// catalog's row of tier supplied: its config key, `step_tiers.<tier>`.
func catalogSource(tier string) string {
	return "step_tiers." + tier
}

// PlaceholderPrefix opens a placeholder model name: `example-` after the
// harness prefix (the shipped lanes' `pi:example-gateway/model-a`), a name
// no gateway serves.
const PlaceholderPrefix = "example-"

// IsPlaceholder reports whether a candidate names a placeholder model
// (`<harness>:example-…`).
func IsPlaceholder(candidate string) bool {
	c, err := harness.ParseCandidate(candidate)
	if err != nil {
		return false
	}
	return strings.HasPrefix(c.Model, PlaceholderPrefix)
}

// placeholdersOnly reports whether a non-empty list is placeholders only.
func placeholdersOnly(list []string) bool {
	if len(list) == 0 {
		return false
	}
	for _, c := range list {
		if !IsPlaceholder(c) {
			return false
		}
	}
	return true
}

// StepResolution is one step's resolved candidate list with the level
// it came from (the doctor's resolution table). Each candidate carries
// its harness as its `<harness>:` prefix (polyforge#175).
type StepResolution struct {
	Project    string   `json:"project"`
	Bundle     string   `json:"bundle"`
	Step       string   `json:"step"`
	Models     []string `json:"models,omitempty"`
	ModelsFrom string   `json:"models_from,omitempty"`
}

// Harnesses answers the distinct harnesses of the resolved candidates,
// in candidate order. A step with no (or an empty) list runs on pi's
// default model, so it answers [pi]. Every list reaching here was
// validated at its load (yaml, bundle, --models), so an unparseable
// candidate is an internal inconsistency: it is answered as an error,
// never guessed onto a harness.
func (r StepResolution) Harnesses() ([]string, error) {
	var out []string
	seen := map[string]bool{}
	for i, m := range r.Models {
		c, err := harness.ParseCandidate(m)
		if err != nil {
			return nil, fmt.Errorf("%s/%s/%s: candidate %d (%s): %w", r.Project, r.Bundle, r.Step, i, r.ModelsFrom, err)
		}
		if !seen[c.Harness] {
			seen[c.Harness] = true
			out = append(out, c.Harness)
		}
	}
	if len(out) == 0 {
		out = []string{harness.Pi}
	}
	return out, nil
}

// ResolveSteps answers the resolution of every step of one bundle for
// one project (manual = the work item's `pf submit --models` list;
// catalog = the Host [step_tiers] catalog, nil = none) — the dispatch's
// chain below the per-ticket overlay (composeStepFrom), for the views
// that have no work item (`pf workflows`, `pf doctor`).
func ResolveSteps(bundle string, fm *workflow.Lane, cfg *Config, project string, manual []string, catalog map[string][]string) []StepResolution {
	if fm == nil {
		return nil
	}
	pm, pt := projectLists(cfg, project)
	out := make([]StepResolution, 0, len(fm.Steps))
	for _, s := range fm.Steps {
		r := StepResolution{Project: project, Bundle: bundle, Step: s.ID}
		if len(manual) > 0 {
			r.Models, r.ModelsFrom = append([]string(nil), manual...), "pf submit --models"
		} else {
			r.Models, r.ModelsFrom = composeStepFrom(fm, pm, pt, catalog, s, project, bundle)
		}
		out = append(out, r)
	}
	return out
}

// Bundles answers the lanes of the lane set (name → loaded lane) — or
// only the named one when bundle is non-empty — each read by the one lane
// loader. A lane the loader refuses is skipped from the map and its
// *workflow.LoadError is answered in bad (keyed by its name; a user lane a
// built-in lane shadows, WFC-122, by its directory) for the doctor and
// the listing to report; its claim refuses it too. A name the set does
// not carry is in neither map.
func Bundles(set workflow.LaneSet, bundle string) (map[string]*workflow.Lane, map[string]error, error) {
	out := map[string]*workflow.Lane{}
	bad := map[string]error{}
	if bundle != "" {
		lane, _, err := set.Load(bundle)
		switch {
		case err != nil:
			bad[bundle] = err
		case lane != nil:
			out[bundle] = lane
		}
		return out, bad, nil
	}
	lanes, err := set.Lanes()
	if err != nil {
		return nil, nil, err
	}
	for _, sl := range lanes {
		key := sl.Name
		if sl.Shadowed {
			key = sl.Dir
		}
		if err := workflow.AsLoadError(sl.Dir, sl.Errors); err != nil {
			bad[key] = err
			continue
		}
		out[key] = sl.Lane
	}
	return out, bad, nil
}

// NormalizeModels validates a manual `--models` list: non-empty, every
// entry a `<harness>:<model>` candidate (harness.ParseCandidate — the
// prefix is mandatory, polyforge#175), no duplicates. It returns the
// canonical list. There is no model registry to check ids against.
func NormalizeModels(in []string) ([]string, error) {
	if len(in) == 0 {
		return nil, fmt.Errorf("models list is empty")
	}
	out := make([]string, 0, len(in))
	seen := map[string]bool{}
	for _, m := range in {
		if strings.TrimSpace(m) == "" {
			return nil, fmt.Errorf("models list has an empty candidate")
		}
		c, err := harness.Normalize(m)
		if err != nil {
			return nil, err
		}
		if seen[c] {
			return nil, fmt.Errorf("models list repeats %q", c)
		}
		seen[c] = true
		out = append(out, c)
	}
	return out, nil
}
