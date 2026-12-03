package cli

// verbs_workflow_check.go: `pf [--json] workflows check <lane-dir>
// [--scenarios <dir>] [--cwd <dir>]` — the authoring lint of a custom lane
// (polyforge#286, dev.28 workflow management). Its rules are stricter than
// the workflow contract and only lint: they never change how pf loads or
// claims any lane. Its codes (WFL-*) are outside the contract; its report
// is `pf workflows validate`'s shape with a severity and a rule per
// finding and a review list per lane — every script the lane carries
// (path, sha256, the steps that reference it: a custom lane may carry
// scripts/*.py, and a person reads each in full before it is published)
// and every high-risk key. An error-level finding exits 1.
//
// The lane directory is judged like validate judges it (loadLaneDir); a
// lane the loader refuses is one WFL-100 and nothing else. The rules (the
// workflow-management design's static checks S4–S8 and S10):
//
//   - S4 rewind bounds: the bound max_rewinds puts on the longest rewind
//     range, overlapping ranges, a gate without on_fail, on_fail under a
//     zero budget;
//   - S5 reachability: a lane whose every step may be skipped;
//   - S6 acceptance carriers: each test scenario (--scenarios, else the
//     lane's tests/) is a valid scenario of the lane, and on a lane that
//     requires acceptance each criterion of its sample work item names a
//     step of the lane that runs in the first round as its carrier;
//   - S7 models on this machine: every step resolves to a model that is
//     no placeholder — through the Host [step_tiers] catalog (its tier
//     row, else its default row), the --cwd workspace's yaml or a lane
//     list of real models — not to the lane's placeholders or to nothing;
//   - S8 lane-wide notes: exclusive, a merge-class step with no protected
//     stop before it;
//   - S10 authoring safety: no epic keys, every step budgeted, only the
//     authoring layout's files, no symlink, every script referenced, a
//     lane's own definition overriding the shared one noted.
//
// Reachability: CLI only — it reads files; a step agent is refused like
// every management verb (stepctx.go), and it adds no daemon or aihub
// route. It runs no lane script.

import (
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"

	"github.com/silgrid/polyforge/internal/common/workflow"
	"github.com/silgrid/polyforge/internal/polyforge/simulate"
	"github.com/silgrid/polyforge/internal/polyforge/workspace"
)

// checkProfile is the one lint profile: a lane written for a workspace
// (the authoring rules).
const checkProfile = "authoring"

// The finding severities.
const (
	sevError   = "error"
	sevWarning = "warning"
	sevInfo    = "info"
)

// lintCode is one WFL code: its fixed severity, the design's static check
// it belongs to (S4–S8, S10, or load) and its meaning.
type lintCode struct {
	Severity, Rule, Meaning string
}

// lintCodes is the one table of the WFL codes (the authoring skill's code
// table is held equal to it): every finding takes its severity and rule
// from here.
var lintCodes = map[string]lintCode{
	"WFL-100": {sevError, "load", "the lane does not load (its WFC defects: pf workflows validate); no other rule ran"},
	"WFL-140": {sevInfo, "S4", "the rewind bound: max_rewinds over the longest rewind range"},
	"WFL-141": {sevWarning, "S4", "overlapping rewind ranges share one max_rewinds budget"},
	"WFL-142": {sevInfo, "S4", "a gate without on_fail ends the work item failed_gate on a FAIL"},
	"WFL-143": {sevWarning, "S4", "on_fail under max_rewinds 0: every FAIL asks the owner first"},
	"WFL-150": {sevError, "S5", "every step is skippable or rewind_only: nothing is left to run"},
	"WFL-160": {sevError, "S6", "a test scenario's work item lists no acceptance criterion"},
	"WFL-161": {sevError, "S6", "an acceptance criterion names no carrier step"},
	"WFL-162": {sevError, "S6", "an acceptance criterion's carrier is no first-round step of the lane"},
	"WFL-163": {sevError, "S6", "a test scenario is invalid"},
	"WFL-164": {sevWarning, "S6", "the lane requires acceptance and has no test scenario"},
	"WFL-170": {sevWarning, "S7", "a step resolves to placeholder models or to no model on this machine"},
	"WFL-171": {sevInfo, "S7", "the machine's or the workspace's configuration does not load: tiers not judged"},
	"WFL-180": {sevInfo, "S8", "exclusive: one unfinished work item per project on the lane"},
	"WFL-181": {sevInfo, "S8", "a merge-class step has no protected stop before it"},
	"WFL-190": {sevError, "S10", "a custom lane declares an epic key"},
	"WFL-191": {sevError, "S10", "a step declares no budget.wall_minutes"},
	"WFL-192": {sevError, "S10", "a file outside the authoring layout"},
	"WFL-193": {sevError, "S10", "a symlink in the lane"},
	"WFL-194": {sevWarning, "S10", "a script no step references"},
	"WFL-195": {sevInfo, "S10", "a lane's own definition overrides the shared one"},
}

