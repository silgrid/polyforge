//go:build g4crossimpl

package test

// The local gate's G4 (tools/gate/groups.tsv, release only; tools/gate/lib/g4.sh runs it with -tags g4crossimpl):
// cross-implementation resume between two TS implementations — this tree ("self") and the release a rollback lands
// on ("other", tools/gate/g4-target, built by tools/gate/lib/build-impl.sh). The expectations below are written for
// that pair and change when the target moves.
//
// One work item, two implementations on the SAME data dir, workspace, socket and AIHub (always the worktree's): the
// writer runs it to a state (a crash point's kill -9, or a plain kill -9 / pause), then the resumer — the other
// implementation, pf CLI and station swapped together the way a host upgrade or revert swaps them — starts. Both
// directions must converge exactly as the same-implementation chaos matrix demands (v5_kill9_chaos_matrix_test.go):
// the two share the work item statuses and the capsule layout. The one hazard either way is a lane snapshot the
// resumer cannot run: one declaring a workflow contract newer than the resumer's (WFC-101), or one carrying a key the
// resumer does not know (WFC-111); it parks the work item kind contract before anything is dispatched, and a claim on
// such a lane is refused (DAEMON-414). The contracts and keys come from the two workflow-<N>.schema.json files
// (g4UnknownKeys, g4Contract): this tree implements contract 2 and reads contract 1 through its adapter, which drops
// owner_asks and protected_stop, so a snapshot the target claimed resumes here, while one this tree claimed
// (contract 2) parks on the target (WFC-101), and a lane this tree published is refused by the target's claim.
// C1 writes a key into a capsule's snapshot in each direction (one neither side knows where the schemas leave none or
// the adapter drops them) and requires the park; its control requires the plain resume (or the contract park).
//
//	G4_SELF_PF / G4_SELF_ENGINE    the worktree's pf and station argv (the release entry)
//	G4_OTHER_PF / G4_OTHER_ENGINE  the other implementation's pf and station argv
//	G4_OTHER_LANES                 the other implementation's shipped workflows dir (default <dir of G4_OTHER_PF>/tree/workflows,
//	                               the layout tools/gate/lib/build-impl.sh writes)

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	_ "github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
	_ "github.com/silgrid/polyforge/internal/common/api"
)

type t1Impl struct {
	name string
	host engineHost
	pf   string
}

func t1Impls(t *testing.T) (other, self t1Impl) {
	se, oe := strings.Fields(os.Getenv("G4_SELF_ENGINE")), strings.Fields(os.Getenv("G4_OTHER_ENGINE"))
	sp, op := os.Getenv("G4_SELF_PF"), os.Getenv("G4_OTHER_PF")
	if len(se) == 0 || len(oe) == 0 || sp == "" || op == "" {
		t.Skip("G4_SELF_PF, G4_SELF_ENGINE, G4_OTHER_PF and G4_OTHER_ENGINE name the two implementations")
	}
	return t1Impl{"other", tsStationHost{argv: oe}, op}, t1Impl{"self", tsStationHost{argv: se}, sp}
}

// t1Use makes im the implementation of every launch and pf call from now on: the engine host, and <bins>/pf
// (which the CLI calls and fakepi's steps resolve beside themselves) replaced in place.
func t1Use(t *testing.T, im t1Impl) {
	t.Helper()
	underTest = im.host
	os.Setenv("ENGINE_UNDER_TEST", "ts")
	p := filepath.Join(v1Bins(t), "pf")
	tmp := p + ".g4swap"
	_ = os.Remove(tmp)
	if err := os.Symlink(im.pf, tmp); err != nil {
		t.Fatalf("t1Use %s: %v", im.name, err)
	}
	if err := os.Rename(tmp, p); err != nil {
		t.Fatalf("t1Use %s: %v", im.name, err)
	}
	if g4Inst != nil {
		g4Inst.strippedWF = g4Inst.lanes[im.name]
	}
	g4Cur = im.name
	t.Logf("G4: now running %s (pf=%s)", im.name, im.pf)
}

// Each implementation's station runs its own shipped lanes, as a host's lanes come with its release. A capsule keeps
// the snapshot its claimer took, so a resume still meets the other side's lane.
var (
	g4Cur  = "self"
	g4Inst *g4Install
)

type g4Install struct {
	*v1Install
	lanes map[string]string // implementation name → its stripped workflows dir
}

func g4OtherLanes() string {
	if dir := os.Getenv("G4_OTHER_LANES"); dir != "" {
		return dir
	}
	return filepath.Join(filepath.Dir(os.Getenv("G4_OTHER_PF")), "tree", "workflows")
}

