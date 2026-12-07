// carries: packages/pf-core/src/workflow/laneset.ts, packages/pf-core/src/workflow/lanecache.ts, packages/pf-core/src/workflow/lanepin.ts
// carries: packages/pf-engine/src/runtime/scene/publiclanes.ts, packages/pf-engine/src/runtime/scene/materialize.ts, packages/pf-engine/src/runtime/core/runtime.ts
// carries: packages/pf-station/src/cells/proxy.ts, packages/pf-station/src/engine/cell.ts, packages/pf-station/src/engine/station.ts

package test

// pf286_reghost_public_lane_test.go (polyforge#286 dev.31 REG-HOST; workflow-design §5.3, §9.3 ④⑤): public
// workflows run by their pinned version on any host. Two stations (machines m-a and m-b) share one AIHub: a
// public workflow is published and installed into the project through the registry routes; a work item filed
// through station A carries the installed version's pin; station B claims it, fetches that version by its content
// hash into its own lane cache and runs it to wrapped. A pin is frozen by the first claim; a new version leaves a
// claimed work item's pin alone and, installed with repin_unclaimed, moves an unclaimed one; after the author
// deletes the workflow a pinned work item still runs and a new one cannot pick it. The two kill -9 cases: a
// download killed before its rename leaves only a temporary directory the restart sweeps, and a claim killed after
// it wrote the backfilled pin but before the snapshot converges on the replay.
//
// Run (targeted): GOWORK=off go test ./test/ -run '^TestPF286RegHost' -count=1 -v

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
	"github.com/silgrid/polyforge/internal/common/api"
)

const pubLane = "pub-lane"

