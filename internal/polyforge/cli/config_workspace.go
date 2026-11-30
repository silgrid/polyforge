package cli

// config_workspace.go: the workspace `.polyforge.yaml` read/write surface.
// Reads are live (no cache): the cwd→workspace resolution is
// mapping.Plan.MatchWorkspace, the file is parsed by the one strict
// workspace loader, and the declared step candidates come from the installed
// bundles the daemon reports. The read carries the mapping, the projects and
// the step chains only — summarize and memory_policy are cli.toml
// facts read through `pf config list`. Writes are
// byte-preserving line edits of the steps block, serialized by the same sibling flock discipline as the
// cli.toml writer and validated by workspace.Load before anything lands.

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"

	"github.com/silgrid/polyforge/internal/common/workflow"
	"github.com/silgrid/polyforge/internal/polyforge/cellcfg"
	"github.com/silgrid/polyforge/internal/polyforge/workspace"
)

func runConfigWorkspace(ctx *Context, args []string) error {
	cwd := ""
	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "--cwd":
			if i+1 >= len(args) {
				return fmt.Errorf("config workspace: --cwd needs a directory")
			}
			cwd = args[i+1]
			i++
		default:
			return fmt.Errorf("config workspace: unexpected argument %q (only --cwd <dir>)", args[i])
		}
	}
	if cwd == "" {
		return fmt.Errorf("config workspace: --cwd <dir> is required")
	}
	abs, err := filepath.Abs(cwd)
	if err != nil {
		return fmt.Errorf("config workspace: %w", err)
	}
	if cands := ctx.dirCandidates(abs); len(cands) > 1 && !ctx.cfgScope.host {
		// a directory several Cells map (polyforge#291): one yaml, every
		// Cell's projects there, each named with its Cell (project_cells)
		var projects []string
		cells := map[string]string{}
		for _, c := range cands {
			for _, p := range c.Projects {
				projects = append(projects, p)
				cells[p] = c.Profile
			}
		}
		out, err := readWorkspaceConfig(ctx.forCell(cands[0].Profile), cands[0].Workspace, projects)
		if err != nil {
			return err
		}
		out["project_cells"] = cells
		return emitJSON(ctx, out)
	}
	if ctx.ambiguity != nil {
		// the process cwd is a shared directory and --cwd is not: no
		// scope was selected, so the --cwd directory's own Cell answers
		if cands := ctx.dirCandidates(abs); len(cands) == 1 {
			ctx = ctx.forCell(cands[0].Profile)
			ctx.cfgScope = configScope{path: filepath.Join(filepath.Dir(DefaultConfigPath()), cellcfg.CellFileName(cands[0].Profile)), profile: cands[0].Profile}
		} else {
			return emitJSON(ctx, map[string]any{"mapped": false, "workspace": nil, "yaml": nil, "steps": nil, "steps_complete": false})
		}
	}
	v, err := loadConfigView(ctx)
	if err != nil {
		return err
	}
	ws := v.eff.Mapping.MatchWorkspace(abs)
	if ws == "" {
		return emitJSON(ctx, map[string]any{"mapped": false, "workspace": nil, "yaml": nil, "steps": nil, "steps_complete": false})
	}
	out, err := readWorkspaceConfig(ctx, ws, v.eff.Mapping.ProjectsOf(ws))
	if err != nil {
		return err
	}
	// This verb is the panel's machine face: it always answers one JSON
	// document (with or without the global --json flag), like the other
	// read verbs the panel spawns.
	return emitJSON(ctx, out)
}

type workspaceValue struct {
	Key    string         `json:"key,omitempty"`
	Value  any            `json:"value"`
	Source string         `json:"source"`
	Class  ConfigClass    `json:"class,omitempty"`
	Schema map[string]any `json:"schema,omitempty"`
}

