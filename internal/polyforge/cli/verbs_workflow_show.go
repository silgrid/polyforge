package cli

// verbs_workflow_show.go: `pf workflows show <lane> [--cwd <dir>]` — one
// lane as the one lane loader read it (polyforge#286, dev.28 workflow
// management): every lane and step key, where each step's definition and
// skill resolved (the lane's own file or the shared tree's), every file of
// the lane directory with its sha256, and the effective chains — the Host
// [step_tiers] catalog's alone (host_effective) and, with --cwd, each
// mapped project's through the same precedence implementation `pf
// workflows --cwd` uses (fillEffective). Pi Web renders a lane from it and
// never parses a workflow.yaml itself.
//
// <lane> is a lane name, resolved in the lane set of the --cwd workspace
// (the built-in lanes alone without one), or a lane directory judged like
// `pf workflows validate` judges one (loadLaneDir: a directory under a
// <ws>/.polyforge/workflows/ is that workspace's user lane — a draft
// mirror included). A lane with contract errors still prints (ok false,
// every defect); a lane that cannot be read at all is an error.
//
// Reachability: CLI only — it reads files and the daemon's GET /status; a
// step agent is refused like every management verb (stepctx.go), and it
// adds no daemon or aihub route.

import (
	"crypto/sha256"
	"encoding/hex"
	"flag"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/silgrid/polyforge/internal/common/workflow"
	"github.com/silgrid/polyforge/internal/polyforge/workspace"
)

// showDoc is `pf workflows show`'s document (interface: every field is
// present, zero values included; a nullable object is null).
type showDoc struct {
	Contract         int                      `json:"contract"`
	WorkflowsDir     string                   `json:"workflows_dir"`
	Workspace        *string                  `json:"workspace"`
	Projects         []string                 `json:"projects"`
	Reason           string                   `json:"reason"`
	Name             string                   `json:"name"`
	Dir              string                   `json:"dir"`
	Source           string                   `json:"source"`
	Shared           string                   `json:"shared"`
	OK               bool                     `json:"ok"`
	Errors           []workflow.ContractError `json:"errors"`
	Description      string                   `json:"description"`
	Acceptance       string                   `json:"acceptance"`
	Exclusive        bool                     `json:"exclusive"`
	MaxRewinds       int                      `json:"max_rewinds"`
	UncountedRewinds *showUncounted           `json:"uncounted_rewinds"`
	LandingLock      *showInterval            `json:"landing_lock"`
	Epic             bool                     `json:"epic"`
	ChildrenBranch   string                   `json:"children_branch"`
	ResumeReset      string                   `json:"resume_reset"`
	Defaults         showDefaults             `json:"defaults"`
	Steps            []showStep               `json:"steps"`
	Files            []showFile               `json:"files"`
}

type showUncounted struct {
	ReasonContains string `json:"reason_contains"`
	Max            int    `json:"max"`
}

type showInterval struct {
	Enter string `json:"enter"`
	Exit  string `json:"exit"`
}

// showChain is one effective chain: the listing's shape.
type showChain = effectiveChain

type showDefaults struct {
	ModelCandidates []string             `json:"model_candidates"`
	Tiers           map[string][]string  `json:"tiers"`
	Effective       map[string]showChain `json:"effective"`
}

type showBudget struct {
	WallMinutes int `json:"wall_minutes"`
	ToolMinutes int `json:"tool_minutes"`
}

type showResources struct {
	Admission string   `json:"admission"`
	Locks     []string `json:"locks"`
}

type showHub struct {
	Verbs   []string `json:"verbs"`
	Attrs   []string `json:"attrs"`
	Allowed []string `json:"allowed"`
}

type showProof struct {
	Result  string `json:"result"`
	Command string `json:"command"`
}

// showResolved is where a step's definition or skill file resolved:
// "lane", "shared" or "missing".
type showResolved struct {
	File string `json:"file"`
	From string `json:"from"`
}

type showSkill struct {
	Name        string   `json:"name"`
	File        string   `json:"file"`
	From        string   `json:"from"`
	Description string   `json:"description"`
	Commands    []string `json:"commands"`
}

