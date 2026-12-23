// carries: test/submit_placement_acceptance_test.go

package test

// submit_placement_acceptance_test.go: the e2e
// acceptance suite — authored against the SPEC (the capsule's
// artifacts/e2e-scenarios.md, which mirrors spec.md's Acceptance criteria
// and Scenario blocks), BEFORE the implementation lands. It pins the
// submit placement signalling + missing-clone warning contract through
// the project's real e2e surfaces only: the pf/aihub/fakepi binaries,
// the `pf` CLI (human + --json), the daemon's UDS submit face, the
// cli.toml [workspace] mapping, real git clones under <workspace>/.repo/,
// the daemon log, the durable events file and the shipped skill/docs
// markdown — never implementation internals.
//
// Suite posture (full mapping in artifacts/e2e-scenarios.md):
//   - Every bar here is a NEW-behavior bar: RED on the pre-implementation
//     tree (e2e-author's baseline run) — assertion-level reds, never build
//     reds: this file compiles and vets against the tree as it stands
//     today; every failure is an output/exit-code/JSON/log/filesystem
//     assertion. They must go green when the change lands the spec.
//   - Kept faces that already behave at baseline (the DAEMON-412 refusal,
//     the hub-probe-failure submit staying accepted and durable-queued
//     with no invented placement) are regression guards with NO scenario
//     here: they pass today and the spec requires them unchanged.
//
// Machine id: every daemon boots as m-place (optMachineID), so the
// placement assertions locate the machine by content, not by wording.

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
	"github.com/silgrid/polyforge/internal/common/api"
)

// placementMachine is the daemon machine id every scenario boots with.
const placementMachine = "m-place"

// placementRepos are the two task repos of the e2e project: placera and
// placerb. The names never appear in a work item goal, so an output
// assertion on a repo name can only be satisfied by the placement/warning
// lines under test (never vacuously through the submitted slug).
var placementRepos = [2]string{"placera", "placerb"}

// placementInstall boots the standard install with placera and placerb
// registered as the e2e project's repos.
func placementInstall(t *testing.T) *v1Install {
	t.Helper()
	ra, rb := newTaskRemote(t), newTaskRemote(t)
	return newV1InstallRepos(t, []api.ProjectRepo{
		{Name: placementRepos[0], URL: ra.url},
		{Name: placementRepos[1], URL: rb.url},
	})
}

// placementNewWI files one vehicle-lane execution ticket in the e2e project and
// scripts its agent with the canonical envelope plan; inventory, when
// non-nil, is the work item's frozen repo_inventory.
func placementNewWI(t *testing.T, inst *v1Install, goal string, inventory json.RawMessage) string {
	t.Helper()
	raw, err := inst.client.CreateWorkItem(aihubclient.CreateWorkItemRequest{
		Project:       v1Project,
		Goal:          goal,
		Content:       strPtr(v1AcceptanceContent),
		BundleName:    strPtr(vehicleLane),
		RepoInventory: inventory,
	})
	if err != nil {
		t.Fatalf("placement: create work item: %v", err)
	}
	raw = handOver(t, inst.client, raw)
	var wi struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &wi); err != nil {
		t.Fatalf("placement: create work item answer: %v (%s)", err, raw)
	}
	inst.setPlan(t, wi.ID, envelopeVehicle())
	prepareSessionPlan(t, inst, wi.ID)
	inst.trackWI(wi.ID)
	return wi.ID
}

func placementStation(t *testing.T, inst *v1Install) *v1Daemon {
	t.Helper()
	return newSessionDaemon(t, inst, optMachineID(placementMachine))
}

// placementSubmitJSON runs `pf --json submit <wi>` against d (exit 0
// asserted by the harness) and decodes the raw answer.
func placementSubmitJSON(t *testing.T, d *v1Daemon, wi string) w503SubmitAnswer {
	t.Helper()
	out := d.pf(t, "--json", "submit", wi)
	var a w503SubmitAnswer
	if err := json.Unmarshal([]byte(w113JSONDocOf(out)), &a); err != nil {
		t.Fatalf("placement: submit --json answer undecodable: %v (%q)", err, out)
	}
	if a.State != "queued" || a.QueuedReason == "" || a.WorkItemID != wi || a.MachineID != d.machineID || a.CapsulePath != submitCapsule(d, wi) {
		t.Fatalf("wrong queued placement for %s: %+v", wi, a)
	}
	return a
}