// authoringLayout is the files a custom lane may carry (path.Match
// patterns, lane-relative).
var authoringLayout = []string{workflow.WorkflowFile, "README.md", "steps/*.md", workflow.SkillsDir + "/*.md", "fragments/*.md", "tests/*.yaml", "scripts/*.py"}

// checkReport is `pf --json workflows check`'s document.
type checkReport struct {
	OK        bool        `json:"ok"`
	Contract  int         `json:"contract"`
	Profile   string      `json:"profile"`
	Workspace string      `json:"workspace,omitempty"`
	Lanes     []checkLane `json:"lanes"`
}

// checkLane is one lane's lint verdict.
type checkLane struct {
	Name      string         `json:"name"`
	Dir       string         `json:"dir"`
	Source    string         `json:"source,omitempty"`
	OK        bool           `json:"ok"`
	Errors    []checkFinding `json:"errors"`
	Review    []checkReview  `json:"review"`
	Scenarios string         `json:"scenarios"`
}

// checkFinding is one finding: a contract defect's shape plus its
// severity and rule.
type checkFinding struct {
	Code     string `json:"code"`
	File     string `json:"file"`
	Line     int    `json:"line,omitempty"`
	Path     string `json:"path,omitempty"`
	Message  string `json:"message"`
	Severity string `json:"severity"`
	Rule     string `json:"rule"`
}

// checkReview is one item of the review list: a script (File, Path,
// SHA256, Size, ReferencedBy) or a high-risk key (Key, Step, File, Line,
// Path, Value).
type checkReview struct {
	Kind         string     `json:"kind"`
	File         string     `json:"file"`
	Path         string     `json:"path"`
	SHA256       string     `json:"sha256"`
	Size         int64      `json:"size"`
	ReferencedBy []checkRef `json:"referenced_by"`
	Key          string     `json:"key"`
	Step         string     `json:"step"`
	Line         int        `json:"line"`
	Value        string     `json:"value"`
}

// checkRef is one reference to a script: the step and what names it.
type checkRef struct {
	Step string `json:"step"`
	Via  string `json:"via"`
}

// MarshalJSON writes each kind's own fields (the interface's union).
func (r checkReview) MarshalJSON() ([]byte, error) {
	if r.Kind == "script" {
		refs := r.ReferencedBy
		if refs == nil {
			refs = []checkRef{}
		}
		return json.Marshal(struct {
			Kind         string     `json:"kind"`
			File         string     `json:"file"`
			Path         string     `json:"path"`
			SHA256       string     `json:"sha256"`
			Size         int64      `json:"size"`
			ReferencedBy []checkRef `json:"referenced_by"`
		}{r.Kind, r.File, r.Path, r.SHA256, r.Size, refs})
	}
	return json.Marshal(struct {
		Kind  string `json:"kind"`
		Key   string `json:"key"`
		Step  string `json:"step"`
		File  string `json:"file"`
		Line  int    `json:"line,omitempty"`
		Path  string `json:"path"`
		Value string `json:"value"`
	}{r.Kind, r.Key, r.Step, r.File, r.Line, r.Path, r.Value})
}

