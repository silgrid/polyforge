package cli

// config_workflows.go: `pf workflows [--cwd <dir>]` — the read-only
// workflow face. It parses the installed bundle files the
// daemon runs from on every call (no cache) and answers one JSON document:
// each bundle's steps in declared order with their candidates, a broken
// bundle in bundle_errors (never failing the verb), and —
// when --cwd resolves a mapped workspace — every mapped project's effective
// chain per step through workspace.ResolveSteps (the precedence chain's one
// place, the Host [step_tiers] catalog included). Every degradation is a
// field: an unreachable daemon, an invalid .polyforge.yaml or a Host
// cli.toml that does not load still exits 0 with a reason. Reach: the local operator
// and the pi-web panel through `pf`; a step agent is refused like every
// management verb (stepctx.go), and no daemon or aihub route is added.

import (
	"encoding/json"
	"flag"
	"fmt"
	"path/filepath"
	"sort"

	"github.com/silgrid/polyforge/internal/common/workflow"
	"github.com/silgrid/polyforge/internal/polyforge/workspace"
)

var cmdWorkflows = &Command{
	Name:    "workflows",
	Group:   GroupMgmt,
	Summary: "List the installed workflow lanes (read-only JSON), show one, validate, lint or simulate lanes",
	Usage: "pf workflows [--cwd <dir>]\n" +
		"pf [--json] workflows validate [--workspace <dir>] [<lane-dir>…]\n" +
		"pf workflows show <lane|lane-dir> [--cwd <dir>]\n" +
		"pf [--json] workflows check <lane-dir> [--scenarios <dir>] [--cwd <dir>]\n" +
		"pf workflows simulate <lane-dir> [--scenario <file|dir>] [--auto]\n\n" +
		"The listing: every installed lane's steps, candidates and each mapped project's\n" +
		"effective chain (with --cwd, the workspace's user lanes too).\n" +
		"validate: the daemon's own lane loader judges each lane (its workflow.yaml; a lane\n" +
		"still a workflow.md is refused with its rewrite) — with no lane directory,\n" +
		"the lane set of the workspace (--workspace, else the mapped workspace holding the\n" +
		"working directory): the built-in lanes the daemon runs (its workflows dir; the\n" +
		"installed release's when the daemon does not answer) and the workspace's user\n" +
		"lanes (.polyforge/workflows/<lane>/). Every defect prints with its WFC code,\n" +
		"file:line and YAML path; any defect exits 1.\n" +
		"show: one lane as the loader read it (every key, where each definition and skill\n" +
		"resolved, every file with its sha256, the effective chains), as JSON.\n" +
		"check: the authoring lint of a custom lane (WFL-* codes, outside the contract):\n" +
		"rewind bounds, reachability, acceptance carriers of its test scenarios, tiers\n" +
		"resolvable on this machine, merge-class stops, the forbidden epic keys, the file\n" +
		"layout, and the review list (every script with its sha256, every high-risk key);\n" +
		"an error-level finding exits 1.\n" +
		"simulate: runs test scenarios (tests/<name>.yaml; --auto adds generated ones)\n" +
		"through the real execution driver over in-process stub steps in a temporary\n" +
		"capsule — no daemon, no aihub, no repository, no lane script run — and prints\n" +
		"each run's timeline; a scenario whose expect: does not hold exits 1.",
	NoConfigLoad: true,
	Setup: func(fs *flag.FlagSet) {
		fs.String("cwd", "", "a directory inside a mapped workspace: adds its projects' effective chains")
		fs.String("workspace", "", "validate: the workspace whose lane set (built-in + its user lanes) is judged (a directory)")
		fs.String("scenarios", "", "check: the directory of test scenarios the acceptance carriers are judged over (default <lane-dir>/tests)")
		fs.String("scenario", "", "simulate: a test scenario file, or a directory of them (*.yaml)")
		fs.Bool("auto", false, "simulate: add the generated scenarios (all green, each gate failing once, rewinds exhausted, each skippable step skipped, each human-mergeable step by a person)")
	},
	Run: func(ctx *Context, fs *flag.FlagSet, args []string) error {
		if len(args) > 0 {
			switch args[0] {
			case "validate":
				return runWorkflowsValidate(ctx, fs, args[1:])
			case "show":
				return runWorkflowsShow(ctx, fs, args[1:])
			case "check":
				return runWorkflowsCheck(ctx, fs, args[1:])
			case "simulate":
				return runWorkflowsSimulate(ctx, fs, args[1:])
			}
		}
		if stringFlag(fs, "workspace") != "" {
			return fmt.Errorf("workflows: --workspace belongs to `pf workflows validate`")
		}
		if err := onlyFlags(fs, "workflows", "cwd"); err != nil {
			return err
		}
		return runWorkflows(ctx, fs, args)
	},
}

