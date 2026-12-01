package cli

import (
	"cmp"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/capsule"
	"github.com/silgrid/polyforge/internal/common/harness"
	"github.com/silgrid/polyforge/internal/common/workflow"
	"github.com/silgrid/polyforge/internal/polyforge/cellcfg"
	"github.com/silgrid/polyforge/internal/polyforge/mapping"
	"github.com/silgrid/polyforge/internal/polyforge/supervisor"
	"github.com/silgrid/polyforge/internal/polyforge/workspace"
)

// verbs_doctor.go: `pf doctor` — the daemon's single health face. Every
// health dimension the daemon depends on is one row of doctorChecks:
// the config and the workspace mapping (dirs, aihub projects, the
// .polyforge.yaml a claim would load), the workspace layout
// (doctor_workspace.go), connectivity (server reach, daemon socket,
// auth), daemon supervision and environment hygiene, the claude step
// harness, the harness context files' diagram and concise-output
// guidance (doctor_harness_prompts.go, doctor_concise_prompts.go;
// --fix-harness-prompts appends them), and
// the harness family (doctor_display.go, doctor_layout.go:
// progress display and install layout; never fail, and `--harness` runs
// them alone for tools/install.sh; --fix-install-layout links the claude
// skill). A check whose prerequisite is
// missing — an unloadable config, an absent mapping, an unreachable
// aihub — is reported skip, never a faked pass. Credential values are
// never shown: set/unset and names only.
//
// Exit codes: 0 every check passes, 1 any check fails, 2 usage errors.
// --json emits {"ok": <bool>, "checks": [{"name", "status":
// "pass"|"fail"|"skip"|"warn", "detail", "cell"}]}: the `cell` field
// names the Cell a Cell-level row examined (absent on the Host-level
// rows). The human output is the default Cell's full report, then one
// section per named Cell under a header naming the Cell and its file.
// `--profile` narrows nothing: the doctor always examines every Cell
// (polyforge#20).
//
// The verb loads the config ITSELF (Command.NoConfigLoad): an unloadable
// config is the subject of the report, not an early exit.

// doctorCheck is one check row of the report. Cell names the Cell a
// Cell-level row examined ("" = a Host-level row, run once for the
// machine).
type doctorCheck struct {
	Name   string `json:"name"`
	Status string `json:"status"` // pass | fail | skip | warn
	Detail string `json:"detail"`
	Cell   string `json:"cell,omitempty"`
}

func (c doctorCheck) row() (string, string) { return c.Status, c.Detail }

// doctorReport is the --json document shape. sections (unexported, so
// never marshaled) carries the named Cells' section metadata for the
// human renderer.
type doctorReport struct {
	OK     bool          `json:"ok"`
	Checks []doctorCheck `json:"checks"`
	// Cells is the per-Cell structured harnesses facts (polyforge#142,
	// 85a2 AC2): additive, JSON-only — the human renderer never prints it.
	Cells    map[string]doctorCellHarnesses `json:"cells,omitempty"`
	sections []doctorSection
}

// doctorSection is one named Cell's block of the human output: the
// header facts (the Cell's profile and its file) and its Cell-level
// rows.
type doctorSection struct {
	Profile, Path string
	Checks        []doctorCheck
}

// The check names (stable faces; the details carry the specifics).
const (
	docChConfig   = "config"
	docChMapping  = "workspace mapping"
	docChDirs     = "workspace dirs"
	docChPrereqs  = "prerequisites"
	docChYaml     = "workspace yaml"
	docChProjects = "aihub projects"
	docChServer   = "server reach"
	docChSocket   = "daemon socket"
	// docChReload is the warn-only cli.toml hot-reload row:
	// restart-only keys a reload left pending, and flag-overridden keys.
	docChReload    = "config reload"
	docChAuth      = "auth"
	docChClaude    = "harness claude"
	docChEnv       = "retired env"
	docChDaemonEnv = "daemon env"
	// docChModelHealth is the additive warn-at-most row.
	docChModelHealth = "model health"
	// docChLanes is the workflow contract row: the
	// daemon's lane set loads, and no queued work item waits on a lane the
	// set does not carry (WFC-123).
	docChLanes = "workflow lanes"
	// docChStepTiers is the [step_tiers] catalog row (polyforge#143,
	// 85b): the user-written candidates against the machine-level
	// recommendation list — warn at most, skip on an empty catalog.
	docChStepTiers = "step tiers catalog"
)

// doctorRun is what one Cell's run loaded and probed once; the checks
// read it. cell is the row label ("default" or the named profile);
// profile is the X-PF-Profile value of this Cell's daemon reads (""
// for the default Cell — the Host's unprofiled route IS the default
// Cell's); cellPath is the file this Cell's keys live in (the auth
// wording names it).
type doctorRun struct {
	cell, profile, cellPath string
	cfg                     Config
	anyMapped               bool     // any Cell of the machine carries a mapping (the mapping row's verdict)
	present, missing        []string // mapped workspaces that exist as directories / do not
	prune                   bool     // --prune-scratch
	pruneCapsules           bool     // --prune-capsules
	pruneRebuildables       bool     // --prune-rebuildables
	fixPrompts              bool     // --fix-harness-prompts
	reachOK, sockOK         bool
	reachMsg, sockMsg       string
	status                  StatusResponse
	// containerSupervised: a live daemon under the container supervisor
	// (polyforge#160) — its environment carries the supervision marker and
	// this is a container; the supervision and prerequisites rows read it.
	containerSupervised bool
	claudeSteps         []workspace.StepResolution // set by the workspace yaml check
	auth                doctorCheck                // set by the aihub projects check
	// dirs is, per mapped workspace directory (symlinks resolved), every
	// project some Cell of the machine maps there (dirProjects); firstCell
	// is the first Cell in report order mapping it. One directory may be a
	// workspace of several Cells (polyforge#291): a directory-level finding
	// is judged once, in firstCell's rows, and the capsule rows look only
	// at this Cell's own projects' capsules there.
	dirs      map[string][]string
	firstCell map[string]string
}

// ownsCapsule reports whether this Cell's capsule rows count a capsule of
// project ("" = unattributed) in the workspace ws. Of a directory only
// this Cell maps, every capsule; of one several Cells map (polyforge#291),
// the capsules of this Cell's projects there, plus — in the first Cell of
// the report mapping it — the ones no Cell's project there names.
func (r *doctorRun) ownsCapsule(ws, project string) bool {
	if r.dirs == nil {
		return true
	}
	if project != "" && slices.Contains(r.cfg.Mapping.ProjectsOf(ws), project) {
		return true
	}
	dir := cellcfg.ResolvePath(ws)
	if project != "" && slices.Contains(r.dirs[dir], project) {
		return false // another Cell's project there
	}
	return r.firstCell[dir] == "" || r.firstCell[dir] == r.cell
}

