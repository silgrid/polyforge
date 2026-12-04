package cli

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/url"
	"os"
	"sort"
	"strings"
	"unicode"

	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/workflow"
	"github.com/silgrid/polyforge/internal/polyforge/aihubclient"
	"github.com/silgrid/polyforge/internal/polyforge/cellcfg"
	"github.com/silgrid/polyforge/internal/polyforge/mapping"
	"github.com/silgrid/polyforge/internal/polyforge/workspace"
)

// ---------------------------------------------------------------------------
// file — create/edit/show work items (direct to aihub).
// ---------------------------------------------------------------------------

var cmdFile = &Command{
	Name:    "file",
	Group:   GroupData,
	Summary: "Create, edit, show or comment on a work item; manage its dependencies",
	Usage: "pf file create --project P --goal G [--repo NAME]... [--after ID]... [flags] | --stdin\n" +
		"pf file edit <id> [flags] | --stdin\n" +
		"pf file comment <id> --body TEXT [--reply-to COMMENT]\n" +
		"pf file show <id>\n" +
		"pf file dep add <blocking> <blocked>\n" +
		"pf file dep rm <blocking> <blocked>\n" +
		"pf file dep list <id>\n" +
		"pf file analysis confirm <id>\n" +
		"pf file analysis redo <id>\n\n" +
		"`pf file analysis redo <id>` re-schedules a queued or blocked\n" +
		"execution ticket's pre-submit analysis for an analysis in the old format,\n" +
		"written against a stale base, or after a materially changed scope. The\n" +
		"old analysis (旧分析) is kept verbatim in the ticket's `## 历次分析` section; the\n" +
		"new draft stays unconfirmed until `pf file analysis confirm <id>`. A\n" +
		"claimed, running or terminal ticket, or one with a local execution job,\n" +
		"a running analysis task or a pending analysis request, is refused. The\n" +
		"strong guarantee covers this machine's daemon only; another machine\n" +
		"relies on the unconfirmed marker.\n\n" +
		"Dependencies are `blocks` edges inside one project: the blocked work\n" +
		"item is not claimed until every blocker is WRAPPED. A blocker must be\n" +
		"an execution ticket (bundle bound). A failed or canceled blocker keeps\n" +
		"it waiting — remove the edge to proceed. --after is atomic: a bad\n" +
		"blocker creates nothing.\n\n" +
		"Comments are append-only: each carries author, server time, body and an\n" +
		"optional reply_to on the SAME work item. There is no edit and no delete.",
	Setup: func(fs *flag.FlagSet) {},
	Run: func(ctx *Context, fs *flag.FlagSet, args []string) error {
		if len(args) == 0 {
			return fmt.Errorf("file: expected create|edit|comment|show|dep (see `pf help file`)")
		}
		sub, rest := args[0], args[1:]
		switch sub {
		case "create":
			return fileCreate(ctx, rest)
		case "edit":
			return fileEdit(ctx, rest)
		case "comment":
			return fileComment(ctx, rest)
		case "show":
			return fileShow(ctx, rest)
		case "dep":
			return fileDep(ctx, rest)
		case "analysis":
			return fileAnalysis(ctx, rest)
		default:
			return fmt.Errorf("file: unknown action %q", sub)
		}
	},
}

// fileAnalysis serves the analysis section's owner gate:
//
//	pf file analysis confirm <id>
//	pf file analysis redo <id>
//
// `confirm` is the one command that removes an unconfirmed auto-analysis
// marker (polyforge#72, ruling 9): after it the auto-pull wave may claim
// the ticket again. `redo` (polyforge#233) asks this machine's daemon to
// re-schedule the analysis under the current prompt for a queued or
// blocked execution ticket — the old section is archived verbatim in
// `## 历次分析` and the new draft stays unconfirmed until the owner
// confirms it. Both keep the draft itself untouched; every write carries
// the content CAS so a concurrent edit elsewhere is never overwritten.
func fileAnalysis(ctx *Context, args []string) error {
	if len(args) != 2 {
		return fmt.Errorf("file analysis: expected `confirm <id>` or `redo <id>` — the owner's confirmation of the auto-scheduled analysis, or a re-scheduling of a stale one (see `pf help file`)")
	}
	ctx.bindRef(args[1]) // a <project>#<seq> names its Cell in a shared directory (polyforge#291)
	switch args[0] {
	case "confirm":
		return fileAnalysisConfirm(ctx, args[1])
	case "redo":
		return fileAnalysisRedo(ctx, args[1])
	default:
		return fmt.Errorf("file analysis: unknown action %q — expected `confirm <id>` or `redo <id>` (see `pf help file`)", args[0])
	}
}

// fileAnalysisConfirm is `pf file analysis confirm <id>`.
func fileAnalysisConfirm(ctx *Context, name string) error {
	wi, err := ctx.aihub().GetWorkItem(name)
	if err != nil {
		return err
	}
	content := ""
	if wi.Content != nil {
		content = *wi.Content
	}
	confirmed, changed := workflow.ConfirmAnalysisSection(content)
	if !changed {
		return fmt.Errorf("file analysis confirm %s: no unconfirmed auto-analysis marker on the ticket — nothing to confirm (`pf file show %s` to read the section)", api.DisplayName(wi.Slug, wi.ID), name)
	}
	raw, err := ctx.aihub().PatchWorkItem(wi.ID, map[string]any{
		"content":             confirmed,
		"expected_updated_at": wi.UpdatedAt,
	})
	if err != nil {
		return err
	}
	finishAs(ctx, raw, func(v *WIView) {
		fmt.Fprintf(ctx.Stdout, "已确认分析（标记已去除；自动领取放行）：%s\n", api.DisplayName(v.Slug, v.ID))
	})
	return nil
}

// fileAnalysisRedo is `pf file analysis redo <id>`: the daemon owns the
// eligibility checks, the archive and the scheduling; the CLI only names
// the ticket and reports what came of the request.
func fileAnalysisRedo(ctx *Context, name string) error {
	wi, err := ctx.aihub().GetWorkItem(name)
	if err != nil {
		return err
	}
	display := api.DisplayName(wi.Slug, wi.ID)
	raw, err := ctx.daemon().do("POST", "/analysis/redo", "",
		map[string]any{"work_item_id": wi.ID, "project": wi.ProjectName}, nil)
	if err != nil {
		return fmt.Errorf("file analysis redo %s: %w", display, err)
	}
	var res struct {
		State     string `json:"state"`
		TaskID    string `json:"task_id"`
		RequestID string `json:"request_id"`
		Detail    string `json:"detail"`
	}
	if err := json.Unmarshal(raw, &res); err != nil {
		return fmt.Errorf("file analysis redo %s: the daemon's answer is unreadable: %w", display, err)
	}
	switch res.State {
	case "scheduled":
		fmt.Fprintf(ctx.Stdout, "已重新安排分析：%s（旧分析已归档到 `## 历次分析`；确认前自动领取跳过，见 `pf file analysis confirm`）\n", res.TaskID)
	case "queued":
		fmt.Fprintf(ctx.Stdout, "分析重排已排队（%s；daemon 会在有空位时自动派出）\n", res.RequestID)
	default:
		detail := strings.TrimSpace(res.Detail)
		if detail == "" {
			detail = "the daemon refused the request"
		}
		return fmt.Errorf("file analysis redo %s: %s", display, detail)
	}
	return nil
}

// osGetwd is the file-create inference's cwd seam: the production value
// is the process working directory; tests pin it to a fixture path.
var osGetwd = os.Getwd

// requiredProjectFlagError is the polyforge#113 required-flag error,
// byte-identical wherever inference cannot answer (no containing
// workspace, no yaml). It never mutates. It is the default Cell's shape
// (the Host file); a named Cell's invocation gets the same error naming
// its own file (requiredProjectFlagErrorIn, polyforge#17).
const requiredProjectFlagError = "file create: --project is required — there is no default project (polyforge#113); workspaces and their projects are declared in [workspace.\"<path>\"] sections of cli.toml (`pf doctor` checks the mapping)"

// requiredProjectFlagErrorIn is the #113 required-flag error naming the
// mapping file of the Cell the invocation routes to: the pinned Host-file
// shape for the default Cell, the routed Cell's own file otherwise.
func requiredProjectFlagErrorIn(file string) string {
	if file == cellcfg.HostFileName {
		return requiredProjectFlagError
	}
	return strings.Replace(requiredProjectFlagError, "sections of cli.toml", "sections of "+file, 1)
}

// unboundProjectRequired is a project-taking verb's refusal without
// --project on an unbound Cell (polyforge#286): the Cell maps no
// workspace, so nothing implies a project — the verb needs one named,
// and AIHub decides whether the caller may use it. file is the routed
// Cell's mapping file. Nothing is sent.
func unboundProjectRequired(verb, file string) error {
	return fmt.Errorf("%s: --project is required — this Cell is unbound (no [workspace] mapping is configured in %s), so no project is implied: pass --project P (AIHub decides whether you may use it), or bind a workspace with `pf config set '[workspace.\"<path>\"]' projects=...`", verb, file)
}

// projectRequired answers recall's and remember's refusal without
// --project: the unbound wording when the human invocation routes to an
// unbound Cell, else the verb's own required-flag error (a step or task
// agent's Cell is the Host's ownership record, never read here).
func projectRequired(ctx *Context, verb string, required error) error {
	if ctx.Step == "" && ctx.Task == "" {
		if plan, file, err := ctx.routedCellMapping(); err == nil && plan.Empty() {
			return unboundProjectRequired(verb, file)
		}
	}
	return required
}

