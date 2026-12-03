package runtime

// adopt.go: `pf submit <new wi> --adopt-capsule <chain.bundle>` — an
// exported capsule chain (a v0.2 workstation's `git bundle create --all`
// of a work item's hub repo: refs/heads/main, refs/pf-task/*,
// refs/pf-wip/*) continues as a new, never-claimed work item.
//
// StageAdopt verifies and imports the bundle into a daemon-owned store,
// <data-dir>/adopt/<wi>.git, once it has checked that the installed lane
// can continue the chain. The claim (adoptStaged, in claimScene) grafts
// the store's chain into the new work item's empty hub repo and
// publishes it together with the carriers, so the rest of the claim is an
// ordinary re-claim: the task repos restore from the hub's carrier refs,
// the uncommitted work comes back on top, the driver continues from
// execution.json. A claim cut anywhere in the graft redoes or finishes it
// on the next claim with the same result.
//
// Reachability: the daemon's POST /jobs/{wi}/adopt (the step-origin guard
// refuses step and task process trees) and the claim. The store lives
// outside every capsule; no agent has a path to it.

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/atomicfile"
	"github.com/silgrid/polyforge/internal/common/capsule"
	"github.com/silgrid/polyforge/internal/common/workflow"
	"github.com/silgrid/polyforge/internal/polyforge/crashpoint"
	"github.com/silgrid/polyforge/internal/polyforge/gitops"
	"github.com/silgrid/polyforge/internal/polyforge/taskrepo"
)

// The DAEMON-409 refusal reasons (extra.reason) of an adoption.
const (
	// AdoptNotQueued: the work item is not queued, or this daemon holds
	// a job or a queued claim of it.
	AdoptNotQueued = "ADOPT_NOT_QUEUED"
	// AdoptLaneMismatch: the work item is bound to another lane than the
	// chain's.
	AdoptLaneMismatch = "ADOPT_LANE_MISMATCH"
	// AdoptLaneUnfit: the installed lane cannot continue the chain — not
	// installed or not loading, a recorded step it lacks, a lane snapshot
	// of another workflow contract.
	AdoptLaneUnfit = "ADOPT_LANE_UNFIT"
	// AdoptChainNotEmpty: the work item's hub chain holds history the
	// staged chain does not continue (never overwritten).
	AdoptChainNotEmpty = "ADOPT_CHAIN_NOT_EMPTY"
)

// adoptDir is the stores' directory under the daemon's data dir.
const adoptDir = "adopt"

// AdoptInfo is what a staged chain carries (POST /jobs/{wi}/adopt's
// answer): the source work item and lane of its capsule.json, its head,
// the execution record's position and finished steps (in lane order),
// the task repos with a carrier and with a WIP snapshot, and the lane the
// adopting work item was bound to when staged ("" = none yet).
type AdoptInfo struct {
	WorkItemID     string   `json:"work_item_id"`
	SourceWorkItem string   `json:"source_work_item"`
	Lane           string   `json:"lane"`
	BoundLane      string   `json:"bound_lane"`
	Head           string   `json:"head"`
	CurrentStep    string   `json:"current_step"`
	WorkflowStatus string   `json:"workflow_status"`
	StepsDone      []string `json:"steps_done"`
	TaskRefs       []string `json:"task_refs"`
	WipRefs        []string `json:"wip_refs"`
}

// adoptMeta is a store read: the chain head, capsule.json's identity, the
// execution record (nil: the chain carries none) and the carrier names.
type adoptMeta struct {
	head, source, lane string
	exec               *capsule.Execution
	taskRefs, wipRefs  []string
}

// adoptPublishFn and adoptPushRefsFn are the graft's two hub writes,
// adoptRenameFn and adoptRemoveFn the store's moves (seams for the
// cut-claim and cut-swap tests).
var (
	adoptPublishFn  = gitops.CommitPush
	adoptPushRefsFn = gitops.PushStoreRefs
	adoptRenameFn   = os.Rename
	adoptRemoveFn   = os.RemoveAll
)