// daemonFacts is the part of one GET /status read the workspace faces use.
type daemonFacts struct {
	reachable    bool
	workflowsDir string
}

// readDaemonFacts reads the daemon's status once (a failed read answers
// reachable=false; nothing is cached).
func readDaemonFacts(ctx *Context) daemonFacts {
	raw, err := ctx.configDaemon().Status()
	if err != nil {
		return daemonFacts{}
	}
	var st struct {
		WorkflowsDir string `json:"workflows_dir"`
	}
	_ = json.Unmarshal(raw, &st)
	return daemonFacts{reachable: true, workflowsDir: st.WorkflowsDir}
}

// stepsWritable answers whether a steps.* write may land: the running
// daemon must be reachable and name its workflows dir (the lanes a
// written step id is checked against). reason names why not.
func stepsWritable(f daemonFacts) (bool, string) {
	if !f.reachable {
		return false, "the daemon is not reachable, so the step keys cannot be checked against its installed workflows; start it (pf daemon ensure) and retry"
	}
	if f.workflowsDir == "" {
		return false, "the daemon reports no workflows dir, so the step keys cannot be checked"
	}
	return true, ""
}

type workflowsDoc struct {
	WorkflowsDir    string   `json:"workflows_dir"`
	DaemonReachable bool     `json:"daemon_reachable"`
	Reason          string   `json:"reason"`
	Workspace       *string  `json:"workspace"`
	Projects        []string `json:"projects"`
	// ProjectCells names each project's Cell when several Cells map the
	// --cwd directory (polyforge#291: Projects is then their union).
	ProjectCells map[string]string         `json:"project_cells,omitempty"`
	WriteCapable bool                      `json:"write_capable"`
	WriteReason  string                    `json:"write_reason"`
	Task         map[string]effectiveChain `json:"task,omitempty"`
	Bundles      []workflowBundle          `json:"bundles"`
	BundleErrors []workflowBundleError     `json:"bundle_errors"`
}

type workflowBundle struct {
	Name string `json:"name"`
	// Source is where the lane comes from: builtin (the daemon's release)
	// or workspace (a user lane of the --cwd workspace).
	Source string `json:"source"`
	// Description, MaxRewinds and ResumeReset restate the lane's
	// description, max_rewinds (its gate-FAIL rewind budget) and
	// resume_reset (an epic lane's reset step); absent when undeclared.
	Description string           `json:"description,omitempty"`
	MaxRewinds  int              `json:"max_rewinds,omitempty"`
	ResumeReset string           `json:"resume_reset,omitempty"`
	Defaults    workflowDefaults `json:"defaults"`
	Steps       []workflowStep   `json:"steps"`
}

type workflowDefaults struct {
	ModelCandidates []string `json:"model_candidates"`
	// Effective is the project-level fallback per mapped project: the
	// yaml's steps.<project>.default.models, else the bundle defaults.
	Effective map[string]effectiveChain `json:"effective,omitempty"`
}