// runWorkflowsCheck is `pf workflows check` (args: what follows `check`).
func runWorkflowsCheck(ctx *Context, fs *flag.FlagSet, args []string) error {
	rest, err := parseCommandArgs(fs, args)
	if err != nil {
		return err
	}
	if err := onlyFlags(fs, "workflows check", "scenarios", "cwd"); err != nil {
		return err
	}
	if len(rest) != 1 {
		return fmt.Errorf("workflows check: name one lane directory, got %d argument(s)", len(rest))
	}
	if st, err := os.Stat(rest[0]); err != nil || !st.IsDir() {
		return fmt.Errorf("workflows check: %s is not a lane directory", rest[0])
	}
	rep := checkReport{Contract: workflow.ContractVersion, Profile: checkProfile}
	var ws string
	var projects []string
	if cwd := stringFlag(fs, "cwd"); cwd != "" {
		if st, err := os.Stat(cwd); err != nil || !st.IsDir() {
			return fmt.Errorf("workflows check: --cwd %s is not a directory", cwd)
		}
		cw, err := cwdWorkspace(ctx, cwd)
		if err != nil {
			return err
		}
		if cw.workspace != nil {
			ws, projects = *cw.workspace, cw.projects
			rep.Workspace = ws
		}
	}
	scenarios := stringFlag(fs, "scenarios")
	if scenarios != "" {
		if st, err := os.Stat(scenarios); err != nil || !st.IsDir() {
			return fmt.Errorf("workflows check: --scenarios %s is not a directory", scenarios)
		}
		if scenarios, err = filepath.Abs(scenarios); err != nil {
			return fmt.Errorf("workflows check: %w", err)
		}
	}
	dir, err := filepath.Abs(rest[0])
	if err != nil {
		return fmt.Errorf("workflows check: %w", err)
	}
	sl, err := loadLaneDir(ctx, dir)
	if err != nil {
		return fmt.Errorf("workflows check: %w", err)
	}
	lane := checkLane{Name: sl.Name, Dir: sl.Dir, Source: sl.Source, Errors: []checkFinding{}, Review: []checkReview{}}
	l := &linter{file: filepath.Join(sl.Dir, workflow.WorkflowFile), lane: sl.Lane}
	switch {
	case len(sl.Errors) > 0 || sl.Lane == nil:
		l.add("WFL-100", l.file, 0, "", "the lane does not load: %d contract error(s) (`pf workflows validate %s` prints each); no authoring rule ran", len(sl.Errors), sl.Dir)
	default:
		if scenarios == "" {
			if st, err := os.Stat(filepath.Join(sl.Dir, "tests")); err == nil && st.IsDir() {
				scenarios = filepath.Join(sl.Dir, "tests")
			}
		}
		lane.Scenarios = scenarios
		l.rewinds()
		l.reachability()
		l.acceptance(scenarios)
		l.tiers(ctx, ws, projects)
		l.laneNotes()
		if err := l.safety(sl.Dir); err != nil {
			return fmt.Errorf("workflows check: the lane %s is unreadable: %w", sl.Dir, err)
		}
	}
	sort.SliceStable(l.out, func(i, j int) bool {
		a, b := l.out[i], l.out[j]
		if a.File != b.File {
			return a.File < b.File
		}
		if a.Line != b.Line {
			return a.Line < b.Line
		}
		return a.Code < b.Code
	})
	sort.SliceStable(l.review, func(i, j int) bool {
		if l.review[i].Kind != l.review[j].Kind {
			return l.review[i].Kind < l.review[j].Kind
		}
		return l.review[i].Path < l.review[j].Path
	})
	lane.Errors = append(lane.Errors, l.out...)
	lane.Review = append(lane.Review, l.review...)
	lane.OK = true
	for _, f := range lane.Errors {
		if f.Severity == sevError {
			lane.OK = false
		}
	}
	rep.Lanes = []checkLane{lane}
	rep.OK = lane.OK
	if ctx.JSON {
		if err := emitJSON(ctx, rep); err != nil {
			return err
		}
	} else {
		printCheck(ctx, rep)
	}
	if !rep.OK {
		return fmt.Errorf("workflows check: error-level findings — see the report above")
	}
	return nil
}