// retireName answers a dot-named sibling path a store leaves its place
// to (kind: done, old): the doctor never scans a dot entry and the
// daemon's startup sweep removes it (SweepAdoptResidue).
func retireName(root, kind, wi string) string {
	return filepath.Join(root, fmt.Sprintf(".%s-%s-%s", kind, wi, strconv.FormatInt(time.Now().UnixNano(), 36)))
}

// SweepAdoptResidue removes every dot entry under <dataDir>/adopt — a
// staging (.staging-*) or a lane read (.lane-*) a crash cut short, a
// store retired by its claim (.done-*) or replaced by a new staging
// (.old-*) whose removal did not finish. A store itself (<wi>.git) is
// never touched. The daemon runs it at start, as the data-dir lock
// holder, so nothing of a live staging can be there. Best-effort: the
// first failure is answered, the rest still removed.
func SweepAdoptResidue(dataDir string) error {
	root := filepath.Join(dataDir, adoptDir)
	entries, err := os.ReadDir(root)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	var first error
	for _, e := range entries {
		if !strings.HasPrefix(e.Name(), ".") {
			continue
		}
		if err := os.RemoveAll(filepath.Join(root, e.Name())); err != nil && first == nil {
			first = err
		}
	}
	return first
}

func (r *Runtime) adoptStorePath(wi string) string {
	return filepath.Join(r.cfg.DataDir, adoptDir, wi+".git")
}

// AdoptRefusal builds the typed DAEMON-409 refusal of an adoption with
// its reason (extra.reason) and extra facts.
func AdoptRefusal(reason, detail string, extra map[string]any) *api.Error {
	if extra == nil {
		extra = map[string]any{}
	}
	extra["reason"] = reason
	blob, _ := json.Marshal(extra)
	return &api.Error{Code: api.ErrDaemonConflict, Detail: detail, Extra: blob}
}