type workflowStep struct {
	ID string `json:"id"`
	// Gate, OnFail, RewindOnly and ModelTier restate the lane's gate,
	// on_fail.target (the step a FAIL rewinds to), rewind_only and
	// model_tier (a defaults.tiers name); absent when undeclared.
	Gate            bool                      `json:"gate,omitempty"`
	OnFail          string                    `json:"on_fail,omitempty"`
	RewindOnly      bool                      `json:"rewind_only,omitempty"`
	ModelTier       string                    `json:"model_tier,omitempty"`
	ModelCandidates []string                  `json:"model_candidates,omitempty"`
	Effective       map[string]effectiveChain `json:"effective,omitempty"`
	// Skippable: the lane declares the step `skippable: true`;
	// Skip names each mapped project whose yaml
	// switches it off — through workspace.SkippedSteps, so a skip the
	// yaml writes for a step its lane does not declare skippable never
	// shows. Skip is set only when --cwd maps a workspace.
	Skippable bool            `json:"skippable,omitempty"`
	Skip      map[string]bool `json:"skip,omitempty"`
	// HumanMergeable: the lane declares the step `human_mergeable: true`;
	// By names each mapped project whose yaml declares its mode — through
	// workspace.HumanMergeSteps, so a by the yaml writes for a step its
	// lane does not declare human_mergeable never shows. By is set only
	// when --cwd maps a workspace.
	HumanMergeable bool              `json:"human_mergeable,omitempty"`
	By             map[string]string `json:"by,omitempty"`
	// Params names, per mapped project, each param the lane declares on
	// the step with its final value and level (polyforge#78): the
	// project's steps.<project>.<step>.params value, else the lane default
	// — through workspace.StepParamSources, so a project value of a param
	// the lane does not declare never shows. A work item's pf override
	// is no part of it (the pf override view). Set only when --cwd maps a
	// workspace.
	Params map[string]map[string]stepParam `json:"params,omitempty"`
}

// stepParam is one param's final value and the level it came from.
type stepParam struct {
	Value string `json:"value"`
	From  string `json:"from"`
}

type effectiveChain struct {
	Models []string `json:"models"`
	From   string   `json:"from"`
}

type workflowBundleError struct {
	Bundle string `json:"bundle"`
	Reason string `json:"reason"`
}

func runWorkflows(ctx *Context, fs *flag.FlagSet, args []string) error {
	if len(args) != 0 {
		return fmt.Errorf("workflows: unexpected arguments %v (the listing takes only --cwd <dir>; the subcommands are `validate`, `show`, `check` or `simulate`)", args)
	}
	doc := workflowsDoc{Projects: []string{}, Bundles: []workflowBundle{}, BundleErrors: []workflowBundleError{}}
	factsCtx := ctx
	if cwd := stringFlag(fs, "cwd"); cwd != "" {
		cw, err := cwdWorkspace(ctx, cwd)
		if err != nil {
			return err
		}
		doc.Workspace, doc.ProjectCells, factsCtx = cw.workspace, cw.projectCells, cw.factsCtx
		doc.Projects = append(doc.Projects, cw.projects...)
	}
	ws := ""
	if doc.Workspace != nil {
		ws = *doc.Workspace
	}
	fms := fillWorkflows(&doc, readDaemonFacts(factsCtx), ws)
	if doc.Workspace != nil && doc.WorkflowsDir != "" {
		cfg, err := workspace.Load(*doc.Workspace)
		if err != nil {
			doc.Reason = err.Error()
		} else if host, herr := LoadFileConfig(ctx.ConfigPath); herr != nil {
			// the Host [step_tiers] catalog is a level of the chain: a
			// Host file that does not load leaves the chains unknown
			doc.Reason = herr.Error()
		} else {
			fillEffective(&doc, fms, cfg, host.StepTiers)
		}
	}
	return emitJSON(ctx, doc)
}