// printCheck renders the report as text (validate's shape).
func printCheck(ctx *Context, rep checkReport) {
	fmt.Fprintf(ctx.Stdout, "profile %s (workflow contract %d)\n", rep.Profile, rep.Contract)
	for _, l := range rep.Lanes {
		where := l.Dir
		if l.Source == workflow.SourceWorkspace {
			where += " (user lane)"
		}
		errs := 0
		for _, f := range l.Errors {
			if f.Severity == sevError {
				errs++
			}
		}
		if l.OK {
			fmt.Fprintf(ctx.Stdout, "ok    %s  %s\n", l.Name, where)
		} else {
			fmt.Fprintf(ctx.Stdout, "fail  %s  %s (%d error(s))\n", l.Name, where, errs)
		}
		for _, f := range l.Errors {
			e := workflow.ContractError{Code: f.Code, File: f.File, Line: f.Line, Path: f.Path, Msg: f.Message}
			fmt.Fprintf(ctx.Stdout, "      %-7s %s\n", f.Severity, e.Error())
		}
		for _, r := range l.Review {
			if r.Kind == "script" {
				var refs []string
				for _, ref := range r.ReferencedBy {
					refs = append(refs, ref.Step+" "+ref.Via)
				}
				fmt.Fprintf(ctx.Stdout, "      review  script %s sha256 %s (%s)\n", r.Path, r.SHA256, orNone(strings.Join(refs, ", ")))
				continue
			}
			fmt.Fprintf(ctx.Stdout, "      review  key %s = %s\n", r.Path, r.Value)
		}
	}
}

func orNone(s string) string {
	if s == "" {
		return "referenced by no step"
	}
	return s
}

// linter collects one lane's findings and review items.
type linter struct {
	file   string
	lane   *workflow.Lane
	out    []checkFinding
	review []checkReview
}

// add records one finding of code (its severity and rule: lintCodes).
func (l *linter) add(code, file string, line int, path, format string, args ...any) {
	c := lintCodes[code]
	l.out = append(l.out, checkFinding{Code: code, File: file, Line: line, Path: path, Message: fmt.Sprintf(format, args...), Severity: c.Severity, Rule: c.Rule})
}

// stepAt answers the index of step id in the lane (-1 when absent).
func (l *linter) stepAt(id string) int {
	for i, s := range l.lane.Steps {
		if s.ID == id {
			return i
		}
	}
	return -1
}

// rewinds is S4: the rewind bound, overlapping ranges, a gate without
// on_fail, on_fail under a zero budget.
func (l *linter) rewinds() {
	lane := l.lane
	longest, lt, lg := 0, "", ""
	for i := range lane.Steps {
		s := &lane.Steps[i]
		if !s.Gate {
			continue
		}
		if s.OnFailTarget == "" {
			l.add("WFL-142", l.file, s.KeyLine("gate"), s.YAMLPath()+".gate", "gate %s declares no on_fail: its FAIL ends the work item failed_gate (declare on_fail to rewind instead)", s.ID)
			continue
		}
		t := l.stepAt(s.OnFailTarget)
		if t < 0 {
			continue
		}
		if n := i - t + 1; n > longest {
			longest, lt, lg = n, s.OnFailTarget, s.ID
		}
		for k := t; k < i; k++ {
			if lane.Steps[k].Gate {
				l.add("WFL-141", l.file, s.KeyLine("on_fail"), s.YAMLPath()+".on_fail", "gate %s's rewind range %s..%s holds the gate %s: both rewind under the one max_rewinds budget, and a FAIL of %s re-runs %s", s.ID, s.OnFailTarget, s.ID, lane.Steps[k].ID, s.ID, lane.Steps[k].ID)
			}
		}
	}
	if longest == 0 {
		return
	}
	line := lane.KeyLine("max_rewinds")
	l.add("WFL-140", l.file, line, "max_rewinds", "at most %d automatic rewind(s) (max_rewinds); the longest rewind range %s..%s re-runs %d step(s): a work item asks its owner after at most %d dispatches of the lane's %d step(s) (an owner's rewind or answer aside)", lane.MaxRewinds, lt, lg, longest, len(lane.Steps)+lane.MaxRewinds*longest, len(lane.Steps))
	if lane.MaxRewinds == 0 {
		l.add("WFL-143", l.file, line, "max_rewinds", "max_rewinds is 0 and the lane declares on_fail: every gate FAIL asks the owner first and on_fail never rewinds on its own")
	}
}

// reachability is S5: a lane whose every step may be skipped.
func (l *linter) reachability() {
	for _, s := range l.lane.Steps {
		if !s.Skippable && !s.RewindOnly {
			return
		}
	}
	l.add("WFL-150", l.file, l.lane.KeyLine("steps"), "steps", "every step is skippable or rewind_only: a project that skips every skippable step leaves nothing to run — keep at least one step that always runs")
}