// capsuleProject answers the project of the capsule directory dir: its
// capsule.json's, else its <project>-<seq> name's ("" when neither says).
func capsuleProject(dir string) string {
	if raw, err := os.ReadFile(filepath.Join(dir, capsule.CapsuleJSON)); err == nil {
		var id capsule.Identity
		if json.Unmarshal(raw, &id) == nil && id.Project != "" {
			return id.Project
		}
	}
	return capsuleNameProject(filepath.Base(dir))
}

// onceRow runs a directory-level row over the present workspaces this
// Cell judges: a directory several Cells map (polyforge#291) is judged
// once, in the first Cell of the report mapping it — the later Cells'
// rows name that Cell instead (a skip when nothing is left to judge).
func onceRow(run func(*doctorRun) (string, string)) func(*doctorRun) (string, string) {
	return func(r *doctorRun) (string, string) {
		if r.firstCell == nil {
			return run(r)
		}
		var own, elsewhere []string
		for _, ws := range r.present {
			if first := r.firstCell[cellcfg.ResolvePath(ws)]; first != "" && first != r.cell {
				elsewhere = append(elsewhere, fmt.Sprintf("%s (Cell %s)", ws, first))
				continue
			}
			own = append(own, ws)
		}
		if len(elsewhere) == 0 {
			return run(r)
		}
		note := "a workspace several Cells map is judged once, in the first Cell's rows: " + strings.Join(elsewhere, ", ")
		if len(own) == 0 {
			return "skip", "not run here: " + note
		}
		rr := *r
		rr.present = own
		st, detail := run(&rr)
		return st, detail + "; " + note
	}
}

// yamlKeyDirs answers the directory→projects union the yaml row judges
// project keys against, limited to the directories this Cell judges first
// (a shared directory's unmapped keys are reported once).
func (r *doctorRun) yamlKeyDirs() map[string][]string {
	if r.dirs == nil {
		return nil
	}
	out := map[string][]string{}
	for dir, ps := range r.dirs {
		if r.firstCell[dir] == r.cell {
			out[dir] = ps
		}
	}
	return out
}

// doctorNeed is a check's prerequisite beyond a loadable config.
type doctorNeed int

const (
	needConfig  doctorNeed = iota
	needMapping            // a non-empty [workspace] mapping
	needAihub              // a reachable aihub, then a mapping
)

// doctorScope says whether a row runs once for the machine (host) or
// once per Cell (cell) — polyforge#20's division of the ladder, kept in
// the ladder's one order: the default Cell's section prints the rows
// interleaved exactly as before, each named Cell's section carries the
// Cell-level rows alone.
type doctorScope int

const (
	scopeHost doctorScope = iota
	scopeCell
)

// doctorCheckSpec is one rung of the check ladder: the row name, its
// scope (host: once per machine; cell: once per Cell), its
// prerequisite and the check itself.
type doctorCheckSpec struct {
	name  string
	scope doctorScope
	need  doctorNeed
	run   func(*doctorRun) (string, string)
}

// doctorChecks is the check ladder in report order. A check whose need
// is unmet is reported skip with the reason; a check whose scope is
// cell runs once per Cell, host once per machine.
var doctorChecks = []doctorCheckSpec{
	{docChMapping, scopeCell, needConfig, mappingCheck},
	{docChDirs, scopeCell, needMapping, func(r *doctorRun) (string, string) {
		if len(r.missing) > 0 {
			return "fail", "mapped workspace directory missing or not a directory: " + strings.Join(r.missing, ", ") + " — create it (the daemon never does) or fix the [workspace] key"
		}
		return "pass", fmt.Sprintf("all %d mapped workspace(s) exist as directories", len(r.present))
	}},
	{docChLayout, scopeCell, needMapping, onceRow(func(r *doctorRun) (string, string) { return workspaceLayoutCheck(r.present).row() })},
	{docChScratch, scopeCell, needMapping, onceRow(func(r *doctorRun) (string, string) { return scratchCheck(r.present, time.Now(), r.prune).row() })},
	{docChCapsuleRetention, scopeCell, needConfig, func(r *doctorRun) (string, string) {
		home, _ := os.UserHomeDir()
		return capsuleRetentionCheck(r, cellcfg.CellDir(DataDir(home), r.cell), time.Now())
	}},
	{docChRebuildables, scopeCell, needConfig, func(r *doctorRun) (string, string) {
		home, _ := os.UserHomeDir()
		return rebuildablesCheck(r, cellcfg.CellDir(DataDir(home), r.cell))
	}},
	{docChDisk, scopeCell, needMapping, onceRow(func(r *doctorRun) (string, string) { return diskCheck(r.present).row() })},
	{docChRepoClones, scopeCell, needMapping, onceRow(repoClonesCheck)},
	{docChLightFallbacks, scopeCell, needMapping, lightFallbacksCheck},
	{docChMemPolicy, scopeCell, needMapping, func(r *doctorRun) (string, string) { return memoryPolicyCheck(r.cfg, r.present).row() }},
	{docChPrereqs, scopeHost, needConfig, func(r *doctorRun) (string, string) {
		return prerequisitesCheck(exec.LookPath, r.containerSupervised).row()
	}},
	{docChBuild, scopeHost, needConfig, func(r *doctorRun) (string, string) { return buildCheck().row() }},
	{docChPython, scopeHost, needConfig, func(r *doctorRun) (string, string) {
		return pythonCheck(r.cfg.Daemon.Python, exec.LookPath, ProbePython).row()
	}},
	{docChDevNull, scopeHost, needConfig, func(r *doctorRun) (string, string) { return devNullCheck(os.DevNull).row() }},
	{docChAuditTools, scopeHost, needConfig, func(r *doctorRun) (string, string) { return auditToolsCheck(exec.LookPath).row() }},
	{docChHostRequires, scopeCell, needMapping, onceRow(hostRequiresCheck)},
	{docChServer, scopeCell, needConfig, func(r *doctorRun) (string, string) {
		if !r.sockOK {
			return "skip", "not run: " + r.reachMsg
		}
		return passOrFail(r.reachOK), r.reachMsg
	}},
	{docChSocket, scopeHost, needConfig, func(r *doctorRun) (string, string) { return passOrFail(r.sockOK), r.sockMsg }},
	{docChSupervision, scopeHost, needConfig, func(r *doctorRun) (string, string) { return supervisionCheck(r.sockOK, r.status.EnvNames).row() }},
	{docChReload, scopeCell, needConfig, reloadCheck},
	{docChModelHealth, scopeCell, needConfig, func(r *doctorRun) (string, string) { return modelHealthCheck(r) }},
	{docChEnv, scopeHost, needConfig, func(r *doctorRun) (string, string) { return retiredEnvCheck(os.Getenv, r.status.EnvWarnings).row() }},
	{docChDaemonEnv, scopeCell, needConfig, func(r *doctorRun) (string, string) {
		return daemonEnvCheck(r.sockOK, r.status.EnvNames, r.status.PiModelsEnvRefs).row()
	}},
	{docChCommandPath, scopeCell, needConfig, commandPathCheck},
	{docChYaml, scopeCell, needMapping, func(r *doctorRun) (string, string) {
		st, detail, steps := workspaceYamlCheck(r.cfg.Mapping, r.yamlKeyDirs(), r.status.WorkflowsDir, r.sockOK)
		r.claudeSteps = steps
		return st, detail
	}},
	{docChStepTiers, scopeCell, needMapping, func(r *doctorRun) (string, string) { return stepTiersCatalogCheck(r) }},
	{docChClaude, scopeCell, needMapping, func(r *doctorRun) (string, string) {
		// the daemon's harness view (it may run `claude --version`) is
		// asked for only when some step actually runs on claude
		var hs map[string]HarnessStatus
		if len(r.claudeSteps) > 0 && r.sockOK {
			hs = probeDaemonHarnesses(r.cfg.DaemonSocket, r.profile)
		}
		return claudeHarnessCheck(r.claudeSteps, r.status.WorkflowsDir, r.sockOK, hs)
	}},
	{docChHarnessPrompts, scopeHost, needConfig, func(r *doctorRun) (string, string) {
		home, piDir, root := harnessPromptContext(r)
		return harnessPromptCheck(home, piDir, root, r.fixPrompts).row()
	}},
	{docChConcisePrompts, scopeHost, needConfig, func(r *doctorRun) (string, string) {
		home, piDir, root := harnessPromptContext(r)
		return concisePromptCheck(home, piDir, root, r.fixPrompts).row()
	}},
	{docChLanes, scopeCell, needMapping, workflowLanesCheck},
	{docChProjects, scopeCell, needAihub, projectsCheck},
	{docChAuth, scopeCell, needAihub, func(r *doctorRun) (string, string) { return r.auth.row() }},
}