// cwdResolution is what a --cwd directory resolves to: the mapped
// workspace holding it (nil when none), that workspace's projects (with
// each project's Cell when several Cells map the directory) and the
// Context the daemon facts are read through.
type cwdResolution struct {
	workspace    *string
	projects     []string
	projectCells map[string]string
	factsCtx     *Context
}

// cwdWorkspace resolves --cwd for the read-only workflow faces (`pf
// workflows`, `show`, `check`): the workspace the [workspace] mapping of
// the Cell the invocation routes to maps the directory to, through that
// Cell's file (profile.go's routedCellPlanLocal) — or, in a directory
// several Cells map (polyforge#291), the directory's one workspace with
// every Cell's projects there.
func cwdWorkspace(ctx *Context, cwd string) (cwdResolution, error) {
	out := cwdResolution{factsCtx: ctx}
	abs, err := filepath.Abs(cwd)
	if err != nil {
		return out, fmt.Errorf("workflows: %w", err)
	}
	cands := ctx.dirCandidates(abs)
	if len(cands) > 1 {
		// a directory several Cells map (polyforge#291): its lane set
		// is the directory's, and the projects are every Cell's there,
		// each named with its Cell (project_cells)
		ws := cands[0].Workspace
		out.workspace = &ws
		out.projectCells = map[string]string{}
		for _, c := range cands {
			for _, p := range c.Projects {
				out.projects = append(out.projects, p)
				out.projectCells[p] = c.Profile
			}
		}
		out.factsCtx = ctx.forCell(cands[0].Profile)
		return out, nil
	}
	// The --cwd workspace resolves against the routed Cell's
	// mapping (profile.go's routedCellPlanLocal), never the Host
	// file's alone: a workspace mapped only in a named Cell's file
	// answers through that Cell (polyforge#18).
	plan, _, err := ctx.routedCellPlanLocal()
	if err != nil && ctx.ambiguity != nil && len(cands) == 1 {
		// the process cwd is a shared directory and --cwd is not:
		// the --cwd directory's own Cell answers
		out.factsCtx = ctx.forCell(cands[0].Profile)
		plan, _, err = out.factsCtx.routedCellPlanLocal()
	}
	if err != nil {
		return out, err
	}
	if ws := plan.MatchWorkspace(abs); ws != "" {
		out.workspace = &ws
		out.projects = append(out.projects, plan.ProjectsOf(ws)...)
	}
	return out, nil
}

// fillWorkflows sets the daemon facts and the parsed bundles of doc — the
// lane set of the workspace ws (the built-in lanes alone for "") — and
// answers the parsed frontmatter by bundle name.
func fillWorkflows(doc *workflowsDoc, facts daemonFacts, ws string) map[string]*workflow.Lane {
	doc.DaemonReachable = facts.reachable
	doc.WriteCapable, doc.WriteReason = stepsWritable(facts)
	switch {
	case !facts.reachable:
		doc.Reason = "the daemon is not reachable, so its installed workflows dir is unknown; start it (pf daemon ensure)"
		return nil
	case facts.workflowsDir == "":
		doc.Reason = "the daemon reports no workflows dir"
		return nil
	}
	doc.WorkflowsDir = facts.workflowsDir
	set := workflow.ForWorkspace(facts.workflowsDir, ws)
	fms, bad, err := workspace.Bundles(set, "")
	if err != nil {
		doc.Reason = fmt.Sprintf("the workflows dir %s is unreadable: %v", facts.workflowsDir, err)
		return nil
	}
	for _, name := range sortedKeys(fms) {
		fm := fms[name]
		_, source, _ := set.Resolve(name)
		b := workflowBundle{Name: name, Source: source, Description: fm.Description, MaxRewinds: fm.MaxRewinds, ResumeReset: fm.ResumeReset, Steps: []workflowStep{}}
		if fm.Defaults != nil {
			b.Defaults.ModelCandidates = fm.Defaults.ModelCandidates
		}
		for _, s := range fm.Steps {
			b.Steps = append(b.Steps, workflowStep{ID: s.ID, Gate: s.Gate, OnFail: s.OnFailTarget, RewindOnly: s.RewindOnly, ModelTier: s.ModelTier, ModelCandidates: s.ModelCandidates, Skippable: s.Skippable, HumanMergeable: s.HumanMergeable})
		}
		doc.Bundles = append(doc.Bundles, b)
	}
	for _, name := range sortedKeys(bad) {
		doc.BundleErrors = append(doc.BundleErrors, workflowBundleError{Bundle: name, Reason: bad[name].Error()})
	}
	return fms
}