// acceptance is S6: every scenario is a valid scenario of the lane and, on
// a lane that requires acceptance, carries criteria that each name a
// first-round step of the lane as their carrier.
func (l *linter) acceptance(dir string) {
	var files []string
	if dir != "" {
		var err error
		if files, err = simulate.LoadDir(dir); err != nil {
			l.add("WFL-163", dir, 0, "", "the scenarios directory is unreadable: %v", err)
			return
		}
	}
	required := l.lane.RequiresAcceptance()
	if len(files) == 0 {
		if required {
			l.add("WFL-164", l.file, l.lane.KeyLine("acceptance"), "", "the lane requires acceptance and has no test scenario (tests/<name>.yaml): no criterion's carrier was judged")
		}
		return
	}
	for _, f := range files {
		sc, err := simulate.Load(f)
		if err != nil {
			l.add("WFL-163", f, 0, "", "%v", err)
			continue
		}
		for _, p := range sc.Validate(l.lane) {
			l.add("WFL-163", f, 0, "", "%s", p)
		}
		if !required {
			continue
		}
		items, _ := workflow.AcceptanceCriteria(sc.WorkItem.Body)
		if len(items) == 0 {
			l.add("WFL-160", f, 0, "work_item.body", "the lane requires acceptance and the scenario's work item lists no criterion (a `## Acceptance` section of `<criterion> — carried by <step>` items)")
			continue
		}
		for _, it := range items {
			s := l.lane.Step(it.Carrier)
			switch {
			case it.Carrier == "":
				l.add("WFL-161", f, 0, "work_item.body", "criterion %s names no carrier (end it with `— carried by <step>`): %s", it.ID, it.Text)
			case s == nil:
				l.add("WFL-162", f, 0, "work_item.body", "criterion %s is carried by %s, which is no step of lane %s", it.ID, it.Carrier, l.lane.Name)
			case s.RewindOnly:
				l.add("WFL-162", f, 0, "work_item.body", "criterion %s is carried by %s, a rewind_only step that runs only after a rewind", it.ID, it.Carrier)
			}
		}
	}
}

// tiers is S7: each step resolves to a model on this machine — the Host
// [step_tiers] catalog, the yaml of the workspace ws for each of its
// projects, or a lane list of real models — not to the lane's
// placeholders or to nothing (the harness default).
func (l *linter) tiers(ctx *Context, ws string, projects []string) {
	host, err := LoadFileConfig(ctx.ConfigPath)
	if err != nil {
		l.add("WFL-171", l.file, 0, "", "the machine's cli.toml does not load, so no step's model was judged: %v", err)
		return
	}
	var cfg *workspace.Config
	if ws != "" {
		if cfg, err = workspace.Load(ws); err != nil {
			l.add("WFL-171", l.file, 0, "", "the workspace yaml of %s does not load, so only the Host catalog was read: %v", ws, err)
			cfg = nil
		}
	}
	if cfg == nil || len(projects) == 0 {
		projects = []string{""}
	}
	// per step, the projects it resolves to no model for (none named) or to
	// placeholders only for (the lane's example models a dispatch cannot run)
	none, placeholder := map[int][]string{}, map[int][]string{}
	for _, p := range projects {
		for i, r := range workspace.ResolveSteps(l.lane.Name, l.lane, cfg, p, nil, host.StepTiers) {
			switch {
			case r.ModelsFrom == "":
				none[i] = append(none[i], p)
			case placeholdersOnly(r.Models):
				placeholder[i] = append(placeholder[i], p)
			}
		}
	}
	who := func(ps []string) string {
		if ps[0] == "" {
			return "this machine"
		}
		return "project(s) " + strings.Join(ps, ", ")
	}
	for i := range l.lane.Steps {
		s := &l.lane.Steps[i]
		switch {
		case len(placeholder[i]) > 0:
			l.add("WFL-170", l.file, s.KeyLine("id"), s.YAMLPath(), "step %s resolves to placeholder models only for %s (the lane's example models, which no gateway serves): set its tier%s in the Host [step_tiers] catalog (cli.toml) or a list in the workspace yaml", s.ID, who(placeholder[i]), tierNote(s))
		case len(none[i]) > 0 && s.ModelTier != "":
			l.add("WFL-170", l.file, s.KeyLine("model_tier"), s.YAMLPath()+".model_tier", "step %s's model_tier %s resolves to no model for %s: the lane's own list is placeholders only and neither the Host [step_tiers] catalog nor the workspace yaml names the tier — the harness default model runs; add a [step_tiers] %s row to cli.toml", s.ID, s.ModelTier, who(none[i]), s.ModelTier)
		case len(none[i]) > 0 && s.ModelCandidates != nil:
			l.add("WFL-170", l.file, s.KeyLine("model_candidates"), s.YAMLPath()+".model_candidates", "step %s's model_candidates resolve to no model for %s: they are placeholders only and no Host or workspace level names a list — the harness default model runs", s.ID, who(none[i]))
		case len(none[i]) > 0:
			l.add("WFL-170", l.file, s.KeyLine("id"), s.YAMLPath(), "step %s resolves to no model for %s: it names no tier and no list, the lane has no default list, and neither the Host catalog's [step_tiers] default row nor the workspace yaml names one — the harness default model runs; add a [step_tiers] default row to cli.toml", s.ID, who(none[i]))
		}
	}
}

