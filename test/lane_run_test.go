// carries: packages/execution/src/station/laneclaim.ts, test/session_dispatch_test.go, test/fakepi/project.go
// What the e2e tests share to file a ticket on a workflow, run it and check the lane it froze and the pin the AIHub holds.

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

func mapLaneHash(files map[string]string) string {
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

// customWorkflows is where the host keeps its custom workflows, edit copies and versions.
func customWorkflows(d *v1Daemon) string { return filepath.Join(d.dataDir, "custom-workflows") }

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
	awaitOwner(t, d.inst, wi.ID)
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

type shownLane struct {
	Pin   api.LanePin
	Files map[string]string
}

// dPf runs pf with the daemon's mapped config.
func dPf(t *testing.T, d *v1Daemon, wantExit int, args ...string) string {
	t.Helper()
	cmd := exec.Command(d.inst.pfPath, append([]string{"--config", d.configPath()}, args...)...)
	cmd.Env = append(os.Environ(), "PF_SERVER="+d.inst.url, "PF_API_KEY="+d.inst.adminKey,
		"PF_USER_ID=usr_root", "PF_DAEMON_SOCKET="+d.sock)
	v1BusinessCmd(t, cmd)
	var stdout, stderr strings.Builder
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	code := 0
	if err := cmd.Run(); err != nil {
		ee, ok := err.(*exec.ExitError)
		if !ok {
			t.Fatalf("pf %v: %v", args, err)
		}
		code = ee.ExitCode()
	}
	if wantExit < 0 && code != 0 {
		t.Fatalf("pf %v: exit %d (stdout %q stderr %q)", args, code, stdout.String(), stderr.String())
	}
	if wantExit >= 0 && code != wantExit {
		t.Fatalf("pf %v: exit %d, want %d (stdout %q stderr %q)", args, code, wantExit, stdout.String(), stderr.String())
	}
	return stdout.String()
}

// showInstalled reads a built-in workflow of the host package.
func showInstalled(t *testing.T, d *v1Daemon, lane string) shownLane {
	t.Helper()
	var shown shownLane
	out := dPf(t, d, 0, "--json", "workflows", "show", lane)
	if err := json.Unmarshal([]byte(out), &shown); err != nil {
		t.Fatal(err)
	}
	if shown.Pin.Name != lane || shown.Pin.Source != "factory" || shown.Pin.Version != 1 || shown.Files["LANE.md"] == "" {
		t.Fatalf("installed %s: %+v", lane, shown.Pin)
	}
	if lane == "develop" && shown.Files["_shared/steps/review.md"] == "" {
		t.Fatal("the installed develop lane lost its shared review brief")
	}
	if got := mapLaneHash(shown.Files); got != shown.Pin.Hash {
		t.Fatalf("installed %s files hash %s, pin %s", lane, got, shown.Pin.Hash)
	}
	return shown
}

func listedLanes(t *testing.T, d *v1Daemon) []string {
	t.Helper()
	var doc struct {
		Lanes []struct{ Name string }
	}
	if err := json.Unmarshal([]byte(dPf(t, d, 0, "--json", "workflows", "list")), &doc); err != nil {
		t.Fatal(err)
	}
	names := make([]string, 0, len(doc.Lanes))
	for _, row := range doc.Lanes {
		names = append(names, row.Name)
	}
	return names
}