func readWorkspaceConfig(ctx *Context, ws string, projects []string) (map[string]any, error) {
	workflowsDir, stepsComplete, reason := workspaceCandidateScope(ctx)
	cfg, err := workspace.Load(ws)
	if err != nil {
		return nil, err
	}
	path := workspace.PathFor(ws)
	raw, rerr := os.ReadFile(path)
	exists := rerr == nil
	if rerr != nil && !os.IsNotExist(rerr) {
		return nil, fmt.Errorf("workspace %s: %w", path, rerr)
	}
	yamlFact := map[string]any{"path": path, "exists": exists}
	if exists {
		yamlFact["sha256"] = sha256Hex(raw)
	}

	steps := declaredStepCandidates(cfg, projects, workflow.ForWorkspace(workflowsDir, ws), stepsComplete)
	out := map[string]any{
		"mapped":         true,
		"workspace":      ws,
		"yaml":           yamlFact,
		"steps":          steps,
		"steps_complete": stepsComplete,
	}
	if reason != "" {
		out["steps_reason"] = reason
	}
	return out, nil
}

func sourceIf(fromFile bool) string {
	if fromFile {
		return "file"
	}
	return "default"
}

func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// workspaceCandidateScope answers the installed bundles' workflows dir from
// the daemon (the one machine fact the CLI cannot reconstruct locally) and
// whether the candidate list is complete.
func workspaceCandidateScope(ctx *Context) (dir string, complete bool, reason string) {
	f := readDaemonFacts(ctx)
	if !f.reachable {
		return "", false, "the daemon is not reachable, so the installed bundle step ids are unknown; only the steps the file declares are listed"
	}
	if f.workflowsDir == "" {
		return "", false, "the daemon reports no workflows dir, so the installed bundle step ids are unknown; only the steps the file declares are listed"
	}
	return f.workflowsDir, true, ""
}

// declaredStepCandidates answers the per-project step map of the read
// face: every step id of the workspace's lane set (when the daemon named
// its workflows dir: the built-in lanes and the workspace's user lanes),
// every key the file declares, and always the project-level
// `default` and the bundle-less `task` rows. Each entry carries
// `declared` + `models` (a declared-empty list stays declared, never
// absent), `skip` when the file declares one, `params` (name → value)
// when the file declares any, its `source` (`file` | `default`) and
// `class` (`live`).
func declaredStepCandidates(cfg *workspace.Config, projects []string, set workflow.LaneSet, complete bool) map[string]any {
	steps := map[string]any{}
	var ids map[string]bool
	if complete && set.Builtin != "" {
		ids, _ = set.StepIDs()
	}
	for _, project := range projects {
		var declared map[string][]string
		var skips map[string]bool
		var params map[string]map[string]string
		if cfg != nil {
			declared = cfg.Models[project]
			skips = cfg.Skip[project]
			params = cfg.Params[project]
		}
		keys := map[string]bool{workspace.DefaultKey: true, workspace.TaskKey: true}
		for id := range ids {
			keys[id] = true
		}
		for id := range declared {
			keys[id] = true
		}
		for id := range skips {
			keys[id] = true
		}
		for id := range params {
			keys[id] = true
		}
		entry := map[string]any{}
		for id := range keys {
			entry[id] = stepEntryRead(project, id, declared, skips, params)
		}
		steps[project] = entry
	}
	return steps
}

func stepEntryRead(project, id string, declared map[string][]string, skips map[string]bool, params map[string]map[string]string) map[string]any {
	models, ok := declared[id]
	e := map[string]any{"declared": ok, "models": nil, "source": sourceIf(ok), "class": WorkspaceConfigClass("steps." + project + "." + id + ".models")}
	if ok {
		e["models"] = models
	}
	// the entry's `skip`, only when the file declares one.
	if skip, set := skips[id]; set {
		e["skip"] = skip
	}
	// the entry's param values, only when the file declares any.
	if values, set := params[id]; set {
		e["params"] = values
	}
	return e
}

func orList(declared, fallback []string) []string {
	if declared != nil {
		return declared
	}
	return fallback
}