// fillEffective adds every mapped project's effective chains through the
// one precedence implementation (workspace.ResolveSteps, TaskModels): per
// step, the bundle's project-level fallback (`default` — resolved as a
// step that declares no list of its own) and the bundle-less task lane.
// catalog is the Host [step_tiers] catalog (the Host file's, read on
// this call — the file the daemon's live snapshot reloads from).
// An entry is absent when no level governs (the harness default runs).
// It also marks the steps each project skips through
// workspace.SkippedSteps, the judgment the claim fixes, and each step's
// param values through workspace.StepParamSources.
func fillEffective(doc *workflowsDoc, fms map[string]*workflow.Lane, cfg *workspace.Config, catalog map[string][]string) {
	set := func(m *map[string]effectiveChain, project string, list []string, from string) {
		if from == "" {
			return
		}
		if *m == nil {
			*m = map[string]effectiveChain{}
		}
		(*m)[project] = effectiveChain{Models: nonNil(list), From: from}
	}
	for i := range doc.Bundles {
		b := &doc.Bundles[i]
		fm := fms[b.Name]
		fallback := &workflow.Lane{Defaults: fm.Defaults, Steps: []workflow.Step{{ID: workspace.DefaultKey}}}
		for _, project := range doc.Projects {
			for j, r := range workspace.ResolveSteps(b.Name, fm, cfg, project, nil, catalog) {
				set(&b.Steps[j].Effective, project, r.Models, r.ModelsFrom)
			}
			r := workspace.ResolveSteps(b.Name, fallback, cfg, project, nil, catalog)[0]
			set(&b.Defaults.Effective, project, r.Models, r.ModelsFrom)
			skipped := map[string]bool{}
			for _, id := range workspace.SkippedSteps(cfg, fm, project) {
				skipped[id] = true
			}
			for j := range b.Steps {
				if skipped[b.Steps[j].ID] {
					if b.Steps[j].Skip == nil {
						b.Steps[j].Skip = map[string]bool{}
					}
					b.Steps[j].Skip[project] = true
				}
			}
			params := workspace.StepParamSources(b.Name, fm, cfg, project)
			for j := range b.Steps {
				for name, p := range params[b.Steps[j].ID] {
					if b.Steps[j].Params == nil {
						b.Steps[j].Params = map[string]map[string]stepParam{}
					}
					if b.Steps[j].Params[project] == nil {
						b.Steps[j].Params[project] = map[string]stepParam{}
					}
					b.Steps[j].Params[project][name] = stepParam{Value: p.Value, From: p.Source}
				}
			}
			// the project's declared step modes (a by its lane cannot
			// honor shows nothing: the claim and the doctor name it)
			if modes, refused := workspace.HumanMergeSteps(cfg, fm, project); refused == "" {
				for j := range b.Steps {
					if mode, ok := modes[b.Steps[j].ID]; ok {
						if b.Steps[j].By == nil {
							b.Steps[j].By = map[string]string{}
						}
						b.Steps[j].By[project] = mode
					}
				}
			}
		}
	}
	for _, project := range doc.Projects {
		list, from := workspace.TaskModels(cfg, project, catalog)
		set(&doc.Task, project, list, from)
	}
}

func nonNil(list []string) []string {
	if list == nil {
		return []string{}
	}
	return list
}

func sortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}