// inferProjectFromCwd is the file-create default: the process cwd
// resolved against the expanded [workspace] mapping of the routed Cell
// (profile.go's routedCellMapping) by containment (cwd equal to or inside
// the workspace root). Exactly one containing workspace that lists
// exactly ONE project answers it — the create proceeds as if --project
// had been passed. Every other shape asks for --project; inference never
// ambient-picks (the #113 principle).
//
// A directory several Cells map (polyforge#291; no --profile/PF_PROFILE
// naming one) infers over the union of the projects every such Cell maps
// there: exactly one is the answer (and then names its Cell), any other
// count asks for --project listing each project with its Cell.
func inferProjectFromCwd(ctx *Context) (string, error) {
	if ctx.Step == "" && ctx.Task == "" && !ctx.explicitProfile() {
		if idx, err := ctx.hostIndex(); err == nil {
			if cwd, err := osGetwd(); err == nil {
				if cands := cellcfg.Candidates(idx, cwd); len(cands) > 1 {
					return inferAcrossCells(cwd, cands)
				}
			}
		}
	}
	plan, file, err := ctx.routedCellMapping()
	if err != nil {
		return "", fmt.Errorf("file create: %w", err)
	}
	if plan.Empty() {
		return "", unboundProjectRequired("file create", file)
	}
	cwd, err := osGetwd()
	if err != nil {
		return "", errors.New(requiredProjectFlagErrorIn(file))
	}
	var containing []string
	for _, ws := range plan.Workspaces() {
		if cwd == ws || strings.HasPrefix(cwd, ws+string(os.PathSeparator)) {
			containing = append(containing, ws)
		}
	}
	switch {
	case len(containing) == 0:
		return "", errors.New(requiredProjectFlagErrorIn(file))
	case len(containing) > 1:
		return "", fmt.Errorf("file create: --project is required — the working directory is inside more than one mapped workspace (%s); pass --project explicitly (placement stays unambiguous, polyforge#113)", strings.Join(containing, ", "))
	}
	projects := plan.ProjectsOf(containing[0])
	if len(projects) != 1 {
		return "", fmt.Errorf("file create: --project is required — workspace %s maps %d projects (%s); pass --project explicitly (no default is invented)", containing[0], len(projects), strings.Join(projects, ", "))
	}
	return projects[0], nil
}

// inferAcrossCells is the file-create inference in a directory several
// Cells map: the one project of the union, or the required-flag error
// naming every project and its Cell.
func inferAcrossCells(cwd string, cands []cellcfg.CwdCandidate) (string, error) {
	var pairs []string
	project := ""
	for _, c := range cands {
		for _, p := range c.Projects {
			pairs = append(pairs, fmt.Sprintf("%s (Cell %s)", p, c.Profile))
			project = p
		}
	}
	if len(pairs) == 1 {
		return project, nil
	}
	return "", fmt.Errorf("file create: --project is required — the working directory %s is a workspace of %d Cells mapping %d project(s) there (%s); pass --project explicitly, it names the Cell too (no default is invented)", cwd, len(cands), len(pairs), strings.Join(pairs, ", "))
}

// checkPlacementProject validates a placement verb's --project (file
// create, recall, remember) against the [workspace] mapping of the Cell
// the invocation routes to (polyforge#113; polyforge#17: the routed
// Cell's, not the Host file's). On a bound Cell a project it does not map
// is a loud local error (owner ruling 2026-10-16) — wrapping the typed
// *mapping.UnmappedError, naming the projects the routed Cell does map
// and pointing at the [workspace] shape and `pf doctor` — and nothing is
// sent to aihub. An unbound Cell (no mapping) places nothing here, so
// any named project passes (polyforge#286, owner ruling 2026-12-01):
// AIHub decides membership and its refusal is shown as-is.
func checkPlacementProject(ctx *Context, verb, project string) error {
	// the named project tells the Cells of a shared directory apart
	// (polyforge#291); bound before the first resolution
	ctx.bindProject(project)
	plan, file, err := ctx.routedCellMapping()
	if err != nil {
		return fmt.Errorf("%s: %w", verb, err)
	}
	if plan.Empty() {
		return nil
	}
	if _, err := plan.WorkspaceFor(project); err != nil {
		var ue *mapping.UnmappedError
		if errors.As(err, &ue) {
			ue.File = file
		}
		return fmt.Errorf("%s: %w; mapped here: %s", verb, err, strings.Join(plan.Projects(), ", "))
	}
	return nil
}

// fileCreate builds the create body from flags or from full stdin JSON.
func fileCreate(ctx *Context, args []string) error {
	f := subFlags(ctx, "file create")
	var (
		project   = f.String("project", "", "project name (required; a bound Cell validates it against its [workspace] mapping, an unbound Cell leaves it to aihub)")
		goal      = f.String("goal", "", "one-line goal (<=500 chars)")
		content   optString
		labels    stringList
		priority  = f.String("priority", "", "low|normal|high|urgent")
		milestone optString
		bundle    = f.String("bundle", "", "bundle_name: non-empty makes an execution ticket")
		parent    = f.String("parent", "", "parent work item id")
		attrs     kvList
		repos     stringList
		after     stringList
		useStdin  = f.Bool("stdin", false, "read the full create-body JSON from stdin")
	)
	f.Var(&repos, "repo", "project repo this work item works in (repeatable; only these are cloned at claim)")
	f.Var(&after, "after", "execution ticket (id or slug) that must WRAP before this one is claimed (repeatable; a blocks edge, written atomically with the create)")
	f.Var(&content, "content", "markdown background; '-' reads stdin, '@file' reads a file")
	f.Var(&labels, "label", "label (repeatable)")
	f.Var(&milestone, "milestone", "milestone name")
	f.Var(&attrs, "attr", "business attr path=json-value (repeatable; a dotted path nests — split.origin=X stores {\"split\":{\"origin\":\"X\"}}, the same dot path pf queue's --attr filters on)")
	rest, err := parseCommandArgs(f, args)
	if err != nil {
		return err
	}
	if len(rest) != 0 {
		return fmt.Errorf("file create: unexpected arguments %v (file create takes flags only)", rest)
	}
	for _, a := range after {
		if strings.TrimSpace(a) == "" {
			return fmt.Errorf("file create: --after needs a work item id or slug")
		}
	}

	var req aihubclient.CreateWorkItemRequest
	if *useStdin {
		raw, err := io.ReadAll(ctx.Stdin)
		if err != nil {
			return err
		}
		var body struct {
			aihubclient.CreateWorkItemRequest
			// the removed pre-v2.5.0 second array: refused, never dropped
			RepoInventoryBase json.RawMessage `json:"repo_inventory_base"`
		}
		if err := json.Unmarshal(raw, &body); err != nil {
			return fmt.Errorf("stdin JSON: %w", err)
		}
		if b := strings.TrimSpace(string(body.RepoInventoryBase)); b != "" && b != "null" && b != "[]" {
			return fmt.Errorf("stdin JSON: repo_inventory_base is not supported; omit it (the work machine clones each repo's default branch)")
		}
		req = body.CreateWorkItemRequest
	}
	if *project != "" {
		req.Project = *project // flag fills a gap in the stdin body
	}
	if *goal != "" {
		req.Goal = *goal
	}
	if req.Project == "" {
		// polyforge#79 inference: the cwd → mapped workspace. It
		// answers a project, the #113 required-flag error (verbatim), or
		// the ambiguity error — never a silent skip.
		proj, err := inferProjectFromCwd(ctx)
		if err != nil {
			return err
		}
		req.Project = proj
	}
	if err := checkPlacementProject(ctx, "file create", req.Project); err != nil {
		return err
	}
	if req.Goal == "" {
		return fmt.Errorf("file create: --goal is required (or use --stdin with a full JSON body)")
	}
	if content.IsSet() {
		s, err := readValueOrStdin(ctx, content.Val())
		if err != nil {
			return err
		}
		req.Content = &s
	}
	if len(labels) > 0 {
		req.Labels = labels
	}
	if *priority != "" {
		req.Priority = *priority
	}
	if milestone.IsSet() {
		req.Milestone = milestone.Ptr()
	}
	if *bundle != "" {
		req.BundleName = strPtr(*bundle)
	}
	if *parent != "" {
		req.ParentID = strPtr(*parent)
	}
	if len(repos) > 0 {
		if len(req.RepoInventory) > 0 {
			return fmt.Errorf("file create: --repo cannot be combined with a --stdin body that carries repo_inventory; declare the repos in one place")
		}
		inv := make([]map[string]string, 0, len(repos))
		for _, name := range repos {
			inv = append(inv, map[string]string{"name": name})
		}
		raw, err := json.Marshal(inv)
		if err != nil {
			return err
		}
		req.RepoInventory = raw
	}
	// --after travels in the create body: aihub writes the edges inside
	// the create transaction, so a bad blocker creates nothing.
	req.After = append(req.After, after...)
	if len(attrs) > 0 {
		built, err := attrsFromFlags(attrs)
		if err != nil {
			return err
		}
		req.Attrs = built
	}

	warnAcceptanceCarrier(ctx, req)
	raw, err := ctx.aihub().CreateWorkItem(req)
	if err != nil {
		return openOnBundleRefusal(ctx, req, err)
	}
	var createdID string
	finishAs(ctx, raw, func(wi *WIView) {
		fmt.Fprintln(ctx.Stdout)
		renderWIDetail(ctx.Stdout, wi)
	})
	// the created id is decoded from the answer itself: --json mode
	// runs no human renderer, and the notice must ride in both modes.
	var idDoc struct {
		ID string `json:"id"`
	}
	if json.Unmarshal(raw, &idDoc) == nil {
		createdID = idDoc.ID
	}
	// polyforge#72 (ruling 2): a fresh execution ticket whose lane
	// requires acceptance and whose body carries no analysis section
	// gets one auto-scheduled by THIS machine's daemon — never a failed
	// create; the notice rides stderr in both modes (stdout is the
	// server's answer).
	scheduleAnalysisNotice(ctx, req, createdID)
	return nil
}

