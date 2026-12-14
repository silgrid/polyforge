// carries: packages/workflow/src/*, packages/workitem/src/jobs/laneclaim.ts, apps/station/src/engine/connect.ts
// carries: internal/aihub/server/registry.go, test/session_dispatch_test.go, test/fakepi/project.go

package test

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/crashpoint"
	"github.com/silgrid/polyforge/internal/common/api"
)

// Hash the bytes on disk independently of the service that produced the pin.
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

func laneCapsule(d *v1Daemon, wi string) string {
	return filepath.Join(d.dataDir, "cells", "default", "capsules", wi)
}

func fileLaneWork(t *testing.T, d *v1Daemon, goal, lane string, actions []map[string]any) string {
	t.Helper()
	out := d.pf(t, "--json", "file", "create", "--project", v1Project, "--goal", goal, "--bundle", lane, "--content", v1AcceptanceContent)
	var wi struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal([]byte(strings.TrimSpace(out)), &wi); err != nil || wi.ID == "" {
		t.Fatalf("file create answered %q: %v", out, err)
	}
	d.inst.setPlan(t, wi.ID, actions)
	prepareSessionPlan(t, d.inst, wi.ID)
	d.inst.trackWI(wi.ID)
	t.Cleanup(func() { killOrphans(wi.ID) })
	w, err := d.inst.client.GetWorkItem(wi.ID)
	if err != nil {
		t.Fatal(err)
	}
	if w.LanePin != nil {
		t.Fatalf("a filed work item carries no pin before its claim: %+v", w.LanePin)
	}
	return wi.ID
}