// reloadCheck is the warn-only cli.toml hot-reload row (R13):
// a restart-only key changed by a reload is pending until the daemon
// restarts, and a flag-overridden key is reported too. It never fails —
// a staged restart-only change is intentional.
func reloadCheck(r *doctorRun) (string, string) {
	if !r.sockOK {
		return "skip", "not run: the daemon does not answer"
	}
	rel := r.status.Reload
	if rel == nil {
		return "skip", "not run: the running daemon reports no reload state (an older daemon?)"
	}
	var parts []string
	if len(rel.Pending) > 0 {
		parts = append(parts, "pending restart: "+strings.Join(rel.Pending, ", "))
	}
	if len(rel.Overridden) > 0 {
		parts = append(parts, "overridden by flag: "+strings.Join(rel.Overridden, ", "))
	}
	if len(parts) == 0 {
		return "pass", "no restart-only key is pending"
	}
	return "warn", strings.Join(parts, "; ") + " — apply a pending change with `pf ops shutdown` then `pf daemon ensure`"
}

// retiredHarnessEnv are the POLYFORGE_* variables decision 2026-10-16 G2
// stopped reading, with the [daemon] key that replaces each.
var retiredHarnessEnv = []struct{ env, key string }{
	{"POLYFORGE_HARNESS_ROOT", "harness_root"},
	{"POLYFORGE_OPERATOR_AGENT_DIR", "operator_agent_dir"},
}

// retiredEnvCheck warns when a retired harness variable is set in this
// shell, or the daemon reported one set in ITS environment to a value
// differing from what it resolved: the variable is no longer read, so
// harness state would move silently.
func retiredEnvCheck(getenv func(string) string, daemonWarnings []string) doctorCheck {
	c := doctorCheck{Name: docChEnv, Status: "pass", Detail: "no retired POLYFORGE_* harness variable in effect"}
	var notes []string
	for _, v := range retiredHarnessEnv {
		if val := getenv(v.env); val != "" {
			notes = append(notes, fmt.Sprintf("%s=%s is set in this shell but no longer read — set [daemon] %s = %q in cli.toml instead and unset it", v.env, val, v.key, val))
		}
	}
	for _, w := range daemonWarnings {
		notes = append(notes, "daemon: "+w)
	}
	if len(notes) > 0 {
		c.Status, c.Detail = "warn", strings.Join(notes, "; ")
	}
	return c
}

// daemonEnvCheck (env hygiene) judges the RUNNING daemon's environment
// by the names GET /status reports (never values): any ANTHROPIC_* or
// other credential-looking name outside the `pf daemon ensure`
// allow-list (supervisor/env.go) means the daemon was started from a
// polluted environment — restart it clean. It also warns when the pi
// step agent's models.json interpolates a variable (`$NAME`) outside the
// allow-list: pi steps would never see it.
func daemonEnvCheck(daemonUp bool, names, piModelsRefs []string) doctorCheck {
	c := doctorCheck{Name: docChDaemonEnv, Status: "skip"}
	switch {
	case !daemonUp:
		c.Detail = "not run: the daemon does not answer"
		return c
	case len(names) == 0:
		c.Detail = "not run: the daemon reports no environment names (an older daemon?)"
		return c
	}
	home, _ := os.UserHomeDir()
	var notes []string
	if bad := supervisor.SuspectDaemonEnv(names); len(bad) > 0 {
		notes = append(notes, "the daemon's environment carries "+strings.Join(bad, ", ")+
			" (names only; outside the `pf daemon ensure` allow-list) — restart it clean (graceful; running jobs are checkpointed first): "+ensureFixCommand(home))
	}
	var unseen []string
	for _, r := range piModelsRefs {
		if !supervisor.DaemonEnvAllowed(r) {
			unseen = append(unseen, "$"+r)
		}
	}
	if len(unseen) > 0 {
		notes = append(notes, "the pi step agent's models.json references "+strings.Join(unseen, ", ")+
			" (names only), which no `pf daemon ensure`-started daemon carries, so pi steps cannot resolve it — put the key in the operator agent dir's auth.json (pi /login) or as a literal in models.json")
	}
	if len(notes) > 0 {
		c.Status, c.Detail = "warn", strings.Join(notes, "; ")
	} else {
		c.Status, c.Detail = "pass", "the daemon's environment carries no ANTHROPIC_* and no credential-looking name outside the ensure allow-list"
	}
	return c
}