type showStep struct {
	ID              string                          `json:"id"`
	Index           int                             `json:"index"`
	Gate            bool                            `json:"gate"`
	OnFail          string                          `json:"on_fail"`
	Waivable        bool                            `json:"waivable"`
	Skippable       bool                            `json:"skippable"`
	RewindOnly      bool                            `json:"rewind_only"`
	ProtectedStop   bool                            `json:"protected_stop"`
	HumanMergeable  bool                            `json:"human_mergeable"`
	ModelTier       string                          `json:"model_tier"`
	ModelCandidates []string                        `json:"model_candidates"`
	TierCandidates  []string                        `json:"tier_candidates"`
	Budget          showBudget                      `json:"budget"`
	Resources       showResources                   `json:"resources"`
	Hub             showHub                         `json:"hub"`
	WrapAttrs       []string                        `json:"wrap_attrs"`
	FastCheckProof  *showProof                      `json:"fast_check_proof"`
	FactsProof      *showProof                      `json:"facts_proof"`
	Params          map[string]string               `json:"params"`
	Vars            map[string]string               `json:"vars"`
	Definition      showResolved                    `json:"definition"`
	Skill           *showSkill                      `json:"skill"`
	HostEffective   showChain                       `json:"host_effective"`
	Effective       map[string]showChain            `json:"effective"`
	Skip            map[string]bool                 `json:"skip"`
	By              map[string]string               `json:"by"`
	ParamValues     map[string]map[string]stepParam `json:"param_values"`
}

// showFile is one entry of the lane directory: a file or a symlink (never
// followed, so it carries no size and no sha256).
type showFile struct {
	Path    string `json:"path"`
	Kind    string `json:"kind"`
	Size    int64  `json:"size"`
	SHA256  string `json:"sha256"`
	Symlink bool   `json:"symlink"`
}

// runWorkflowsShow is `pf workflows show` (args: what follows `show`).
func runWorkflowsShow(ctx *Context, fs *flag.FlagSet, args []string) error {
	rest, err := parseCommandArgs(fs, args)
	if err != nil {
		return err
	}
	if err := onlyFlags(fs, "workflows show", "cwd"); err != nil {
		return err
	}
	if len(rest) != 1 {
		return fmt.Errorf("workflows show: name one lane (a lane name or a lane directory), got %d argument(s)", len(rest))
	}
	doc := showDoc{Contract: workflow.ContractVersion, Projects: []string{}}
	factsCtx := ctx
	if cwd := stringFlag(fs, "cwd"); cwd != "" {
		if st, err := os.Stat(cwd); err != nil || !st.IsDir() {
			return fmt.Errorf("workflows show: --cwd %s is not a directory", cwd)
		}
		cw, err := cwdWorkspace(ctx, cwd)
		if err != nil {
			return err
		}
		doc.Workspace, factsCtx = cw.workspace, cw.factsCtx
		doc.Projects = append(doc.Projects, cw.projects...)
	}
	sl, err := showLane(factsCtx, rest[0], doc.Workspace)
	if err != nil {
		return fmt.Errorf("workflows show: %w", err)
	}
	if sl.Lane == nil {
		// the directory is there but its workflow.yaml is missing, empty or
		// no YAML (WFC-110): the lane shows with its defects, no steps and
		// its files, over the shared tree it would fall back on
		shared := workflow.SiblingShared(sl.Dir)
		if sl.Source == workflow.SourceWorkspace {
			root, err := builtinLanesRoot(factsCtx)
			if err != nil {
				return fmt.Errorf("workflows show: %w", err)
			}
			shared = filepath.Join(root, workflow.SharedDir)
		}
		sl.Lane = &workflow.Lane{Dir: sl.Dir, Shared: shared}
	}
	fillShow(&doc, sl)
	if doc.Files, err = laneFiles(sl.Dir); err != nil {
		return fmt.Errorf("workflows show: the lane %s is unreadable: %w", sl.Dir, err)
	}
	host, herr := LoadFileConfig(ctx.ConfigPath)
	if herr != nil {
		// the Host [step_tiers] catalog is a level of every chain: a Host
		// file that does not load leaves the chains unknown
		doc.Reason = herr.Error()
		return emitJSON(ctx, doc)
	}
	for i, r := range workspace.ResolveSteps(sl.Name, sl.Lane, nil, "", nil, host.StepTiers) {
		doc.Steps[i].HostEffective = showChain{Models: nonNil(r.Models), From: r.ModelsFrom}
	}
	if doc.Workspace != nil && doc.OK && len(doc.Projects) > 0 {
		cfg, err := workspace.Load(*doc.Workspace)
		if err != nil {
			doc.Reason = err.Error()
		} else {
			fillShowEffective(&doc, sl, cfg, host.StepTiers)
		}
	}
	return emitJSON(ctx, doc)
}