// placementSameSet reports whether got and want carry the same string set
// (order-free; the daemon sorts missing_repos).
func placementSameSet(got, want []string) bool {
	if len(got) != len(want) {
		return false
	}
	g, w := append([]string{}, got...), append([]string{}, want...)
	sort.Strings(g)
	sort.Strings(w)
	for i := range g {
		if g[i] != w[i] {
			return false
		}
	}
	return true
}

// placementLog reads the daemon's whole log (logTail keeps only the last
// 4KB; the auto-pull clone warning lands right after the claim, early).
func placementLog(t *testing.T, d *v1Daemon) string {
	t.Helper()
	raw, err := os.ReadFile(d.logPath)
	if err != nil {
		t.Fatalf("placement: daemon log: %v", err)
	}
	return string(raw)
}

// ---------------------------------------------------------------------------
// Requirement 1 + 2: the submit face states the claim's placement; the
// --json answer carries it (the old shape is replaced in place).
// ---------------------------------------------------------------------------

// TestSubmitPlacementAcceptedSubmitStatesPlacementHumanAndJSON: an accepted submit
// with every clone present states the placement — the local daemon's
// machine id and the workspace/capsule landing path — on the human face,
// and the --json answer carries machine_id + capsule_path with an empty
// missing_repos (all clones present: no warning).
func TestSubmitPlacementAcceptedSubmitStatesPlacementHumanAndJSON(t *testing.T) {
	inst := placementInstall(t)
	d := placementStation(t, inst)
	d.start()
	for _, name := range placementRepos {
		w198Clone(t, d.workspace, name, "main")
	}

	wiH := placementNewWI(t, inst, "placement accepted submit states the placement", nil)
	out := d.pf(t, "submit", wiH)
	if !strings.Contains(out, placementMachine) {
		t.Fatalf("human output must state the target machine %q alongside today's acceptance line (got %q)", placementMachine, out)
	}
	assertQueuedTarget(t, d, wiH, out)
	if capH := submitCapsule(d, wiH); !strings.Contains(out, capH) {
		t.Fatalf("human output must state the workspace / capsule landing path %q (got %q)", capH, out)
	}

	wiJ := placementNewWI(t, inst, "placement json answer carries the placement", nil)
	a := placementSubmitJSON(t, d, wiJ)
	if !a.Accepted || a.WorkItemID == "" {
		t.Fatalf("submit --json must stay accepted: %+v", a)
	}
	if a.MachineID != placementMachine {
		t.Fatalf("submit --json machine_id %q, want %q (the old {accepted, work_item_id}-only shape is replaced in place)", a.MachineID, placementMachine)
	}
	if capJ := submitCapsule(d, wiJ); a.CapsulePath != capJ {
		t.Fatalf("submit --json capsule_path %q, want the claim's own landing path %q", a.CapsulePath, capJ)
	}
	if len(a.MissingRepos) != 0 {
		t.Fatalf("all clones present: missing_repos must be empty, got %v", a.MissingRepos)
	}

	for _, wi := range []string{wiH, wiJ} {
		assertSubmitClaim(t, d, wi, time.Now().Add(90*time.Second))
	}
}

// ---------------------------------------------------------------------------
// Requirement 3: warn on every missing repo clone, still accept.
// ---------------------------------------------------------------------------

// TestSubmitPlacementMissingCloneWarnedByNameStillAccepted: the mapped workspace
// lacks a git clone for one of the repos the claim will clone — the human
// output MUST warn naming that repo (and not the present one), and the
// daemon MUST still accept (no refusal, no override flag).
func TestSubmitPlacementMissingCloneWarnedByNameStillAccepted(t *testing.T) {
	inst := placementInstall(t)
	d := placementStation(t, inst)
	d.start()
	w198Clone(t, d.workspace, placementRepos[0], "main") // placerb missing

	wi := placementNewWI(t, inst, "placement missing clone warned, still accepted", nil)
	out := d.pf(t, "submit", wi)
	if !strings.Contains(out, "accepted by the local daemon") {
		t.Fatalf("the submit must stay accepted alongside the warning (got %q)", out)
	}
	if !strings.Contains(out, placementRepos[1]) {
		t.Fatalf("human output must warn naming the missing repo %s (got %q)", placementRepos[1], out)
	}
	if strings.Contains(out, placementRepos[0]) {
		t.Fatalf("the present clone %s must not be warned (got %q)", placementRepos[0], out)
	}
	assertQueuedTarget(t, d, wi, out)
	assertSubmitClaim(t, d, wi, time.Now().Add(90*time.Second))
}

