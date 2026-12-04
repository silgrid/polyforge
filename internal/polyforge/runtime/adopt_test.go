package runtime

// adopt_test: `pf submit <new wi> --adopt-capsule <chain.bundle>` — the
// staging of an exported capsule chain (StageAdopt) and the claim that
// grafts it into the new work item's empty chain (adoptStaged).

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/capsule"
	"github.com/silgrid/polyforge/internal/common/protocol"
	"github.com/silgrid/polyforge/internal/common/workflow/workflowtest"
	"github.com/silgrid/polyforge/internal/polyforge/gitops"
)

const (
	adoptLane = "demo-bundle" // the fake hub's claim answer names it
	adoptOld  = "wi_adopt_old"
	adoptNew  = "wi_adopt_new"
	adoptRepo = "demo-src"
)

// adoptLaneSet writes the installed lane set: demo-bundle with steps.
func adoptLaneSet(t *testing.T, steps ...string) string {
	t.Helper()
	dir := t.TempDir()
	var b strings.Builder
	b.WriteString("steps:\n")
	for _, s := range steps {
		fmt.Fprintf(&b, "  - { id: %s }\n", s)
	}
	workflowtest.WriteLane(t, dir, adoptLane, b.String())
	return dir
}

// exported is one exported capsule: the bundle, the chain head, the task
// repo's carried head and the WIP snapshot of its uncommitted work.
type exported struct {
	bundle, head, taskHead, wip string
}