// g4Wrap gives inst both implementations' lanes, each stripped the way the harness strips the worktree's (deliver and
// wrap steps out, owner_asks declared — the scenarios script neither the deliver nor the wrap step and do script
// pf step ask), and makes it the install t1Use switches from now on.
func g4Wrap(t *testing.T, inst *v1Install) *v1Install {
	t.Helper()
	g := &g4Install{v1Install: inst, lanes: map[string]string{"self": inst.workflowsPath()}}
	other := g4OtherLanes()
	if _, err := os.Stat(filepath.Join(other, vehicleLane, "workflow.yaml")); err != nil {
		t.Fatalf("no shipped lanes of the other implementation at %s (G4_OTHER_LANES): %v", other, err)
	}
	od := copyWorkflowsDir(t, other, !inst.keepDeliver)
	if !inst.keepWrap {
		stripWrapSteps(t, od)
	}
	g.lanes["other"] = od
	inst.strippedWF = g.lanes[g4Cur]
	g4Inst = g
	t.Cleanup(func() {
		if g4Inst == g {
			g4Inst = nil
		}
	})
	return inst
}

func g4NewInst(t *testing.T) *v1Install { return g4Wrap(t, newV1Install(t)) }

func g4NewInstTaskRepo(t *testing.T) (*v1Install, taskRemote) {
	inst, remote := newV1InstallTaskRepo(t)
	return g4Wrap(t, inst), remote
}

// g4LaneKey: the step key C1 writes into a capsule's lane snapshot (the station down; only the resumer ever reads the
// edited snapshot, so C1 tests the resumer's park alone) when the schemas leave no step key the resumer lacks.
const g4LaneKey = "g4_unknown_key"

// g4Keys is one schema's lane and step keys.
type g4Keys struct{ lane, step map[string]bool }

// g4Contract: implementation name → the workflow contract its lane schema implements (TestG4CrossImpl fills it).
var g4Contract map[string]int

// g4UnknownKeys: resumer name → the keys the writer's schema has and the resumer's lacks, as both
// implementations' workflow-1.schema.json declare them (TestG4CrossImpl fills it first).
var g4UnknownKeys map[string]g4Keys