// TestSubmitPlacementCloneSetDeclaredInventoryElseAllProjectRepos: the check set
// is the work item's frozen repo_inventory when it declares one (exactly
// that list — an undeclared project repo is not checked), else every
// repo of the project.
func TestSubmitPlacementCloneSetDeclaredInventoryElseAllProjectRepos(t *testing.T) {
	inst := placementInstall(t)
	d := placementStation(t, inst)
	d.start()
	// the mapped workspace carries no clone at all

	wiInv := placementNewWI(t, inst, "placement declared inventory is the exact check set",
		json.RawMessage(`[{"name":"`+placementRepos[0]+`"}]`))
	a := placementSubmitJSON(t, d, wiInv)
	if !a.Accepted {
		t.Fatalf("the submit must stay accepted: %+v", a)
	}
	if !placementSameSet(a.MissingRepos, placementRepos[:1]) {
		t.Fatalf("declared inventory: missing_repos %v, want exactly [%s] — the undeclared %s is not checked", a.MissingRepos, placementRepos[0], placementRepos[1])
	}

	wiAll := placementNewWI(t, inst, "placement no inventory checks every project repo", nil)
	b := placementSubmitJSON(t, d, wiAll)
	if !b.Accepted {
		t.Fatalf("the submit must stay accepted: %+v", b)
	}
	if !placementSameSet(b.MissingRepos, placementRepos[:]) {
		t.Fatalf("no inventory: missing_repos %v, want every project repo %v", b.MissingRepos, placementRepos)
	}
	deadline := time.Now().Add(30 * time.Second)
	for _, wi := range []string{wiInv, wiAll} {
		assertSubmitClaim(t, d, wi, deadline)
	}
}

// TestSubmitPlacementCrossMachineClaimWithoutLocalClonesAccepted: the pi#122
// pattern — a claim lands on a machine whose mapped workspace has no
// local clones at all (the capsule clones fresh) — the submit is still
// accepted WITH a warning naming every repo the claim will clone, and
// the claim runs to wrapped, never refused.
func TestSubmitPlacementCrossMachineClaimWithoutLocalClonesAccepted(t *testing.T) {
	inst := placementInstall(t)
	d := placementStation(t, inst)
	d.start()
	// no clone under d.workspace/.repo — the cross-machine shape

	wi := placementNewWI(t, inst, "placement cross-machine claim accepted with warning", nil)
	out := d.pf(t, "submit", wi)
	for _, name := range placementRepos {
		if !strings.Contains(out, name) {
			t.Fatalf("cross-machine submit must be accepted WITH a warning naming %s (got %q)", name, out)
		}
	}
	assertQueuedTarget(t, d, wi, out)
	deadline := time.Now().Add(240 * time.Second)
	assertSubmitClaim(t, d, wi, deadline)
	inst.waitWIStatus(t, wi, "done", time.Until(deadline))
	for _, name := range placementRepos {
		if _, err := os.Stat(filepath.Join(submitCapsule(d, wi), "repos", name, ".git")); err != nil {
			t.Fatal(err)
		}
	}
}

// ---------------------------------------------------------------------------
// Requirement 4: auto-pulled claims log one missing-clone warning without
// blocking and without a new event type.
// ---------------------------------------------------------------------------