func gitOut(t *testing.T, args ...string) string {
	t.Helper()
	out, err := exec.Command("git", args...).CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v: %s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

// exportCapsule runs adoptOld on r: one task-repo commit, an uncommitted
// file on top, an execution record standing on the second step; then the
// operator pause (the chain, the carrier and the WIP reach the hub) and
// the exporter's `git bundle create --all` of the hub repo. mutate, when
// set, edits the capsule before the pause.
func exportCapsule(t *testing.T, hub *fakeHub, r *Runtime, mutate func(capDir string)) exported {
	t.Helper()
	origin := t.TempDir()
	gitOut(t, "init", "-q", "-b", "main", origin)
	if err := os.WriteFile(filepath.Join(origin, "hello.txt"), []byte("hello\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	gitOut(t, "-C", origin, "add", ".")
	gitOut(t, "-C", origin, "commit", "-q", "-m", "init")
	repos := []api.ProjectRepo{{Name: adoptRepo, URL: "file://" + origin}}
	hub.mu.Lock()
	hub.reposFor = map[string][]api.ProjectRepo{adoptOld: repos, adoptNew: repos}
	hub.status[adoptNew] = api.StatusQueued // the adopting registration ticket
	hub.mu.Unlock()

	startRunning(t, r, adoptOld)
	j := r.jobOf(adoptOld)
	if j == nil {
		t.Fatal("no job of the exported work item")
	}
	repo := filepath.Join(j.capsuleDir, capsule.DirRepos, adoptRepo)
	if err := os.WriteFile(filepath.Join(repo, "work.txt"), []byte("the build step's commit\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	gitOut(t, "-C", repo, "add", "work.txt")
	gitOut(t, "-C", repo, "commit", "-q", "-m", "build work")
	taskHead := gitOut(t, "-C", repo, "rev-parse", "HEAD")
	if err := os.WriteFile(filepath.Join(repo, "wip.txt"), []byte("left uncommitted\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	ex := map[string]any{
		"capsule_id": "cap_" + adoptOld, "work_item_id": adoptOld,
		"current_step": "review", "workflow_status": "running", "version": 7,
		"steps": map[string]any{"build": map[string]any{"status": "done"}, "review": map[string]any{"status": "in_progress"}},
	}
	blob, _ := json.MarshalIndent(ex, "", "  ")
	if err := os.WriteFile(filepath.Join(j.capsuleDir, filepath.FromSlash(capsule.ExecutionJSON)), blob, 0o644); err != nil {
		t.Fatal(err)
	}
	if mutate != nil {
		mutate(j.capsuleDir)
	}
	if err := r.Stop(context.Background(), adoptOld, protocol.FinishPaused); err != nil {
		t.Fatalf("pause: %v", err)
	}
	bare := filepath.Join(hub.capsuleRepoBase, adoptOld+".git")
	out := exported{
		bundle:   filepath.Join(t.TempDir(), "chain.bundle"),
		head:     hubMain(t, bare),
		taskHead: taskHead,
		wip:      gitOut(t, "--git-dir="+bare, "rev-parse", "refs/pf-wip/"+adoptRepo),
	}
	if got := gitOut(t, "--git-dir="+bare, "rev-parse", "refs/pf-task/"+adoptRepo); got != taskHead {
		t.Fatalf("setup: the pause carried %s, want %s", got, taskHead)
	}
	if _, err := os.Stat(filepath.Join(bare, "shallow")); err != nil {
		t.Fatalf("setup: the exported hub repo carries its carrier shallow: %v", err)
	}
	gitOut(t, "--git-dir="+bare, "bundle", "create", out.bundle, "--all")
	return out
}

func newItem(bundle string) *api.WorkItem {
	it := &api.WorkItem{ID: adoptNew, ProjectName: "proj", Status: api.StatusQueued}
	if bundle != "" {
		it.BundleName = &bundle
	}
	return it
}

func adoptReason(t *testing.T, err error) (string, map[string]any) {
	t.Helper()
	var ae *api.Error
	if !errors.As(err, &ae) {
		t.Fatalf("want a typed refusal, got %v", err)
	}
	extra := map[string]any{}
	if len(ae.Extra) > 0 {
		if jerr := json.Unmarshal(ae.Extra, &extra); jerr != nil {
			t.Fatalf("extra %s: %v", ae.Extra, jerr)
		}
	}
	reason, _ := extra["reason"].(string)
	return ae.Code + " " + reason, extra
}

// StageAdopt registers an exported chain — a shallow-carrier hub repo's
// `bundle create --all` — and answers what it carries.
func TestStageAdoptRegistersTheExportedChain(t *testing.T) {
	setGitIdentity(t)
	hub := newFakeHub()
	r, _, _ := newTestRuntime(t, hub, &scriptedSpawner{})
	r.cfg.WorkflowsDir = adoptLaneSet(t, "build", "review")
	ex := exportCapsule(t, hub, r, nil)

	info, err := r.StageAdopt(context.Background(), newItem(""), ex.bundle)
	if err != nil {
		t.Fatalf("StageAdopt: %v", err)
	}
	want := AdoptInfo{
		WorkItemID: adoptNew, SourceWorkItem: adoptOld, Lane: adoptLane, Head: ex.head,
		CurrentStep: "review", WorkflowStatus: "running",
		StepsDone: []string{"build"}, TaskRefs: []string{adoptRepo}, WipRefs: []string{adoptRepo},
	}
	if fmt.Sprint(*info) != fmt.Sprint(want) {
		t.Fatalf("StageAdopt answered %+v, want %+v", *info, want)
	}
	store := r.adoptStorePath(adoptNew)
	if got := gitOut(t, "--git-dir="+store, "rev-parse", "refs/heads/main"); got != ex.head {
		t.Fatalf("the store's main = %s, want %s", got, ex.head)
	}
	// the import restored the carrier's shallow boundary: the store is
	// complete as far as it goes
	gitOut(t, "--git-dir="+store, "fsck", "--connectivity-only")
	if ents, _ := os.ReadDir(filepath.Dir(store)); len(ents) != 1 {
		t.Fatalf("the adopt dir holds %d entries, want the one store (no staging residue)", len(ents))
	}
}

// The refusals that leave everything as it was: a lane that cannot
// continue the chain (a recorded step missing, a snapshot of another
// contract), a work item bound to another lane, a bundle that is none.
func TestStageAdoptRefusals(t *testing.T) {
	setGitIdentity(t)
	hub := newFakeHub()
	r, _, _ := newTestRuntime(t, hub, &scriptedSpawner{})
	r.cfg.WorkflowsDir = adoptLaneSet(t, "build", "review")
	ex := exportCapsule(t, hub, r, nil)

	// the installed lane lost the step the chain stands on
	r.cfg.WorkflowsDir = adoptLaneSet(t, "build", "verify")
	_, err := r.StageAdopt(context.Background(), newItem(""), ex.bundle)
	if got, extra := adoptReason(t, err); got != "DAEMON-409 "+AdoptLaneUnfit || fmt.Sprint(extra["missing_steps"]) != "[review]" || extra["lane"] != adoptLane {
		t.Fatalf("a lane without the recorded step = %v (%v), want DAEMON-409 %s naming review", err, extra, AdoptLaneUnfit)
	}
	// a lane the set does not carry
	r.cfg.WorkflowsDir = t.TempDir()
	if got, _ := adoptReason(t, mustFail(t, r, newItem(""), ex.bundle)); got != "DAEMON-409 "+AdoptLaneUnfit {
		t.Fatalf("an uninstalled lane = %s, want DAEMON-409 %s", got, AdoptLaneUnfit)
	}
	r.cfg.WorkflowsDir = adoptLaneSet(t, "build", "review")
	// the work item is bound to another lane
	got, extra := adoptReason(t, mustFail(t, r, newItem("other-lane"), ex.bundle))
	if got != "DAEMON-409 "+AdoptLaneMismatch || extra["bound_lane"] != "other-lane" {
		t.Fatalf("a work item on another lane = %s (%v), want DAEMON-409 %s", got, extra, AdoptLaneMismatch)
	}
	// not a bundle; not an absolute path
	junk := filepath.Join(t.TempDir(), "junk.bundle")
	if err := os.WriteFile(junk, []byte("not a bundle\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{junk, "relative/chain.bundle", filepath.Join(t.TempDir(), "absent.bundle")} {
		if got, _ := adoptReason(t, mustFail(t, r, newItem(""), p)); got != "DAEMON-400 " {
			t.Fatalf("bundle %s = %s, want DAEMON-400", p, got)
		}
	}
	if _, err := os.Stat(r.adoptStorePath(adoptNew)); !os.IsNotExist(err) {
		t.Fatalf("a refused staging must register nothing: %v", err)
	}
	if ents, _ := os.ReadDir(filepath.Join(r.cfg.DataDir, "adopt")); len(ents) != 0 {
		t.Fatalf("a refused staging left %d entries behind", len(ents))
	}
}

func mustFail(t *testing.T, r *Runtime, item *api.WorkItem, bundle string) error {
	t.Helper()
	_, err := r.StageAdopt(context.Background(), item, bundle)
	if err == nil {
		t.Fatalf("StageAdopt(%s) must refuse", bundle)
	}
	return err
}

// A chain whose lane snapshot targets another workflow contract cannot
// continue (the claim would keep the snapshot and park it blocked).
func TestStageAdoptRefusesAnotherContractSnapshot(t *testing.T) {
	setGitIdentity(t)
	hub := newFakeHub()
	r, _, _ := newTestRuntime(t, hub, &scriptedSpawner{})
	r.cfg.WorkflowsDir = adoptLaneSet(t, "build", "review")
	ex := exportCapsule(t, hub, r, func(capDir string) {
		p := filepath.Join(capDir, capsule.DirWorkflows, adoptLane, "workflow.yaml")
		raw, err := os.ReadFile(p)
		if err != nil {
			t.Fatal(err)
		}
		_ = os.Chmod(p, 0o644)
		if err := os.WriteFile(p, []byte(strings.Replace(string(raw), "contract: 1", "contract: 2", 1)), 0o644); err != nil {
			t.Fatal(err)
		}
	})
	got, extra := adoptReason(t, mustFail(t, r, newItem(""), ex.bundle))
	if got != "DAEMON-409 "+AdoptLaneUnfit || fmt.Sprint(extra["contract"]) != "2" {
		t.Fatalf("a contract-2 snapshot = %s (%v), want DAEMON-409 %s with contract 2", got, extra, AdoptLaneUnfit)
	}
}

// The claim grafts the staged chain into the new work item's empty hub
// repo: the chain and both carriers land on the hub, the execution record
// names the new work item, the task repo stands on the carried head with
// the uncommitted work back on top, and the store is gone. A second
// staging is refused: the work item is held here now.
func TestClaimAdoptsTheStagedChain(t *testing.T) {
	setGitIdentity(t)
	hub := newFakeHub()
	r, _, _ := newTestRuntime(t, hub, &scriptedSpawner{})
	r.cfg.WorkflowsDir = adoptLaneSet(t, "build", "review")
	ex := exportCapsule(t, hub, r, nil)
	if _, err := r.StageAdopt(context.Background(), newItem(""), ex.bundle); err != nil {
		t.Fatalf("StageAdopt: %v", err)
	}
	var mu sync.Mutex
	var adopted []map[string]any
	r.cfg.EventTap = func(wi, kind string, body map[string]any) {
		if wi == adoptNew && kind == "capsule_adopted" {
			mu.Lock()
			adopted = append(adopted, body)
			mu.Unlock()
		}
	}

	startRunning(t, r, adoptNew)
	assertAdopted(t, hub, r, ex)
	mu.Lock()
	if len(adopted) != 1 || adopted[0]["source_work_item"] != adoptOld || adopted[0]["head"] != ex.head {
		t.Fatalf("capsule_adopted events %v, want one naming %s at %s", adopted, adoptOld, ex.head)
	}
	mu.Unlock()

	_, err := r.StageAdopt(context.Background(), newItem(""), ex.bundle)
	if got, _ := adoptReason(t, err); got != "DAEMON-409 "+AdoptNotQueued {
		t.Fatalf("staging over a held work item = %v, want DAEMON-409 %s", err, AdoptNotQueued)
	}
}

func assertAdopted(t *testing.T, hub *fakeHub, r *Runtime, ex exported) {
	t.Helper()
	j := r.jobOf(adoptNew)
	if j == nil {
		t.Fatal("no job of the adopting work item")
	}
	head, err := gitops.Head(j.git)
	if err != nil {
		t.Fatal(err)
	}
	if exec.Command("git", "--git-dir="+j.git.GitDir, "merge-base", "--is-ancestor", ex.head, head).Run() != nil {
		t.Fatalf("the capsule head %s does not continue the adopted chain %s", head, ex.head)
	}
	var x capsule.Execution
	raw, err := os.ReadFile(filepath.Join(j.capsuleDir, filepath.FromSlash(capsule.ExecutionJSON)))
	if err != nil || json.Unmarshal(raw, &x) != nil {
		t.Fatalf("execution.json: %v", err)
	}
	if x.WorkItemID != adoptNew || x.CapsuleID != "cap_"+adoptNew || x.CurrentStep != "review" || x.Version != 7 || x.Steps["build"].Status != "done" {
		t.Fatalf("the adopted execution record = %+v, want the new identity over the old progress", x)
	}
	bare := filepath.Join(hub.capsuleRepoBase, adoptNew+".git")
	if exec.Command("git", "--git-dir="+bare, "merge-base", "--is-ancestor", ex.head, hubMain(t, bare)).Run() != nil {
		t.Fatal("the hub's chain does not carry the adopted head")
	}
	for ref, want := range map[string]string{"refs/pf-task/" + adoptRepo: ex.taskHead, "refs/pf-wip/" + adoptRepo: ex.wip} {
		if got := gitOut(t, "--git-dir="+bare, "rev-parse", ref); got != want {
			t.Fatalf("hub %s = %s, want %s", ref, got, want)
		}
	}
	repo := filepath.Join(j.capsuleDir, capsule.DirRepos, adoptRepo)
	if got := gitOut(t, "-C", repo, "rev-parse", "HEAD"); got != ex.taskHead {
		t.Fatalf("the task repo stands on %s, want the carried head %s", got, ex.taskHead)
	}
	if st := gitOut(t, "-C", repo, "status", "--porcelain"); !strings.Contains(st, "?? wip.txt") {
		t.Fatalf("the uncommitted work is not back: status %q", st)
	}
	if _, err := os.Stat(r.adoptStorePath(adoptNew)); !os.IsNotExist(err) {
		t.Fatalf("the store must be removed once the hub holds the chain: %v", err)
	}
}

// The new work item's hub chain already has history the staged chain does
// not continue: the claim is refused (never overwritten) and ends blocked;
// the store stays.
func TestClaimRefusesToAdoptOverHistory(t *testing.T) {
	setGitIdentity(t)
	hub := newFakeHub()
	r, _, _ := newTestRuntime(t, hub, &scriptedSpawner{})
	r.cfg.WorkflowsDir = adoptLaneSet(t, "build", "review")
	ex := exportCapsule(t, hub, r, nil)
	if _, err := r.StageAdopt(context.Background(), newItem(""), ex.bundle); err != nil {
		t.Fatalf("StageAdopt: %v", err)
	}
	bare := filepath.Join(hub.capsuleRepoBase, adoptNew+".git")
	gitOut(t, "init", "-q", "--bare", bare)
	gitOut(t, "--git-dir="+bare, "symbolic-ref", "HEAD", "refs/heads/main")
	other := t.TempDir()
	gitOut(t, "init", "-q", "-b", "main", other)
	gitOut(t, "-C", other, "commit", "-q", "--allow-empty", "-m", "someone else's step 1")
	gitOut(t, "-C", other, "push", "-q", bare, "main")
	before := hubMain(t, bare)

	t.Cleanup(func() { terminateJobAgent(r, adoptNew) })
	err := r.Start(context.Background(), adoptNew, StartOpts{})
	if got, _ := adoptReason(t, err); got != "DAEMON-409 "+AdoptChainNotEmpty {
		t.Fatalf("adopting over history = %v, want DAEMON-409 %s", err, AdoptChainNotEmpty)
	}
	if end := hub.lastEnd(); end.Status != api.StatusBlocked {
		t.Fatalf("the refused claim must end blocked, got %+v", end)
	}
	if hubMain(t, bare) != before {
		t.Fatal("the refused adoption moved the hub's chain")
	}
	if _, err := os.Stat(r.adoptStorePath(adoptNew)); err != nil {
		t.Fatalf("the store must stay: %v", err)
	}
}

// A claim that died between the chain's publish and the carriers (here:
// the carrier push failed) leaves the hub with the chain alone; the next
// claim finds the adopted head in its clone, pushes the carriers and goes
// on — the same result as one uninterrupted adoption.
func TestClaimFinishesAnAdoptionCutAfterThePublish(t *testing.T) {
	setGitIdentity(t)
	hub := newFakeHub()
	r, _, _ := newTestRuntime(t, hub, &scriptedSpawner{})
	r.cfg.WorkflowsDir = adoptLaneSet(t, "build", "review")
	ex := exportCapsule(t, hub, r, nil)
	if _, err := r.StageAdopt(context.Background(), newItem(""), ex.bundle); err != nil {
		t.Fatalf("StageAdopt: %v", err)
	}
	origPush := adoptPushRefsFn
	t.Cleanup(func() { adoptPushRefsFn = origPush })
	adoptPushRefsFn = func(context.Context, gitops.Opts, string, []string) error {
		adoptPushRefsFn = origPush // one failure, then the real push
		return &api.Error{Code: api.ErrGitInternal, Detail: "injected carrier push failure"}
	}
	t.Cleanup(func() { terminateJobAgent(r, adoptNew) })
	if err := r.Start(context.Background(), adoptNew, StartOpts{}); err == nil {
		t.Fatal("the failed carrier push must fail the claim")
	}
	bare := filepath.Join(hub.capsuleRepoBase, adoptNew+".git")
	if !hubHasCommit(bare, ex.head) {
		t.Fatal("setup: the chain must have reached the hub before the carriers")
	}
	if exec.Command("git", "--git-dir="+bare, "rev-parse", "--verify", "-q", "refs/pf-task/"+adoptRepo).Run() == nil {
		t.Fatal("setup: no carrier may have reached the hub")
	}

	startRunning(t, r, adoptNew)
	assertAdopted(t, hub, r, ex)
}

// A claim whose adoption publish failed left the hub empty: the next
// claim adopts again from the store.
func TestClaimReadoptsAfterAFailedPublish(t *testing.T) {
	setGitIdentity(t)
	hub := newFakeHub()
	r, _, _ := newTestRuntime(t, hub, &scriptedSpawner{})
	r.cfg.WorkflowsDir = adoptLaneSet(t, "build", "review")
	ex := exportCapsule(t, hub, r, nil)
	if _, err := r.StageAdopt(context.Background(), newItem(""), ex.bundle); err != nil {
		t.Fatalf("StageAdopt: %v", err)
	}
	origPublish := adoptPublishFn
	t.Cleanup(func() { adoptPublishFn = origPublish })
	adoptPublishFn = func(context.Context, gitops.Opts, string) (string, bool, gitops.PushTimings, error) {
		adoptPublishFn = origPublish // one failure, then the real publish
		return "", false, gitops.PushTimings{}, &api.Error{Code: api.ErrGitInternal, Detail: "injected publish failure"}
	}
	t.Cleanup(func() { terminateJobAgent(r, adoptNew) })
	if err := r.Start(context.Background(), adoptNew, StartOpts{}); err == nil {
		t.Fatal("the failed publish must fail the claim")
	}
	if bareHasMain(t, filepath.Join(hub.capsuleRepoBase, adoptNew+".git")) {
		t.Fatal("setup: nothing may have reached the hub")
	}

	startRunning(t, r, adoptNew)
	assertAdopted(t, hub, r, ex)
}

// The hub is read again on the work item's actor before the store takes
// its place: a ticket the hub no longer calls queued (claimed elsewhere
// since the route's own read) is refused and nothing is staged.
func TestStageAdoptRereadsTheHubOnTheActor(t *testing.T) {
	setGitIdentity(t)
	hub := newFakeHub()
	r, _, _ := newTestRuntime(t, hub, &scriptedSpawner{})
	r.cfg.WorkflowsDir = adoptLaneSet(t, "build", "review")
	ex := exportCapsule(t, hub, r, nil)
	hub.mu.Lock()
	hub.status[adoptNew] = api.StatusRunning
	hub.mu.Unlock()
	_, err := r.StageAdopt(context.Background(), newItem(""), ex.bundle)
	if got, _ := adoptReason(t, err); got != "DAEMON-409 "+AdoptNotQueued {
		t.Fatalf("staging a ticket the hub now calls running = %v, want DAEMON-409 %s", err, AdoptNotQueued)
	}
	if _, err := os.Stat(r.adoptStorePath(adoptNew)); !os.IsNotExist(err) {
		t.Fatalf("nothing may be staged: %v", err)
	}
}

// Replacing a staged chain never leaves a partial store at its path: a
// swap cut by a failed rename puts the old store back, whole.
func TestStageAdoptReplacementNeverLeavesAPartialStore(t *testing.T) {
	setGitIdentity(t)
	hub := newFakeHub()
	r, _, _ := newTestRuntime(t, hub, &scriptedSpawner{})
	r.cfg.WorkflowsDir = adoptLaneSet(t, "build", "review")
	ex := exportCapsule(t, hub, r, nil)
	if _, err := r.StageAdopt(context.Background(), newItem(""), ex.bundle); err != nil {
		t.Fatalf("StageAdopt: %v", err)
	}
	store := r.adoptStorePath(adoptNew)
	orig := adoptRenameFn
	t.Cleanup(func() { adoptRenameFn = orig })
	adoptRenameFn = func(from, to string) error {
		if to == store && strings.HasPrefix(filepath.Base(from), ".staging-") { // the new store taking the path
			return errors.New("injected rename failure")
		}
		return orig(from, to)
	}
	if _, err := r.StageAdopt(context.Background(), newItem(""), ex.bundle); err == nil {
		t.Fatal("the failed swap must fail the staging")
	}
	adoptRenameFn = orig
	if got := gitOut(t, "--git-dir="+store, "rev-parse", "refs/heads/main"); got != ex.head {
		t.Fatalf("the old store is not back whole: main %s", got)
	}
	// the cut swap's leftovers are dot entries only (the daemon's startup
	// sweep removes them); a successful replacement leaves none
	if _, err := r.StageAdopt(context.Background(), newItem(""), ex.bundle); err != nil {
		t.Fatalf("StageAdopt again: %v", err)
	}
	SweepAdoptResidue(r.cfg.DataDir)
	if ents, _ := os.ReadDir(filepath.Dir(store)); len(ents) != 1 {
		t.Fatalf("the adopt dir holds %d entries after the sweep, want the one store", len(ents))
	}
}

// The store leaves its path by one rename (the commit point); a removal
// that fails afterwards fails nothing — the claim goes on, the dot-named
// leftover is the startup sweep's.
func TestClaimRetiresTheStoreByRename(t *testing.T) {
	setGitIdentity(t)
	hub := newFakeHub()
	r, _, _ := newTestRuntime(t, hub, &scriptedSpawner{})
	r.cfg.WorkflowsDir = adoptLaneSet(t, "build", "review")
	ex := exportCapsule(t, hub, r, nil)
	if _, err := r.StageAdopt(context.Background(), newItem(""), ex.bundle); err != nil {
		t.Fatalf("StageAdopt: %v", err)
	}
	orig := adoptRemoveFn
	t.Cleanup(func() { adoptRemoveFn = orig })
	adoptRemoveFn = func(string) error { return errors.New("injected removal failure") }

	startRunning(t, r, adoptNew)
	assertAdopted(t, hub, r, ex)
	ents, _ := os.ReadDir(filepath.Join(r.cfg.DataDir, adoptDir))
	if len(ents) != 1 || !strings.HasPrefix(ents[0].Name(), ".") {
		t.Fatalf("adopt dir %v, want one dot-named leftover of the failed removal", ents)
	}
	SweepAdoptResidue(r.cfg.DataDir)
	if ents, _ := os.ReadDir(filepath.Join(r.cfg.DataDir, adoptDir)); len(ents) != 0 {
		t.Fatalf("the sweep left %v", ents)
	}
}

// The graft's hub writes run under the claim's own context — the chain
// lane's and the carrier lane's per-call bounds apply, not one short
// deadline shared by the publish and every carrier.
func TestClaimGraftWritesCarryNoSharedDeadline(t *testing.T) {
	setGitIdentity(t)
	hub := newFakeHub()
	r, _, _ := newTestRuntime(t, hub, &scriptedSpawner{})
	r.cfg.WorkflowsDir = adoptLaneSet(t, "build", "review")
	ex := exportCapsule(t, hub, r, nil)
	if _, err := r.StageAdopt(context.Background(), newItem(""), ex.bundle); err != nil {
		t.Fatalf("StageAdopt: %v", err)
	}
	var mu sync.Mutex
	var deadlines []bool
	origPublish, origPush := adoptPublishFn, adoptPushRefsFn
	t.Cleanup(func() { adoptPublishFn, adoptPushRefsFn = origPublish, origPush })
	adoptPublishFn = func(ctx context.Context, o gitops.Opts, msg string) (string, bool, gitops.PushTimings, error) {
		_, has := ctx.Deadline()
		mu.Lock()
		deadlines = append(deadlines, has)
		mu.Unlock()
		return origPublish(ctx, o, msg)
	}
	adoptPushRefsFn = func(ctx context.Context, o gitops.Opts, store string, refs []string) error {
		_, has := ctx.Deadline()
		mu.Lock()
		deadlines = append(deadlines, has)
		mu.Unlock()
		return origPush(ctx, o, store, refs)
	}
	startRunning(t, r, adoptNew)
	assertAdopted(t, hub, r, ex)
	mu.Lock()
	defer mu.Unlock()
	if fmt.Sprint(deadlines) != "[false false]" {
		t.Fatalf("the publish and the carrier push saw deadlines %v, want none (the lanes bound each call)", deadlines)
	}
}

// A claim whose lane is not the staged chain's (the ticket re-bound after
// the staging) is refused ADOPT_LANE_MISMATCH and ends blocked; the store
// stays and the hub stays empty.
func TestClaimRefusesAnotherLaneThanTheStagedChain(t *testing.T) {
	setGitIdentity(t)
	hub := newFakeHub()
	r, _, _ := newTestRuntime(t, hub, &scriptedSpawner{})
	lanes := adoptLaneSet(t, "build", "review")
	workflowtest.WriteLane(t, lanes, "other-lane", "steps:\n  - { id: build }\n  - { id: review }\n")
	r.cfg.WorkflowsDir = lanes
	ex := exportCapsule(t, hub, r, func(capDir string) {
		p := filepath.Join(capDir, capsule.CapsuleJSON)
		raw, err := os.ReadFile(p)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(strings.Replace(string(raw), `"bundle_name": "`+adoptLane+`"`, `"bundle_name": "other-lane"`, 1)), 0o644); err != nil {
			t.Fatal(err)
		}
	})
	info, err := r.StageAdopt(context.Background(), newItem(""), ex.bundle)
	if err != nil || info.Lane != "other-lane" {
		t.Fatalf("StageAdopt = %+v, %v; want the chain staged on other-lane", info, err)
	}
	// the fake hub's claim answers lane demo-bundle
	t.Cleanup(func() { terminateJobAgent(r, adoptNew) })
	err = r.Start(context.Background(), adoptNew, StartOpts{})
	if got, extra := adoptReason(t, err); got != "DAEMON-409 "+AdoptLaneMismatch || extra["bound_lane"] != adoptLane || extra["lane"] != "other-lane" {
		t.Fatalf("a claim on another lane = %v (%v), want DAEMON-409 %s", err, extra, AdoptLaneMismatch)
	}
	if end := hub.lastEnd(); end.Status != api.StatusBlocked {
		t.Fatalf("the refused claim must end blocked, got %+v", end)
	}
	if bareHasMain(t, filepath.Join(hub.capsuleRepoBase, adoptNew+".git")) {
		t.Fatal("nothing may reach the hub")
	}
	if _, err := os.Stat(r.adoptStorePath(adoptNew)); err != nil {
		t.Fatalf("the store must stay: %v", err)
	}
}

// A chain without an execution record (never dispatched) is adopted with
// nothing to rewrite: the staging answers no position and the claim
// starts the lane at its first step.
func TestAdoptAChainWithoutAnExecutionRecord(t *testing.T) {
	setGitIdentity(t)
	hub := newFakeHub()
	r, _, _ := newTestRuntime(t, hub, &scriptedSpawner{})
	r.cfg.WorkflowsDir = adoptLaneSet(t, "build", "review")
	ex := exportCapsule(t, hub, r, func(capDir string) {
		if err := os.Remove(filepath.Join(capDir, filepath.FromSlash(capsule.ExecutionJSON))); err != nil {
			t.Fatal(err)
		}
	})
	info, err := r.StageAdopt(context.Background(), newItem(""), ex.bundle)
	if err != nil {
		t.Fatalf("StageAdopt: %v", err)
	}
	if info.CurrentStep != "" || info.WorkflowStatus != "" || len(info.StepsDone) != 0 || info.StepsDone == nil {
		t.Fatalf("a chain without a record = %+v, want no position and an empty steps_done", info)
	}
	startRunning(t, r, adoptNew)
	j := r.jobOf(adoptNew)
	if j == nil {
		t.Fatal("no job")
	}
	if _, err := os.Stat(filepath.Join(j.capsuleDir, filepath.FromSlash(capsule.ExecutionJSON))); !os.IsNotExist(err) {
		t.Fatalf("the adoption wrote an execution record the chain did not carry: %v", err)
	}
	bare := filepath.Join(hub.capsuleRepoBase, adoptNew+".git")
	if exec.Command("git", "--git-dir="+bare, "merge-base", "--is-ancestor", ex.head, hubMain(t, bare)).Run() != nil {
		t.Fatal("the hub's chain does not carry the adopted head")
	}
}