// scheduleAnalysisNotice asks the local daemon to schedule the created
// ticket's pre-submit analysis (AC1) and prints what came of it: the
// task id, the queued state, or the explicit 「未安排分析」 notice when
// the daemon cannot be reached or refused. Warn-only: the request, the
// created work item, the exit code and stdout stay untouched. In --json
// mode the notice is one machine-readable JSON line on stderr.
func scheduleAnalysisNotice(ctx *Context, req aihubclient.CreateWorkItemRequest, wiID string) {
	if wiID == "" || req.BundleName == nil || *req.BundleName == "" {
		return
	}
	if !laneOfCreate(ctx, req.Project, *req.BundleName).RequiresAcceptance() {
		return
	}
	content := ""
	if req.Content != nil {
		content = *req.Content
	}
	if workflow.HasAnalysis(content) {
		return
	}
	state, taskID, detail := "failed", "", ""
	raw, err := ctx.daemon().do("POST", "/analysis/enqueue", "",
		map[string]any{"work_item_id": wiID, "project": req.Project}, nil)
	if err != nil {
		detail = err.Error()
	} else {
		var res struct {
			State  string `json:"state"`
			TaskID string `json:"task_id"`
			Detail string `json:"detail"`
		}
		if jerr := json.Unmarshal(raw, &res); jerr != nil {
			state, detail = "failed", "the daemon's answer is unreadable: "+jerr.Error()
		} else {
			state, taskID, detail = res.State, res.TaskID, res.Detail
		}
	}
	switch state {
	case "scheduled":
		fmt.Fprintf(ctx.Stderr, "file create: 分析已安排：%s（daemon 的分析任务；完成后确认，见 `pf file analysis confirm`）\n", taskID)
	case "queued":
		fmt.Fprintf(ctx.Stderr, "file create: 分析已排队（任务槽满或执行暂停中），daemon 会在有空位时自动派出\n")
	case "not_needed":
		return
	default:
		if detail == "" {
			detail = "the daemon refused"
		}
		fmt.Fprintf(ctx.Stderr, "file create: 未安排分析：%s\n", detail)
	}
	if ctx.JSON {
		note := struct {
			Analysis struct {
				State  string `json:"state"`
				TaskID string `json:"task_id,omitempty"`
				Detail string `json:"detail,omitempty"`
			} `json:"analysis"`
		}{}
		note.Analysis.State, note.Analysis.TaskID, note.Analysis.Detail = state, taskID, detail
		if b, jerr := json.Marshal(note); jerr == nil {
			fmt.Fprintln(ctx.Stderr, string(b))
		}
	}
}

// laneOfCreate answers the bundle's lane as file create reads it —
// the one read the acceptance-carrier advisory and the analysis
// scheduling decision share (a silent skip on every unreadable shape,
// exactly the advisory's conventions). nil = not readable.
func laneOfCreate(ctx *Context, project, bundle string) *workflow.Lane {
	dir, ok, _ := workspaceCandidateScope(ctx)
	if !ok {
		return nil
	}
	plan, _, err := ctx.routedCellMapping()
	if err != nil {
		return nil
	}
	ws, _ := plan.WorkspaceFor(project)
	fms, _, err := workspace.Bundles(workflow.ForWorkspace(dir, ws), bundle)
	if err != nil || fms[bundle] == nil {
		return nil
	}
	return fms[bundle]
}

// warnAcceptanceCarrier puts the chosen bundle's step table in front of
// the filer of an execution ticket: every acceptance criterion must name
// the step that carries it. The table is read the way the CLI already
// reads it — the lane set of the project's workspace over the daemon's
// workflows dir, then the bundle's workflow.yaml; an
// unreachable daemon, no workflows dir or an unknown or torn bundle is a
// silent skip, and so is a lane declaring it requires no acceptance (its
// `acceptance` declaration: no criterion to carry). Warn only — the request, the created work item, the exit
// code and stdout are untouched. The text carries no braces: acceptance
// helpers slice JSON from the first one in merged output.
func warnAcceptanceCarrier(ctx *Context, req aihubclient.CreateWorkItemRequest) {
	if req.BundleName == nil || *req.BundleName == "" {
		return
	}
	bundle := *req.BundleName
	fm := laneOfCreate(ctx, req.Project, bundle)
	if fm == nil || len(fm.Steps) == 0 || !fm.RequiresAcceptance() {
		return
	}
	ids := make([]string, 0, len(fm.Steps))
	for _, st := range fm.Steps {
		ids = append(ids, st.ID)
	}
	fmt.Fprintf(ctx.Stderr, "file create: bundle steps: %s = %s; every acceptance criterion must name the step that carries it, written as <criterion> — carried by <step id>\n", bundle, strings.Join(ids, " -> "))
}

// openOnBundleRefusal answers err, the create's failure, except aihub's
// CORE-409 OPEN_ON_BUNDLE: the work item was filed exclusive — the daemon
// sets that for a lane declaring `exclusive: true` — and another work item
// of the project on the lane is unfinished. That refusal keeps its typed
// code and names the open work item and its status; one still queued that
// no machine ever claimed (no assignee: aihub sets it at the first claim)
// was filed but not submitted — its filer stopped in between, or is
// submitting it right now — so the refusal says when it was filed and how
// to run or drop it. When the open work item cannot be read back, aihub's
// own refusal (it names the work item and its status) is answered.
func openOnBundleRefusal(ctx *Context, req aihubclient.CreateWorkItemRequest, err error) error {
	var ae *api.Error
	if !errors.As(err, &ae) || ae.Code != api.ErrCoreConflict || errorReason(ae) != "OPEN_ON_BUNDLE" || req.BundleName == nil {
		return err
	}
	items, lerr := ctx.aihub().ListWorkItems(aihubclient.WorkItemFilter{Project: req.Project, Bundle: *req.BundleName, Limit: 200})
	if lerr != nil {
		return err
	}
	var open *api.WorkItem // the one aihub names: the unfinished one first filed
	for i := range items {
		switch items[i].Status {
		case api.StatusWrapped, api.StatusFailed, api.StatusCanceled:
			continue
		}
		if open == nil || items[i].Seq < open.Seq {
			open = &items[i]
		}
	}
	if open == nil {
		return err
	}
	name := api.DisplayName(open.Slug, open.ID)
	msg := fmt.Sprintf("file create: %s of %s is %s on the lane %s, which declares exclusive: true — one unfinished work item at a time, nothing was filed", name, req.Project, open.Status, *req.BundleName)
	if open.Status == api.StatusQueued && open.Assignee == nil {
		msg += fmt.Sprintf("; it was filed at %s and no machine has claimed it: unless its filer is submitting it right now, run it with `pf submit %s` or drop it with `pf cancel %s`", open.CreatedAt, name, name)
	}
	return &api.Error{Code: ae.Code, Detail: msg, Extra: ae.Extra}
}

// errorReason reads a typed error's machine-readable sub-reason.
func errorReason(ae *api.Error) string {
	var m struct {
		Reason string `json:"reason"`
	}
	if len(ae.Extra) == 0 || json.Unmarshal(ae.Extra, &m) != nil {
		return ""
	}
	return m.Reason
}

// reasonErr renders a write failure — a dependency write
// (DEPENDENCY_CYCLE ...), a file edit (CHILD_RUNNING, IMMUTABLE ...) —
// with the server's reason next to the code, which the plain envelope
// line would otherwise drop.
func reasonErr(err error) error {
	var ae *api.Error
	if !errors.As(err, &ae) {
		return err
	}
	var extra struct {
		Reason string `json:"reason"`
	}
	if len(ae.Extra) > 0 && json.Unmarshal(ae.Extra, &extra) == nil && extra.Reason != "" {
		return &api.Error{Code: ae.Code, Detail: extra.Reason + ": " + ae.Detail, Extra: ae.Extra}
	}
	return err
}

// fileDep manages `blocks` edges (the only kind the CLI exposes,
// polyforge#161). add/rm take the blocking work item first: "A blocks
// B" is `pf file dep add A B`.
func fileDep(ctx *Context, args []string) error {
	if len(args) == 0 {
		return fmt.Errorf("file dep: expected add|rm|list (see `pf help file`)")
	}
	sub, rest := args[0], args[1:]
	f := subFlags(ctx, "file dep "+sub)
	rest, err := parseCommandArgs(f, rest)
	if err != nil {
		return err
	}
	var (
		raw  json.RawMessage
		self string
	)
	switch sub {
	case "add", "rm":
		if len(rest) != 2 {
			return fmt.Errorf("file dep %s: expected <blocking> <blocked> (\"A blocks B\" is `pf file dep %s A B`)", sub, sub)
		}
		blocking, blocked := rest[0], rest[1]
		ctx.bindRef(blocking) // a <project>#<seq> names its Cell in a shared directory (polyforge#291)
		ctx.bindRef(blocked)
		if sub == "add" {
			raw, err = ctx.aihub().AddBlocksDependency(blocking, blocked)
		} else {
			raw, err = ctx.aihub().RemoveBlocksDependency(blocking, blocked)
		}
		if err != nil {
			if ctx.JSON {
				return err
			}
			return reasonErr(err)
		}
		self = blocked
	case "list":
		if len(rest) != 1 {
			return fmt.Errorf("file dep list: expected exactly one work item id")
		}
		self = rest[0]
		ctx.bindRef(self) // a <project>#<seq> names its Cell in a shared directory (polyforge#291)
		if raw, err = ctx.aihub().DependenciesRaw(self); err != nil {
			return err
		}
	default:
		return fmt.Errorf("file dep: unknown action %q (expected add|rm|list)", sub)
	}
	finishAs(ctx, raw, func(d *depsView) {
		fmt.Fprintf(ctx.Stdout, "%s\n", self)
		renderDeps(ctx.Stdout, d)
	})
	return nil
}