func g4SchemaKeys(t *testing.T, workflows string) (g4Keys, int) {
	t.Helper()
	found, _ := filepath.Glob(filepath.Join(workflows, "_schema", "workflow-*.schema.json"))
	if len(found) != 1 {
		t.Fatalf("the lane schema under %s: want one workflow-<N>.schema.json, found %v", workflows, found)
	}
	var contract int
	if _, err := fmt.Sscanf(filepath.Base(found[0]), "workflow-%d.schema.json", &contract); err != nil {
		t.Fatalf("the lane schema %s: %v", found[0], err)
	}
	raw, err := os.ReadFile(found[0])
	if err != nil {
		t.Fatalf("the lane schema under %s: %v", workflows, err)
	}
	var doc struct {
		Properties map[string]json.RawMessage `json:"properties"`
	}
	var steps struct {
		Items struct {
			Properties map[string]json.RawMessage `json:"properties"`
		} `json:"items"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil || doc.Properties["steps"] == nil {
		t.Fatalf("the lane schema under %s has no properties.steps: %v", workflows, err)
	}
	if err := json.Unmarshal(doc.Properties["steps"], &steps); err != nil || len(steps.Items.Properties) == 0 {
		t.Fatalf("the lane schema under %s has no step properties: %v", workflows, err)
	}
	k := g4Keys{lane: map[string]bool{}, step: map[string]bool{}}
	for name := range doc.Properties {
		k.lane[name] = true
	}
	for name := range steps.Items.Properties {
		k.step[name] = true
	}
	return k, contract
}

func g4Minus(a, b g4Keys) g4Keys {
	d := g4Keys{lane: map[string]bool{}, step: map[string]bool{}}
	for k := range a.lane {
		if !b.lane[k] {
			d.lane[k] = true
		}
	}
	for k := range a.step {
		if !b.step[k] {
			d.step[k] = true
		}
	}
	return d
}

func g4FillUnknownKeys(t *testing.T) {
	t.Helper()
	self, selfContract := g4SchemaKeys(t, filepath.Join(v1Root(t), "workflows"))
	other, otherContract := g4SchemaKeys(t, g4OtherLanes())
	g4Contract = map[string]int{"self": selfContract, "other": otherContract}
	g4UnknownKeys = map[string]g4Keys{"self": g4Minus(other, self), "other": g4Minus(self, other)}
	// a resumer one contract ahead reads the writer's lanes through its adapter, which drops the keys it removed
	if selfContract == otherContract+1 {
		g4UnknownKeys["self"] = g4Keys{lane: map[string]bool{}, step: map[string]bool{}}
	}
	if otherContract == selfContract+1 {
		g4UnknownKeys["other"] = g4Keys{lane: map[string]bool{}, step: map[string]bool{}}
	}
	t.Logf("G4: workflow contracts: worktree %d, other %d", selfContract, otherContract)
	t.Logf("G4: keys the worktree does not know: %v %v; keys the other does not know: %v %v",
		g4UnknownKeys["self"].lane, g4UnknownKeys["self"].step, g4UnknownKeys["other"].lane, g4UnknownKeys["other"].step)
}

// g4C1Key answers the step key C1 writes for a resumer: the first real one it lacks, else g4LaneKey.
func g4C1Key(resumer string) string {
	var keys []string
	for k := range g4UnknownKeys[resumer].step {
		keys = append(keys, k)
	}
	if len(keys) == 0 {
		return g4LaneKey
	}
	sort.Strings(keys)
	return keys[0]
}

// g4NewerKeyIn answers the first key of a lane snapshot that the resumer does not know, as the WFC-111 path names
// it: the key itself at the top, steps[<i>](<id>).<key> in a step ("" when there is none). extra names one more step
// key to count (C1's written key).
func g4NewerKeyIn(snapshot, resumer, extra string) string {
	if v := g4SnapshotContract(snapshot); v > g4Contract[resumer] {
		return fmt.Sprintf("targets workflow contract %d", v)
	}
	unknown := g4UnknownKeys[resumer]
	idx, id := -1, ""
	for _, line := range strings.Split(snapshot, "\n") {
		if key, _, ok := strings.Cut(line, ":"); ok && unknown.lane[key] {
			return key
		}
		if rest, ok := strings.CutPrefix(line, "  - id: "); ok {
			idx, id = idx+1, strings.TrimSpace(rest)
			continue
		}
		if idx < 0 || !strings.HasPrefix(line, "    ") || strings.HasPrefix(line, "     ") {
			continue
		}
		if key, _, ok := strings.Cut(strings.TrimSpace(line), ":"); ok && (unknown.step[key] || (extra != "" && key == extra)) {
			return fmt.Sprintf("steps[%d](%s).%s", idx, id, key)
		}
	}
	return ""
}

// g4SnapshotContract answers the `contract:` a lane text declares (0 when it declares none).
func g4SnapshotContract(lane string) int {
	for _, line := range strings.Split(lane, "\n") {
		if rest, ok := strings.CutPrefix(line, "contract: "); ok {
			var v int
			if _, err := fmt.Sscanf(strings.TrimSpace(rest), "%d", &v); err == nil {
				return v
			}
		}
	}
	return 0
}

// g4ContractCode answers the code a resumer's park or refusal names for what g4NewerKeyIn found: WFC-101 for a newer
// contract, else WFC-111.
func g4ContractCode(newer string) string {
	if strings.HasPrefix(newer, "targets workflow contract ") {
		return "WFC-101"
	}
	return "WFC-111"
}

// g4ParkedOnNewerKey: the resumer restarted on wi. When the capsule's lane snapshot names a key it does not
// know (a sealing record never loads its snapshot again, so never then), it must park wi kind contract naming the
// key, with the AIHub status parked and nothing dispatched past spawnsBefore — and it answers true. Otherwise (no
// snapshot yet included) it answers false at once and the caller requires the same convergence as on the worktree.
func g4ParkedOnNewerKey(t *testing.T, inst *v1Install, d *v1Daemon, wi, lane string, spawnsBefore int, sealing bool, resumer, extra string) bool {
	t.Helper()
	capDir := d.capsuleDir(wi)
	snap, err := os.ReadFile(filepath.Join(capDir, "workflows", lane, "workflow.yaml"))
	if os.IsNotExist(err) {
		return false // not claimed yet: the resumer claims it from its own lanes
	}
	if err != nil {
		t.Fatalf("the capsule of %s: %v", wi, err)
	}
	newer := g4NewerKeyIn(string(snap), resumer, extra)
	if sealing || newer == "" {
		return false
	}
	inst.waitWIStatus(t, wi, "parked", 150*time.Second)
	reason := blockedReasonOf(t, capDir)
	for _, want := range []string{"contract: ", newer, g4ContractCode(newer)} {
		if !strings.Contains(reason, want) {
			t.Fatalf("the park's reason does not name %q: %s", want, reason)
		}
	}
	// the direction: a snapshot the resumer is behind on asks to upgrade pf, one an earlier pf wrote asks to re-file
	if resumer == "self" && g4SnapshotContract(string(snap)) < g4Contract["self"] && (strings.Contains(reason, "upgrade pf") || !strings.Contains(reason, "an earlier pf claimed")) {
		t.Fatalf("the park of an earlier pf's snapshot does not ask to re-file (or asks to upgrade pf): %s", reason)
	}
	if b := d.watch(t, wi).Execution.Blocked; b == nil || b.Kind != "contract" || b.Reason != reason {
		t.Fatalf("watch shows %+v, want kind contract with the reason %q", b, reason)
	}
	if got := spawnJournal(t, capDir); len(got) != spawnsBefore {
		t.Fatalf("the resumer dispatched a lane it cannot run: the spawn journal has %d entries, %d before it started: %+v", len(got), spawnsBefore, got)
	}
	t.Logf("G4: %s parked %s: %s", resumer, wi, reason)
	return true
}

// g4SubmitOnRollback submits wi to the rollback target and answers whether it claimed it. A lane whose text
// (laneYAML) carries a key the target does not know is refused before the claim — DAEMON-414 naming the key
// (WFC-111) — with the AIHub status untouched and nothing dispatched; any other lane is claimed and run to done with
// spawns dispatches.
func g4SubmitOnRollback(t *testing.T, inst *v1Install, d *v1Daemon, wi, laneYAML string, spawns int) bool {
	t.Helper()
	newer := g4NewerKeyIn(laneYAML, "other", "")
	st := inst.wiStatus(t, wi)
	code, out := g4PfAny(d, "submit", wi)
	if newer == "" {
		if code != 0 {
			t.Fatalf("the rollback target's submit of %s exited %d: %s", wi, code, out)
		}
		inst.waitWIStatus(t, wi, "done", 180*time.Second)
		if got := spawnJournal(t, d.capsuleDir(wi)); len(got) != spawns {
			t.Fatalf("%s: %d dispatches, want %d: %+v", wi, len(got), spawns, got)
		}
		return true
	}
	wantKey := `"` + newer + `"`
	if g4ContractCode(newer) == "WFC-101" {
		wantKey = fmt.Sprintf("contract %d", g4SnapshotContract(laneYAML))
	}
	for _, want := range []string{"DAEMON-414", g4ContractCode(newer), wantKey} {
		if code == 0 || !strings.Contains(out, want) {
			t.Fatalf("the rollback target's submit of %s on a lane carrying %s exited %d, want a refused claim naming %q: %s", wi, newer, code, want, out)
		}
	}
	if got := inst.wiStatus(t, wi); got != st {
		t.Fatalf("the refused claim moved %s from %q to %q", wi, st, got)
	}
	if got := spawnJournal(t, d.capsuleDir(wi)); len(got) != 0 {
		t.Fatalf("the refused claim dispatched %d times: %+v", len(got), got)
	}
	t.Logf("G4: the rollback target refused to claim %s: %s", wi, strings.TrimSpace(out))
	return false
}

// g4PfAny runs the pf CLI against d whatever its exit and answers the exit code with stdout and stderr together.
func g4PfAny(d *v1Daemon, args ...string) (int, string) {
	cmd := exec.Command(d.inst.pfPath, append([]string{"--config", hermeticConfigPath(d.t)}, args...)...)
	cmd.Env = append(os.Environ(), "PF_SERVER="+d.inst.url, "PF_API_KEY="+d.inst.adminKey,
		"PF_USER_ID=usr_root", "PF_DAEMON_SOCKET="+d.sock)
	v1BusinessCmd(d.t, cmd)
	out, err := cmd.CombinedOutput()
	if ee, ok := err.(*exec.ExitError); ok {
		return ee.ExitCode(), string(out)
	}
	if err != nil {
		return -1, err.Error()
	}
	return 0, string(out)
}

// g4EditLaneSnapshot inserts line under the fix step of the capsule's lane snapshot (the station is down), the way
// the PARKKEY test plays a newer pf's claim; it answers the snapshot's new text.
func g4EditLaneSnapshot(t *testing.T, capDir, line string) string {
	t.Helper()
	lane := filepath.Join(capDir, "workflows", vehicleLane, "workflow.yaml")
	raw, err := os.ReadFile(lane)
	if err != nil {
		t.Fatal(err)
	}
	edited := strings.Replace(string(raw), "  - id: fix\n", "  - id: fix\n"+line, 1)
	if edited == string(raw) {
		t.Fatalf("the snapshot has no fix step to edit:\n%s", raw)
	}
	if err := os.Chmod(lane, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(lane, []byte(edited), 0o644); err != nil {
		t.Fatal(err)
	}
	return edited
}

// g4AdoptedChain: wi ran the adopted chain — the exported fix and review plus one review re-dispatch (fix never
// again) — on the exported fix commit, and the adopt dir is empty again.
func g4AdoptedChain(t *testing.T, d *v1Daemon, wi, codeHead string) {
	t.Helper()
	capDir := d.capsuleDir(wi)
	spawns := spawnJournal(t, capDir)
	if len(spawns) != 3 || spawns[2]["step_id"] != "review" {
		t.Fatalf("spawn journal %v: want the exported fix and review plus one review re-dispatch (fix never again)", spawns)
	}
	if head := strings.TrimSpace(gitRun(t, filepath.Join(capDir, "repos", "demo-src"), "rev-parse", "HEAD")); head != codeHead {
		t.Fatalf("the task repo stands on %s, want the exported fix commit %s", head, codeHead)
	}
	if ents, _ := os.ReadDir(filepath.Join(d.dataDir, "cells", "default", "adopt")); len(ents) != 0 {
		t.Fatalf("the adopt dir keeps %d entries after the restart", len(ents))
	}
}

func TestG4CrossImpl(t *testing.T) {
	otherImpl, selfImpl := t1Impls(t)
	g4FillUnknownKeys(t)
	saved := underTest
	t.Cleanup(func() { underTest = saved })
	dirs := []struct{ writer, resumer t1Impl }{{otherImpl, selfImpl}, {selfImpl, otherImpl}}
	for _, dir := range dirs {
		w, r := dir.writer, dir.resumer
		pre := w.name + "→" + r.name + " "

		// running / sealing: the writer dies at the point; the resumer converges (or parks a snapshot it cannot run)
		for _, c := range []struct {
			name, point string
			plan        []map[string]any
			spawns      int
		}{
			{"claimed (claim.after-answer)", "claim.after-answer", envelopeMicro(), 2},
			{"running, result collected (driver.collected:fix)", "driver.collected:fix", envelopeMicro(), 2},
			{"running, gate verdict (driver.settled:review)", "driver.settled:review", gateFailPlan(), 4},
			{"sealing, commit killed (seal.committing)", "seal.committing", envelopeMicro(), 2},
			{"sealing, pushed (seal.pushed)", "seal.pushed", envelopeMicro(), 2},
			{"session ended (seal.ended)", "seal.ended", envelopeMicro(), 2},
		} {
			t.Run(pre+c.name, func(t *testing.T) {
				t1Use(t, w)
				inst := g4NewInst(t)
				wi := inst.newWI(t, "g4: "+c.name, c.plan, nil)
				t.Cleanup(func() { killOrphans(wi) })
				d := armed(newV1Daemon(t, inst), c.point)
				d.start()
				d.pfAnyExit("submit", wi)
				d.waitCrashed(90 * time.Second)
				before := len(spawnJournal(t, d.capsuleDir(wi)))

				t1Use(t, r)
				d2 := d.restarted()
				d2.start()
				if g4ParkedOnNewerKey(t, inst, d2, wi, vehicleLane, before, strings.HasPrefix(c.point, "seal."), r.name, "") {
					return
				}
				x := assertConverged(t, inst, d2, wi, c.spawns)
				if c.point == "driver.collected:fix" {
					if n := acceptedAttempts(x.Steps["fix"]); n != 1 {
						t.Fatalf("fix accepted %d times, want once", n)
					}
				}
				if c.spawns == 4 {
					if n, _ := x.RewindStats["count"].(float64); n != 1 {
						t.Fatalf("the FAIL verdict must rewind exactly once: %+v", x.RewindStats)
					}
				}
			})
		}

		// running, agent mid-step: a plain kill -9 of the writer while its
		// step agent is parked; the resumer reaps and re-dispatches once
		t.Run(pre+"running, agent mid-step (kill -9)", func(t *testing.T) {
			t1Use(t, w)
			inst := g4NewInst(t)
			wi := inst.newWI(t, "g4: mid-step", []map[string]any{
				{"do": "envelope", "id": "fix", "park": true},
				{"do": "envelope", "id": "fix", "outcome": "completed"},
				{"do": "envelope", "id": "review", "outcome": "completed"},
			}, nil)
			t.Cleanup(func() { killOrphans(wi) })
			d := newV1Daemon(t, inst)
			d.start()
			d.pf(t, "submit", wi)
			waitStepStatus(t, d, wi, "fix", "in_progress", 90*time.Second)
			waitSpawnCount(t, d, wi, 1, 30*time.Second)
			time.Sleep(time.Second)
			d.crash()
			before := len(spawnJournal(t, d.capsuleDir(wi)))

			t1Use(t, r)
			d2 := d.restarted()
			d2.start()
			capDir := d2.capsuleDir(wi)
			if g4ParkedOnNewerKey(t, inst, d2, wi, vehicleLane, before, false, r.name, "") {
				return
			}
			inst.waitWIStatus(t, wi, "done", 180*time.Second)
			if got := spawnJournal(t, capDir); len(got) != 3 {
				t.Fatalf("spawn journal has %d dispatches, want 3 (fix, fix re-dispatch, review): %+v", len(got), got)
			}
			handedOffOnce(t, capDir, "fix", 2)
			handedOffOnce(t, capDir, "review", 0)
		})

		// paused (operator pause persisted, the writer killed right after)
		t.Run(pre+"paused (pause.persisted)", func(t *testing.T) {
			t1Use(t, w)
			inst := g4NewInst(t)
			hold := t.TempDir()
			wi := inst.newWI(t, "g4: pause", []map[string]any{holdAction("fix", hold)}, nil)
			t.Cleanup(func() { killOrphans(wi) })
			d := armed(newV1Daemon(t, inst), "pause.persisted")
			d.start()
			d.pf(t, "submit", wi)
			waitHeld(t, hold, 30*time.Second)
			d.pfAnyExit("pause", wi)
			d.waitCrashed(60 * time.Second)

			t1Use(t, r)
			d2 := d.restarted()
			d2.start()
			inst.waitWIStatus(t, wi, "paused", 60*time.Second)
			if s := inst.sessionOf(t, wi); !s.CleanPause {
				t.Fatalf("the operator pause must land clean: %+v", s)
			}
			time.Sleep(2 * time.Second)
			if got := spawnJournal(t, d2.capsuleDir(wi)); len(got) != 1 {
				t.Fatalf("the paused work item was resumed by the restart: %d dispatches", len(got))
			}
			if st := inst.wiStatus(t, wi); st != "paused" {
				t.Fatalf("work item %s after the restart, want paused", st)
			}
		})

		// paused, then resumed and finished by the resumer
		t.Run(pre+"paused then resumed (pf pause / kill -9 / pf resume)", func(t *testing.T) {
			t1Use(t, w)
			inst := g4NewInst(t)
			wi := inst.newWI(t, "g4: pause-resume", []map[string]any{
				{"do": "envelope", "id": "fix", "park": true},
				{"do": "envelope", "id": "fix", "outcome": "completed"},
				{"do": "envelope", "id": "review", "outcome": "completed"},
			}, nil)
			t.Cleanup(func() { killOrphans(wi) })
			d := newV1Daemon(t, inst)
			d.start()
			d.pf(t, "submit", wi)
			waitSpawnCount(t, d, wi, 1, 60*time.Second)
			d.pf(t, "pause", wi)
			inst.waitWIStatus(t, wi, "paused", 60*time.Second)
			d.crash()

			t1Use(t, r)
			d2 := d.restarted()
			d2.start()
			time.Sleep(2 * time.Second)
			if st := inst.wiStatus(t, wi); st != "paused" {
				t.Fatalf("work item %s after the restart, want paused", st)
			}
			before := len(spawnJournal(t, d2.capsuleDir(wi)))
			d2.pf(t, "answer", wi, "--text", "continue")
			if g4ParkedOnNewerKey(t, inst, d2, wi, vehicleLane, before, false, r.name, "") {
				return
			}
			inst.waitWIStatus(t, wi, "done", 180*time.Second)
			x := readExecution(t, d2.capsuleDir(wi))
			for _, step := range []string{"fix", "review"} {
				if st := x.Steps[step]; st == nil || st.Status != "done" {
					t.Fatalf("step %s: %+v, want done", step, st)
				}
			}
			handedOffOnce(t, d2.capsuleDir(wi), "fix", 0)
		})

		// queued: two accepted submits behind a one-slot holder
		t.Run(pre+"queued (submit queue)", func(t *testing.T) {
			t1Use(t, w)
			inst := g4NewInst(t)
			holder := inst.newWI(t, "g4: slot holder", []map[string]any{{"do": "envelope", "id": "fix", "park": true}}, nil)
			queued := []string{
				inst.newWI(t, "g4: queued one", envelopeMicro(), nil),
				inst.newWI(t, "g4: queued two", envelopeMicro(), nil),
			}
			t.Cleanup(func() {
				for _, wi := range append([]string{holder}, queued...) {
					killOrphans(wi)
				}
			})
			d := newV1Daemon(t, inst)
			d.extraArgs = []string{"--max-concurrent-jobs", "1"}
			d.start()
			d.pf(t, "submit", holder)
			waitSpawnCount(t, d, holder, 1, 30*time.Second)
			for _, wi := range queued {
				if out := d.pf(t, "submit", wi); !strings.Contains(out, "accepted") {
					t.Fatalf("submit %s: %q", wi, out)
				}
			}
			d.crash()

			t1Use(t, r)
			d2 := d.restarted("--max-concurrent-jobs", "3")
			d2.start()
			for _, wi := range queued {
				// the resumer claims the accepted submits itself, from its own lanes
				if g4ParkedOnNewerKey(t, inst, d2, wi, vehicleLane, 0, false, r.name, "") {
					continue
				}
				inst.waitWIStatus(t, wi, "done", 180*time.Second)
				if got := spawnJournal(t, d2.capsuleDir(wi)); len(got) != 2 {
					t.Fatalf("%s: %d dispatches, want 2", wi, len(got))
				}
			}
		})

		// capsule chain: the writer exports a paused work item's chain and
		// dies inside the adopting submit's graft; the resumer finishes it
		t.Run(pre+"capsule chain (adopt.published)", func(t *testing.T) {
			t1Use(t, w)
			inst, remote := g4NewInstTaskRepo(t)
			old := inst.newWI(t, "g4: the exported work item", []map[string]any{
				{"do": "envelope", "id": "fix", "outcome": "completed", "name": "demo-src", "origin": remote.url,
					"files": map[string]string{"repos/demo-src/wip_note.txt": "uncommitted\n"}},
				{"do": "envelope", "id": "review", "park": true},
			}, nil)
			t.Cleanup(func() { killOrphans(old) })
			d := newV1Daemon(t, inst)
			d.start()
			d.pf(t, "submit", old)
			waitStepStatus(t, d, old, "review", "in_progress", 90*time.Second)
			waitUntil(t, 30*time.Second, "the exported work item's review never parked", func() bool {
				for _, rec := range fakeJournal(t, d.capsuleDir(old)) {
					if rec["type"] == "park" && rec["step"] == "review" {
						return true
					}
				}
				return false
			})
			codeHead := strings.TrimSpace(gitRun(t, filepath.Join(d.capsuleDir(old), "repos", "demo-src"), "rev-parse", "HEAD"))
			d.pf(t, "pause", old)
			inst.waitWIStatus(t, old, "paused", 60*time.Second)
			bundle := filepath.Join(t.TempDir(), "chain.bundle")
			gitRun(t, inst.bareRepo(old), "bundle", "create", bundle, "--all")
			wi := newRegistrationWI(t, inst, "g4: the adopting ticket", []map[string]any{
				{"do": "envelope", "id": "fix", "outcome": "completed"},
				{"do": "envelope", "id": "review", "park": true},
				{"do": "envelope", "id": "review", "outcome": "completed"},
			})
			d.stop()

			d2 := armed(d.restarted(), "adopt.published")
			d2.start()
			d2.pfAnyExit("submit", wi, "--adopt-capsule", bundle)
			d2.waitCrashed(90 * time.Second)
			before := len(spawnJournal(t, d2.capsuleDir(wi)))

			t1Use(t, r)
			d3 := d.restarted()
			d3.start()
			if g4ParkedOnNewerKey(t, inst, d3, wi, vehicleLane, before, false, r.name, "") {
				return
			}
			inst.waitWIStatus(t, wi, "done", 180*time.Second)
			g4AdoptedChain(t, d3, wi, codeHead)
		})

		// a live engine of the writer's kind on the data dir: the other
		// implementation must refuse to start there (plan-test §3 G7 for
		// TS-while-Go; the reverse is reported, not required)
		t.Run(pre+"live writer holds the data dir", func(t *testing.T) {
			t1Use(t, w)
			inst := g4NewInst(t)
			d := newV1Daemon(t, inst)
			d.start()
			t1Use(t, r)
			d2 := d.restarted()
			d2.sock = filepath.Join(shortTmp(t, "pft1sock"), "d.sock")
			d2.launch()
			var exitErr error
			select {
			case exitErr = <-d2.waitedExit:
				d2.cmd = nil
			case <-time.After(20 * time.Second):
				if _, err := os.Stat(d2.sock); err == nil {
					t.Fatalf("%s started beside a live %s on the same data dir (socket %s answers)", r.name, w.name, d2.sock)
				}
				// the workstation service keeps its pages when its in-process engine refuses (F1/F2 degraded mode):
				// the refusal is the engine's log line with no socket served, not the process's exit
				if tail := d2.logTail(); strings.Contains(tail, "refusing to start") && strings.Contains(tail, "data-dir lock") {
					t.Logf("G4: %s's engine refused beside a live %s (station kept serving its pages, no socket): %s", r.name, w.name, tail)
					return
				}
				t.Fatalf("%s neither refused nor served within 20s beside a live %s (log: %s)", r.name, w.name, d2.logTail())
			}
			var ee *exec.ExitError
			code := 0
			if exitErr != nil {
				if e, ok := exitErr.(*exec.ExitError); ok {
					ee = e
					code = ee.ExitCode()
				}
			}
			t.Logf("G4: %s beside a live %s exited %d: %s", r.name, w.name, code, d2.logTail())
			if code == 0 {
				t.Fatalf("%s exited 0 beside a live %s, want a refusal", r.name, w.name)
			}
		})

		// C1 (workflow-design §6 C, OD-WD11), both directions: a capsule the writer claimed, its fix step parked, the
		// station killed; a key the resumer does not know written under the fix step of its lane snapshot (on an
		// upgrade the retired protected_stop an unstripped rc.2 snapshot carries; on a revert a key neither knows)
		// and the resumer started on it. It must park the work item kind contract, naming the key, dispatch nothing
		// and keep the snapshot; the AIHub shows it parked. The control edits the same spot with known keys only (a
		// comment): the resumer resumes it as without the edit, to done.
		c1Key := g4C1Key(r.name)
		for _, c := range []struct {
			name, line string
			park       bool
		}{
			{"lane snapshot with an unknown key parks kind contract (C1)", "    " + c1Key + ": true\n", true},
			{"lane snapshot edited, known keys only, resumes (C1 control)", "    # g4: known keys only\n", false},
		} {
			t.Run(pre+c.name, func(t *testing.T) {
				t1Use(t, w)
				inst := g4NewInst(t)
				wi := inst.newWI(t, "g4: "+c.name, []map[string]any{
					{"do": "envelope", "id": "fix", "park": true},
					{"do": "envelope", "id": "fix", "outcome": "completed"},
					{"do": "envelope", "id": "review", "outcome": "completed"},
				}, nil)
				t.Cleanup(func() { killOrphans(wi) })
				d := newV1Daemon(t, inst)
				d.start()
				d.pf(t, "submit", wi)
				waitStepStatus(t, d, wi, "fix", "in_progress", 90*time.Second)
				waitSpawnCount(t, d, wi, 1, 30*time.Second)
				time.Sleep(time.Second)
				d.crash()
				edited := g4EditLaneSnapshot(t, d.capsuleDir(wi), c.line)

				t1Use(t, r)
				d2 := d.restarted()
				d2.start()
				capDir := d2.capsuleDir(wi)
				// the control parks too when the snapshot carries a real newer key (as without the edit)
				want := c.park || g4NewerKeyIn(edited, r.name, "") != ""
				parked := g4ParkedOnNewerKey(t, inst, d2, wi, vehicleLane, 1, false, r.name, c1Key)
				if parked != want {
					t.Fatalf("%s parked %v, want %v", r.name, parked, want)
				}
				if !c.park {
					if parked {
						return
					}
					inst.waitWIStatus(t, wi, "done", 180*time.Second)
					if got := spawnJournal(t, capDir); len(got) != 3 {
						t.Fatalf("spawn journal has %d dispatches, want 3 (fix, fix re-dispatch, review): %+v", len(got), got)
					}
					return
				}
				if g4ContractCode(g4NewerKeyIn(edited, r.name, c1Key)) == "WFC-101" {
					return // the contract park comes first and names the version (g4ParkedOnNewerKey)
				}
				if reason := blockedReasonOf(t, capDir); !strings.Contains(reason, "steps[0](fix)."+c1Key) {
					t.Fatalf("the park's reason does not name the edited key: %s", reason)
				}
				if got, _ := os.ReadFile(filepath.Join(capDir, "workflows", vehicleLane, "workflow.yaml")); string(got) != edited {
					t.Fatalf("%s replaced the snapshot it cannot run:\n%s", r.name, got)
				}
			})
		}
		if w.name != selfImpl.name {
			continue
		}

		// Public pins, the revert direction: a pin the worktree's AIHub holds is claimed and run on the rollback
		// target at its pinned version, and a public-lane capsule the worktree snapshotted resumes there; a later
		// claim of the same pin runs too — each to done (or refused before the claim when the lane carries a newer
		// key).

		// A lane the worktree's AIHub installs for every project, pinned and claimed by a host of the target whose
		// credential is a project member's key (a human writer of that project, not the bootstrap admin): the target
		// fetches it with that key and runs the pinned version to done; any other key of the AIHub reads the same
		// archive.
	}
}