var cmdDoctor = &Command{
	Name:         "doctor",
	Group:        GroupDiag,
	Summary:      "Check this daemon's health: config, workspace mapping and layout, connectivity, harness setup",
	Usage:        "pf doctor [--harness] [--prune-scratch] [--prune-capsules] [--prune-rebuildables] [--prune-chat-state] [--fix-harness-prompts] [--fix-install-layout] [--json]",
	NoConfigLoad: true,
	Setup: func(fs *flag.FlagSet) {
		fs.Bool("harness", false, "run only the harness checks (statusLine leftover, pi package, install layout, v1 leftovers, retired chat state)")
		fs.Bool("prune-scratch", false, "remove the mapped workspaces' stale scratch batches (raw/ past 3 days, tasks/ and sessions/ past 14 days); entries outside the categories are only ever reported (default: report only)")
		fs.Bool("prune-capsules", false, "slim wrapped work items' capsules (live or set aside) to artifacts/ + capsule.json, and remove the external git dirs and set-aside scenes of failed/canceled ones, untouched for more than 14 days (default: report them only; never while the daemon is down)")
		fs.Bool("prune-rebuildables", false, "remove the rebuildable build products the mapped repositories declare (.polyforge/capsule-gc.conf) from the capsules of terminal work items (wrapped, failed or canceled, live or set aside) no daemon job holds, without waiting for the 14-day retention — only all-ignored directories with no tracked or untracked-not-ignored content and no nested repository; artifacts/, capsule.json, git state and local commits are never touched (default: report them only; never while the daemon is down)")
		fs.Bool("prune-chat-state", false, "delete the retired chat-subscription state (chats.json, chat-subs.json, chat-status/ and the old watcher's runtime files; default: report them only)")
		fs.Bool("fix-harness-prompts", false, "append the native-SVG diagram-guidance block and the concise-output guidance block to each installed harness's existing context file that lacks them — legacy mermaid-only guidance included, left as it is (append-only, idempotent; never creates a file; default: report only)")
		fs.Bool("fix-install-layout", false, "link ~/.claude/skills/polyforge to the installed release's skill when it is missing or links elsewhere — only that one entry; idempotent, a no-op when the link is already correct; never removes a copied directory and never installs pf or a release (no release: re-run tools/install.sh); default: report only")
	},
	Run: func(ctx *Context, fs *flag.FlagSet, args []string) error {
		if len(args) != 0 {
			return fmt.Errorf("doctor: unexpected arguments %v", args)
		}
		if boolFlag(fs, "harness") && boolFlag(fs, "fix-harness-prompts") {
			return fmt.Errorf("doctor: --fix-harness-prompts cannot be combined with --harness (the harness guidance rows run only in the full report)")
		}
		if boolFlag(fs, "harness") && boolFlag(fs, "fix-install-layout") {
			return fmt.Errorf("doctor: --fix-install-layout cannot be combined with --harness (the --harness projection tools/install.sh runs is read-only)")
		}
		if boolFlag(fs, "harness") && boolFlag(fs, "prune-chat-state") {
			return fmt.Errorf("doctor: --prune-chat-state cannot be combined with --harness (the --harness projection tools/install.sh runs is read-only)")
		}
		if boolFlag(fs, "harness") && boolFlag(fs, "prune-rebuildables") {
			return fmt.Errorf("doctor: --prune-rebuildables cannot be combined with --harness (the --harness projection tools/install.sh runs is read-only)")
		}
		checks := harnessDisplayChecks(boolFlag(fs, "fix-install-layout"), boolFlag(fs, "prune-chat-state"))
		var sections []doctorSection
		var cells map[string]doctorCellHarnesses
		if !boolFlag(fs, "harness") {
			var ladder []doctorCheck
			ladder, sections, cells = runDoctorChecks(ctx, boolFlag(fs, "prune-scratch"), boolFlag(fs, "prune-capsules"), boolFlag(fs, "prune-rebuildables"), boolFlag(fs, "fix-harness-prompts"))
			checks = append(ladder, checks...)
			for i := range sections {
				checks = append(checks, sections[i].Checks...)
			}
		}
		rep := doctorReport{Checks: checks, sections: sections, Cells: cells}
		fails := countFails(rep)
		rep.OK = fails == 0
		if ctx.JSON {
			b, err := json.Marshal(rep)
			if err != nil {
				return err
			}
			ctx.Out(b)
		} else {
			// a named Cell's rows print under a header naming the Cell and
			// its file; the default Cell's section — the full report of
			// old — carries no header
			files := map[string]string{}
			for _, s := range rep.sections {
				files[s.Profile] = s.Path
			}
			headed := map[string]bool{}
			for _, c := range rep.Checks {
				if path, ok := files[c.Cell]; ok && !headed[c.Cell] {
					headed[c.Cell] = true
					fmt.Fprintf(ctx.Stdout, "== Cell %s: %s ==\n", c.Cell, path)
				}
				fmt.Fprintf(ctx.Stdout, "%-6s %s  %s\n", c.Status, c.Name, c.Detail)
			}
			fmt.Fprintf(ctx.Stdout, "\nok: %t\n", rep.OK)
		}
		// Exit-code semantics are the report's: 0 all-pass, 1 any-fail
		// (renderError prints the one-line verdict).
		if fails > 0 {
			return fmt.Errorf("doctor: %d check(s) failed — see the report above", fails)
		}
		return nil
	},
}

// countFails counts the failing checks of a report.
func countFails(rep doctorReport) int {
	n := 0
	for _, c := range rep.Checks {
		if c.Status == "fail" {
			n++
		}
	}
	return n
}