// showLane reads the lane arg names: a directory (loadLaneDir, judged by
// its path's shape) or a lane name resolved in the lane set of ws (the
// built-in lanes alone for nil).
func showLane(ctx *Context, arg string, ws *string) (workflow.SetLane, error) {
	if laneArgIsDir(arg) {
		abs, err := filepath.Abs(arg)
		if err != nil {
			return workflow.SetLane{}, err
		}
		if st, err := os.Stat(abs); err != nil || !st.IsDir() {
			return workflow.SetLane{}, fmt.Errorf("%s is not a lane directory", arg)
		}
		return loadLaneDir(ctx, abs)
	}
	root, err := builtinLanesRoot(ctx)
	if err != nil {
		return workflow.SetLane{}, err
	}
	w := ""
	if ws != nil {
		w = *ws
	}
	set := workflow.ForWorkspace(root, w)
	dir, source, ok := set.Resolve(arg)
	if !ok {
		where := "the built-in lanes " + root + " (name a workspace with --cwd for its user lanes)"
		if w != "" {
			where = "the built-in lanes " + root + " and the user lanes " + set.User
		}
		return workflow.SetLane{}, fmt.Errorf("lane %s is not in the lane set: %s carry no lane of that name (%s)", arg, where, workflow.CodeLaneMissing)
	}
	lane, errs := workflow.LoadLane(dir, source, filepath.Join(root, workflow.SharedDir))
	return workflow.SetLane{Name: arg, Dir: dir, Source: source, Lane: lane, Errors: errs}, nil
}

// laneArgIsDir reports whether a lane argument names a directory rather
// than a lane (a lane name never holds a path separator nor opens with a
// dot).
func laneArgIsDir(arg string) bool {
	return strings.ContainsRune(arg, '/') || strings.ContainsRune(arg, filepath.Separator) || strings.HasPrefix(arg, ".")
}

// onlyFlags refuses every flag set on the shared `pf workflows` flag set
// that the subcommand verb does not take (allowed).
func onlyFlags(fs *flag.FlagSet, verb string, allowed ...string) error {
	var bad []string
	fs.Visit(func(f *flag.Flag) {
		for _, a := range allowed {
			if f.Name == a {
				return
			}
		}
		bad = append(bad, "--"+f.Name)
	})
	if len(bad) > 0 {
		return fmt.Errorf("%s: %s belongs to another `pf workflows` subcommand (see `pf help workflows`)", verb, strings.Join(bad, ", "))
	}
	return nil
}

// fillShow renders the loaded lane sl into doc.
func fillShow(doc *showDoc, sl workflow.SetLane) {
	lane := sl.Lane
	doc.Name, doc.Dir, doc.Source, doc.Shared = sl.Name, sl.Dir, sl.Source, lane.Shared
	doc.WorkflowsDir = filepath.Dir(lane.Shared)
	doc.Errors = sl.Errors
	if doc.Errors == nil {
		doc.Errors = []workflow.ContractError{}
	}
	doc.OK = len(doc.Errors) == 0
	doc.Description, doc.Exclusive, doc.MaxRewinds = lane.Description, lane.Exclusive, lane.MaxRewinds
	doc.Acceptance = workflow.AcceptanceRequired
	if !lane.RequiresAcceptance() {
		doc.Acceptance = workflow.AcceptanceNone
	}
	if u := lane.UncountedRewinds; u != nil {
		doc.UncountedRewinds = &showUncounted{ReasonContains: u.ReasonContains, Max: u.Max}
	}
	if ll := lane.LeaseInterval; ll != nil {
		doc.LandingLock = &showInterval{Enter: ll.Enter, Exit: ll.Exit}
	}
	doc.Epic, doc.ChildrenBranch, doc.ResumeReset = lane.Epic, lane.ChildrenBranch, lane.ResumeReset
	doc.Defaults = showDefaults{ModelCandidates: []string{}, Tiers: map[string][]string{}, Effective: map[string]showChain{}}
	if d := lane.Defaults; d != nil {
		doc.Defaults.ModelCandidates = nonNil(d.ModelCandidates)
		for k, v := range d.Tiers {
			doc.Defaults.Tiers[k] = nonNil(v)
		}
	}
	doc.Steps = make([]showStep, 0, len(lane.Steps))
	for i := range lane.Steps {
		doc.Steps = append(doc.Steps, showStepOf(lane, i))
	}
}

