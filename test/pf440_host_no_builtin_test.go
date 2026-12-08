// carries: packages/pf-core/src/workflow/lanepin.ts, packages/pf-core/src/workflow/official.ts
// carries: packages/pf-engine/src/runtime/core/runtime.ts, packages/pf-cli/src/verbs/workflows/market.ts

package test

// pf440_host_no_builtin_test.go: a host whose Bundle ships no lanes, only the shared trees and the official set
// naming the lanes its release made. A new host takes them from a market (`pf workflows market --init`: a second
// AIHub with its market open stands for the public one) and runs a work item on one; a host upgraded to such a
// Bundle keeps running a work item pinned to a built-in lane on the installed official lane of that name — the
// kill -9 case puts the upgrade between a claim and its replay.
//
// Run (targeted): GOWORK=off go test ./test/ -run '^TestPF440' -count=1 -v

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
)

// officialOnly turns inst's workflows dir into a Bundle's: the official set names its micro lane by content hash,
// then every lane directory goes. It answers micro's files and hash (what a market publishes).
func officialOnly(t *testing.T, inst *v1Install) (map[string][]byte, string) {
	t.Helper()
	root := inst.workflowsPath()
	files := pubLaneFiles(t, inst, vehicleLane, "")
	_, hash := laneArchive(files)
	if got := dirLaneHash(t, filepath.Join(root, vehicleLane)); got != hash {
		t.Fatalf("the published files hash to %s, the lane directory to %s", hash, got)
	}
	set, _ := json.Marshal(map[string]any{"version": 1, "release": "0.3.0-test",
		"lanes":   []map[string]any{{"name": vehicleLane, "kind": "lane", "hash": hash, "contract": 2}},
		"history": []map[string]any{{"name": vehicleLane, "hash": hash, "release": "0.3.0-test"}}})
	if err := os.WriteFile(filepath.Join(root, "_official.json"), set, 0o644); err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if e.IsDir() && !strings.HasPrefix(e.Name(), "_") {
			if err := os.RemoveAll(filepath.Join(root, e.Name())); err != nil {
				t.Fatal(err)
			}
		}
	}
	return files, hash
}

// TestPF440NewHostInitializesOfficialLanesFromAMarket: a host with no lane initializes from a market and runs a
// work item on the official lane it installed, pinned to that version.
func TestPF440NewHostInitializesOfficialLanesFromAMarket(t *testing.T) {
	inst := newV1Install(t)
	files, hash := officialOnly(t, inst)
	market := newV1Install(t)
	publishLane(t, market, vehicleLane, 0, files)
	if err := market.client.Do("PUT", "/api/v1/market", map[string]any{"open": true}, nil); err != nil {
		t.Fatalf("open the market: %v", err)
	}
	d := newV1Daemon(t, inst)
	d.start()

	out := pfViaStation(t, d, "--json", "workflows", "market", "--init", "--url", market.url)
	var res struct {
		Lanes []struct {
			Name    string `json:"name"`
			State   string `json:"state"`
			Version int64  `json:"version"`
		} `json:"lanes"`
	}
	if err := json.Unmarshal([]byte(strings.TrimSpace(out)), &res); err != nil {
		t.Fatalf("market --init answered %q: %v", out, err)
	}
	if len(res.Lanes) != 1 || res.Lanes[0].Name != vehicleLane || res.Lanes[0].State != "copied" || res.Lanes[0].Version != 1 {
		t.Fatalf("market --init: %+v", res.Lanes)
	}
	wi := fileThrough(t, d, "a new host's first work item, on the official lane it installed", vehicleLane, twoSteps)
	t.Cleanup(func() { killOrphans(wi) })
	if pin := wiPin(t, inst, wi); pin == nil || pin.Source != "public" || pin.Name != vehicleLane || pin.Version != 1 || pin.Hash != hash {
		t.Fatalf("filed on the installed official lane: pin %+v, want public %s@v1 %s", pin, vehicleLane, hash)
	}
	d.pf(t, "submit", wi)
	inst.waitWIStatus(t, wi, "done", 180*time.Second)
	if got := dirLaneHash(t, filepath.Join(d.capsuleDir(wi), "workflows", vehicleLane)); got != hash {
		t.Fatalf("the work item ran %s, want the official %s", got, hash)
	}
	// a second initialization copies nothing again
	out = pfViaStation(t, d, "workflows", "market", "--init", "--url", market.url)
	if !strings.Contains(out, "present v1") {
		t.Fatalf("a second market --init: %q", out)
	}
}

// TestPF440Kill9BuiltinPinFallsBackAcrossTheUpgrade (G3): a work item pinned to the built-in micro lane is claimed
// and the station SIGKILLed right after the claim answer, before any lane snapshot. Meanwhile the host is upgraded to
// a Bundle that ships no lane and its AIHub installs the official micro; the restart replays the claim on that
// install and the work item runs to done, its pin unchanged.
func TestPF440Kill9BuiltinPinFallsBackAcrossTheUpgrade(t *testing.T) {
	inst := newV1Install(t)
	inst.workflowsPath()
	wi := fileWithPin(t, inst, "kill -9: a built-in pin across the upgrade", vehicleLane, api.LanePin{Source: "builtin", Name: vehicleLane}, twoSteps)
	t.Cleanup(func() { killOrphans(wi) })
	d := armed(newV1Daemon(t, inst), "claim.after-answer")
	d.start()
	d.pfAnyExit("submit", wi)
	d.waitCrashed(90 * time.Second)
	if _, err := os.Stat(filepath.Join(d.capsuleDir(wi), "workflows", vehicleLane)); !os.IsNotExist(err) {
		t.Fatalf("a lane snapshot landed before the kill (%v)", err)
	}

	files, hash := officialOnly(t, inst)
	publishLane(t, inst, vehicleLane, 0, files)
	installLane(t, inst, vehicleLane, 1, false)

	d2 := d.restarted()
	d2.start()
	inst.waitWIStatus(t, wi, "done", 180*time.Second)
	if pin := wiPin(t, inst, wi); pin == nil || pin.Source != "builtin" || pin.Name != vehicleLane {
		t.Fatalf("the pin moved: %+v", pin)
	}
	if got := dirLaneHash(t, filepath.Join(d2.capsuleDir(wi), "workflows", vehicleLane)); got != hash {
		t.Fatalf("the replayed claim ran %s, want the official %s", got, hash)
	}
	if got := spawnJournal(t, d2.capsuleDir(wi)); len(got) != 2 {
		t.Fatalf("spawn journal has %d dispatches, want 2: %+v", len(got), got)
	}
}