// runDoctorChecks runs the config check, the Host-level rows and the
// default Cell's ladder (the full report of old, byte for byte), then
// answers each named Cell's section. pruneScratch lets the scratch
// check remove the stale entries it would otherwise report;
// pruneCapsules does the same for the capsule retention check;
// pruneRebuildables does the same for the rebuildable artifacts check;
// fixPrompts lets the harness diagram guidance check append its block.
func runDoctorChecks(ctx *Context, pruneScratch, pruneCapsules, pruneRebuildables, fixPrompts bool) ([]doctorCheck, []doctorSection, map[string]doctorCellHarnesses) {
	cfg, err := LoadConfig(ctx.ConfigPath)
	if err != nil {
		checks := []doctorCheck{{Name: docChConfig, Status: "fail", Detail: err.Error() + " — see the install docs for the migration steps"}}
		for _, d := range doctorChecks {
			checks = append(checks, doctorCheck{Name: d.name, Status: "skip", Detail: "config-dependent check not run: the config could not be loaded"})
		}
		return checks, nil, nil
	}
	// the named Cells come from the disk set (LoadHostSet: no environment
	// overlay — a Cell's connection lives in its file), so the doctor
	// works with the daemon down; the Host-level probes keep the
	// env-overlaid config (the socket resolution the fixtures and
	// PF_DAEMON_SOCKET rely on).
	set, err := LoadHostSet(ctx.ConfigPath)
	if err != nil {
		checks := []doctorCheck{{Name: docChConfig, Status: "fail", Detail: err.Error() + " — see the install docs for the migration steps"}}
		for _, d := range doctorChecks {
			checks = append(checks, doctorCheck{Name: d.name, Status: "skip", Detail: "config-dependent check not run: the config could not be loaded"})
		}
		return checks, nil, nil
	}
	where := ctx.ConfigPath
	if where == "" {
		where = DefaultConfigPath()
	}
	// the mapping row judges the whole machine: any Cell with a mapping
	// (the Host file's, or a valid named Cell's) keeps a mapping-less
	// Cell a warn — the same fact `pf daemon ensure` gates on (Q2=c)
	anyMapped := !set.Host.Mapping.Empty()
	for _, cc := range set.Cells {
		if cc.Invalid == "" && !cc.Cfg.Mapping.Empty() {
			anyMapped = true
		}
	}
	checks := []doctorCheck{{Name: docChConfig, Cell: cellcfg.DefaultProfile, Status: "pass", Detail: "loaded from " + where}}
	// one directory may be a workspace of several Cells (polyforge#291):
	// its directory-level findings are judged once, in the first Cell of
	// the report that maps it
	dirs, firstCell := dirProjects(set), map[string]string{}
	claimDirs := func(profile string, m *mapping.Plan) {
		for _, ws := range m.Workspaces() {
			if d := cellcfg.ResolvePath(ws); firstCell[d] == "" {
				firstCell[d] = profile
			}
		}
	}
	claimDirs(cellcfg.DefaultProfile, cfg.Mapping)
	for _, cc := range set.Cells {
		if cc.Invalid == "" {
			claimDirs(cc.Profile, cc.Cfg.Mapping)
		}
	}

	r := &doctorRun{cell: cellcfg.DefaultProfile, cellPath: where, cfg: cfg, anyMapped: anyMapped, prune: pruneScratch, pruneCapsules: pruneCapsules, pruneRebuildables: pruneRebuildables, fixPrompts: fixPrompts, dirs: dirs, firstCell: firstCell}
	for _, ws := range cfg.Mapping.Workspaces() {
		if st, err := os.Stat(ws); err == nil && st.IsDir() {
			r.present = append(r.present, ws)
		} else {
			r.missing = append(r.missing, ws)
		}
	}
	r.sockOK, r.sockMsg, r.status = probeDaemonSocket(cfg.DaemonSocket)
	r.containerSupervised = containerSupervisedDaemon(r.sockOK, r.status.EnvNames)
	r.reachOK, r.reachMsg = probeServerReach(cfg.DaemonSocket, r.sockOK, r.profile)

	for _, d := range doctorChecks {
		c := doctorCheck{Name: d.name, Status: "skip"}
		switch {
		case d.need == needAihub && !r.reachOK:
			c.Detail = "not run: " + r.reachMsg
		case d.need >= needMapping && cfg.Mapping.Empty():
			c.Detail = "not run: the mapping is absent"
		default:
			c.Status, c.Detail = d.run(r)
		}
		if d.scope == scopeCell {
			c.Cell = r.cell
		}
		checks = append(checks, c)
	}

	// each named Cell: one section — its config row, then its Cell-level
	// rows, every daemon read carrying its X-PF-Profile. An invalid Cell
	// (a parse refusal, an incomplete connection, a conflict) fails its
	// config row and skips the rest, exactly like an unloadable Host
	// file.
	var sections []doctorSection
	for _, cc := range set.Cells {
		sec := doctorSection{Profile: cc.Profile, Path: cc.Path}
		row := func(status, detail string) doctorCheck {
			return doctorCheck{Name: docChConfig, Cell: cc.Profile, Status: status, Detail: detail}
		}
		if cc.Invalid != "" {
			sec.Checks = append(sec.Checks, row("fail", cc.Invalid+" — see the install docs for the migration steps"))
			for _, d := range doctorChecks {
				if d.scope != scopeCell {
					continue
				}
				sec.Checks = append(sec.Checks, doctorCheck{Name: d.name, Cell: cc.Profile, Status: "skip", Detail: "config-dependent check not run: the Cell's config could not be loaded"})
			}
			sections = append(sections, sec)
			continue
		}
		rr := &doctorRun{cell: cc.Profile, profile: cc.Profile, cellPath: cc.Path, cfg: cc.Cfg, anyMapped: anyMapped,
			prune: pruneScratch, pruneCapsules: pruneCapsules, pruneRebuildables: pruneRebuildables, fixPrompts: fixPrompts, dirs: dirs, firstCell: firstCell}
		// the Cell file's socket is the Host file's own value (LoadCellFile
		// copies it without the environment overlay); every read of this
		// Cell dials the socket the invocation resolved (PF_DAEMON_SOCKET /
		// --socket, polyforge#20 review r1#2), exactly like the Host-level
		// probes above
		rr.cfg.DaemonSocket = cfg.DaemonSocket
		for _, ws := range cc.Cfg.Mapping.Workspaces() {
			if st, err := os.Stat(ws); err == nil && st.IsDir() {
				rr.present = append(rr.present, ws)
			} else {
				rr.missing = append(rr.missing, ws)
			}
		}
		rr.sockOK, rr.sockMsg, rr.status = probeCellStatus(cfg.DaemonSocket, cc.Profile)
		rr.reachOK, rr.reachMsg = probeServerReach(cfg.DaemonSocket, rr.sockOK, rr.profile)
		// the Cell's own probe says why it does not answer (its file may
		// exist while the Host has not loaded it — starting the daemon
		// would not fix that); the reach-dependent skip rows show it
		if !rr.sockOK {
			rr.reachMsg = rr.sockMsg
		}
		sec.Checks = append(sec.Checks, row("pass", "loaded from "+cc.Path))
		for _, d := range doctorChecks {
			if d.scope != scopeCell {
				continue
			}
			c := doctorCheck{Name: d.name, Cell: cc.Profile, Status: "skip"}
			switch {
			case d.need == needAihub && !rr.reachOK:
				c.Detail = "not run: " + rr.reachMsg
			case d.need >= needMapping && rr.cfg.Mapping.Empty():
				c.Detail = "not run: the mapping is absent"
			default:
				c.Status, c.Detail = d.run(rr)
			}
			sec.Checks = append(sec.Checks, c)
		}
		sections = append(sections, sec)
	}
	// the per-Cell structured harnesses facts (85a2 AC2): every Cell is
	// probed the same way, claude steps or none, the daemon's own view
	// through that Cell's profile header
	return checks, sections, doctorCellsHarnessFacts(cfg, set)
}