// showStepOf renders step i of the loaded lane.
func showStepOf(lane *workflow.Lane, i int) showStep {
	s := &lane.Steps[i]
	st := showStep{
		ID: s.ID, Index: i, Gate: s.Gate, OnFail: s.OnFailTarget, Waivable: s.Waivable, Skippable: s.Skippable,
		RewindOnly: s.RewindOnly, ProtectedStop: s.ProtectedStop, HumanMergeable: s.HumanMergeable,
		ModelTier: s.ModelTier, ModelCandidates: nonNil(s.ModelCandidates), TierCandidates: nonNil(lane.TierCandidates(s)),
		Budget:    showBudget{WallMinutes: s.WallMinutes, ToolMinutes: s.ToolMinutes},
		Resources: showResources{Locks: []string{}},
		Hub:       showHub{Verbs: nonNil(s.Hub), Attrs: nonNil(s.HubAttrs), Allowed: nonNil(s.HubAllowed())},
		WrapAttrs: nonNil(s.WrapAttrs), Params: nonNilMap(s.Params), Vars: nonNilMap(s.Vars),
		HostEffective: showChain{Models: []string{}},
		Effective:     map[string]showChain{}, Skip: map[string]bool{}, By: map[string]string{},
		ParamValues: map[string]map[string]stepParam{},
	}
	if r := s.Resources; r != nil {
		st.Resources = showResources{Admission: r.Admission, Locks: nonNil(r.Locks)}
	}
	if p := s.FastCheckProof; p != nil {
		st.FastCheckProof = &showProof{Result: p.Result, Command: p.Command}
	}
	if p := s.FactsProof; p != nil {
		st.FactsProof = &showProof{Result: p.Result, Command: p.Command}
	}
	st.Definition.File, st.Definition.From = lane.DefinitionFile(s.ID)
	if s.Skill != "" {
		sk := &showSkill{Name: s.Skill, Commands: []string{}}
		sk.File, sk.From = lane.SkillFile(s.Skill)
		if parsed, err := lane.Skill(s.Skill); err == nil {
			sk.Description, sk.Commands = parsed.Description, nonNil(parsed.Commands)
		}
		st.Skill = sk
	}
	return st
}

// fillShowEffective adds each mapped project's chains, skips, step modes
// and param values through the listing's one implementation
// (fillEffective) over a one-bundle listing of the lane.
func fillShowEffective(doc *showDoc, sl workflow.SetLane, cfg *workspace.Config, catalog map[string][]string) {
	b := workflowBundle{Name: sl.Name, Steps: make([]workflowStep, len(sl.Lane.Steps))}
	for i, s := range sl.Lane.Steps {
		b.Steps[i].ID = s.ID
	}
	wdoc := workflowsDoc{Projects: doc.Projects, Bundles: []workflowBundle{b}}
	fillEffective(&wdoc, map[string]*workflow.Lane{sl.Name: sl.Lane}, cfg, catalog)
	got := wdoc.Bundles[0]
	for k, v := range got.Defaults.Effective {
		doc.Defaults.Effective[k] = v
	}
	for i, s := range got.Steps {
		st := &doc.Steps[i]
		for k, v := range s.Effective {
			st.Effective[k] = v
		}
		for k, v := range s.Skip {
			st.Skip[k] = v
		}
		for k, v := range s.By {
			st.By[k] = v
		}
		for k, v := range s.Params {
			st.ParamValues[k] = v
		}
	}
}

// laneFiles lists every file and symlink under the lane directory dir, by
// relative path: its kind (laneFileKind), size and sha256 — a symlink is
// listed, never followed.
func laneFiles(dir string) ([]showFile, error) {
	out := []showFile{}
	err := filepath.WalkDir(dir, func(p string, d fs.DirEntry, werr error) error {
		if werr != nil {
			return werr
		}
		if d.IsDir() {
			return nil
		}
		rel, err := filepath.Rel(dir, p)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		f := showFile{Path: rel, Kind: laneFileKind(rel)}
		switch {
		case d.Type()&fs.ModeSymlink != 0:
			f.Symlink = true
		case d.Type().IsRegular():
			raw, err := os.ReadFile(p)
			if err != nil {
				return err
			}
			sum := sha256.Sum256(raw)
			f.Size, f.SHA256 = int64(len(raw)), hex.EncodeToString(sum[:])
		default:
			return nil // a device, pipe or socket is no lane file
		}
		out = append(out, f)
		return nil
	})
	sort.Slice(out, func(i, j int) bool { return out[i].Path < out[j].Path })
	return out, err
}

// laneFileKind classes a lane-relative path: the lane file, its README,
// a step definition, a skill, a fragment or a test scenario (each one
// level under its directory), a script (anywhere under scripts/), or
// other.
func laneFileKind(rel string) string {
	oneLevel := func(dir string) bool {
		rest, ok := strings.CutPrefix(rel, dir+"/")
		return ok && rest != "" && !strings.Contains(rest, "/")
	}
	switch {
	case rel == workflow.WorkflowFile:
		return "workflow"
	case rel == "README.md":
		return "readme"
	case oneLevel("steps"):
		return "step"
	case oneLevel(workflow.SkillsDir):
		return "skill"
	case oneLevel("fragments"):
		return "fragment"
	case oneLevel("tests"):
		return "test"
	case strings.HasPrefix(rel, "scripts/"):
		return "script"
	}
	return "other"
}

func nonNilMap(m map[string]string) map[string]string {
	if m == nil {
		return map[string]string{}
	}
	return m
}