// Compare complete ledgers: a decision to dispatch the next step isn't terminal.
func placementFinalEventKinds(t *testing.T, d *v1Daemon, wi string, bound time.Duration) []string {
	t.Helper()
	var kinds []string
	waitDeadline(t, bound,
		func() string {
			return fmt.Sprintf("no terminal decision for %s (kinds %v)", wi, kinds)
		},
		func() bool {
			raw, err := os.ReadFile(filepath.Join(submitCapsule(d, wi), "ledger.jsonl"))
			if os.IsNotExist(err) {
				return false
			}
			if err != nil {
				t.Fatal(err)
			}
			kinds = nil
			var done bool
			for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
				var row struct{ Change struct{ Kind, Action string } }
				if json.Unmarshal([]byte(line), &row) != nil {
					return false
				}
				kinds = append(kinds, row.Change.Kind)
				done = row.Change.Kind == "decision" && row.Change.Action == "done"
			}
			return done
		})
	return kinds
}

func TestPlacementFinalEventKindsWaitsForJobFinished(t *testing.T) {
	d := &v1Daemon{t: t, dataDir: t.TempDir()}
	const wi = "wi_final_kinds"
	dir := submitCapsule(d, wi)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "ledger.jsonl")
	if err := os.WriteFile(path, []byte(`{"change":{"kind":"run.opened"}}
{"change":{"kind":"decision","action":"next"}}
`), 0o644); err != nil {
		t.Fatal(err)
	}
	late := []byte(`{"change":{"kind":"decision","action":"done"}}` + "\n")
	appended := make(chan error, 1)
	time.AfterFunc(300*time.Millisecond, func() {
		f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0)
		if err == nil {
			_, err = f.Write(late)
			if cerr := f.Close(); err == nil {
				err = cerr
			}
		}
		appended <- err
	})
	kinds := placementFinalEventKinds(t, d, wi, 10*time.Second)
	if err := <-appended; err != nil {
		t.Fatalf("appending the late terminal decision: %v", err)
	}
	if got, want := strings.Join(kinds, " "), "run.opened decision decision"; got != want {
		t.Fatalf("placementFinalEventKinds must wait for the terminal decision: got kinds [%s], want [%s]", got, want)
	}
}

// On startup a ready ticket with no local clones must cause the station to log
// exactly one warning naming each missing repo, is not blocked (the run
// wraps) and emits no event kind a clones-present claim does not.
func TestSubmitPlacementAutoPullMissingClonesOneWarningNoNewEvent(t *testing.T) {
	inst := placementInstall(t)

	// happy path: every clone present — no warning line, and the
	// event-kind vocabulary a missing-clone claim must not exceed.
	dA := placementStation(t, inst)
	setFixtureProject(t, dA, map[string]any{"butler": map[string]any{"auto_run": true}})
	for _, name := range placementRepos {
		w198Clone(t, dA.workspace, name, "main")
	}
	wiA := placementNewWI(t, inst, "placement auto pull, all clones present", nil)
	dA.start()
	inst.waitWIStatus(t, wiA, "done", 240*time.Second)
	if log := placementLog(t, dA); strings.Contains(log, placementRepos[0]) || strings.Contains(log, placementRepos[1]) {
		t.Fatalf("clones present: the daemon log must carry no clone warning (log %q)", log)
	}
	happy := placementFinalEventKinds(t, dA, wiA, 30*time.Second)
	dA.stop() // its auto wave must not race the second daemon's claim

	// missing clones: the auto claim logs one warning per missing repo,
	// is not blocked, and adds no event kind.
	// Keep this machine's state and vary only whether the workspace has clones.
	if err := os.Rename(filepath.Join(dA.workspace, ".repo"), filepath.Join(t.TempDir(), "clones")); err != nil {
		t.Fatal(err)
	}
	wiB := placementNewWI(t, inst, "placement auto pull, clones missing", nil)
	dB := restartSameDaemon(t, dA, "missing-clones.log")
	inst.waitWIStatus(t, wiB, "done", 240*time.Second)
	log := placementLog(t, dB)
	// The gitops carrier-push failure lines also name the repos and are not
	// clone warnings — count only the daemon's own "no local clone" lines.
	cloneWarn := ""
	for _, line := range strings.Split(log, "\n") {
		if strings.Contains(line, "no local clone") {
			cloneWarn += line + "\n"
		}
	}
	for _, name := range placementRepos {
		if n := strings.Count(cloneWarn, name); n != 1 {
			t.Fatalf("auto claim with missing clones: the daemon log must carry exactly one clone warning naming %s (found %d; filtered %q)", name, n, cloneWarn)
		}
	}
	for _, k := range placementFinalEventKinds(t, dB, wiB, 30*time.Second) {
		if !contains(happy, k) {
			t.Fatalf("auto claim with missing clones emitted NEW event kind %q (clones-present kinds %v) — no new event type is allowed", k, happy)
		}
	}
}

