// carries: packages/pf-core/src/workflow/installed.ts, packages/pf-core/src/workflow/lanepin.ts
// carries: packages/pf-station/src/engine/station.ts, packages/pf-engine/src/runtime/core/runtime.ts

package test

// pf465_installed_lanes_test.go: a host's installed lanes. The station is launched over a Bundle's workflows dir (a
// factory source: it carries _official.json); its start installs the factory lanes under <data-dir>/workflows and
// the engine runs those. A work item filed without a pin is pinned at its first claim to the installed lane's content
// hash; an installed lane edited on the host runs as edited; an upgrade replaces an untouched lane and keeps an edited
// one, flagging the new factory version. The kill -9 case cuts the upgrade's sync between moving an old tree aside and
// putting the new one in place; the next start converges.
//
// Run (targeted): GOWORK=off go test ./test/ -run '^TestPF465' -count=1 -v

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
)

var twoSteps = []map[string]any{
	{"do": "envelope", "id": "fix", "outcome": "completed"},
	{"do": "envelope", "id": "review", "outcome": "completed"},
}

// dirLaneHash is pf-core's laneDirHash: every regular file under dir, sorted by slash path, each length-prefixed.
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
	return "sha256:" + hex.EncodeToString(sum[:])
}

var contractLine = regexp.MustCompile(`(?m)^contract:[ \t]*([0-9]+)`)

// makeFactory makes root a Bundle's workflows dir for release: its official set names every lane by content hash,
// history carrying the previous releases' hashes.
func makeFactory(t *testing.T, root, release string, history []map[string]any) []map[string]any {
	t.Helper()
	entries, err := os.ReadDir(root)
	if err != nil {
		t.Fatal(err)
	}
	lanes := []map[string]any{}
	for _, e := range entries {
		if !e.IsDir() || strings.HasPrefix(e.Name(), "_") {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(root, e.Name(), "workflow.yaml"))
		if err != nil {
			continue
		}
		contract := 0
		if m := contractLine.FindSubmatch(raw); m != nil {
			fmt.Sscan(string(m[1]), &contract)
		}
		h := dirLaneHash(t, filepath.Join(root, e.Name()))
		lanes = append(lanes, map[string]any{"name": e.Name(), "kind": "lane", "hash": h, "contract": contract})
		history = append(history, map[string]any{"name": e.Name(), "hash": h, "release": release})
	}
	set, _ := json.Marshal(map[string]any{"version": 1, "release": release, "lanes": lanes, "history": history})
	if err := os.WriteFile(filepath.Join(root, "_official.json"), set, 0o644); err != nil {
		t.Fatal(err)
	}
	return history
}

func appendTo(t *testing.T, file, text string) {
	t.Helper()
	f, err := os.OpenFile(file, os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if _, err := f.WriteString(text); err != nil {
		t.Fatal(err)
	}
}

type installedRecord struct {
	Release string `json:"release"`
	Lanes   map[string]struct {
		FactoryHash string `json:"factory_hash"`
		Origin      string `json:"origin"`
		Update      string `json:"update"`
	} `json:"lanes"`
}

func readInstalledRecord(t *testing.T, local string) installedRecord {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(local, "_installed.json"))
	if err != nil {
		t.Fatalf("the installed lanes' record: %v", err)
	}
	var rec installedRecord
	if err := json.Unmarshal(raw, &rec); err != nil {
		t.Fatalf("the installed lanes' record %s: %v", raw, err)
	}
	return rec
}

// runToDone files a work item on lane through the station, submits it and waits for done; it answers its pin.
func runToDone(t *testing.T, d *v1Daemon, goal, lane string) (string, *api.LanePin) {
	t.Helper()
	out := d.pf(t, "--json", "file", "create", "--project", v1Project, "--goal", goal, "--bundle", lane, "--content", v1AcceptanceContent)
	var wi struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal([]byte(strings.TrimSpace(out)), &wi); err != nil || wi.ID == "" {
		t.Fatalf("file create answered %q: %v", out, err)
	}
	d.inst.setPlan(t, wi.ID, twoSteps)
	d.inst.trackWI(wi.ID)
	t.Cleanup(func() { killOrphans(wi.ID) })
	w, err := d.inst.client.GetWorkItem(wi.ID)
	if err != nil || w.LanePin != nil {
		t.Fatalf("a filed work item carries no pin before its claim: %+v %v", w.LanePin, err)
	}
	d.pf(t, "submit", wi.ID)
	d.inst.waitWIStatus(t, wi.ID, "done", 180*time.Second)
	w, err = d.inst.client.GetWorkItem(wi.ID)
	if err != nil {
		t.Fatal(err)
	}
	return wi.ID, w.LanePin
}