// tierNote names a step's tier for a WFL-170 message ("" without one).
func tierNote(s *workflow.Step) string {
	if s.ModelTier == "" {
		return " (or the `default` row)"
	}
	return " " + s.ModelTier
}

// placeholdersOnly reports whether a non-empty candidate list names
// placeholder models only (workspace.IsPlaceholder).
func placeholdersOnly(list []string) bool {
	if len(list) == 0 {
		return false
	}
	for _, c := range list {
		if !workspace.IsPlaceholder(c) {
			return false
		}
	}
	return true
}

// laneNotes is S8: exclusive, and each merge-class step (one holding the
// merge lock, human-mergeable, or the landing-lock interval's exit) with
// no protected stop before it.
func (l *linter) laneNotes() {
	lane := l.lane
	if lane.Exclusive {
		l.add("WFL-180", l.file, lane.KeyLine("exclusive"), "exclusive", "exclusive: a project has at most one unfinished work item on this lane at a time (aihub refuses a second one)")
	}
	stop := false // a protected_stop step before the current one
	for i := range lane.Steps {
		s := &lane.Steps[i]
		merge := s.Resources.Holds(workflow.LockMerge) || s.HumanMergeable || (lane.LeaseInterval != nil && lane.LeaseInterval.Exit == s.ID)
		if merge && !stop {
			l.add("WFL-181", l.file, s.KeyLine("id"), s.YAMLPath(), "step %s lands work (the merge lock, human_mergeable or the landing-lock exit) and no step before it is a protected_stop: nothing stops for the owner alone before it lands", s.ID)
		}
		stop = stop || s.ProtectedStop
	}
}

// safety is S10: the epic keys, every step's budget, the file layout,
// symlinks, the review list (scripts and high-risk keys), unreferenced
// scripts, and a lane's own definition overriding the shared one.
func (l *linter) safety(dir string) error {
	lane := l.lane
	for _, k := range []string{"epic", "children_branch", "resume_reset"} {
		if line := lane.KeyLine(k); line > 0 {
			l.add("WFL-190", l.file, line, k, "%s is an epic lane's key, and a custom lane may not be an epic (children branches) in this version: remove it", k)
		}
	}
	for i := range lane.Steps {
		s := &lane.Steps[i]
		if s.WallMinutes == 0 {
			l.add("WFL-191", l.file, s.KeyLine("id"), s.YAMLPath()+".budget", "step %s declares no budget.wall_minutes: every step of a custom lane is budgeted (budget: { wall_minutes: <n> })", s.ID)
		}
		if file, from := lane.DefinitionFile(s.ID); from == "lane" {
			if _, err := os.Stat(filepath.Join(lane.Shared, "steps", s.ID+".md")); err == nil {
				l.add("WFL-195", file, 0, "", "steps/%s.md overrides the shared definition of %s: the built-in one's upgrades no longer reach this step", s.ID, s.ID)
			}
		}
		l.stepKeys(s)
	}
	if ll := lane.LeaseInterval; ll != nil {
		l.reviewKey("landing_lock", "", lane.KeyLine("landing_lock"), "landing_lock", ll.Enter+".."+ll.Exit)
	}
	if lane.Exclusive {
		l.reviewKey("exclusive", "", lane.KeyLine("exclusive"), "exclusive", "true")
	}
	files, err := laneFiles(dir)
	if err != nil {
		return err
	}
	for _, f := range files {
		abs := filepath.Join(dir, filepath.FromSlash(f.Path))
		if f.Symlink {
			l.add("WFL-193", abs, 0, "", "%s is a symlink: a custom lane carries its own files only", f.Path)
			continue
		}
		if !inLayout(f.Path) {
			l.add("WFL-192", abs, 0, "", "%s is outside the authoring layout (%s)", f.Path, strings.Join(authoringLayout, ", "))
		}
		if f.Kind != "script" {
			continue
		}
		refs := l.scriptRefs(path.Base(f.Path))
		if len(refs) == 0 {
			l.add("WFL-194", abs, 0, "", "%s is referenced by no step (a skill's commands, a *_proof.command, a definition or a skill text): drop it or name it where a step runs it", f.Path)
		}
		l.review = append(l.review, checkReview{Kind: "script", File: abs, Path: f.Path, SHA256: f.SHA256, Size: f.Size, ReferencedBy: refs})
	}
	return nil
}