// mappingCheck runs the SHARED mapping/workspace validator (the same one
// daemon startup and `pf config` use) and judges the mapping row
// machine-wide (polyforge#20, Q2=c): a Cell without a mapping is unbound
// (polyforge#286) and warns — its reads are served, it executes no work
// item, and another Cell's mapping keeps `pf daemon ensure` starting —
// while any Cell of the machine has one; a machine whose every Cell lacks
// a mapping fails with the fresh-template shape guidance, exactly as
// before (and as `pf daemon ensure` refuses).
func mappingCheck(r *doctorRun) (string, string) {
	if r.cfg.Mapping.Empty() {
		if r.anyMapped {
			return "warn", "unbound: no [workspace] mapping in this Cell — its reads are served, it executes no work item (its execution plane is closed); another Cell of this machine has a mapping, so `pf daemon ensure` still starts — bind one with `pf config set '[workspace.\"<path>\"]' projects=...` to open it"
		}
		return "fail", "no [workspace] mapping is configured — add at least one [workspace.\"<path>\"] section with a projects list; " + extensionsPointer
	}
	if err := ValidateMappingForDaemon(r.cfg); err != nil {
		return "fail", err.Error() + "; " + extensionsPointer
	}
	return "pass", fmt.Sprintf("%d workspace(s) mapping %d project(s)", len(r.cfg.Mapping.Workspaces()), len(r.cfg.Mapping.Projects()))
}

// projectsCheck reads every mapped project's ready queue from aihub — the
// project-scoped read the daemon's auto-pull uses, open to any project
// member (GET /projects/{id} is admin-only, so a member's key would 403
// there) — and judges auth from the same reads into r.auth: a 401/403
// fails it, any successful read proves it. aihub answers 404 both for an
// unknown project and for one the key's user is not a member of.
func projectsCheck(r *doctorRun) (string, string) {
	client := newProxyClient(r.cfg.DaemonSocket, r.profile)
	var fails []string
	denied, proven := false, false
	for _, project := range r.cfg.Mapping.Projects() {
		ws, _ := r.cfg.Mapping.WorkspaceFor(project)
		_, err := client.Queue(project)
		if err == nil {
			proven = true
			continue
		}
		var ae *api.Error
		if errors.As(err, &ae) {
			switch ae.HTTPStatus() {
			case 401, 403:
				denied = true
			case 404:
				fails = append(fails, fmt.Sprintf("project %q (workspace %s) is unknown to aihub, or this api key's user is not a member of it: %s", project, ws, ae.Error()))
				continue
			}
		}
		fails = append(fails, fmt.Sprintf("project %q (workspace %s): %v", project, ws, err))
	}
	switch {
	case denied:
		r.auth = doctorCheck{Status: "fail", Detail: "aihub rejected the credential with a 401/403 answer — fix the api key (config api_key in " + r.cellPath + ")"}
	case proven:
		r.auth = doctorCheck{Status: "pass", Detail: "the api key got past aihub's auth boundary (the project read answered)"}
	default:
		r.auth = doctorCheck{Status: "skip", Detail: "not proven: the aihub project read failed for another reason"}
	}
	if len(fails) > 0 {
		return "fail", strings.Join(fails, "; ")
	}
	return "pass", fmt.Sprintf("all %d mapped project(s) are known to aihub", len(r.cfg.Mapping.Projects()))
}

func passOrFail(ok bool) string {
	if ok {
		return "pass"
	}
	return "fail"
}

// probeServerReach asks the named Cell's AIHub through the daemon's
// data-plane proxy (the CLI never dials a Hub itself; "" is the default
// Cell's route, exactly the daemon's own convention). With the daemon
// down the Hub-dependent checks are skipped, never failed: local repair
// keeps working.
func probeServerReach(sock string, daemonUp bool, profile string) (bool, string) {
	name := profile
	if name == "" {
		name = cellcfg.DefaultProfile
	}
	if !daemonUp {
		return false, "the daemon does not answer — the Hub-dependent checks go through it (start it with `pf daemon ensure`)"
	}
	c := newProxyClient(sock, profile)
	c.HTTP.Timeout = 5 * time.Second
	_, err := c.ListProjects(false)
	var ae *api.Error
	switch {
	case err == nil:
		return true, fmt.Sprintf("the %s Cell's aihub answered through the daemon", name)
	case errors.As(err, &ae) && ae.Code != api.ErrDaemonHubUnavailable && ae.Code != api.ErrDaemonGone:
		return true, fmt.Sprintf("the %s Cell's aihub answered through the daemon (%s)", name, ae.Code)
	}
	return false, fmt.Sprintf("the %s Cell's aihub is unreachable through the daemon: %v", name, err)
}

// probeCellStatus reads one named Cell's own GET /status (the
// X-PF-Profile header routes it); it gates that Cell's daemon-sourced
// rows, never the Host-level socket row.
func probeCellStatus(sock, profile string) (bool, string, StatusResponse) {
	c := NewDaemonClient(sock)
	c.Profile = profile
	c.HTTP.Timeout = 5 * time.Second
	var st StatusResponse
	raw, err := c.Status()
	if err != nil {
		return false, fmt.Sprintf("the daemon does not answer for the Cell %s (its file exists but the Host has not loaded it — `pf cell list` shows what it serves; or the daemon is down): %v", profile, err), st
	}
	_ = json.Unmarshal(raw, &st)
	return true, fmt.Sprintf("the daemon answers for the Cell %s (daemon %s)", profile, st.MachineID), st
}

// probeDaemonSocket dials the daemon's UDS face and asks GET /status;
// it also answers the parsed status (zero when unreachable).
func probeDaemonSocket(sock string) (bool, string, StatusResponse) {
	st, err := daemonStatus(sock, 5*time.Second, false)
	if err != nil {
		return false, fmt.Sprintf("daemon socket %s does not answer GET /status: %v — the daemon is not running: start it with `pf daemon ensure` (it starts the supervised restart loop)", sock, err), st
	}
	return true, fmt.Sprintf("daemon socket %s answers (daemon %s)", sock, st.MachineID), st
}

// probeDaemonHarnesses asks GET /status?harnesses=1 — the daemon's view
// of the step harness binaries of the named Cell ("" = the default
// Cell; nil when it does not answer or is too old to report it).
func probeDaemonHarnesses(sock, profile string) map[string]HarnessStatus {
	st, _ := daemonStatusProfile(sock, 15*time.Second, true, profile)
	return st.Harnesses
}

func daemonStatus(sock string, timeout time.Duration, harnesses bool) (StatusResponse, error) {
	return daemonStatusProfile(sock, timeout, harnesses, "")
}

// daemonStatusProfile is daemonStatus with a Cell's profile header on
// the request.
func daemonStatusProfile(sock string, timeout time.Duration, harnesses bool, profile string) (StatusResponse, error) {
	c := NewDaemonClient(sock)
	c.HTTP.Timeout = timeout
	c.Profile = profile
	status := c.Status
	if harnesses {
		status = c.StatusWithHarnesses
	}
	var st StatusResponse
	raw, err := status()
	if err == nil {
		_ = json.Unmarshal(raw, &st)
	}
	return st, err
}