// TestPF465NewHostInstallsAndRunsTheFactoryLanes: install, run, edit, upgrade.
func TestPF465NewHostInstallsAndRunsTheFactoryLanes(t *testing.T) {
	inst := newV1Install(t)
	factory := inst.workflowsPath()
	history := makeFactory(t, factory, "0.3.0-a", nil)
	d := newV1Daemon(t, inst)
	d.start()
	local := filepath.Join(d.dataDir, "workflows")
	for _, lane := range []string{vehicleLane, "develop", "_shared"} {
		if got, want := dirLaneHash(t, filepath.Join(local, lane)), dirLaneHash(t, filepath.Join(factory, lane)); got != want {
			t.Fatalf("installed %s: %s, want the factory's %s", lane, got, want)
		}
	}
	if rec := readInstalledRecord(t, local); rec.Release != "0.3.0-a" || rec.Lanes[vehicleLane].Origin != "factory" {
		t.Fatalf("the record after the first start: %+v", rec)
	}

	wi, pin := runToDone(t, d, "a new host's first work item", vehicleLane)
	hash := dirLaneHash(t, filepath.Join(local, vehicleLane))
	if pin == nil || pin.Source != "installed" || pin.Name != vehicleLane || pin.Hash != hash || pin.Version != 0 {
		t.Fatalf("the first claim's pin: %+v, want installed %s %s", pin, vehicleLane, hash)
	}
	if got := dirLaneHash(t, filepath.Join(d.capsuleDir(wi), "workflows", vehicleLane)); got != hash {
		t.Fatalf("the capsule ran %s, want the installed %s", got, hash)
	}

	appendTo(t, filepath.Join(local, vehicleLane, "workflow.yaml"), "# edited on this host\n")
	edited := dirLaneHash(t, filepath.Join(local, vehicleLane))
	if _, pin := runToDone(t, d, "a work item on the edited lane", vehicleLane); pin == nil || pin.Hash != edited {
		t.Fatalf("the edited lane's pin: %+v, want %s", pin, edited)
	}

	// an upgrade: both lanes change in the release; the edited one stays, the untouched one follows
	d.stop()
	appendTo(t, filepath.Join(factory, vehicleLane, "workflow.yaml"), "# release b\n")
	appendTo(t, filepath.Join(factory, "develop", "workflow.yaml"), "# release b\n")
	makeFactory(t, factory, "0.3.0-b", history)
	d2 := d.restarted()
	d2.start()
	if got := dirLaneHash(t, filepath.Join(local, vehicleLane)); got != edited {
		t.Fatalf("the edited lane after the upgrade: %s, want the owner's %s", got, edited)
	}
	if got, want := dirLaneHash(t, filepath.Join(local, "develop")), dirLaneHash(t, filepath.Join(factory, "develop")); got != want {
		t.Fatalf("the untouched lane after the upgrade: %s, want the release's %s", got, want)
	}
	rec := readInstalledRecord(t, local)
	if rec.Release != "0.3.0-b" || rec.Lanes[vehicleLane].Update != dirLaneHash(t, filepath.Join(factory, vehicleLane)) || rec.Lanes["develop"].Update != "" {
		t.Fatalf("the record after the upgrade: %+v", rec)
	}
	if _, pin := runToDone(t, d2, "a work item after the upgrade", vehicleLane); pin == nil || pin.Hash != edited {
		t.Fatalf("after the upgrade the edited lane runs: %+v, want %s", pin, edited)
	}
}

// TestPF465Kill9FactorySyncMidway (kill -9): the upgrade's sync is killed with an installed tree set aside and its
// replacement not in place; the next start removes the leftovers, ends where a whole sync would and runs work.
func TestPF465Kill9FactorySyncMidway(t *testing.T) {
	inst := newV1Install(t)
	factory := inst.workflowsPath()
	history := makeFactory(t, factory, "0.3.0-a", nil)
	d := newV1Daemon(t, inst)
	d.start()
	d.stop()
	local := filepath.Join(d.dataDir, "workflows")
	appendTo(t, filepath.Join(factory, vehicleLane, "workflow.yaml"), "# release b\n")
	appendTo(t, filepath.Join(factory, "_shared", "principles.md"), "\n<!-- release b -->\n")
	makeFactory(t, factory, "0.3.0-b", history)

	d2 := armed(d.restarted(), "installed.lane-swapping")
	d2.launch()
	d2.waitCrashed(90 * time.Second)
	entries, err := os.ReadDir(local)
	if err != nil {
		t.Fatal(err)
	}
	var left []string
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".tmp-") {
			left = append(left, e.Name())
		}
	}
	if len(left) == 0 {
		t.Fatalf("the kill left no set-aside tree in %s: the crash point is not mid-swap", local)
	}

	d3 := d2.restarted()
	d3.start()
	entries, _ = os.ReadDir(local)
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".tmp-") {
			t.Fatalf("a leftover survived the next start: %s", e.Name())
		}
	}
	for _, lane := range []string{"_shared", vehicleLane, "develop"} {
		if got, want := dirLaneHash(t, filepath.Join(local, lane)), dirLaneHash(t, filepath.Join(factory, lane)); got != want {
			t.Fatalf("%s after the restart: %s, want the release's %s", lane, got, want)
		}
	}
	if rec := readInstalledRecord(t, local); rec.Release != "0.3.0-b" {
		t.Fatalf("the record after the restart: %+v", rec)
	}
	if _, pin := runToDone(t, d3, "a work item after the interrupted upgrade", vehicleLane); pin == nil || pin.Hash != dirLaneHash(t, filepath.Join(local, vehicleLane)) {
		t.Fatalf("the pin after the restart: %+v", pin)
	}
}