// stepKeys adds the step's high-risk keys to the review list.
func (l *linter) stepKeys(s *workflow.Step) {
	p := s.YAMLPath()
	if len(s.Hub) > 0 {
		l.reviewKey("hub.verbs", s.ID, s.KeyLine("hub"), p+".hub.verbs", strings.Join(s.Hub, ", "))
	}
	if len(s.HubAttrs) > 0 {
		l.reviewKey("hub.attrs", s.ID, s.KeyLine("hub"), p+".hub.attrs", strings.Join(s.HubAttrs, ", "))
	}
	if s.Resources != nil && len(s.Resources.Locks) > 0 {
		l.reviewKey("resources.locks", s.ID, s.KeyLine("resources"), p+".resources.locks", strings.Join(s.Resources.Locks, ", "))
	}
	if s.HumanMergeable {
		l.reviewKey("human_mergeable", s.ID, s.KeyLine("human_mergeable"), p+".human_mergeable", "true")
	}
	if s.Waivable {
		l.reviewKey("waivable", s.ID, s.KeyLine("waivable"), p+".waivable", "true")
	}
	if s.FastCheckProof != nil {
		l.reviewKey("fast_check_proof.command", s.ID, s.KeyLine("fast_check_proof"), p+".fast_check_proof.command", s.FastCheckProof.Command)
	}
	if s.FactsProof != nil {
		l.reviewKey("facts_proof.command", s.ID, s.KeyLine("facts_proof"), p+".facts_proof.command", s.FactsProof.Command)
	}
}

func (l *linter) reviewKey(key, step string, line int, yamlPath, value string) {
	l.review = append(l.review, checkReview{Kind: "key", Key: key, Step: step, File: l.file, Line: line, Path: yamlPath, Value: value})
}

// scriptRefs answers the steps that name the script base: in their
// skill's commands, their proof commands, their definition's or their
// skill's text.
func (l *linter) scriptRefs(base string) []checkRef {
	var out []checkRef
	for i := range l.lane.Steps {
		s := &l.lane.Steps[i]
		if s.Skill != "" {
			if sk, err := l.lane.Skill(s.Skill); err == nil {
				for _, c := range sk.Commands {
					if c == base {
						out = append(out, checkRef{Step: s.ID, Via: "skill.commands"})
						break
					}
				}
			}
		}
		if s.FastCheckProof != nil && strings.Contains(s.FastCheckProof.Command, base) {
			out = append(out, checkRef{Step: s.ID, Via: "fast_check_proof.command"})
		}
		if s.FactsProof != nil && strings.Contains(s.FactsProof.Command, base) {
			out = append(out, checkRef{Step: s.ID, Via: "facts_proof.command"})
		}
		if file, from := l.lane.DefinitionFile(s.ID); from != "missing" {
			if raw, err := os.ReadFile(file); err == nil && strings.Contains(string(raw), base) {
				out = append(out, checkRef{Step: s.ID, Via: "definition"})
			}
		}
		if s.Skill != "" {
			if file, from := l.lane.SkillFile(s.Skill); from != "missing" {
				if raw, err := os.ReadFile(file); err == nil && strings.Contains(string(raw), base) {
					out = append(out, checkRef{Step: s.ID, Via: "skill"})
				}
			}
		}
	}
	return out
}

// inLayout reports whether a lane-relative path is in the authoring
// layout.
func inLayout(rel string) bool {
	for _, p := range authoringLayout {
		if ok, _ := path.Match(p, rel); ok {
			return true
		}
	}
	return false
}