// fileEdit issues a PATCH with only the flags actually provided.
func fileEdit(ctx *Context, args []string) error {
	f := subFlags(ctx, "file edit")
	var (
		goal      optString
		content   optString
		labels    stringList
		priority  optString
		milestone optString
		waitingOn optString
		bundle    optString
		parent    optString
		useStdin  = f.Bool("stdin", false, "read the full PATCH-body JSON from stdin")
	)
	f.Var(&bundle, "bundle", "bundle_name (empty string unbinds); aihub accepts it only while the work item is queued and never claimed")
	f.Var(&goal, "goal", "new goal")
	f.Var(&content, "content", "new markdown background; '-' reads stdin, '@file' reads a file")
	f.Var(&labels, "label", "labels (repeatable; replaces the whole set)")
	f.Var(&priority, "priority", "low|normal|high|urgent")
	f.Var(&milestone, "milestone", "milestone (empty string clears it)")
	f.Var(&waitingOn, "waiting-on", "waiting_on value")
	f.Var(&parent, "parent", `only "" — detaches the work item from its parent (aihub refuses a running one; re-parenting is not supported)`)
	// No --attr: attrs are set at create only — aihub's PATCH whitelist
	// (core patchableFields) refuses the key with CORE-400 IMMUTABLE.
	rest, err := parseCommandArgs(f, args)
	if err != nil {
		return err
	}
	if len(rest) != 1 && !*useStdin {
		return fmt.Errorf("file edit: expected exactly one work item id")
	}
	var id string
	if len(rest) == 1 {
		id = rest[0]
	}

	body := map[string]any{}
	if *useStdin {
		raw, err := io.ReadAll(ctx.Stdin)
		if err != nil {
			return err
		}
		if err := json.Unmarshal(raw, &body); err != nil {
			return fmt.Errorf("stdin JSON: %w", err)
		}
		if v, ok := body["id"].(string); ok && id == "" {
			id = v
		}
		delete(body, "id")
	}
	if id == "" {
		return fmt.Errorf("file edit: work item id required")
	}
	ctx.bindRef(id) // a <project>#<seq> names its Cell in a shared directory (polyforge#291)
	// polyforge#77: aihub only clears parent_id (re-parenting is
	// IMMUTABLE); a non-empty value is refused here, before the wire.
	if parent.IsSet() && parent.Val() != "" {
		return fmt.Errorf(`file edit: --parent only detaches (--parent ""); re-parenting %s under %s is not supported`, id, parent.Val())
	}
	if goal.IsSet() {
		body["goal"] = goal.Val()
	}
	if content.IsSet() {
		s, err := readValueOrStdin(ctx, content.Val())
		if err != nil {
			return err
		}
		body["content"] = s
	}
	if len(labels) > 0 {
		body["labels"] = []string(labels)
	}
	if priority.IsSet() {
		body["priority"] = priority.Val()
	}
	if milestone.IsSet() {
		body["milestone"] = milestone.Ptr()
	}
	if waitingOn.IsSet() {
		body["waiting_on"] = waitingOn.Ptr()
	}
	if bundle.IsSet() {
		if bundle.Val() == "" {
			body["bundle_name"] = nil // JSON null unbinds the name
		} else {
			body["bundle_name"] = bundle.Val()
		}
	}
	if parent.IsSet() {
		body["parent_id"] = nil // JSON null detaches the child
	}
	raw, err := ctx.aihub().PatchWorkItem(id, body)
	if err != nil {
		if ctx.JSON {
			return err // --json keeps the server envelope verbatim
		}
		return reasonErr(err)
	}
	finishAs(ctx, raw, func(wi *WIView) {
		fmt.Fprintln(ctx.Stdout)
		renderWIDetail(ctx.Stdout, wi)
	})
	return nil
}

// fileComment appends one comment to a work item. There is no edit and
// no delete: this is the only comment write.
func fileComment(ctx *Context, args []string) error {
	f := subFlags(ctx, "file comment")
	var (
		body    optString
		replyTo optString
	)
	f.Var(&body, "body", "comment text ('-' reads stdin, '@file' reads a file)")
	f.Var(&replyTo, "reply-to", "id of an earlier comment on the SAME work item")
	rest, err := parseCommandArgs(f, args)
	if err != nil {
		return err
	}
	if len(rest) != 1 {
		return fmt.Errorf("file comment: expected exactly one work item id")
	}
	ctx.bindRef(rest[0]) // a <project>#<seq> names its Cell in a shared directory (polyforge#291)
	if !body.IsSet() {
		return fmt.Errorf("file comment: --body is required")
	}
	text, err := readValueOrStdin(ctx, body.Val())
	if err != nil {
		return err
	}
	req := api.AddCommentRequest{Body: text}
	if replyTo.IsSet() {
		req.ReplyTo = replyTo.Val()
	}
	raw, err := ctx.aihub().AddComment(rest[0], req)
	if err != nil {
		return err
	}
	finishAs(ctx, raw, func(c *api.Comment) {
		fmt.Fprintln(ctx.Stdout)
		renderComment(ctx.Stdout, *c)
	})
	return nil
}

// fileShow reads the detail record.
func fileShow(ctx *Context, args []string) error {
	f := subFlags(ctx, "file show")
	rest, err := parseCommandArgs(f, args)
	if err != nil {
		return err
	}
	if len(rest) != 1 {
		return fmt.Errorf("file show: expected exactly one work item id")
	}
	ctx.bindRef(rest[0]) // a <project>#<seq> names its Cell in a shared directory (polyforge#291)
	raw, err := ctx.aihub().GetWorkItemRaw(rest[0])
	if err != nil {
		return err
	}
	// The human face appends the dependency block (polyforge#161); --json
	// stays the verbatim work-item body (it carries waiting_for).
	var deps *depsView
	if !ctx.JSON {
		draw, err := ctx.aihub().DependenciesRaw(rest[0])
		if err != nil {
			return err
		}
		deps = &depsView{}
		if err := json.Unmarshal(draw, deps); err != nil {
			return fmt.Errorf("file show: dependencies: %w", err)
		}
	}
	finishAs(ctx, raw, func(wi *WIView) {
		fmt.Fprintln(ctx.Stdout)
		renderWIDetail(ctx.Stdout, wi)
		renderDeps(ctx.Stdout, deps)
	})
	return nil
}

// readValueOrStdin resolves a value flag: "-" reads all stdin, "@path"
// reads a file, anything else is the literal value.
func readValueOrStdin(ctx *Context, v string) (string, error) {
	switch {
	case v == "-":
		b, err := io.ReadAll(ctx.Stdin)
		if err != nil {
			return "", err
		}
		return string(b), nil
	case strings.HasPrefix(v, "@"):
		b, err := os.ReadFile(strings.TrimPrefix(v, "@"))
		if err != nil {
			return "", err
		}
		return string(b), nil
	default:
		return v, nil
	}
}

// parseAttrValue decodes an --attr flag value: JSON when it parses, plain
// string otherwise.
func parseAttrValue(v string) (any, error) {
	var out any
	if err := json.Unmarshal([]byte(v), &out); err == nil {
		return out, nil
	}
	return v, nil
}

// attrsFromFlags builds one attrs object from a create's --attr flags
// (polyforge#174): a key is an attrs path — a key with dots nests as
// the path it names (split.origin=X stores {"split":{"origin":"X"}}),
// the same dot path `pf queue --attr` filters on, and a key without
// dots stays one top-level key. Paths that share only a prefix merge;
// a path assigned twice (even with the same value), a path assigned
// beside its sub-path (an object VALUE beside its sub-path included:
// a flag's JSON value is never a container to descend into), or an
// empty segment (a..b, a leading or trailing dot) refuse the whole
// create. The collisions are decided on the declared paths alone,
// before anything is built, so the refusal never depends on flag
// order (review r1#1).
func attrsFromFlags(attrs kvList) (map[string]any, error) {
	segsOf := make([][]string, len(attrs))
	for i, kv := range attrs {
		segs := strings.Split(kv.Key, ".")
		for _, seg := range segs {
			if seg == "" {
				return nil, fmt.Errorf("--attr %s: %q is not an attrs path (empty segment)", kv.Key, kv.Key)
			}
		}
		segsOf[i] = segs
	}
	for i := 0; i < len(segsOf); i++ {
		for j := i + 1; j < len(segsOf); j++ {
			if pathSegmentsEqual(segsOf[i], segsOf[j]) {
				return nil, fmt.Errorf("--attr %s: the path %q is assigned twice", attrs[i].Key, attrs[i].Key)
			}
			if pathOverlaps(segsOf[i], segsOf[j]) {
				return nil, fmt.Errorf("--attr %s: the path %q is assigned beside its sub-path %q — a parent and its sub-path cannot both be assigned", attrs[i].Key, attrs[i].Key, attrs[j].Key)
			}
		}
	}
	root := map[string]any{}
	for i, kv := range attrs {
		v, err := parseAttrValue(kv.Value)
		if err != nil {
			return nil, fmt.Errorf("--attr %s: %w", kv.Key, err)
		}
		cur := root
		for k, seg := range segsOf[i] {
			if k == len(segsOf[i])-1 {
				cur[seg] = v
				break
			}
			nxt, ok := cur[seg].(map[string]any)
			if !ok {
				nxt = map[string]any{}
				cur[seg] = nxt
			}
			cur = nxt
		}
	}
	return root, nil
}