func checkLaneRun(t *testing.T, d *v1Daemon, wi string, want api.LanePin, steps ...string) {
	t.Helper()
	w, err := d.inst.client.GetWorkItem(wi)
	if err != nil {
		t.Fatal(err)
	}
	if w.LanePin == nil || *w.LanePin != want {
		t.Fatalf("hub lane pin: %+v, want %+v", w.LanePin, want)
	}
	dir := laneCapsule(d, wi)
	var run struct {
		Status string
		Lane   struct {
			Pin api.LanePin `json:"lane_pin"`
		}
	}
	raw, err := os.ReadFile(filepath.Join(dir, "run.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &run); err != nil || run.Status != "done" || run.Lane.Pin != want {
		t.Fatalf("run status %q pin %+v, want done and %+v: %v", run.Status, run.Lane.Pin, want, err)
	}
	if got := dirLaneHash(t, filepath.Join(dir, "lane")); got != want.Hash {
		t.Fatalf("capsule ran %s, want %s", got, want.Hash)
	}
	ledger, err := os.ReadFile(filepath.Join(dir, "ledger.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	var started []string
	for _, line := range strings.Split(strings.TrimSpace(string(ledger)), "\n") {
		var event struct{ Change struct{ Kind, Step string } }
		if err := json.Unmarshal([]byte(line), &event); err != nil {
			t.Fatal(err)
		}
		if event.Change.Kind == "step.started" {
			started = append(started, event.Change.Step)
		}
	}
	if n := len(w159Spawns(t, dir, "fakepi.jsonl")); n != len(steps) || !slices.Equal(started, steps) {
		t.Fatalf("%d spawns and steps %v, want %v", n, started, steps)
	}
}

// The factory fixture's directory also contains unreferenced shipped briefs.
func showFactoryLane(t *testing.T, d *v1Daemon, lane string) api.LanePin {
	t.Helper()
	var shown struct {
		Pin   api.LanePin
		Files map[string]string
	}
	out := d.pf(t, "--json", "workflows", "show", lane)
	if err := json.Unmarshal([]byte(out), &shown); err != nil {
		t.Fatal(err)
	}
	if shown.Pin.Name != lane || shown.Pin.Source != "factory" || shown.Pin.Version != 1 || shown.Files["LANE.md"] == "" {
		t.Fatalf("factory %s: %+v", lane, shown.Pin)
	}
	if lane == "develop" && shown.Files["_shared/steps/review.md"] == "" {
		t.Fatal("the factory lane lost its shared review brief")
	}
	for name, body := range shown.Files {
		base := d.inst.workflowsPath()
		if !strings.HasPrefix(name, "_shared/") {
			base = filepath.Join(base, lane)
		}
		raw, err := os.ReadFile(filepath.Join(base, name))
		if err != nil || string(raw) != body {
			t.Fatalf("factory %s/%s differs from the release: %v", lane, name, err)
		}
	}
	return shown.Pin
}

func TestNewHostInstallsAndRunsTheFactoryLanes(t *testing.T) {
	inst := newV1Install(t)
	d := newSessionDaemon(t, inst)
	d.start()
	factory := inst.workflowsPath()
	original := showFactoryLane(t, d, vehicleLane)
	develop := showFactoryLane(t, d, "develop")
	run := func(goal string, pin api.LanePin) string {
		wi := fileLaneWork(t, d, goal, vehicleLane, envelopeMicro())
		d.pf(t, "submit", wi)
		inst.waitWIStatus(t, wi, "done", 180*time.Second)
		checkLaneRun(t, d, wi, pin, "fix", "review")
		return wi
	}
	first := run("a new host's first work item", original)

	// Use the same workflow service and loopback registry as the station's install face.
	cmd := exec.Command("node", "--conditions=source", "--input-type=module", "-e", `
		import { workflow, laneRegistry } from '@polyforge/workflow';
		import { httpHub } from './test/ts/http-hub.mts';
		import { readFileSync } from 'node:fs';
		const [factory, workspace, server, project, name] = process.argv.slice(1);
		const registry = laneRegistry(httpHub(server, readFileSync(0, 'utf8')), project);
		const { lanes } = workflow({factory, workspace, version: 1, registry});
		const release = await lanes.publish(name);
		await lanes.install(name, release.version);
	`, factory, d.workspace, inst.url, v1Project, vehicleLane)
	cmd.Dir = v1Root(t)
	cmd.Stdin = strings.NewReader(inst.adminKey)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("publish and install: %v: %s", err, out)
	}
	local := filepath.Join(d.workspace, ".polyforge", "workflows", vehicleLane)
	if got := dirLaneHash(t, local); got != original.Hash {
		t.Fatalf("installed %s, want factory %s", got, original.Hash)
	}
	appendTo(t, filepath.Join(local, "LANE.md"), "# edited on this host\n")
	edited := api.LanePin{Source: "workspace", Name: vehicleLane, Hash: dirLaneHash(t, local)}
	run("a work item on the edited lane", edited)

	d.stop()
	for _, lane := range []string{vehicleLane, "develop"} {
		appendTo(t, filepath.Join(factory, lane, "LANE.md"), "# release b\n")
	}
	d = restartSameDaemon(t, d, "upgraded.log")
	if got := dirLaneHash(t, local); got != edited.Hash {
		t.Fatalf("edited lane after upgrade: %s, want %s", got, edited.Hash)
	}
	if showFactoryLane(t, d, "develop") == develop || showFactoryLane(t, d, vehicleLane) == original {
		t.Fatal("the new factory release was not visible")
	}
	checkLaneRun(t, d, first, original, "fix", "review")
	run("a work item after the upgrade", edited)
}

func TestKill9FactorySyncMidway(t *testing.T) {
	inst := newV1Install(t)
	// The crash point (kernel at(), armed by PF_CRASH_AT) is the deterministic kill window the
	// lane publish's bare tmp-and-rename once offered a FIFO: the daemon SIGKILLs itself once the
	// real snapshot has published its briefs but not the header or pin.
	d := newSessionDaemon(t, inst, optEnv(crashpoint.EnvVar+"=lane.briefs-published"))
	d.start()
	before := showFactoryLane(t, d, "develop")
	d.stop()
	factory := inst.workflowsPath()
	appendTo(t, filepath.Join(factory, vehicleLane, "LANE.md"), "# release b\n")
	appendTo(t, filepath.Join(factory, "_shared", "steps", "review.md"), "\n<!-- release b -->\n")
	d = restartSameDaemon(t, d, "upgraded.log")
	want := showFactoryLane(t, d, vehicleLane)
	wi := fileLaneWork(t, d, "a work item after the interrupted upgrade", vehicleLane, envelopeMicro())
	dir := filepath.Join(laneCapsule(d, wi), "lane")
	d.pf(t, "submit", wi)
	waitUntil(t, 90*time.Second, "factory briefs to reach the capsule", func() bool {
		_, err := os.Stat(filepath.Join(dir, "review.md"))
		return err == nil
	})
	d.waitCrashed(90 * time.Second)
	if _, err := os.Stat(filepath.Join(dir, "LANE.md")); !os.IsNotExist(err) {
		t.Fatalf("header published before the kill: %v", err)
	}
	if w, err := inst.client.GetWorkItem(wi); err != nil || w.LanePin != nil || w.Status != "ready" {
		t.Fatalf("interrupted snapshot must leave work ready and unpinned: %v", err)
	}
	// The recovered start runs without the armed point.
	d.extraEnv = slices.DeleteFunc(d.extraEnv, func(kv string) bool {
		return strings.HasPrefix(kv, crashpoint.EnvVar+"=")
	})
	d = restartSameDaemon(t, d, "recovered.log")
	inst.waitWIStatus(t, wi, "done", 180*time.Second)
	checkLaneRun(t, d, wi, want, "fix", "review")
	if showFactoryLane(t, d, "develop") == before {
		t.Fatal("the upgraded shared brief did not reach the factory lane after restart")
	}
}