// workspaceYamlCheck loads every mapped workspace's .polyforge.yaml and
// the daemon's installed bundles the way a claim does (the refusal it
// would meet, DAEMON-414, surfaced before any claim); each workspace's
// steps resolve over its own lane set (the built-in lanes and its user
// lanes, whose defects are the `workflow lanes` row's). A per-step key
// that names no step of a lane of the workspace's set — the retired
// `verify-judge` among them — is stale: it governs nothing and is a warn
// naming the key and the rewrite; a project param value
// (steps.<project>.<step>.params.<name>) no lane of the set declares for
// its step is a warn of its own, naming the param. Without the daemon's workflows dir the
// per-step keys cannot be judged: a yaml that otherwise loads is a warn,
// never a pass. A project key no Cell of the machine maps in that
// directory governs nothing and is a warn too (dirs: dirProjects —
// polyforge#291 D2, the claim no longer refuses it; a directory dirs
// does not carry is not judged here). It also answers every step with a `claude:` candidate (the
// "harness claude" check's subject).
func workspaceYamlCheck(m *mapping.Plan, dirs map[string][]string, workflowsDir string, daemonUp bool) (string, string, []workspace.StepResolution) {
	var fails []string
	var claudeSteps []workspace.StepResolution
	_, bad, _ := workspace.Bundles(workflow.LaneSet{Builtin: workflowsDir}, "")
	var badBundles []string
	for name, err := range bad {
		badBundles = append(badBundles, fmt.Sprintf("bundle %s: %v", name, err))
	}
	sort.Strings(badBundles)
	present, withSteps := 0, 0
	var stale, staleParams, unjudged, placeholders, unmappedKeys []string
	for _, ws := range m.Workspaces() {
		_, serr := os.Stat(workspace.PathFor(ws))
		if serr == nil {
			present++
		}
		cfg, err := workspace.Load(ws)
		if err != nil {
			fails = append(fails, err.Error())
			continue
		}
		if mapped, judged := dirs[cellcfg.ResolvePath(ws)]; judged {
			for _, p := range unmappedProjectKeys(cfg, mapped) {
				unmappedKeys = append(unmappedKeys, fmt.Sprintf("%s: %s", workspace.PathFor(ws), p))
			}
		}
		if cfg != nil && len(cfg.Models) > 0 {
			withSteps++
		}
		if workflowsDir == "" {
			continue
		}
		set := workflow.ForWorkspace(workflowsDir, ws)
		keys, err := workspace.StaleKeys(cfg, set)
		var ule *workflow.UserLanesError
		switch {
		case errors.As(err, &ule):
			// only the workspace's user lanes are unknown: the built-in
			// lanes still answer (a claim on one runs), but a key no
			// built-in lane carries may name a user lane's step
			unjudged = append(unjudged, fmt.Sprintf("%s: its step keys are not judged — %v (the `workflow lanes` row)", workspace.PathFor(ws), err))
		case err != nil:
			fails = append(fails, fmt.Sprintf("%s: the installed workflows are unreadable, so the step keys cannot be checked: %v", workspace.PathFor(ws), err))
			continue
		}
		for _, k := range keys {
			// a steps.<project>.<step>.params.<name> key names a step that
			// exists; what no lane declares is the param (polyforge#78)
			if parts := strings.SplitN(k, ".", 5); len(parts) == 5 && parts[3] == "params" {
				staleParams = append(staleParams, workspace.PathFor(ws)+": "+k)
				continue
			}
			stale = append(stale, workspace.PathFor(ws)+": "+k)
		}
		bundles, _, _ := workspace.Bundles(set, "")
		bundleNames := slices.Sorted(maps.Keys(bundles))
		for _, project := range m.ProjectsOf(ws) {
			for _, name := range bundleNames {
				for _, r := range workspace.ResolveSteps(name, bundles[name], cfg, project, nil) {
					hs, herr := r.Harnesses()
					if herr != nil {
						fails = append(fails, herr.Error())
						continue
					}
					if slices.Contains(hs, harness.Claude) {
						claudeSteps = append(claudeSteps, r)
					}
					if len(r.Models) > 0 && workspace.IsPlaceholder(r.Models[0]) {
						placeholders = append(placeholders, fmt.Sprintf("%s/%s/%s → %s (%s)", r.Project, r.Bundle, r.Step, r.Models[0], r.ModelsFrom))
					}
				}
			}
		}
	}
	var parts []string
	if len(fails) > 0 {
		parts = append(parts, strings.Join(fails, "; ")+" — a claim of these projects is refused (DAEMON-414) until fixed")
	}
	if len(badBundles) > 0 {
		parts = append(parts, strings.Join(badBundles, "; ")+" — a claim of a work item on such a bundle is refused until it is fixed")
	}
	staleNote := ""
	if len(stale) > 0 {
		staleNote = fmt.Sprintf("%d stale key(s) name no step of an installed lane and govern nothing: %s — rename or delete each (%s)", len(stale), strings.Join(stale, ", "), workspace.StaleKeyHint)
	}
	if len(staleParams) > 0 {
		if staleNote != "" {
			staleNote += "; "
		}
		staleNote += fmt.Sprintf("%d param value(s) set a param no lane of the set declares for its step and govern nothing: %s — declare the param in the lane's step entry (params) or delete each", len(staleParams), strings.Join(staleParams, ", "))
	}
	if len(unmappedKeys) > 0 {
		if staleNote != "" {
			staleNote += "; "
		}
		staleNote += fmt.Sprintf("%d project key(s) name a project no Cell of this machine maps in that directory and govern nothing: %s — map the project there in a Cell's [workspace] section or delete its keys", len(unmappedKeys), strings.Join(unmappedKeys, ", "))
	}
	if len(unjudged) > 0 {
		if staleNote != "" {
			staleNote += "; "
		}
		staleNote += strings.Join(unjudged, "; ")
	}
	if len(placeholders) > 0 {
		if staleNote != "" {
			staleNote += "; "
		}
		staleNote += fmt.Sprintf("%d step(s) would run on a placeholder model no gateway serves (the first resolved candidate is `%s…`): %s — set steps.<project>.default.models (or the step's key) in the workspace yaml",
			len(placeholders), workspace.PlaceholderPrefix, strings.Join(capRows(placeholders), ", "))
	}
	switch {
	case len(parts) > 0:
		if staleNote != "" {
			parts = append(parts, staleNote)
		}
		return "fail", strings.Join(parts, "; ") + "; " + extensionsPointer, claudeSteps
	case staleNote != "":
		return "warn", fmt.Sprintf("%d %s file(s) load; %s", present, workspace.FileName, staleNote), claudeSteps
	case present == 0 && workflowsDir != "":
		return "pass", "no mapped workspace carries a " + workspace.FileName + "; every installed bundle's candidates name their harness", claudeSteps
	case present == 0:
		return "pass", "no mapped workspace carries a " + workspace.FileName, claudeSteps
	case workflowsDir == "" && withSteps == 0:
		return "pass", fmt.Sprintf("%d %s file(s) load and declare no per-step keys", present, workspace.FileName), claudeSteps
	case workflowsDir == "" && !daemonUp:
		return "warn", fmt.Sprintf("%d %s file(s) parse, but the per-step keys are unchecked: the daemon is unreachable, so its workflows dir is unknown", present, workspace.FileName), claudeSteps
	case workflowsDir == "":
		return "warn", fmt.Sprintf("%d %s file(s) parse, but the per-step keys are unchecked: the daemon reported no workflows dir (an older daemon?)", present, workspace.FileName), claudeSteps
	}
	return "pass", fmt.Sprintf("%d %s file(s) load; every per-step key is a step id of %s and every candidate names its harness", present, workspace.FileName, workflowsDir), claudeSteps
}