// pathSegmentsEqual answers whether two paths are the same segments.
func pathSegmentsEqual(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// pathOverlaps answers whether one path is a strict segment-prefix of
// the other (equal paths are pathSegmentsEqual's own case).
func pathOverlaps(a, b []string) bool {
	n := len(a)
	if len(b) < n {
		n = len(b)
	}
	if n == len(a) && n == len(b) {
		return false
	}
	for i := 0; i < n; i++ {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// ---------------------------------------------------------------------------
// queue — WI list + ready-queue (direct to aihub).
// ---------------------------------------------------------------------------

var cmdQueue = &Command{
	Name:    "queue",
	Group:   GroupData,
	Summary: "List work items / show the ready queue",
	Usage: "pf queue [--project P] [--status S] [--bundle L] [--attr <path>=<value>]... [--limit N] [--summary]\n" +
		"pf queue --project P [<filters>] [--limit N] [--summary] --after <cursor>\n" +
		"pf queue --ready [--project P]\n\n" +
		"Without --project: one merged list over ALL mapped projects (the\n" +
		"[workspace] mapping in cli.toml); --project P is passed to aihub\n" +
		"unvalidated (read-only: the mapping governs placement, not knowledge).\n" +
		"--bundle and --attr pass straight through as aihub's list filters\n" +
		"(?bundle=L, ?attr=<path>:<value>; each --attr is split at its first\n" +
		"'=', the rest is the value verbatim, aihub checks the path), e.g.\n" +
		"pf queue --bundle <lane> --attr x.y=z.\n\n" +
		"--summary reads aihub's summary list (GET /api/v1/work-items/summary):\n" +
		"the same rows and table without the ticket bodies — no content,\n" +
		"attrs, labels or comments; each row's content_facts keep the marks.\n" +
		"An AIHub that predates it answers CORE-404 and the verb fails (no\n" +
		"fall back to the full list).\n\n" +
		"A list answer is one page, newest first (created_at, then id), with\n" +
		"next_cursor: the next page's --after value, \"\" on the last page.\n" +
		"--after continues one project's list (--project required), with the\n" +
		"same filters, --limit and --summary; an AIHub that predates paging\n" +
		"answers no next_cursor and the verb fails.",
	Setup: func(fs *flag.FlagSet) {
		fs.String("project", "", "project name (optional: absent = all mapped projects, merged; present = passed to aihub unvalidated)")
		fs.Bool("ready", false, "show the ready queue instead of the list")
		fs.String("status", "", "filter: queued|running|paused|blocked|wrapped|failed|canceled")
		fs.String("bundle", "", "filter: the lane (bundle) name, passed to aihub as ?bundle= (list mode only)")
		fs.Var(&stringList{}, "attr", "filter <path>=<value>: the attr at the dot path is that string, passed to aihub as "+
			"?attr=<path>:<value> (repeatable, all must hold; split at the first '='; list mode only)")
		fs.Int("limit", 0, "cap the list at N items (1..200; default list mode only — "+
			"cannot be combined with --ready; omitted = the server's default cap)")
		fs.Bool("summary", false, "list the summary rows only — no content, attrs, labels or comments "+
			"(aihub's GET /work-items/summary; list mode only, cannot be combined with --ready)")
		fs.String("after", "", "continue the list after this cursor — a previous page's next_cursor "+
			"(passed to aihub as ?after=; needs --project, cannot be combined with --ready)")
	},
	Run: func(ctx *Context, fs *flag.FlagSet, args []string) error {
		if len(args) != 0 {
			return fmt.Errorf("queue: unexpected arguments %v", args)
		}
		// Local flag validation, ahead of any config resolution or wire
		// call (same discipline as recall's --limit): a typo fails loudly
		// here and no request is sent. Unlike recall there is no CLI-side
		// default — an omitted --limit stays 0, so ?limit= is left off
		// the wire and the server's own default cap applies. An explicit
		// out-of-range value (including 0) is still refused loudly: Visit
		// tells "user typed it" apart from "flag not passed".
		limit := intFlag(fs, "limit")
		var limitSet bool
		fs.Visit(func(f *flag.Flag) {
			if f.Name == "limit" {
				limitSet = true
			}
		})
		if limitSet {
			// The combination restriction is structural, so it is reported
			// ahead of the value range.
			if boolFlag(fs, "ready") {
				return fmt.Errorf("queue: --limit cannot be combined with --ready " +
					"(it caps the default list mode only)")
			}
			if limit < 1 || limit > 200 {
				return fmt.Errorf("queue: --limit must be 1..200")
			}
		}
		filter := aihubclient.WorkItemFilter{Status: stringFlag(fs, "status"), Bundle: stringFlag(fs, "bundle"), Limit: limit}
		for _, a := range *fs.Lookup("attr").Value.(*stringList) {
			path, value, ok := strings.Cut(a, "=")
			if !ok || path == "" {
				return fmt.Errorf("queue: --attr %q is not <path>=<value>", a)
			}
			filter.Attrs = append(filter.Attrs, path+":"+value)
		}
		if boolFlag(fs, "ready") && (filter.Bundle != "" || len(filter.Attrs) > 0) {
			return fmt.Errorf("queue: --bundle/--attr cannot be combined with --ready " +
				"(they filter the default list mode only)")
		}
		summary := boolFlag(fs, "summary")
		if summary && boolFlag(fs, "ready") {
			return fmt.Errorf("queue: --summary cannot be combined with --ready " +
				"(it summarizes the default list mode only)")
		}
		filter.After = stringFlag(fs, "after")
		proj := stringFlag(fs, "project")
		if filter.After != "" {
			// A cursor continues one list query: the merged mode runs one
			// per project, and the ready queue does not page.
			if boolFlag(fs, "ready") {
				return fmt.Errorf("queue: --after cannot be combined with --ready (the ready queue does not page)")
			}
			if proj == "" {
				return fmt.Errorf("queue: --after needs --project (a cursor continues one project's list)")
			}
		}
		ctx.bindProject(proj) // --project names its Cell in a shared directory (polyforge#291)
		// polyforge#18: the mapping this verb merges over, marks against and
		// names in its empty-mapping refusal is the routed Cell's
		// (profile.go's routedCellMapping), never the Host file's alone —
		// a named Cell's queue never silently lists another Cell's
		// projects. An unreadable routed mapping is a loud refusal, exactly
		// like the placement verbs'.
		if proj == "" {
			// polyforge#291: in a directory several Cells map, the
			// project-less queue lists every one of them, each row naming
			// its Cell
			if cells := ctx.candidateCells(); len(cells) > 1 {
				return queueAcrossCells(ctx, cells, boolFlag(fs, "ready"), summary, filter)
			}
		}
		plan, mapFile, err := ctx.routedCellMapping()
		if err != nil {
			return err
		}
		if proj == "" {
			// polyforge#113: no ambient default project exists. Without
			// --project the verb covers ALL mapped projects in one merged
			// presentation; with no mapping at all it fails loudly with
			// guidance — it never silently lists nothing.
			if plan.Empty() {
				return unboundProjectRequired("queue", mapFile)
			}
			return queueMerged(ctx, plan, boolFlag(fs, "ready"), summary, filter)
		}
		// An explicit --project passes through to aihub UNVALIDATED
		// (mapped or not — exactly one query; the mapping governs
		// placement, not knowledge).
		var raw json.RawMessage
		filter.Project = proj
		switch {
		case boolFlag(fs, "ready"):
			raw, err = ctx.aihub().ReadyQueueRaw(proj)
		case summary:
			raw, err = queueSummaries(ctx, filter)
		default:
			raw, err = ctx.aihub().ListWorkItemsFilteredRaw(filter)
		}
		if err != nil {
			return err
		}
		var page struct {
			NextCursor *string `json:"next_cursor"`
		}
		if filter.After != "" {
			// The paged list's answer contract (reference.md §4.1): a page
			// always carries next_cursor ("" on the last page). An answer
			// to ?after= without it is not a page — an AIHub that predates
			// paging ignores ?after= and answers the first page again — so
			// it is refused, never shown as the page after the cursor. A
			// check on the answer's shape, not a version branch: there is
			// no fallback path, and it stays while the contract does. The
			// host service matches the `queue --after:` prefix
			// (v0.3.0/workstation/service/work-items.ts): keep it.
			if json.Unmarshal(raw, &page) != nil || page.NextCursor == nil {
				return fmt.Errorf("queue --after: this AIHub does not page the work-item list (its answer " +
					"carries no next_cursor: it predates paging) — upgrade the AIHub, or list without --after")
			}
		}
		// Both faces render the items segment; --json is the raw server
		// body (no acceptance_missing / analysis_missing: those are the
		// merged document's). A summary row decodes into the same WIView:
		// its keys are the full row's, its content_facts mark it.
		finishAs(ctx, raw, func(l *itemList[WIView]) {
			markNeedsInteraction(l.Items, laneResolver(readDaemonFacts(ctx), plan))
			fmt.Fprintf(ctx.Stdout, "%d work item(s)\n", len(l.Items))
			renderWITable(ctx.Stdout, l.Items)
			renderMissingLanes(ctx, plan, l.Items)
			_ = json.Unmarshal(raw, &page)
			if page.NextCursor != nil && *page.NextCursor != "" {
				fmt.Fprintf(ctx.Stdout, "\nmore work items: --after %s\n", *page.NextCursor)
			}
		})
		return nil
	},
}

// queueMerged is queue without --project over a non-empty mapping: one
// merged presentation of every mapped project's list (or ready queue),
// each row's project identifiable (PROJECT column; --json emits ONE
// merged items array — records already carry their project server-side).
// --limit and the other filters apply per-project (each query is one
// server call); a
// per-project fetch failure fails the verb naming the project — fake
// coverage is worse than none. Determinism: mapping declaration order,
// then the server's own order within each project.
func queueMerged(ctx *Context, m *mapping.Plan, ready, summary bool, filter aihubclient.WorkItemFilter) error {
	items, err := queueItems(ctx, m, ready, summary, filter)
	if err != nil {
		return err
	}
	if ctx.JSON {
		// ONE merged document; lanes_missing lists the queued items a
		// claim refuses because their lane is not in the daemon's lane
		// set (WFC-123; absent when there is none or the daemon is down).
		if b, err := json.Marshal(queueDoc(items, queueMissingLanes(ctx, m, items), summary)); err == nil {
			ctx.Out(b)
		}
		return nil
	}
	fmt.Fprintf(ctx.Stdout, "%d work item(s)\n", len(items))
	renderWITable(ctx.Stdout, items)
	renderMissingLanes(ctx, m, items)
	return nil
}

// queueAcrossCells is queue without --project in a directory several
// Cells map (polyforge#291): each candidate Cell's merged list (every
// project its mapping carries, through its own connection), in Cell
// order, each row naming its Cell — the CELL column, and `cell` on every
// --json item. A Cell whose mapping is empty contributes nothing; a
// Cell's read failure fails the verb naming the Cell.
func queueAcrossCells(ctx *Context, cells []string, ready, summary bool, filter aihubclient.WorkItemFilter) error {
	var items []WIView
	var missing []laneMissing
	for _, profile := range cells {
		cctx := ctx.forCell(profile)
		m, _, err := cctx.routedCellMapping()
		if err != nil {
			return fmt.Errorf("queue: Cell %s: %w", profile, err)
		}
		if m.Empty() {
			continue
		}
		got, err := queueItems(cctx, m, ready, summary, filter)
		if err != nil {
			return fmt.Errorf("queue: Cell %s: %w", profile, err)
		}
		for i := range got {
			got[i].Cell = profile
		}
		items = append(items, got...)
		missing = append(missing, queueMissingLanes(cctx, m, got)...)
	}
	if ctx.JSON {
		if b, err := json.Marshal(queueDoc(items, missing, summary)); err == nil {
			ctx.Out(b)
		}
		return nil
	}
	fmt.Fprintf(ctx.Stdout, "%d work item(s) across Cells %s\n", len(items), strings.Join(cells, ", "))
	renderWITable(ctx.Stdout, items)
	if len(missing) > 0 {
		fmt.Fprintf(ctx.Stdout, "\n%s\n", missingLanesText(missing))
	}
	return nil
}

// queueDoc is the merged --json document over items: each item whole, or
// with summary its summary row (queueSummaryRow).
func queueDoc(items []WIView, missing []laneMissing, summary bool) any {
	if summary {
		rows := make([]queueSummaryRow, len(items))
		for i := range items {
			rows[i] = summaryRow(items[i])
		}
		return struct {
			Items        []queueSummaryRow `json:"items"`
			Total        int               `json:"total"`
			LanesMissing []laneMissing     `json:"lanes_missing,omitempty"`
		}{Items: rows, Total: len(rows), LanesMissing: missing}
	}
	return struct {
		Items        []WIView      `json:"items"`
		Total        int           `json:"total"`
		LanesMissing []laneMissing `json:"lanes_missing,omitempty"`
	}{Items: items, Total: len(items), LanesMissing: missing}
}

// queueSummaries reads the summary list a filter selects (polyforge#286).
// An AIHub that predates GET /work-items/summary resolves "summary" as a
// work-item reference and answers CORE-404: the verb fails naming that
// cause — it never reads the full list instead.
//
// The CORE-404 rewrite is version-mismatch transition code (AGENTS.md,
// No backward-compatibility code): the route always exists from v0.3.0 on
// and answers no CORE-404 of its own, so delete the rewrite — and its
// sentence in commands.md and verbs/queue.md, and the host service's
// branch matching it (v0.3.0/workstation/service/work-items.ts, the
// `queue --summary:` CORE-404 case of its pf error text) — once v0.3.0 is
// tagged and the PUBLIC AIHub runs v0.3.0 or later; the plain CORE-404
// then passes through. Until then the host service matches the error
// prefixes `queue --summary:` (here) and `queue --after:` (the verb's
// next_cursor check): rewording either message keeps its prefix.
func queueSummaries(ctx *Context, filter aihubclient.WorkItemFilter) (json.RawMessage, error) {
	raw, err := ctx.aihub().ListWorkItemSummariesRaw(filter)
	var ae *api.Error
	if errors.As(err, &ae) && ae.Code == api.ErrCoreNotFound {
		return nil, &api.Error{Code: ae.Code, Detail: fmt.Sprintf("queue --summary: this AIHub has no work-item "+
			"summary list (GET /api/v1/work-items/summary answered %q: the AIHub predates it) — upgrade the "+
			"AIHub, or run pf queue without --summary", ae.Detail)}
	}
	return raw, err
}

// queueItems reads the merged list of every project of m through ctx's
// Cell (queueMerged's read half), marked for interaction; with summary
// the summary list's rows.
func queueItems(ctx *Context, m *mapping.Plan, ready, summary bool, filter aihubclient.WorkItemFilter) ([]WIView, error) {
	projects := m.Projects()
	var items []WIView
	for _, p := range projects {
		// polyforge#30 (AC6): the default view lists no deactivated
		// project — one project read decides, and its list is never even
		// queried. A status read that fails falls through to the list
		// query, which answers with its own error, exactly as before.
		if raw, err := ctx.aihub().GetProject(p); err == nil {
			var proj struct {
				Status string `json:"status"`
			}
			if json.Unmarshal(raw, &proj) == nil && proj.Status == api.ProjectStatusDeactivated {
				continue
			}
		}
		var (
			raw json.RawMessage
			err error
		)
		filter.Project = p
		switch {
		case ready:
			raw, err = ctx.aihub().ReadyQueueRaw(p)
		case summary:
			raw, err = queueSummaries(ctx, filter)
		default:
			raw, err = ctx.aihub().ListWorkItemsFilteredRaw(filter)
		}
		if err != nil {
			return nil, fmt.Errorf("queue: project %s: %w", p, err)
		}
		var l itemList[WIView]
		if err := json.Unmarshal(raw, &l); err != nil {
			return nil, fmt.Errorf("queue: project %s: %w", p, err)
		}
		items = append(items, l.Items...)
	}
	// a queued execution ticket without acceptance or without an
	// analysis section on a lane requiring one is marked (the
	// auto-pull wave skips it): the STATUS cell, acceptance_missing and
	// analysis_missing — judged through the routed Cell's mapping m.
	markNeedsInteraction(items, laneResolver(readDaemonFacts(ctx), m))
	return items, nil
}

// queueMissingLanes answers the queued items of items bound to a lane
// their workspace's lane set does not carry (WFC-123): a claim refuses
// each and it stays queued. nil when the daemon does not answer (its lane
// set is unknown) or none is. The lane sets come through the routed
// Cell's mapping m.
func queueMissingLanes(ctx *Context, m *mapping.Plan, items []WIView) []laneMissing {
	f := readDaemonFacts(ctx)
	if !f.reachable || f.workflowsDir == "" {
		return nil
	}
	return missingLanes(projectLaneSets(f.workflowsDir, m), items)
}

// renderMissingLanes prints the WFC-123 line under the human queue table.
func renderMissingLanes(ctx *Context, m *mapping.Plan, items []WIView) {
	if rows := queueMissingLanes(ctx, m, items); len(rows) > 0 {
		fmt.Fprintf(ctx.Stdout, "\n%s\n", missingLanesText(rows))
	}
}

// ---------------------------------------------------------------------------
// cancel — terminate a non-active WI (direct to aihub).
// ---------------------------------------------------------------------------

var cmdCancel = &Command{
	Name:    "cancel",
	Group:   GroupData,
	Summary: "Cancel (abandon) a queued/paused/blocked work item",
	Usage:   "pf cancel <id>",
	Setup:   func(fs *flag.FlagSet) {},
	Run: func(ctx *Context, fs *flag.FlagSet, args []string) error {
		if len(args) != 1 {
			return fmt.Errorf("cancel: expected exactly one work item id")
		}
		ctx.bindRef(args[0]) // a <project>#<seq> names its Cell in a shared directory (polyforge#291)
		raw, err := ctx.aihub().CancelWorkItem(args[0])
		if err != nil {
			return err
		}
		finishAs(ctx, raw, func(wi *api.WorkItem) {
			fmt.Fprintf(ctx.Stdout, "cancelled %s (status %s)\n", wi.Slug, wi.Status)
		})
		return nil
	},
}

// ---------------------------------------------------------------------------
// recall — memory retrieval (direct to the aihub memory face).
// ---------------------------------------------------------------------------

var cmdRecall = &Command{
	Name:    "recall",
	Group:   GroupData,
	Summary: "Search project memories (or browse them, with no query)",
	Usage:   "pf recall --project P <query> [--any] [--type T] [--tags a,b] [--limit N] [--writer-kind session|step]\n       pf recall --project P [--after CURSOR] [--sort updated|created] [--type T] [--tags a,b] [--limit N] [--writer-kind session|step]",
	Setup: func(fs *flag.FlagSet) {
		fs.String("project", "", "project name (required; a bound Cell validates it against its [workspace] mapping, an unbound Cell leaves it to aihub)")
		fs.String("q", "", "query text (alternative to the positional argument); none = browse mode")
		fs.String("type", "", "memory type filter: exact (experience.debug), prefix (experience.*), or * (all types)")
		fs.String("tags", "", "comma-separated tags")
		fs.Int("limit", 20, "max results / browse page size (1..200; default 20)")
		fs.Bool("any", false, "ranked any-term match (memories sharing ANY of the query's words, best first) instead of the default every-word match; for long queries")
		// No default for --sort: aihub refuses sort on a keyword search
		// (MEM-400), so a default would break every keyword recall; browse
		// without --sort is aihub's own default, updated.
		fs.String("after", "", "browse mode: continue after a previous page's next cursor")
		fs.String("sort", "", "browse mode: updated (aihub's default) or created, both descending")
		fs.String("writer-kind", "", "writer filter: session or step (memories the daemon stamped as a session or a step dispatch)")
	},
	Run: func(ctx *Context, fs *flag.FlagSet, args []string) error {
		q := stringFlag(fs, "q")
		if q == "" {
			q = strings.Join(args, " ")
		}
		browse := strings.TrimSpace(q) == ""
		after, sort := stringFlag(fs, "after"), stringFlag(fs, "sort")
		// The writer filter is the #107 wire name verbatim, validated
		// locally: an illegal value fails loudly here and no request is
		// sent (an omitted flag is no filter at all — nothing default
		// rides the wire).
		writerKind := stringFlag(fs, "writer-kind")
		switch writerKind {
		case "":
		case "session", "step":
		default:
			return fmt.Errorf("recall: --writer-kind must be session or step (got %q)", writerKind)
		}
		// Local flag validation, ahead of any config resolution or wire
		// call: a refusal fails loudly here and no request is sent.
		if browse && boolFlag(fs, "any") {
			return fmt.Errorf("recall: --any ranks a keyword search and needs a query; browse mode (no query, the human direct-aihub path) lists by --sort instead")
		}
		if ctx.Task != "" {
			// Browse is the human direct-aihub shape: the
			// daemon's task memory proxy is search-only.
			if browse {
				return fmt.Errorf("recall: a query is required inside a task — browse mode (no query, --after, --sort) is the human direct-aihub path; task agents search only")
			}
			if after != "" || sort != "" {
				return fmt.Errorf("recall: --after and --sort are browse flags of the human direct-aihub path; a task agent searches only")
			}
			if writerKind != "" {
				return fmt.Errorf("recall: --writer-kind is a filter of the human direct-aihub path; a task agent searches only")
			}
		}
		// The default-20 limit is the CLI's product choice (aihub's
		// browse default is 20 too; its keyword default 50 stays a wire
		// backstop for other callers).
		limit := intFlag(fs, "limit")
		if limit < 1 || limit > 200 {
			return fmt.Errorf("recall: --limit must be 1..200")
		}
		memType, err := recallTypeFilter(stringFlag(fs, "type"))
		if err != nil {
			return err
		}
		proj := stringFlag(fs, "project")
		if proj == "" {
			return projectRequired(ctx, "recall", errors.New("recall: --project is required — there is no default project (polyforge#113); the routing skill derives it from the WI under discussion"))
		}
		if err := checkPlacementProject(ctx, "recall", proj); err != nil && ctx.Task == "" {
			return err
		}
		var tagList []string
		if tags := stringFlag(fs, "tags"); tags != "" {
			tagList = strings.Split(tags, ",")
		}
		match := ""
		if boolFlag(fs, "any") {
			match = "any"
		}
		if browse {
			q = ""
		}
		// A keyword search forwards an explicitly given --after/--sort
		// too: aihub answers the mixed shape with MEM-400 itself.
		raw, err := ctx.searchMemories(proj, q, memType, tagList, limit, match, sort, after, writerKind)
		if err != nil {
			return err
		}
		// AC3 (polyforge#119): a server older than the writer filter
		// (polyforge#107) silently ignores it, so the REQUESTED filter is
		// proven against every returned item BEFORE any output — a mismatch
		// (another kind, or no kind at all on a pre-writer row) refuses
		// with nothing shown. The check's provable boundary (Q5): an empty
		// page and a page whose every item matches are accepted — a silent
		// filter that happens to match cannot be detected, and no probing
		// request is made to try.
		if writerKind != "" {
			if err := checkWriterKindConsistency(raw, writerKind); err != nil {
				return err
			}
		}
		if browse {
			finishAs(ctx, raw, func(p *memoryPage) { renderMemoryPage(ctx.Stdout, p) })
			return nil
		}
		finishAs(ctx, raw, func(l *itemList[memorySearchHit]) {
			fmt.Fprintf(ctx.Stdout, "%d hit(s)\n", len(l.Items))
			renderMemories(ctx.Stdout, l.Items)
		})
		return nil
	},
}

// checkWriterKindConsistency proves one filtered recall's answer against
// the requested --writer-kind value (AC3, polyforge#119): every returned
// item's writer_kind must equal want. The first item that does not — a
// different kind, or none at all — answers the refusal naming it, so a
// server that silently ignored the filter never shows its unfiltered
// rows as if they were filtered. An empty items list passes (the
// boundary the owner accepted, Q5).
func checkWriterKindConsistency(raw json.RawMessage, want string) error {
	var page struct {
		Items []struct {
			ID         string  `json:"id"`
			WriterKind *string `json:"writer_kind"`
		} `json:"items"`
	}
	if err := json.Unmarshal(raw, &page); err != nil {
		return fmt.Errorf("recall: the server's answer is not a memory page: %w", err)
	}
	for _, it := range page.Items {
		if it.WriterKind != nil && *it.WriterKind == want {
			continue
		}
		id := it.ID
		if id == "" {
			id = "(no id)"
		}
		return fmt.Errorf("recall: the server did not apply the --writer-kind %s filter (memory %s is not a %s write): the aihub is older than the writer filter and ignored it — nothing was shown; drop --writer-kind or upgrade the aihub", want, id, want)
	}
	return nil
}

// recallTypeFilter validates the --type form and returns the value to
// send on the wire. Exactly three forms are legal: a plain value
// (exact match), a trailing ".*" (prefix match — experience.* is
// interpreted by the store as the prefix "experience."), and a lone
// "*" (all types, normalized to no filter at all, exactly as if --type
// had been omitted). Any other "*" placement (*.debug, exp*rience,
// experience*, an empty prefix in .*) is a typo we refuse loudly
// instead of sending.
func recallTypeFilter(memType string) (string, error) {
	bad := fmt.Errorf("recall: --type must be a plain value (e.g. experience.debug), "+
		"a trailing .* prefix (e.g. experience.*), or * for all types; got %q", memType)
	switch {
	case memType == "" || memType == "*":
		return "", nil
	case strings.HasSuffix(memType, ".*"):
		if prefix := strings.TrimSuffix(memType, ".*"); prefix != "" && !strings.Contains(prefix, "*") {
			return memType, nil
		}
		return "", bad
	case strings.Contains(memType, "*"):
		return "", bad
	default:
		return memType, nil
	}
}

// ---------------------------------------------------------------------------
// remember — memory write face (the v1 CLI's read verb is `recall`; this
// is its write counterpart on the human side).
// ---------------------------------------------------------------------------

var cmdRemember = &Command{
	Name:    "remember",
	Group:   GroupData,
	Summary: "Store a project memory (the write face of `recall`)",
	Usage: "pf remember --project P --type T [--title S] [--visibility V] [--tags a,b] " +
		"[--work-item ID] [--related id,...] [--idempotency-key K] <content | - (stdin) | @file>",
	Setup: func(fs *flag.FlagSet) {
		fs.String("project", "", "project name (required; a bound Cell validates it against its [workspace] mapping, an unbound Cell leaves it to aihub)")
		fs.String("type", "", "memory type (required, e.g. experience.debug, fact.note)")
		fs.String("title", "", "memory title")
		fs.String("visibility", "project", "admin|private|project|team|public")
		fs.String("tags", "", "comma-separated tags")
		fs.String("work-item", "", "attributing work item id or <project>#<seq> slug (optional)")
		fs.String("related", "", "comma-separated ids of related memories (mem_…); stored as given — aihub does not check them")
		fs.String("idempotency-key", "", "retry key: the same key (same author and project) answers the original memory and writes nothing; once that memory is redacted it answers MEM-404")
	},
	Run: func(ctx *Context, fs *flag.FlagSet, args []string) error {
		memType := stringFlag(fs, "type")
		if strings.TrimSpace(memType) == "" {
			return fmt.Errorf("remember: --type is required (e.g. experience.debug)")
		}
		related, err := relatedMemoryIDs(stringFlag(fs, "related"))
		if err != nil {
			return err
		}
		proj := stringFlag(fs, "project")
		if proj == "" {
			return projectRequired(ctx, "remember", errors.New("remember: --project is required — there is no default project (polyforge#113)"))
		}
		if err := checkPlacementProject(ctx, "remember", proj); err != nil {
			return err
		}
		// The content: positional text, '-' for stdin, '@file' for a file.
		var content string
		switch {
		case len(args) == 1 && args[0] == "-":
			raw, err := io.ReadAll(ctx.Stdin)
			if err != nil {
				return err
			}
			content = string(raw)
		case len(args) == 1 && strings.HasPrefix(args[0], "@"):
			raw, err := os.ReadFile(strings.TrimPrefix(args[0], "@"))
			if err != nil {
				return err
			}
			content = string(raw)
		case len(args) >= 1:
			content = strings.Join(args, " ")
		default:
			return fmt.Errorf("remember: content is required (positional, '-' for stdin or '@file')")
		}
		if strings.TrimSpace(content) == "" {
			return fmt.Errorf("remember: content is required")
		}
		body := map[string]any{
			"project":    proj,
			"type":       memType,
			"content":    content,
			"visibility": stringFlag(fs, "visibility"),
		}
		if t := stringFlag(fs, "title"); t != "" {
			body["title"] = t
		}
		if tags := stringFlag(fs, "tags"); tags != "" {
			body["tags"] = strings.Split(tags, ",")
		}
		if wi := stringFlag(fs, "work-item"); wi != "" {
			body["work_item_id"] = wi
		}
		if len(related) > 0 {
			body["related"] = related
		}
		if key := stringFlag(fs, "idempotency-key"); key != "" {
			body["idempotency_key"] = key
		}
		var raw json.RawMessage
		if err := ctx.aihub().Do("POST", "/api/v1/memories", body, &raw); err != nil {
			return err
		}
		finishAs(ctx, raw, func(m *api.Memory) {
			if m.ID != "" {
				fmt.Fprintf(ctx.Stdout, "stored %s (type %s, visibility %s)\n", m.ID, m.Type, m.Visibility)
			}
		})
		return nil
	},
}

// relatedMemoryIDs splits remember's --related list ("" = none). aihub
// stores related ids as given, unchecked, so every element must at least
// be a memory id (mem_…): a blank element, whitespace anywhere in it
// (padding around a comma included) or another id kind is refused here,
// before any wire call.
func relatedMemoryIDs(list string) ([]string, error) {
	if list == "" {
		return nil, nil
	}
	ids := strings.Split(list, ",")
	for _, id := range ids {
		if !strings.HasPrefix(id, "mem_") || id == "mem_" || strings.IndexFunc(id, unicode.IsSpace) >= 0 {
			return nil, fmt.Errorf("remember: --related takes comma-separated memory ids (mem_…); got %q", id)
		}
	}
	return ids, nil
}

// ---------------------------------------------------------------------------
// memory — per-id memory read (the body face `recall` cannot serve:
// recall returns metadata per hit; a memory's body only comes back by
// id, from the server's per-id face) and per-id redaction.
// ---------------------------------------------------------------------------

var cmdMemory = &Command{
	Name:    "memory",
	Group:   GroupData,
	Summary: "Show one stored memory (metadata + body, by id), or redact one",
	Usage:   "pf memory show <id> [--max-bytes N]\n       pf memory redact <id>",
	Setup:   func(fs *flag.FlagSet) {},
	Run: func(ctx *Context, fs *flag.FlagSet, args []string) error {
		if len(args) == 0 {
			return fmt.Errorf("memory: expected show or redact (see `pf help memory`)")
		}
		sub, rest := args[0], args[1:]
		switch sub {
		case "show":
			return memoryShow(ctx, rest)
		case "redact":
			return memoryRedact(ctx, rest)
		default:
			return fmt.Errorf("memory: unknown action %q", sub)
		}
	},
}

// memoryRedact soft-deletes one memory by id: one POST
// /api/v1/memories/{id}/redact, aihub's existing face — the author or an
// admin only, irreversible; afterwards no read or search serves it, and
// the server answers an unknown, invisible and already-redacted id alike
// (MEM-404). Human mode prints `redacted <id>`, --json the server body.
//
// Reach: a human session only, through the daemon's /aihub proxy. A step
// never gets here (stepRefusal refuses the whole verb); a task agent's
// guard admits `memory` for `show` (taskAllowed), so redact refuses a task
// here, before any request; and the proxy refuses an agent process
// DAEMON-403 on its own.
func memoryRedact(ctx *Context, args []string) error {
	if ctx.Task != "" {
		return &api.Error{Code: api.ErrDaemonForbidden, Detail: fmt.Sprintf(
			"pf memory redact refused inside a task agent: a task reads memories (`pf recall`, `pf memory show`) only; redaction is a human session's write (PF_TASK_ID=%s is set — unset it if this is not a task)",
			os.Getenv("PF_TASK_ID"))}
	}
	rest, err := parseCommandArgs(subFlags(ctx, "memory redact"), args)
	if err != nil {
		return err
	}
	if len(rest) != 1 {
		return fmt.Errorf("memory redact: expected exactly one memory id")
	}
	id := rest[0]
	var raw json.RawMessage
	if err := ctx.aihub().Do("POST", "/api/v1/memories/"+url.PathEscape(id)+"/redact", nil, &raw); err != nil {
		return err
	}
	ctx.finishLine(raw, "redacted %s\n", id)
	return nil
}

// defaultMemoryShowCap is the human-mode body cap: 256 KiB. A larger
// body is truncated with the exact notice below; --max-bytes 0 lifts the
// cap entirely. The --json body is never capped at any value.
const defaultMemoryShowCap = 262144

// memoryMetaView is the human header's decode of the memory.Entry
// metadata JSON (additive: unknown fields are ignored — the raw bytes
// stay the --json face's authority).
type memoryMetaView struct {
	ID               string          `json:"id"`
	Type             string          `json:"type"`
	Title            string          `json:"title"`
	OwnerUserID      string          `json:"owner_user_id"`
	OwnerDisplayName string          `json:"owner_display_name"`
	WriterKind       *string         `json:"writer_kind"`
	WriterDetails    json.RawMessage `json:"writer_details"`
	Visibility       string          `json:"visibility"`
	UpdatedAt        string          `json:"updated_at"`
	ContentLen       int64           `json:"content_len"`
}

// memoryShow reads one memory by id: metadata from the default JSON face
// (GET /api/v1/memories/{id}) and the body from ?format=content — two
// requests, both through the aihub client's shared auth/typed-error
// path, never a bypass. Human mode prints the metadata header, a blank
// line, then the body capped at --max-bytes (default 256 KiB, 0 =
// unlimited), ending with the exact truncation notice when capped.
// --json emits the server metadata verbatim plus one CLI-added top-level
// "content" string carrying the full, never-truncated body. There is no
// --project flag: ids are globally unique and visibility is enforced
// server-side, so an unknown or invisible id answers the server's 404 as
// the typed CLI error (no probing, no special-casing).
func memoryShow(ctx *Context, args []string) error {
	return memoryShowWith(ctx, "memory show", args, ctx.readMemory)
}

// memoryShowWith is memoryShow reading through read (`pf step memory
// show` reads through the step's call, verbs_step.go).
func memoryShowWith(ctx *Context, name string, args []string, read func(id string) (json.RawMessage, []byte, error)) error {
	f := subFlags(ctx, name)
	maxBytes := f.Int("max-bytes", defaultMemoryShowCap,
		"human-mode body cap in bytes (default 262144; 0 = unlimited)")
	rest, err := parseCommandArgs(f, args)
	if err != nil {
		return err
	}
	if len(rest) != 1 {
		return fmt.Errorf("%s: expected exactly one memory id", name)
	}
	capBytes := *maxBytes
	if capBytes < 0 {
		return fmt.Errorf("%s: --max-bytes must be >= 0 (0 = unlimited)", name)
	}
	id := rest[0]
	metaRaw, body, err := read(id)
	if err != nil {
		return err
	}
	var meta memoryMetaView
	if err := json.Unmarshal(metaRaw, &meta); err != nil {
		return fmt.Errorf("memory show: metadata decode: %w", err)
	}
	if ctx.JSON {
		doc, err := memoryJSONWithContent(metaRaw, string(body))
		if err != nil {
			return err
		}
		ctx.Out(doc)
		return nil
	}
	// Human mode: metadata header, blank line, the (capped) body.
	fmt.Fprintf(ctx.Stdout, "id: %s\n", meta.ID)
	fmt.Fprintf(ctx.Stdout, "type: %s\n", meta.Type)
	fmt.Fprintf(ctx.Stdout, "title: %s\n", orDash(meta.Title))
	fmt.Fprintf(ctx.Stdout, "author: %s\n", memoryAuthor(meta.OwnerDisplayName, meta.OwnerUserID))
	fmt.Fprintf(ctx.Stdout, "writer: %s\n", memoryWriterLine(meta.WriterKind, meta.WriterDetails))
	fmt.Fprintf(ctx.Stdout, "visibility: %s\n", meta.Visibility)
	fmt.Fprintf(ctx.Stdout, "updated: %s\n", meta.UpdatedAt)
	fmt.Fprintf(ctx.Stdout, "content_len: %d\n", meta.ContentLen)
	fmt.Fprintln(ctx.Stdout)
	shown := body
	truncated := false
	if capBytes > 0 && len(body) > capBytes {
		shown = body[:capBytes] // byte cap: the notice counts bytes, not runes
		truncated = true
	}
	fmt.Fprint(ctx.Stdout, string(shown))
	if !strings.HasSuffix(string(shown), "\n") {
		fmt.Fprintln(ctx.Stdout)
	}
	if truncated {
		fmt.Fprintf(ctx.Stdout, "[truncated: showed %d of %d bytes — use --max-bytes 0 for the full body]\n", capBytes, len(body))
	}
	return nil
}

// memoryAuthor answers a memory row's author for the table and the
// show header: the display name the server joins live from its users
// (polyforge#107), the stable owner id when the server names none (a
// pre-#107 aihub), "-" when neither rides.
func memoryAuthor(displayName, ownerID string) string {
	if displayName != "" {
		return displayName
	}
	if ownerID != "" {
		return ownerID
	}
	return "-"
}

// memoryWriterLine renders the writer of memory show's header: the kind
// with its VALUED details — "kind (k=v, ...)", keys sorted, scalars
// bare (numbers, booleans), anything nested as compact JSON. A detail
// whose value is null or the empty string is not listed at all (Q2:
// 有值的细节 — a key every test of which was skipped renders the kind
// alone); "-" on a row written before the writer columns existed.
func memoryWriterLine(kind *string, details json.RawMessage) string {
	if kind == nil {
		return "-"
	}
	var d map[string]json.RawMessage
	if json.Unmarshal(details, &d) != nil || d == nil {
		return *kind
	}
	keys := make([]string, 0, len(d))
	for k := range d {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	parts := make([]string, 0, len(keys))
	for _, k := range keys {
		var v any
		if err := json.Unmarshal(d[k], &v); err != nil {
			parts = append(parts, k+"="+string(d[k]))
			continue
		}
		switch t := v.(type) {
		case string:
			if t == "" {
				continue // unvalued: not listed
			}
			parts = append(parts, k+"="+t)
		case nil:
			continue // unvalued: not listed
		default:
			parts = append(parts, k+"="+string(d[k]))
		}
	}
	if len(parts) == 0 {
		return *kind
	}
	return *kind + " (" + strings.Join(parts, ", ") + ")"
}

// memoryJSONWithContent merges the fetched body into the server's
// metadata JSON as one CLI-added top-level "content" string member (the
// #132 --json shape: server metadata verbatim plus the full body). The
// server's bytes are kept verbatim — a map round-trip would reorder keys
// and reformat whitespace — by inserting the member before the object's
// closing brace. A non-object metadata body is a loud server-contract
// failure, never silently rewrapped.
func memoryJSONWithContent(metaRaw json.RawMessage, content string) (json.RawMessage, error) {
	esc, err := json.Marshal(content)
	if err != nil {
		return nil, err
	}
	s := bytes.TrimRight(metaRaw, " \t\r\n")
	if len(s) > 0 && s[len(s)-1] == '}' {
		out := make([]byte, 0, len(s)+len(`,"content":`)+len(esc))
		out = append(out, s[:len(s)-1]...)
		out = append(out, `,"content":`...)
		out = append(out, esc...)
		out = append(out, '}')
		return out, nil
	}
	return nil, fmt.Errorf("memory show: metadata is not a JSON object (unexpected server response)")
}

// ---------------------------------------------------------------------------
// v1.5 session-model faces.
// ---------------------------------------------------------------------------