// pubLaneFiles: the daemons' (stripped) micro lane renamed to name, in the authoring layout; extra is appended to
// its workflow.yaml (another version).
func pubLaneFiles(t *testing.T, inst *v1Install, name, extra string) map[string][]byte {
	t.Helper()
	src := filepath.Join(inst.workflowsPath(), vehicleLane)
	out := map[string][]byte{}
	err := filepath.Walk(src, func(p string, info os.FileInfo, err error) error {
		if err != nil || info.IsDir() {
			return err
		}
		rel, _ := filepath.Rel(src, p)
		raw, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		if rel == "workflow.yaml" {
			raw = []byte(strings.Replace(string(raw), "\nname: "+vehicleLane+"\n", "\nname: "+name+"\n", 1) + extra)
		}
		out[filepath.ToSlash(rel)] = raw
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(out["workflow.yaml"]), "\nname: "+name+"\n") {
		t.Fatalf("the lane copy is not named %s", name)
	}
	return out
}

// laneArchive encodes files as the registry's version archive (workflowarchive.ts): paths sorted, each
// `<len>:<path>\0<len>:` then its bytes; its sha256 is the lane directory's content hash.
func laneArchive(files map[string][]byte) ([]byte, string) {
	paths := make([]string, 0, len(files))
	for p := range files {
		paths = append(paths, p)
	}
	sort.Strings(paths)
	var b []byte
	for _, p := range paths {
		b = append(b, fmt.Sprintf("%d:%s\x00%d:", len(p), p, len(files[p]))...)
		b = append(b, files[p]...)
	}
	sum := sha256.Sum256(b)
	return b, "sha256:" + hex.EncodeToString(sum[:])
}

// dirLaneHash: the content hash of a lane directory on disk (every regular file under it).
func dirLaneHash(t *testing.T, dir string) string {
	t.Helper()
	files := map[string][]byte{}
	err := filepath.Walk(dir, func(p string, info os.FileInfo, err error) error {
		if err != nil || info.IsDir() {
			return err
		}
		rel, _ := filepath.Rel(dir, p)
		raw, err := os.ReadFile(p)
		files[filepath.ToSlash(rel)] = raw
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	_, h := laneArchive(files)
	return h
}

// publishLane publishes files as the next version of name (base: the newest version, 0 for a new name, published
// global).
func publishLane(t *testing.T, inst *v1Install, name string, base int64, files map[string][]byte) api.WorkflowVersion {
	t.Helper()
	scope := ""
	if base == 0 {
		scope = api.WorkflowScopeGlobal
	}
	return publishScoped(t, inst, name, base, files, scope, "")
}

// publishScoped publishes files as the next version of name with the scope a new name needs (global, or project
// with the project named; "" on a later version: it inherits).
func publishScoped(t *testing.T, inst *v1Install, name string, base int64, files map[string][]byte, scope, project string) api.WorkflowVersion {
	t.Helper()
	archive, hash := laneArchive(files)
	var v api.WorkflowVersion
	if err := inst.client.Do("POST", "/api/v1/workflows/"+name+"/versions", api.WorkflowPublishRequest{
		Base: base, Contract: 1, ContentHash: hash, Archive: archive, Scope: scope, Project: project,
	}, &v); err != nil {
		t.Fatalf("publish %s (base %d): %v", name, base, err)
	}
	if v.ContentHash != hash {
		t.Fatalf("published %s v%d hashes %s, want %s", name, v.Version, v.ContentHash, hash)
	}
	return v
}

// installLane installs (or upgrades) name@version into the e2e project.
func installLane(t *testing.T, inst *v1Install, name string, version int64, repin bool) api.WorkflowInstallResult {
	t.Helper()
	var r api.WorkflowInstallResult
	if err := inst.client.Do("PUT", "/api/v1/projects/"+v1Project+"/workflows/"+name, api.WorkflowInstallRequest{Version: version, RepinUnclaimed: repin}, &r); err != nil {
		t.Fatalf("install %s@v%d: %v", name, version, err)
	}
	return r
}

// wiPin reads a work item's lane pin from AIHub (nil = none).
func wiPin(t *testing.T, inst *v1Install, wi string) *api.LanePin {
	t.Helper()
	w, err := inst.client.GetWorkItem(wi)
	if err != nil {
		t.Fatalf("read %s: %v", wi, err)
	}
	return w.LanePin
}

// pfViaStation runs the pf CLI against d with no stand-in front: its /aihub calls reach the station's own proxy,
// the create proxy that pins a lane (the harness's business commands relay /aihub straight to the hub instead).
func pfViaStation(t *testing.T, d *v1Daemon, args ...string) string {
	t.Helper()
	cmd := exec.Command(d.inst.pfPath, append([]string{"--config", hermeticConfigPath(t)}, args...)...)
	var env []string
	for _, kv := range os.Environ() {
		if !strings.HasPrefix(kv, "PF_SERVER=") && !strings.HasPrefix(kv, "PF_API_KEY=") && !strings.HasPrefix(kv, "PF_DAEMON_SOCKET=") {
			env = append(env, kv)
		}
	}
	cmd.Env = append(append(env, "PF_USER_ID=usr_root"), underTest.cliEnv(d.sock)...)
	var stdout, stderr strings.Builder
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err != nil {
		t.Fatalf("pf %v through the station: %v (stdout %q stderr %q)", args, err, stdout.String(), stderr.String())
	}
	return stdout.String()
}

// fileThrough files an execution ticket on lane through d's station (pf file create: the create proxy pins it).
func fileThrough(t *testing.T, d *v1Daemon, goal, lane string, actions []map[string]any) string {
	t.Helper()
	out := pfViaStation(t, d, "--json", "file", "create", "--project", v1Project, "--goal", goal, "--bundle", lane, "--content", v1AcceptanceContent)
	var wi struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal([]byte(strings.TrimSpace(out)), &wi); err != nil || wi.ID == "" {
		t.Fatalf("file create answered %q: %v", out, err)
	}
	d.inst.setPlan(t, wi.ID, actions)
	d.inst.trackWI(wi.ID)
	return wi.ID
}

// fileDirect files an execution ticket on lane straight at AIHub (no station: no pin).
func fileDirect(t *testing.T, inst *v1Install, goal, lane string, actions []map[string]any) string {
	t.Helper()
	raw, err := inst.client.CreateWorkItem(aihubclient.CreateWorkItemRequest{
		Project: v1Project, Goal: goal, Content: strPtr(v1AcceptanceContent), BundleName: strPtr(lane),
	})
	if err != nil {
		t.Fatalf("create work item: %v", err)
	}
	raw = handOver(t, inst.client, raw)
	var wi struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &wi); err != nil || wi.ID == "" {
		t.Fatalf("create work item answer: %v (%s)", err, raw)
	}
	inst.setPlan(t, wi.ID, actions)
	inst.trackWI(wi.ID)
	return wi.ID
}

// fileWithPin files an execution ticket on lane straight at AIHub with an explicit lane_pin (a dev.31 station's
// create, as a host that does not pin cannot make it: the G4 rollback cases).
func fileWithPin(t *testing.T, inst *v1Install, goal, lane string, pin api.LanePin, actions []map[string]any) string {
	t.Helper()
	var raw json.RawMessage
	if err := inst.client.Do("POST", "/api/v1/work-items", map[string]any{
		"project": v1Project, "goal": goal, "content": v1AcceptanceContent, "bundle_name": lane, "lane_pin": pin,
	}, &raw); err != nil {
		t.Fatalf("create a pinned work item: %v", err)
	}
	var wi struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(handOver(t, inst.client, raw), &wi); err != nil || wi.ID == "" {
		t.Fatalf("create a pinned work item: %s %v", raw, err)
	}
	inst.setPlan(t, wi.ID, actions)
	inst.trackWI(wi.ID)
	return wi.ID
}

// pfRun runs the pf CLI against d whatever its exit: the exit code and stderr.
func pfRun(t *testing.T, d *v1Daemon, args ...string) (int, string) {
	t.Helper()
	cmd := exec.Command(d.inst.pfPath, append([]string{"--config", hermeticConfigPath(t)}, args...)...)
	cmd.Env = append(os.Environ(), "PF_SERVER="+d.inst.url, "PF_API_KEY="+d.inst.adminKey, "PF_USER_ID=usr_root")
	cmd.Env = append(cmd.Env, underTest.cliEnv(d.sock)...)
	v1BusinessCmd(t, cmd)
	var stderr strings.Builder
	cmd.Stderr = &stderr
	err := cmd.Run()
	if ee, ok := err.(*exec.ExitError); ok {
		return ee.ExitCode(), stderr.String()
	}
	if err != nil {
		t.Fatalf("pf %v: %v", args, err)
	}
	return 0, stderr.String()
}

// samePinAs fails unless pin names lane name@version with hash.
func samePinAs(t *testing.T, what string, pin *api.LanePin, version int64, hash string) {
	t.Helper()
	if pin == nil || pin.Source != "public" || pin.Name != pubLane || pin.Version != version || pin.Hash != hash {
		t.Fatalf("%s: pin %+v, want public %s@v%d %s", what, pin, pubLane, version, hash)
	}
}

var twoSteps = []map[string]any{
	{"do": "envelope", "id": "fix", "outcome": "completed"},
	{"do": "envelope", "id": "review", "outcome": "completed"},
}

// TestPF286RegHostTwoStationsRunThePinnedVersion: the registry's host side across two stations (§9.3 ④).
func TestPF286RegHostTwoStationsRunThePinnedVersion(t *testing.T) {
	inst := newV1Install(t)
	dA := newV1Daemon(t, inst, optMachineID("m-a"))
	dB := newV1Daemon(t, inst, optMachineID("m-b"))
	dA.start()
	dB.start()
	v1 := publishLane(t, inst, pubLane, 0, pubLaneFiles(t, inst, pubLane, ""))
	installLane(t, inst, pubLane, 0, false)

	// filed through A: pinned to the installed version; claimed and run on B, fetched by hash into B's cache
	wi1 := fileThrough(t, dA, "reghost: the pinned version runs on another host", pubLane, []map[string]any{
		{"do": "envelope", "id": "fix", "outcome": "completed", "tool_ms": 6000, "tool_name": "bash"},
		{"do": "envelope", "id": "review", "outcome": "completed"},
	})
	t.Cleanup(func() { killOrphans(wi1) })
	samePinAs(t, "filed through station A", wiPin(t, inst, wi1), 1, v1.ContentHash)
	dB.pf(t, "submit", wi1)
	// frozen by the first claim: while it runs, a re-pin is refused
	waitSpawnCount(t, dB, wi1, 1, 60*time.Second)
	if _, err := inst.client.PatchWorkItem(wi1, map[string]any{"lane_pin": nil}); err == nil {
		t.Fatal("a claimed work item's pin was patched")
	} else if !strings.Contains(err.Error(), "CORE-400") || !strings.Contains(err.Error(), "froze at first claim") {
		t.Fatalf("the re-pin of a claimed work item answered %v, want CORE-400 (frozen at the first claim)", err)
	}
	inst.waitWIStatus(t, wi1, "done", 120*time.Second)
	samePinAs(t, "after its run", wiPin(t, inst, wi1), 1, v1.ContentHash)
	cached := filepath.Join(dB.dataDir, "lanes", strings.TrimPrefix(v1.ContentHash, "sha256:"), pubLane)
	if got := dirLaneHash(t, cached); got != v1.ContentHash {
		t.Fatalf("station B's lane cache holds %s, want the pinned %s", got, v1.ContentHash)
	}
	if got := dirLaneHash(t, filepath.Join(dB.capsuleDir(wi1), "workflows", pubLane)); got != v1.ContentHash {
		t.Fatalf("the capsule ran %s, want the pinned %s", got, v1.ContentHash)
	}
	if _, err := os.Stat(filepath.Join(dA.dataDir, "lanes", strings.TrimPrefix(v1.ContentHash, "sha256:"), pubLane, "workflow.yaml")); err != nil {
		t.Logf("station A cached the installed version at the bind (%v)", err)
	}

	// a new version: the claimed work item keeps v1, the unclaimed one moves with the upgrade (repin_unclaimed)
	wi2 := fileThrough(t, dA, "reghost: an unclaimed work item follows the upgrade", pubLane, twoSteps)
	t.Cleanup(func() { killOrphans(wi2) })
	samePinAs(t, "filed before the upgrade", wiPin(t, inst, wi2), 1, v1.ContentHash)
	v2 := publishLane(t, inst, pubLane, 1, pubLaneFiles(t, inst, pubLane, "# v2\n"))
	samePinAs(t, "a new version is published, nothing upgraded", wiPin(t, inst, wi2), 1, v1.ContentHash)
	res := installLane(t, inst, pubLane, 2, true)
	if len(res.Repinned) != 1 || res.Repinned[0] != wi2 {
		t.Fatalf("the upgrade re-pinned %v, want [%s]", res.Repinned, wi2)
	}
	samePinAs(t, "the claimed work item after the upgrade", wiPin(t, inst, wi1), 1, v1.ContentHash)
	samePinAs(t, "the unclaimed work item after the upgrade", wiPin(t, inst, wi2), 2, v2.ContentHash)

	// the author deletes it: the pinned work item still runs (its version stays readable by hash) ...
	if err := inst.client.Do("DELETE", "/api/v1/workflows/"+pubLane, nil, nil); err != nil {
		t.Fatalf("delete %s: %v", pubLane, err)
	}
	dB.pf(t, "submit", wi2)
	inst.waitWIStatus(t, wi2, "done", 120*time.Second)
	if got := dirLaneHash(t, filepath.Join(dB.capsuleDir(wi2), "workflows", pubLane)); got != v2.ContentHash {
		t.Fatalf("the deleted workflow's pinned work item ran %s, want %s", got, v2.ContentHash)
	}
	// ... and a new one cannot pick it: no pin is written, and no claim runs it (WFC-123, it stays queued)
	wi3 := fileThrough(t, dA, "reghost: a deleted workflow is not selectable", pubLane, twoSteps)
	if pin := wiPin(t, inst, wi3); pin != nil {
		t.Fatalf("a create on a deleted workflow was pinned %+v", pin)
	}
	code, stderr := pfRun(t, dB, "submit", wi3)
	if code == 0 || !strings.Contains(stderr, "WFC-123") {
		t.Fatalf("the submit of a work item on a deleted workflow exited %d: %s", code, stderr)
	}
	if st := inst.wiStatus(t, wi3); st != "ready" {
		t.Fatalf("the work item on a deleted workflow is %s, want queued", st)
	}
}

// laneCacheTemps answers the leftover download directories of a station's lane cache.
func laneCacheTemps(t *testing.T, dataDir string) []string {
	t.Helper()
	names, err := os.ReadDir(filepath.Join(dataDir, "lanes"))
	if err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	var out []string
	for _, e := range names {
		if strings.HasPrefix(e.Name(), ".tmp-") {
			out = append(out, e.Name())
		}
	}
	return out
}

// TestPF286RegHostKill9MidLaneDownload (G3): the claiming station is SIGKILLed with the pinned version's files
// written and checked in a temporary directory, before the rename (lanes.cache.staged). Nothing is claimed and no
// cache entry exists, only the temporary directory; the restart sweeps it, the next submit downloads again and the
// work item runs the pinned version to wrapped.
func TestPF286RegHostKill9MidLaneDownload(t *testing.T) {
	inst := newV1Install(t)
	v1 := publishLane(t, inst, pubLane, 0, pubLaneFiles(t, inst, pubLane, ""))
	installLane(t, inst, pubLane, 0, false)
	dA := newV1Daemon(t, inst, optMachineID("m-a"))
	dA.start()
	wi := fileThrough(t, dA, "reghost kill -9: mid download", pubLane, twoSteps)
	t.Cleanup(func() { killOrphans(wi) })
	samePinAs(t, "filed through station A", wiPin(t, inst, wi), 1, v1.ContentHash)
	dA.stop()

	d := armed(newV1Daemon(t, inst, optMachineID("m-b")), "lanes.cache.staged")
	d.start()
	d.pfAnyExit("submit", wi)
	d.waitCrashed(90 * time.Second)
	hex1 := strings.TrimPrefix(v1.ContentHash, "sha256:")
	if temps := laneCacheTemps(t, d.dataDir); len(temps) != 1 {
		t.Fatalf("the killed download left %v, want one temporary directory", temps)
	}
	if _, err := os.Stat(filepath.Join(d.dataDir, "lanes", hex1)); !os.IsNotExist(err) {
		t.Fatalf("a cache entry exists after a download killed before its rename (%v)", err)
	}
	if st := inst.wiStatus(t, wi); st != "ready" {
		t.Fatalf("the work item is %s after a kill before the claim, want queued", st)
	}

	d2 := d.restarted()
	d2.start()
	if temps := laneCacheTemps(t, d2.dataDir); len(temps) != 0 {
		t.Fatalf("the restart left the killed download's %v", temps)
	}
	d2.pf(t, "submit", wi)
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	if got := dirLaneHash(t, filepath.Join(d2.dataDir, "lanes", hex1, pubLane)); got != v1.ContentHash {
		t.Fatalf("the re-downloaded cache entry hashes %s, want %s", got, v1.ContentHash)
	}
	if got := dirLaneHash(t, filepath.Join(d2.capsuleDir(wi), "workflows", pubLane)); got != v1.ContentHash {
		t.Fatalf("the capsule ran %s, want the pinned %s", got, v1.ContentHash)
	}
	if temps := laneCacheTemps(t, d2.dataDir); len(temps) != 0 {
		t.Fatalf("temporary directories remain: %v", temps)
	}
}

// TestPF286RegHostKill9AfterPinBeforeSnapshot (G3): a work item filed with no pin (straight at AIHub) is claimed;
// the claim writes the backfilled pin (the project's installed version) and the station is SIGKILLed right after
// the claim answer (claim.after-answer), before any lane snapshot lands. The pin stands at AIHub; the restart
// replays the journaled claim, stages the pinned version and the work item runs it to wrapped.
func TestPF286RegHostKill9AfterPinBeforeSnapshot(t *testing.T) {
	inst := newV1Install(t)
	v1 := publishLane(t, inst, pubLane, 0, pubLaneFiles(t, inst, pubLane, ""))
	installLane(t, inst, pubLane, 0, false)
	wi := fileDirect(t, inst, "reghost kill -9: pin written, no snapshot", pubLane, twoSteps)
	t.Cleanup(func() { killOrphans(wi) })
	if pin := wiPin(t, inst, wi); pin != nil {
		t.Fatalf("a work item filed straight at AIHub carries a pin: %+v", pin)
	}
	d := armed(newV1Daemon(t, inst), "claim.after-answer")
	d.start()
	d.pfAnyExit("submit", wi)
	d.waitCrashed(90 * time.Second)
	samePinAs(t, "backfilled by the first claim", wiPin(t, inst, wi), 1, v1.ContentHash)
	if _, err := os.Stat(filepath.Join(d.capsuleDir(wi), "workflows", pubLane)); !os.IsNotExist(err) {
		t.Fatalf("a lane snapshot landed before the kill (%v)", err)
	}
	// a new version and an upgrade meanwhile: the claimed work item keeps its pin
	publishLane(t, inst, pubLane, 1, pubLaneFiles(t, inst, pubLane, "# v2\n"))
	if res := installLane(t, inst, pubLane, 2, true); len(res.Repinned) != 0 {
		t.Fatalf("the upgrade re-pinned a claimed work item: %v", res.Repinned)
	}

	d2 := d.restarted()
	d2.start()
	inst.waitWIStatus(t, wi, "done", 180*time.Second)
	samePinAs(t, "after the replay", wiPin(t, inst, wi), 1, v1.ContentHash)
	if got := dirLaneHash(t, filepath.Join(d2.capsuleDir(wi), "workflows", pubLane)); got != v1.ContentHash {
		t.Fatalf("the replayed claim ran %s, want the pinned %s", got, v1.ContentHash)
	}
	if got := spawnJournal(t, d2.capsuleDir(wi)); len(got) != 2 {
		t.Fatalf("spawn journal has %d dispatches, want 2: %+v", len(got), got)
	}
	if temps := laneCacheTemps(t, d2.dataDir); len(temps) != 0 {
		t.Fatalf("temporary directories remain: %v", temps)
	}
}

// looseLaneFiles: the public lane whose fix step loosens network access past the built-in default.
func looseLaneFiles(t *testing.T, inst *v1Install) map[string][]byte {
	t.Helper()
	files := pubLaneFiles(t, inst, pubLane, "")
	y := string(files["workflow.yaml"])
	out := strings.Replace(y, "  - id: fix\n", "  - id: fix\n    access: { network: open }\n", 1)
	if out == y {
		t.Fatal("the lane copy has no fix step to loosen")
	}
	files["workflow.yaml"] = []byte(out)
	return files
}

// confirmOnHost writes d's host confirmation of the version's looser keys, in the record the station reads
// (laneconfirm.ts: <data-dir>/lane-confirmations.json) — what the page's confirm and continue and a local install
// write through confirmLaneRelaxations.
func confirmOnHost(t *testing.T, d *v1Daemon, v api.WorkflowVersion, keys ...string) {
	t.Helper()
	rec := map[string]any{"version": 1, "confirmed": []map[string]any{{
		"hash": v.ContentHash, "name": v.Name, "version": v.Version, "keys": keys, "at": time.Now().UTC().Format(time.RFC3339), "by": "operator",
	}}}
	raw, err := json.Marshal(rec)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(d.dataDir, "lane-confirmations.json"), raw, 0o644); err != nil {
		t.Fatal(err)
	}
}

// assertBlockedOnLooser: the work item is blocked naming the looser key, and the claim made no capsule.
func assertBlockedOnLooser(t *testing.T, inst *v1Install, d *v1Daemon, wi string) {
	t.Helper()
	inst.waitWIStatus(t, wi, "parked", 120*time.Second)
	if raw := wiRawWithEvents(t, inst, wi); !strings.Contains(raw, "fix.network=open") || !strings.Contains(raw, "pf resume") {
		t.Fatalf("the blocked work item does not name the looser key and the resume: %s", raw)
	}
	if _, err := os.Stat(d.capsuleDir(wi)); !os.IsNotExist(err) {
		t.Fatalf("a capsule exists for a claim blocked on looser access (%v)", err)
	}
}

// TestPF286RegHostLooserAccessBlocksUntilConfirmed (OD-AM15): a public version whose fix step opens the network
// never runs silently on a host that has not confirmed it — the claim ends the work item blocked naming
// fix.network=open, with no capsule; confirmed on that host, pf resume claims it again and it runs to wrapped.
func TestPF286RegHostLooserAccessBlocksUntilConfirmed(t *testing.T) {
	inst := newV1Install(t)
	v1 := publishLane(t, inst, pubLane, 0, looseLaneFiles(t, inst))
	installLane(t, inst, pubLane, 0, false)
	d := newV1Daemon(t, inst)
	d.start()
	wi := fileThrough(t, d, "reghost: looser access waits for this host's confirmation", pubLane, twoSteps)
	t.Cleanup(func() { killOrphans(wi) })
	pfRun(t, d, "submit", wi)
	assertBlockedOnLooser(t, inst, d, wi)

	confirmOnHost(t, d, v1, "fix.network=open")
	d.pf(t, "resume", wi)
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	if got := dirLaneHash(t, filepath.Join(d.capsuleDir(wi), "workflows", pubLane)); got != v1.ContentHash {
		t.Fatalf("the confirmed claim ran %s, want the pinned %s", got, v1.ContentHash)
	}
}

// TestPF286RegHostKill9LooserAccessBlockConverges (G3): the same claim killed right after its answer
// (claim.after-answer), before it ends blocked: the restart's replay of the journaled claim reaches the same
// unconfirmed keys and ends it blocked, no capsule; confirmed, pf resume runs it to wrapped.
func TestPF286RegHostKill9LooserAccessBlockConverges(t *testing.T) {
	inst := newV1Install(t)
	v1 := publishLane(t, inst, pubLane, 0, looseLaneFiles(t, inst))
	installLane(t, inst, pubLane, 0, false)
	wi := fileWithPin(t, inst, "reghost kill -9: looser access", pubLane, api.LanePin{Source: "public", Name: pubLane, Version: 1, Hash: v1.ContentHash}, twoSteps)
	t.Cleanup(func() { killOrphans(wi) })
	d := armed(newV1Daemon(t, inst), "claim.after-answer")
	d.start()
	d.pfAnyExit("submit", wi)
	d.waitCrashed(90 * time.Second)

	d2 := d.restarted()
	d2.start()
	assertBlockedOnLooser(t, inst, d2, wi)
	waitUntil(t, 30*time.Second, "the claiming journal never settled", func() bool {
		return len(claimingEntries(t, d2.dataDir)) == 0
	})

	confirmOnHost(t, d2, v1, "fix.network=open")
	// the resume opens the door; the claim is the resume's own or the replayed submit queue's (the killed station
	// had accepted the submit) — whichever comes first, the other answers "already active"
	if code, stderr := pfRun(t, d2, "resume", wi); code != 0 && !strings.Contains(stderr, "already active") {
		t.Fatalf("pf resume exited %d: %s", code, stderr)
	}
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	if got := spawnJournal(t, d2.capsuleDir(wi)); len(got) != 2 {
		t.Fatalf("spawn journal has %d dispatches, want 2: %+v", len(got), got)
	}
}

// memberKey mints a human writer of the e2e project (a project_members row, as the web suites seed one) and its key.
func memberKey(t *testing.T, inst *v1Install, name string) string {
	t.Helper()
	uid, key := w11MintKey(t, inst, name)
	db := w11DB(t, inst)
	defer db.Close()
	if _, err := db.Exec(`INSERT INTO project_members(project_id, user_id, role, created_at)
		SELECT id, ?1, 'writer', ?2 FROM projects WHERE name=?3`, uid, time.Now().UTC().Format(time.RFC3339Nano), v1Project); err != nil {
		t.Fatalf("membership of %s: %v", name, err)
	}
	return key
}

// TestPF286RegHostProjectWorkflowRunsOnItsProject (owner 12-05, a project's workflow): a workflow published to the
// e2e project is fetched with the claiming station's own credential — a member's of that project — and runs to
// wrapped; a pinned version AIHub answers 404 to that credential (here a pin pointing at an archive AIHub does not
// hold) is no refusal that leaves it queued: the claim ends it blocked naming the version and AIHub's answer, with
// no capsule.
func TestPF286RegHostProjectWorkflowRunsOnItsProject(t *testing.T) {
	inst := newV1Install(t)
	v1 := publishScoped(t, inst, pubLane, 0, pubLaneFiles(t, inst, pubLane, ""), api.WorkflowScopeProject, v1Project)
	installLane(t, inst, pubLane, 1, false)
	// the scope holds: a key outside the project reads the version as an unknown one (404)
	_, outsider := w11MintKey(t, inst, "reghost-outsider")
	if err := aihubclient.New(inst.url, outsider).Do("GET", "/api/v1/workflow-archives/"+strings.TrimPrefix(v1.ContentHash, "sha256:"), nil, nil); err == nil || !strings.Contains(err.Error(), "404") {
		t.Fatalf("a key outside the project read the project workflow's archive: %v", err)
	}
	d := newV1Daemon(t, inst, optMachineID("m-member"), optAPIKey(memberKey(t, inst, "reghost-member")))
	d.start()
	wi := fileThrough(t, d, "reghost: a project workflow runs on its project's host", pubLane, twoSteps)
	t.Cleanup(func() { killOrphans(wi) })
	samePinAs(t, "filed through the member's station", wiPin(t, inst, wi), 1, v1.ContentHash)
	d.pf(t, "submit", wi)
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	if got := dirLaneHash(t, filepath.Join(d.capsuleDir(wi), "workflows", pubLane)); got != v1.ContentHash {
		t.Fatalf("the project workflow ran %s, want the pinned %s", got, v1.ContentHash)
	}

	// a pin AIHub answers 404 for: blocked with the reason, no capsule
	hidden := fileThrough(t, d, "reghost: an unreadable pinned version", pubLane, twoSteps)
	t.Cleanup(func() { killOrphans(hidden) })
	ghost := "sha256:" + strings.Repeat("e", 64)
	db := w11DB(t, inst)
	if _, err := db.Exec(`UPDATE work_items SET lane_pin=?1 WHERE id=?2`,
		fmt.Sprintf(`{"source":"public","name":"%s","version":9,"hash":"%s"}`, pubLane, ghost), hidden); err != nil {
		t.Fatalf("point the pin at an archive AIHub does not hold: %v", err)
	}
	db.Close()
	pfRun(t, d, "submit", hidden)
	inst.waitWIStatus(t, hidden, "parked", 120*time.Second)
	raw := wiRawWithEvents(t, inst, hidden)
	for _, want := range []string{pubLane + "@v9", "not readable with this machine", "CORE-404"} {
		if !strings.Contains(raw, want) {
			t.Fatalf("the blocked work item does not name %q: %s", want, raw)
		}
	}
	if _, err := os.Stat(d.capsuleDir(hidden)); !os.IsNotExist(err) {
		t.Fatalf("a capsule exists for a claim of an unreadable version (%v)", err)
	}
}

// TestPF286RegHostSubmitJudgesThePinnedVersion (review S2): pf submit's acceptance check reads the version a work
// item is pinned to, not the project's current install — a work item pinned to v1 (acceptance: none) and listing no
// criterion is submitted after the project upgrades to v2 (acceptance required) without re-pinning it, and runs v1.
func TestPF286RegHostSubmitJudgesThePinnedVersion(t *testing.T) {
	inst := newV1Install(t)
	v1 := publishLane(t, inst, pubLane, 0, pubLaneFiles(t, inst, pubLane, "acceptance: none\n"))
	installLane(t, inst, pubLane, 0, false)
	d := newV1Daemon(t, inst)
	d.start()
	out := pfViaStation(t, d, "--json", "file", "create", "--project", v1Project, "--goal", "reghost: judged by its pinned version", "--bundle", pubLane, "--content", "no criterion listed\n")
	var w struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal([]byte(strings.TrimSpace(out)), &w); err != nil || w.ID == "" {
		t.Fatalf("file create answered %q: %v", out, err)
	}
	inst.setPlan(t, w.ID, twoSteps)
	inst.trackWI(w.ID)
	t.Cleanup(func() { killOrphans(w.ID) })
	samePinAs(t, "filed on v1", wiPin(t, inst, w.ID), 1, v1.ContentHash)
	publishLane(t, inst, pubLane, 1, pubLaneFiles(t, inst, pubLane, "")) // v2: acceptance required (the default)
	if res := installLane(t, inst, pubLane, 2, false); len(res.Repinned) != 0 {
		t.Fatalf("an upgrade without repin_unclaimed re-pinned %v", res.Repinned)
	}
	samePinAs(t, "after the upgrade", wiPin(t, inst, w.ID), 1, v1.ContentHash)
	pfViaStation(t, d, "submit", w.ID) // no --allow-no-acceptance: v1 asks for none
	inst.waitWIStatus(t, w.ID, "done", 120*time.Second)
	if got := dirLaneHash(t, filepath.Join(d.capsuleDir(w.ID), "workflows", pubLane)); got != v1.ContentHash {
		t.Fatalf("the work item ran %s, want the pinned %s", got, v1.ContentHash)
	}
}