// ---------------------------------------------------------------------------
// Requirements 5 + 6 (skill docs): the pre-submit owner confirmation and
// the verbatim relay of placement + warnings.
// ---------------------------------------------------------------------------

// placementAny reports whether s carries at least one of the tokens.
func placementAny(s string, toks ...string) bool {
	for _, tok := range toks {
		if strings.Contains(s, tok) {
			return true
		}
	}
	return false
}

// TestSubmitPlacementSkillDocsPrecheckAndRelay: the shipped skill docs carry the
// new contract — verbs/submit.md documents the new output (placement
// line, missing-clone warning, the replaced --json shape) and requires
// the pre-submit owner confirmation (resolve the placement from cli.toml
// and the repo set from repo_inventory; confirm when the target workspace
// differs from the session cwd or a clone is missing; submit only after
// yes) plus the verbatim relay of the placement line and warnings with
// the pf pause / pf cancel hint; execute-intent.md routes the same
// precheck.
func TestSubmitPlacementSkillDocsPrecheckAndRelay(t *testing.T) {
	root := v1Root(t)
	read := func(rel string) string {
		b, err := os.ReadFile(filepath.Join(root, rel))
		if err != nil {
			t.Fatalf("placement: %s: %v", rel, err)
		}
		return string(b)
	}
	submit := strings.ToLower(read(filepath.Join("skills", "polyforge", "verbs", "submit.md")))

	// the new output is documented: the placement line (machine +
	// capsule landing path) and the missing-clone warning.
	if !placementAny(submit, "machine_id", "machine id", "machine-id") {
		t.Fatalf("verbs/submit.md must document the placement line's machine (token machine_id / machine id / machine-id missing)")
	}
	for _, tok := range []string{"missing", ".repo/"} {
		if !strings.Contains(submit, tok) {
			t.Fatalf("verbs/submit.md must document the missing-clone warning (token %q missing)", tok)
		}
	}
	// the --json line teaches no replaced shape, and names
	// the new answer fields.
	if strings.Contains(submit, "{accepted, work_item_id}") {
		t.Fatalf("verbs/submit.md still teaches the replaced --json shape {accepted, work_item_id}")
	}
	if !placementAny(submit, "machine_id", "capsule_path", "missing_repos") {
		t.Fatalf("verbs/submit.md must name the new --json answer fields (machine_id / capsule_path / missing_repos)")
	}
	// A cwd outside every mapped workspace also needs placement confirmation.
	precheck := w521Section(submit, "before submitting: the placement precheck")
	for _, tok := range []string{"settings › workspaces", "config.toml", "selected connection", "repo_inventory", "cwd", ".repo/"} {
		if !strings.Contains(precheck, tok) {
			t.Fatalf("verbs/submit.md must carry the pre-submit placement/clone resolution (token %q missing)", tok)
		}
	}
	if !placementAny(precheck, "confirm", "ask the owner") {
		t.Fatalf("verbs/submit.md must require asking the owner before submitting when placement or clone context is off")
	}
	// the verbatim relay of the new output, and the pause/cancel hint
	// for a warning the precheck did not predict.
	if !placementAny(submit, "word for word", "verbatim") {
		t.Fatalf("verbs/submit.md must require relaying the placement line and warnings word for word")
	}
	for _, tok := range []string{"pf pause", "pf cancel"} {
		if !strings.Contains(submit, tok) {
			t.Fatalf("verbs/submit.md must tell the owner %q can stop a work item whose warning the precheck did not predict", tok)
		}
	}

	// execute-intent.md routes its submit step through the same
	// pre-submit confirmation.
	ei := strings.ToLower(read(filepath.Join("skills", "polyforge", "verbs", "execute-intent.md")))
	if !placementAny(ei, "confirm", "ask the owner") {
		t.Fatalf("verbs/execute-intent.md must carry the same pre-submit confirmation requirement on its submit step")
	}
}