// claudeHarnessCheck judges the Claude Code CLI the daemon would run for
// the steps with a `claude:` candidate, from the facts the daemon
// reports (binary, `claude --version`, set/unset only). The credential
// judgment keys on the operator's ~/.claude the steps run on
// (polyforge#292): a credential in its settings.json env block or its
// OAuth login; the settings warnings render as reported.
func claudeHarnessCheck(steps []workspace.StepResolution, workflowsDir string, daemonUp bool, hs map[string]HarnessStatus) (string, string) {
	if len(steps) == 0 {
		if workflowsDir == "" {
			return "pass", "no claude CLI needed as far as can be judged: the daemon's workflows are unknown, so only the workspace yaml was read"
		}
		return "pass", "no claude CLI needed: no resolved candidate is claude:… (every step runs on pi)"
	}
	var rows []string
	for i, r := range steps {
		if i == 12 {
			rows = append(rows, fmt.Sprintf("… %d more", len(steps)-i))
			break
		}
		rows = append(rows, fmt.Sprintf("%s/%s/%s: [%s] (%s)", r.Project, r.Bundle, r.Step, strings.Join(r.Models, ", "), r.ModelsFrom))
	}
	table := fmt.Sprintf("%d step(s) have claude candidates: %s", len(steps), strings.Join(rows, "; "))
	if !daemonUp {
		return "skip", table + " — the CLI is unchecked: the daemon is unreachable"
	}
	h, ok := hs[harness.Claude]
	if !ok {
		return "warn", table + " — the CLI is unchecked: the daemon reported no harness status (an older daemon?)"
	}
	if !h.Found {
		return "fail", fmt.Sprintf("%s — the claude binary %q does not resolve on the daemon's PATH: install Claude Code (logged in by a human) or set cli.toml claude_bin; %s", table, h.Bin, extensionsPointer)
	}
	status := "pass"
	var notes []string
	warn := func(n string) {
		status = "warn"
		notes = append(notes, n)
	}
	switch {
	case h.VersionError != "":
		warn("version unknown (" + h.VersionError + ")")
	case !h.Verified:
		min := h.MinVersion
		if min == "" {
			min = "the verified minimum"
		}
		warn(fmt.Sprintf("version %s is older than %s or unparsable (the adapter's argv/stream contract is verified from that version on)", h.Version, min))
	}
	// claude steps run on the operator's ~/.claude and strip every
	// inherited ANTHROPIC_*, so their credential is that dir's: a key in
	// its settings.json env block or its OAuth login; the daemon's own
	// variables are reported, never counted. The three env keys are the
	// account page's three write kinds (85a2, the 2026-11-19 Q3
	// revision): the setup-token mint (CLAUDE_CODE_OAUTH_TOKEN), the API
	// key and the gateway pair.
	envCredential := h.SettingsEnv["ANTHROPIC_AUTH_TOKEN"] == "set" || h.SettingsEnv["ANTHROPIC_API_KEY"] == "set" || h.SettingsEnv["CLAUDE_CODE_OAUTH_TOKEN"] == "set"
	if !envCredential && h.CredentialsFile != "present" {
		root := cmp.Or(h.ConfigRoot, "~/.claude")
		warn("no credential found in " + root + " — claude steps run on the operator's Claude config and use its credential (they do not inherit the daemon's ANTHROPIC_*): neither its settings.json env block carries ANTHROPIC_AUTH_TOKEN, ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN nor is an OAuth login (.credentials.json) there; run `claude login` as the daemon's user, or set the env block through Pi Web's account page or by hand (ANTHROPIC_AUTH_TOKEN + optional ANTHROPIC_BASE_URL as the gateway pair, ANTHROPIC_API_KEY, or a CLAUDE_CODE_OAUTH_TOKEN minted by `claude setup-token`); a macOS login lives in the Keychain, which this check cannot see — `claude auth status` tells")
	}
	if h.SettingsWarning != "" {
		warn(h.SettingsWarning)
	}
	detail := fmt.Sprintf("%s — %s %s at %s; daemon env (claude steps do not inherit it): ANTHROPIC_AUTH_TOKEN %s, ANTHROPIC_API_KEY %s, ANTHROPIC_BASE_URL %s%s; background tasks %s",
		table, h.Bin, h.Version, h.Path, h.AuthTokenEnv, h.APIKeyEnv, h.BaseURLEnv, settingsFacts(h), h.BackgroundTasks)
	if len(notes) > 0 {
		detail += " — " + strings.Join(notes, "; ")
	}
	return status, detail
}

// settingsFacts renders the claude status facts: the harness dirs, the
// operator's OAuth login, and its settings.json facts — env key facts
// (set|unset, never values) and permission rule counts.
func settingsFacts(h HarnessStatus) string {
	var parts []string
	if len(h.HarnessDirs) > 0 {
		var rows []string
		for _, d := range [][2]string{{"step_agent", "step agent dir"}, {"step_agent_sessions", "step agent sessions"}, {"claude_config", "operator claude dir " + cmp.Or(h.ConfigRoot, "~/.claude")}} {
			if dir, ok := h.HarnessDirs[d[0]]; ok {
				state := " present"
				if !dir.Exists {
					state = " missing"
				}
				rows = append(rows, d[1]+state)
			}
		}
		parts = append(parts, "harness dirs: "+strings.Join(rows, ", "))
	}
	if h.CredentialsFile != "" {
		parts = append(parts, "OAuth login (.credentials.json) "+h.CredentialsFile)
	}
	if len(h.SettingsEnv) > 0 {
		var rows []string
		for _, k := range []string{"ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR", "BASH_DEFAULT_TIMEOUT_MS", "BASH_MAX_TIMEOUT_MS"} {
			if v, ok := h.SettingsEnv[k]; ok {
				rows = append(rows, k+" "+v)
			}
		}
		parts = append(parts, "settings.json env: "+strings.Join(rows, ", "))
	}
	if h.SettingsPermissions != nil {
		parts = append(parts, fmt.Sprintf("settings.json permissions: deny %d, ask %d (a claude step's matching tool call is refused)", h.SettingsPermissions["deny"], h.SettingsPermissions["ask"]))
	}
	if len(parts) == 0 {
		return ""
	}
	return "; " + strings.Join(parts, "; ")
}