// StageAdopt registers bundle (an absolute path) as the capsule chain the
// next claim of item grafts in. item is the hub's record of the adopting
// work item (canonical id, project, lane). Refusals change nothing:
// DAEMON-400 for a path or a bundle that is no importable capsule chain,
// DAEMON-409 for a lane that cannot continue it (AdoptLaneUnfit), a work
// item bound to another lane (AdoptLaneMismatch) or held by this daemon
// (AdoptNotQueued). A store staged before for item is replaced.
func (r *Runtime) StageAdopt(ctx context.Context, item *api.WorkItem, bundle string) (*AdoptInfo, error) {
	bad := func(format string, a ...any) error {
		return &api.Error{Code: api.ErrDaemonBadInput, Detail: fmt.Sprintf("adopt into %s refused: ", item.ID) + fmt.Sprintf(format, a...)}
	}
	if !filepath.IsAbs(bundle) {
		return nil, bad("the bundle path %q is not absolute", bundle)
	}
	if st, err := os.Stat(bundle); err != nil || !st.Mode().IsRegular() {
		return nil, bad("the bundle %s is not a readable file (%v)", bundle, err)
	}
	root := filepath.Join(r.cfg.DataDir, adoptDir)
	if err := os.MkdirAll(root, 0o700); err != nil {
		return nil, err
	}
	tmp, err := os.MkdirTemp(root, ".staging-")
	if err != nil {
		return nil, err
	}
	staged := false
	defer func() {
		if !staged {
			_ = os.RemoveAll(tmp)
		}
	}()
	if err := importBundle(ctx, bundle, tmp); err != nil {
		return nil, bad("%s is not an importable capsule bundle: %v", bundle, err)
	}
	meta, err := readAdoptStore(ctx, tmp)
	if err != nil {
		return nil, bad("%s: %v", bundle, err)
	}
	info := meta.info(item.ID)
	if item.BundleName != nil {
		info.BoundLane = *item.BundleName
	}
	if info.BoundLane != "" && info.BoundLane != meta.lane {
		return nil, AdoptRefusal(AdoptLaneMismatch,
			fmt.Sprintf("adopt into %s refused: it is bound to lane %s, the capsule chain runs lane %s — adopt into a registration ticket (no lane)", item.ID, info.BoundLane, meta.lane),
			map[string]any{"lane": meta.lane, "bound_lane": info.BoundLane})
	}
	if err := r.judgeAdoptLane(ctx, item, tmp, meta, info); err != nil {
		return nil, err
	}
	err = r.call(ctx, item.ID, func() error {
		if j := r.jobOf(item.ID); j != nil {
			st, _ := j.snapshot()
			return AdoptRefusal(AdoptNotQueued, fmt.Sprintf("adopt into %s refused: this daemon holds it (state %s)", item.ID, st), nil)
		}
		// the caller's read of the hub may be stale by now (another
		// machine claimed the ticket, it was re-bound): read it again on
		// the actor, the turn every claim of it waits for
		if err := r.recheckAdoptable(item.ID, meta.lane); err != nil {
			return err
		}
		// the store takes its path by renames only, so the path holds a
		// whole store or none: the old one steps aside, the new one
		// moves in (a failure puts the old one back), the old one goes
		dst := r.adoptStorePath(item.ID)
		old := ""
		if dirExists(dst) {
			old = retireName(root, "old", item.ID)
			if err := adoptRenameFn(dst, old); err != nil {
				return err
			}
		}
		if err := adoptRenameFn(tmp, dst); err != nil {
			if old != "" {
				if rerr := adoptRenameFn(old, dst); rerr != nil {
					return fmt.Errorf("adopt into %s: the new store could not take its place (%v) and the old one could not be put back from %s (%v)", item.ID, err, old, rerr)
				}
			}
			return err
		}
		staged = true
		if old != "" {
			if err := adoptRemoveFn(old); err != nil {
				fmt.Fprintf(os.Stderr, "runtime: %s: removing the replaced staged chain %s failed (the next daemon start sweeps it): %v\n", item.ID, old, err)
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return info, nil
}

// recheckAdoptable reads wi at the hub again: it must still be queued
// (AdoptNotQueued) and bound to no lane or to the chain's
// (AdoptLaneMismatch). A hub that cannot be read refuses the staging
// (DAEMON-503, nothing staged).
func (r *Runtime) recheckAdoptable(wi, lane string) error {
	cur, err := r.hub.GetWorkItem(wi)
	if err != nil {
		if claimRefused(err) {
			return err
		}
		return &api.Error{Code: api.ErrDaemonHubUnavailable, Detail: fmt.Sprintf("adopt into %s: the work item could not be read at aihub again (nothing staged; retry later): %v", wi, err)}
	}
	if cur == nil || cur.Status != api.StatusQueued {
		st := "unknown"
		if cur != nil {
			st = cur.Status
		}
		return AdoptRefusal(AdoptNotQueued, fmt.Sprintf("adopt into %s refused: it is %s at aihub now — a capsule chain is adopted only by a queued registration ticket that was never claimed", wi, st), nil)
	}
	if cur.BundleName != nil && *cur.BundleName != "" && *cur.BundleName != lane {
		return AdoptRefusal(AdoptLaneMismatch,
			fmt.Sprintf("adopt into %s refused: it is bound to lane %s now, the capsule chain runs lane %s", wi, *cur.BundleName, lane),
			map[string]any{"lane": lane, "bound_lane": *cur.BundleName})
	}
	return nil
}

// judgeAdoptLane refuses (AdoptLaneUnfit) a chain the installed lane of
// item's project cannot continue — the lane is not in the set or does not
// load, the execution record names a step the lane lacks (the driver
// would refuse it), or the chain's lane snapshot targets another workflow
// contract (the claim would keep it and park the work item blocked) — and
// fills info's finished steps in lane order. Without a workflows dir
// nothing is installed to judge against: the finished steps sort by name.
func (r *Runtime) judgeAdoptLane(ctx context.Context, item *api.WorkItem, store string, meta *adoptMeta, info *AdoptInfo) error {
	unfit := func(why string, extra map[string]any) error {
		extra["lane"] = meta.lane
		return AdoptRefusal(AdoptLaneUnfit,
			fmt.Sprintf("adopt into %s refused: lane %s cannot continue the capsule chain here: %s — keep the work item a registration ticket", item.ID, meta.lane, why),
			extra)
	}
	done := func(id string) bool {
		return meta.exec != nil && meta.exec.Steps[id] != nil && meta.exec.Steps[id].Status == capsule.StepDone
	}
	if r.cfg.WorkflowsDir == "" {
		if meta.exec != nil {
			for id := range meta.exec.Steps {
				if done(id) {
					info.StepsDone = append(info.StepsDone, id)
				}
			}
			sort.Strings(info.StepsDone)
		}
		return nil
	}
	lane, err := r.readLane(item.ProjectName, meta.lane)
	if err == nil && lane == nil {
		err = r.bundleNotInstalled(item.ProjectName, meta.lane)
	}
	if err != nil {
		return unfit(err.Error(), map[string]any{})
	}
	declared := map[string]bool{}
	for _, s := range lane.Steps {
		declared[s.ID] = true
	}
	if meta.exec != nil {
		var missing []string
		for id := range meta.exec.Steps {
			if !declared[id] {
				missing = append(missing, id)
			}
		}
		if cur := meta.exec.CurrentStep; cur != "" && !declared[cur] && meta.exec.Steps[cur] == nil {
			missing = append(missing, cur)
		}
		if len(missing) > 0 {
			sort.Strings(missing)
			return unfit(fmt.Sprintf("the execution record names step(s) %s the installed lane does not have", strings.Join(missing, ", ")),
				map[string]any{"missing_steps": missing})
		}
	}
	if v, kept, err := snapshotContract(ctx, store, meta); err != nil {
		return &api.Error{Code: api.ErrDaemonBadInput, Detail: fmt.Sprintf("adopt into %s refused: the chain's lane snapshot cannot be read: %v", item.ID, err)}
	} else if kept {
		return unfit(fmt.Sprintf("the chain's lane snapshot targets workflow contract %d, this daemon runs contract %d", v, workflow.ContractVersion),
			map[string]any{"contract": v})
	}
	for _, s := range lane.Steps {
		if done(s.ID) {
			info.StepsDone = append(info.StepsDone, s.ID)
		}
	}
	return nil
}

// snapshotContract answers the contract version of the chain's lane
// snapshot (workflows/<lane>/workflow.yaml at the head) and whether the
// claim would keep it (keptContractSnapshot, the claim's own judgment);
// a chain without a snapshot is not kept.
func snapshotContract(ctx context.Context, store string, meta *adoptMeta) (int, bool, error) {
	rel := capsule.DirWorkflows + "/" + meta.lane + "/" + workflow.WorkflowFile
	if _, err := storeGit(ctx, store, "cat-file", "-e", meta.head+":"+rel); err != nil {
		return 0, false, nil
	}
	raw, err := storeGit(ctx, store, "cat-file", "blob", meta.head+":"+rel)
	if err != nil {
		return 0, false, err
	}
	tmp, err := os.MkdirTemp(filepath.Dir(store), ".lane-")
	if err != nil {
		return 0, false, err
	}
	defer os.RemoveAll(tmp)
	laneDir := filepath.Join(tmp, meta.lane)
	if err := os.MkdirAll(laneDir, 0o700); err != nil {
		return 0, false, err
	}
	if err := os.WriteFile(filepath.Join(laneDir, workflow.WorkflowFile), []byte(raw), 0o600); err != nil {
		return 0, false, err
	}
	v, kept := keptContractSnapshot(laneDir)
	return v, kept, nil
}

func (m *adoptMeta) info(wi string) *AdoptInfo {
	info := &AdoptInfo{
		WorkItemID: wi, SourceWorkItem: m.source, Lane: m.lane, Head: m.head,
		StepsDone: []string{}, TaskRefs: append([]string{}, m.taskRefs...), WipRefs: append([]string{}, m.wipRefs...),
	}
	if m.exec != nil {
		info.CurrentStep, info.WorkflowStatus = m.exec.CurrentStep, m.exec.WorkflowStatus
	}
	return info
}

// importBundle imports bundle into a new bare repo at dst (an empty
// directory): `git bundle verify` (an incremental bundle whose
// prerequisites are missing refuses), `git bundle unbundle`, every ref it
// lists, and the shallow boundary. An exported hub repo carries its
// carrier refs shallow, so its `bundle create --all` holds commits whose
// parents it does not hold; the boundary restores the hub's own shallow
// record, after which the store is connected (fsck) and a carrier fetch
// or a push from it works as from the hub. Nothing in the bundle runs.
func importBundle(ctx context.Context, bundle, dst string) error {
	if _, err := gitTask(ctx, "", "init", "--quiet", "--bare", "--template=", dst); err != nil {
		return err
	}
	if _, err := storeGit(ctx, dst, "bundle", "verify", "--quiet", bundle); err != nil {
		return err
	}
	out, err := storeGit(ctx, dst, "bundle", "unbundle", bundle)
	if err != nil {
		return err
	}
	for _, line := range strings.Split(strings.TrimSpace(out), "\n") {
		sha, ref, ok := strings.Cut(strings.TrimSpace(line), " ")
		if !ok || !strings.HasPrefix(ref, "refs/") {
			continue
		}
		if _, err := storeGit(ctx, dst, "update-ref", ref, sha); err != nil {
			return err
		}
	}
	if err := writeShallowBoundary(ctx, dst); err != nil {
		return err
	}
	_, err = storeGit(ctx, dst, "fsck", "--connectivity-only", "--no-progress")
	return err
}

// writeShallowBoundary writes dst's shallow file: every commit of the
// store with a parent the store does not hold (none: no file).
func writeShallowBoundary(ctx context.Context, dst string) error {
	out, err := storeGit(ctx, dst, "cat-file", "--batch-all-objects", "--batch-check=%(objectname) %(objecttype)")
	if err != nil {
		return err
	}
	commits := map[string]bool{}
	var list strings.Builder
	for _, line := range strings.Split(strings.TrimSpace(out), "\n") {
		if sha, typ, ok := strings.Cut(line, " "); ok && typ == "commit" {
			commits[sha] = true
			list.WriteString(sha + "\n")
		}
	}
	if len(commits) == 0 {
		return nil
	}
	cmd := taskrepo.Command(ctx, taskGitEnv(), "", "--git-dir="+dst, "rev-list", "--parents", "--no-walk=unsorted", "--stdin")
	cmd.Stdin = strings.NewReader(list.String())
	raw, err := cmd.Output()
	if err != nil {
		return fmt.Errorf("git rev-list --parents: %w", err)
	}
	var boundary []string
	sc := bufio.NewScanner(strings.NewReader(string(raw)))
	for sc.Scan() {
		f := strings.Fields(sc.Text())
		for _, p := range f[min(1, len(f)):] {
			if !commits[p] {
				boundary = append(boundary, f[0])
				break
			}
		}
	}
	if len(boundary) == 0 {
		return nil
	}
	sort.Strings(boundary)
	return os.WriteFile(filepath.Join(dst, "shallow"), []byte(strings.Join(boundary, "\n")+"\n"), 0o644)
}

// readAdoptStore reads what a store carries: refs/heads/main, the
// capsule.json identity there (its bundle_name required), the execution
// record when the chain has one, and the carrier and WIP refs.
func readAdoptStore(ctx context.Context, store string) (*adoptMeta, error) {
	head, err := storeGit(ctx, store, "rev-parse", "--verify", "-q", "refs/heads/main^{commit}")
	if err != nil {
		return nil, errors.New("the bundle carries no refs/heads/main (the capsule chain)")
	}
	m := &adoptMeta{head: strings.TrimSpace(head)}
	raw, err := storeGit(ctx, store, "cat-file", "blob", m.head+":"+capsule.CapsuleJSON)
	if err != nil {
		return nil, fmt.Errorf("the chain head %s carries no %s", m.head, capsule.CapsuleJSON)
	}
	var idn capsule.Identity
	if err := json.Unmarshal([]byte(raw), &idn); err != nil {
		return nil, fmt.Errorf("the chain's %s is unparsable: %v", capsule.CapsuleJSON, err)
	}
	if idn.BundleName == "" {
		return nil, fmt.Errorf("the chain's %s names no bundle_name (lane)", capsule.CapsuleJSON)
	}
	m.source, m.lane = idn.WorkItemID, idn.BundleName
	if _, err := storeGit(ctx, store, "cat-file", "-e", m.head+":"+capsule.ExecutionJSON); err == nil {
		raw, err := storeGit(ctx, store, "cat-file", "blob", m.head+":"+capsule.ExecutionJSON)
		if err != nil {
			return nil, err
		}
		var x capsule.Execution
		if err := json.Unmarshal([]byte(raw), &x); err != nil {
			return nil, fmt.Errorf("the chain's %s is unparsable: %v", capsule.ExecutionJSON, err)
		}
		m.exec = &x
	}
	refs, err := storeGit(ctx, store, "for-each-ref", "--format=%(refname)", gitops.TaskCarrierNamespace, gitops.TaskWIPNamespace)
	if err != nil {
		return nil, err
	}
	for _, ref := range strings.Fields(refs) {
		if name, ok := strings.CutPrefix(ref, gitops.TaskCarrierNamespace); ok {
			m.taskRefs = append(m.taskRefs, name)
		} else if name, ok := strings.CutPrefix(ref, gitops.TaskWIPNamespace); ok {
			m.wipRefs = append(m.wipRefs, name)
		}
	}
	sort.Strings(m.taskRefs)
	sort.Strings(m.wipRefs)
	return m, nil
}

// storeGit runs one hardened git command against the bare repo store.
func storeGit(ctx context.Context, store string, args ...string) (string, error) {
	return gitTask(ctx, "", append([]string{"--git-dir=" + store}, args...)...)
}

// adoptStaged is the claim's graft (claimScene, after the fresh clone):
// nothing when no chain is staged for the work item. An empty clone takes
// the staged head (gitops.AdoptCommit), its execution record is rewritten
// to the new identity, and the capsule is published — the chain lands on
// the hub — before the carriers are pushed from the store and the store is
// removed (finishAdoption). A clone that already holds the staged head is
// an earlier claim's graft cut after its publish: it is finished. A clone
// with other history is refused (AdoptChainNotEmpty), and a claim whose
// lane is not the chain's (AdoptLaneMismatch).
func (r *Runtime) adoptStaged(ctx context.Context, j *job) error {
	store := r.adoptStorePath(j.wi)
	if !dirExists(store) {
		return nil
	}
	meta, err := readAdoptStore(ctx, store)
	if err != nil {
		return &api.Error{Code: api.ErrDaemonInternal,
			Detail: fmt.Sprintf("the staged capsule chain of %s (%s) is unreadable: %v — stage it again with pf submit %s --adopt-capsule <bundle>", j.wi, store, err, j.wi)}
	}
	if head, herr := gitops.Head(j.git); herr == nil && head != "" {
		if !gitops.HasCommit(j.git, j.git.GitDir, meta.head) {
			return AdoptRefusal(AdoptChainNotEmpty,
				fmt.Sprintf("adopt refused: the aihub capsule of %s already holds history (head %s) that does not continue the staged chain (head %s) — it is never overwritten; cancel the work item (pf cancel %s) and import into a new registration ticket", j.wi, head, meta.head, j.wi),
				map[string]any{"head": head, "staged_head": meta.head})
		}
		return r.finishAdoption(ctx, j, store, meta)
	}
	if meta.lane != j.bundleName {
		return AdoptRefusal(AdoptLaneMismatch,
			fmt.Sprintf("adopt refused: %s claims lane %s, the staged capsule chain runs lane %s", j.wi, j.bundleName, meta.lane),
			map[string]any{"lane": meta.lane, "bound_lane": j.bundleName})
	}
	if err := gitops.AdoptCommit(ctx, j.git, meta.head, store); err != nil {
		return err
	}
	if err := rewriteExecutionIdentity(j.capsuleDir, j.wi); err != nil {
		return err
	}
	// the claim's own context: the chain push's per-call bound
	// (gitops.CommitPush) applies, as on every publish
	_, pushed, _, perr := adoptPublishFn(ctx, j.git, fmt.Sprintf("adopt: the exported capsule of %s continues as %s", meta.source, j.wi))
	if perr == nil && !pushed {
		perr = errors.New("the push did not reach aihub")
	}
	if perr != nil {
		return fmt.Errorf("adopt: publishing the adopted chain of %s failed (the staged chain is kept; pf resume %s adopts it again): %w", j.wi, j.wi, perr)
	}
	crashpoint.At("adopt.published")
	return r.finishAdoption(ctx, j, store, meta)
}

// finishAdoption pushes the store's carrier and WIP refs to the hub (a ref
// already there is a no-op), retires the store and records the
// capsule_adopted event. From here the claim restores the task repos from
// the hub like any re-claim. The store leaves its path by one rename —
// the adoption's commit point: a claim cut before it finishes the
// adoption again, one cut after it finds no store — and only then is it
// removed, best-effort (a leftover is the startup sweep's).
func (r *Runtime) finishAdoption(ctx context.Context, j *job, store string, meta *adoptMeta) error {
	var refs []string
	for _, n := range meta.taskRefs {
		refs = append(refs, gitops.TaskRefName(n))
	}
	for _, n := range meta.wipRefs {
		refs = append(refs, gitops.TaskWIPRefName(n))
	}
	// the claim's own context: the carrier lane's per-push bound
	// (gitops.PushStoreRefs) applies to each ref
	if err := adoptPushRefsFn(ctx, j.git, store, refs); err != nil {
		return fmt.Errorf("adopt: pushing the task-repo carriers of %s failed (the chain is on aihub and the staged carriers are kept; pf resume %s finishes the adoption): %w", j.wi, j.wi, err)
	}
	crashpoint.At("adopt.carriers")
	retired := retireName(filepath.Dir(store), "done", j.wi)
	if err := adoptRenameFn(store, retired); err != nil {
		return fmt.Errorf("adopt: retiring the staged chain %s of %s failed (the hub holds the chain; pf resume %s finishes the adoption): %w", store, j.wi, j.wi, err)
	}
	crashpoint.At("adopt.retired")
	if err := adoptRemoveFn(retired); err != nil {
		fmt.Fprintf(os.Stderr, "runtime: %s: removing the retired staged chain %s failed (the next daemon start sweeps it): %v\n", j.wi, retired, err)
	}
	fmt.Fprintf(os.Stderr, "runtime: %s: adopted the exported capsule chain of %s at %s\n", j.wi, meta.source, meta.head)
	r.tap(j.wi, "capsule_adopted", map[string]any{
		"source_work_item": meta.source, "head": meta.head,
		"task_refs": meta.taskRefs, "wip_refs": meta.wipRefs,
	})
	return nil
}

// rewriteExecutionIdentity points the adopted execution record at the new
// work item (work_item_id, capsule_id); every other field is kept as the
// chain recorded it. A chain without a record is left alone.
func rewriteExecutionIdentity(capsuleDir, wi string) error {
	p := filepath.Join(capsuleDir, filepath.FromSlash(capsule.ExecutionJSON))
	raw, err := os.ReadFile(p)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	var doc map[string]json.RawMessage
	if err := json.Unmarshal(raw, &doc); err != nil {
		return fmt.Errorf("adopt: the adopted %s is unparsable: %w", capsule.ExecutionJSON, err)
	}
	doc["work_item_id"], _ = json.Marshal(wi)
	doc["capsule_id"], _ = json.Marshal("cap_" + wi)
	blob, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	return atomicfile.Write(p, blob, 0o644)
}
