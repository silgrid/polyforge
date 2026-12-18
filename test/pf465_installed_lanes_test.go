// carries: packages/workflow/src/*, packages/execution/src/station/laneclaim.ts, packages/execution/src/station/connect.ts, workflows/*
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

func nodeScript(t *testing.T, stdin string, script string, args ...string) string {
	t.Helper()
	cmd := exec.Command("node", append([]string{"--conditions=source", "--input-type=module", "-e", script}, args...)...)
	cmd.Dir = v1Root(t)
	if stdin != "" {
		cmd.Stdin = strings.NewReader(stdin)
	}
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("node script: %v: %s", err, out)
	}
	return string(out)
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

type shownLane struct {
	Pin   api.LanePin
	Files map[string]string
}

// dPf runs pf with the daemon's mapped config so workflow reads resolve d.workspace.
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

// An installed built-in is read from the workspace content library, not the package directory.
func showInstalled(t *testing.T, d *v1Daemon, lane string) shownLane {
	t.Helper()
	var shown shownLane
	out := dPf(t, d, 0, "--json", "workflows", "show", lane, "--cwd", d.workspace)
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
	if err := json.Unmarshal([]byte(dPf(t, d, 0, "--json", "workflows", "list", "--cwd", d.workspace)), &doc); err != nil {
		t.Fatal(err)
	}
	names := make([]string, 0, len(doc.Lanes))
	for _, row := range doc.Lanes {
		names = append(names, row.Name)
	}
	return names
}

func TestNewHostInstallsAndRunsTheFactoryLanes(t *testing.T) {
	inst := newV1Install(t)
	d := newSessionDaemon(t, inst)
	d.start()
	factory := inst.workflowsPath()
	if _, err := os.Stat(filepath.Join(d.workspace, ".polyforge", "workflows", "_installed", "manifest.json")); err != nil {
		t.Fatalf("the registered workspace has no installed manifest after startup: %v", err)
	}
	original := showInstalled(t, d, vehicleLane)
	develop := showInstalled(t, d, "develop")
	run := func(goal, lane string, pin api.LanePin) string {
		wi := fileLaneWork(t, d, goal, lane, envelopeMicro())
		d.pf(t, "submit", wi)
		inst.waitWIStatus(t, wi, "done", 180*time.Second)
		checkLaneRun(t, d, wi, pin, "fix", "review")
		return wi
	}
	first := run("a new host's first work item", vehicleLane, original.Pin)

	// Registry install under a different name succeeds; publishing over an installed built-in name refuses.
	alias := "alias-lane"
	nodeScript(t, inst.adminKey, `
		import { workflow, laneRegistry, formatLane, splitLane, contentHash } from '@polyforge/workflow';
		import { httpHub } from './test/ts/http-hub.mts';
		import { readFileSync } from 'node:fs';
		const [factory, workspace, server, project, sourceName, alias] = process.argv.slice(1);
		const registry = laneRegistry(httpHub(server, readFileSync(0, 'utf8')), project);
		const { lanes } = workflow({ factory, workspace, version: 1, registry });
		const src = await lanes.read(sourceName);
		const files = { ...src.files, 'LANE.md': formatLane({ ...src.header, lane: alias }, splitLane(src.files['LANE.md']).body) };
		await lanes.write(alias, files);
		const published = await lanes.publish(alias);
		await lanes.remove(alias, { ifHash: contentHash(files) });
		const installed = await lanes.install(alias, published.version);
		if (!installed.registered) throw new Error('registry install was not registered');
		const same = await lanes.publish(sourceName);
		let code = '';
		try { await lanes.install(sourceName, same.version); } catch (e) { code = e?.code ?? ''; }
		if (code !== 'lane-conflict') throw new Error('installing over an installed built-in was not refused: ' + code);
	`, factory, d.workspace, inst.url, v1Project, vehicleLane, alias)
	localAlias := filepath.Join(d.workspace, ".polyforge", "workflows", alias)
	if _, err := os.Stat(filepath.Join(localAlias, "LANE.md")); err != nil {
		t.Fatalf("registry install left no independent copy: %v", err)
	}
	appendTo(t, filepath.Join(localAlias, "LANE.md"), "# edited on this host\n")
	editedAlias := api.LanePin{Source: "workspace", Name: alias, Version: 0, Hash: dirLaneHash(t, localAlias)}
	run("a work item on the edited registry copy", alias, editedAlias)

	d.stop()
	appendTo(t, filepath.Join(factory, "develop", "LANE.md"), "# release b\n")
	appendTo(t, filepath.Join(factory, vehicleLane, "LANE.md"), "# release b\n")
	appendTo(t, filepath.Join(factory, "_shared", "steps", "review.md"), "\n<!-- release b -->\n")
	d = restartSameDaemon(t, d, "upgraded.log")
	if got := showInstalled(t, d, vehicleLane).Pin; got != original.Pin {
		t.Fatalf("package swap changed installed %s: %+v, want %+v", vehicleLane, got, original.Pin)
	}
	if got := showInstalled(t, d, "develop"); got.Pin != develop.Pin || strings.Contains(got.Files["_shared/steps/review.md"], "release b") {
		t.Fatalf("package swap changed installed develop content: %+v", got.Pin)
	}
	if got := dirLaneHash(t, localAlias); got != editedAlias.Hash {
		t.Fatalf("package swap changed custom lane: %s, want %s", got, editedAlias.Hash)
	}
	run("a work item on the unchanged custom copy after upgrade", alias, editedAlias)

	// Explicit built-in update is independent and picks up the changed shared brief.
	nodeScript(t, "", `
		import { workflow } from '@polyforge/workflow';
		const [factory, workspace, ...names] = process.argv.slice(1);
		const { lanes } = workflow({ factory, workspace, version: 1 });
		for (const name of names) {
			const seed = (await lanes.seeds()).find(s => s.name === name);
			if (!seed?.installedHash) throw new Error('no installed ' + name);
			await lanes.installBuiltin(name, { seedHash: seed.hash, expect: 'installed', ifHash: seed.installedHash });
		}
	`, factory, d.workspace, vehicleLane, "develop")
	updated := showInstalled(t, d, vehicleLane)
	if updated.Pin == original.Pin {
		t.Fatal("explicit update of the vehicle lane left the old content")
	}
	updatedDevelop := showInstalled(t, d, "develop")
	if updatedDevelop.Pin == develop.Pin || !strings.Contains(updatedDevelop.Files["_shared/steps/review.md"], "release b") {
		t.Fatalf("explicit update of develop did not carry the new shared brief: %+v", updatedDevelop.Pin)
	}

	// The old run's snapshot and old pinned lanes remain recoverable from the content library.
	checkLaneRun(t, d, first, original.Pin, "fix", "review")
	oldMicroDir := filepath.Join(t.TempDir(), "old-micro")
	oldDevelopDir := filepath.Join(t.TempDir(), "old-develop")
	specs, err := json.Marshal([]map[string]any{
		{"lane": vehicleLane, "pin": original.Pin, "dest": oldMicroDir},
		{"lane": "develop", "pin": develop.Pin, "dest": oldDevelopDir},
	})
	if err != nil {
		t.Fatal(err)
	}
	nodeScript(t, "", `
		import { workflow } from '@polyforge/workflow';
		const [factory, workspace, specs] = process.argv.slice(1);
		const { lanes } = workflow({ factory, workspace, version: 1 });
		for (const spec of JSON.parse(specs)) {
			const out = await lanes.snapshot(spec.lane, spec.dest, spec.pin);
			if (out.pin.hash !== spec.pin.hash) throw new Error('pinned snapshot changed hash: ' + spec.lane);
		}
	`, factory, d.workspace, string(specs))
	if got := dirLaneHash(t, oldMicroDir); got != original.Pin.Hash {
		t.Fatalf("old factory pin restored %s, want %s", got, original.Pin.Hash)
	}
	if got := dirLaneHash(t, oldDevelopDir); got != develop.Pin.Hash {
		t.Fatalf("old develop pin restored %s, want %s", got, develop.Pin.Hash)
	}
	oldReview, err := os.ReadFile(filepath.Join(oldDevelopDir, "_shared", "steps", "review.md"))
	if err != nil || strings.Contains(string(oldReview), "release b") {
		t.Fatalf("old pinned develop snapshot lost its shared brief: %v", err)
	}
	run("a new claim after explicit update", vehicleLane, updated.Pin)

	// Deletion survives a package upgrade; explicit reinstall brings the current seed back.
	nodeScript(t, "", `
		import { workflow } from '@polyforge/workflow';
		const [factory, workspace, name, hash] = process.argv.slice(1);
		const { lanes } = workflow({ factory, workspace, version: 1 });
		await lanes.remove(name, { ifHash: hash });
	`, factory, d.workspace, vehicleLane, updated.Pin.Hash)
	d.stop()
	appendTo(t, filepath.Join(factory, vehicleLane, "LANE.md"), "# release c\n")
	d = restartSameDaemon(t, d, "deleted.log")
	if slices.Contains(listedLanes(t, d), vehicleLane) {
		t.Fatal("a deleted built-in was resurrected by restart/upgrade")
	}
	dPf(t, d, 1, "--json", "workflows", "show", vehicleLane, "--cwd", d.workspace)
	if got := showInstalled(t, d, "develop").Pin; got != updatedDevelop.Pin {
		t.Fatalf("unrelated built-in changed on upgrade: %+v, want %+v", got, updatedDevelop.Pin)
	}
	nodeScript(t, "", `
		import { workflow } from '@polyforge/workflow';
		const [factory, workspace, name] = process.argv.slice(1);
		const { lanes } = workflow({ factory, workspace, version: 1 });
		const seed = (await lanes.seeds()).find(s => s.name === name);
		if (!seed) throw new Error('no seed ' + name);
		await lanes.installBuiltin(name, { seedHash: seed.hash, expect: 'absent' });
	`, factory, d.workspace, vehicleLane)
	reinstalled := showInstalled(t, d, vehicleLane)
	if !strings.Contains(reinstalled.Files["LANE.md"], "release c") {
		t.Fatal("explicit reinstall did not install the current package seed")
	}
}

func TestKill9FactorySyncMidway(t *testing.T) {
	inst := newV1Install(t)
	// The crash point (kernel at(), armed by PF_CRASH_AT) is the deterministic kill window the
	// lane publish's bare tmp-and-rename once offered a FIFO: the daemon SIGKILLs itself once the
	// real claim snapshot has published its briefs but not the header or pin.
	d := newSessionDaemon(t, inst, optEnv(crashpoint.EnvVar+"=lane.briefs-published"))
	d.start()
	beforeDevelop := showInstalled(t, d, "develop")
	beforeMicro := showInstalled(t, d, vehicleLane)
	d.stop()
	factory := inst.workflowsPath()
	appendTo(t, filepath.Join(factory, vehicleLane, "LANE.md"), "# release b\n")
	appendTo(t, filepath.Join(factory, "develop", "LANE.md"), "# release b\n")
	appendTo(t, filepath.Join(factory, "_shared", "steps", "review.md"), "\n<!-- release b -->\n")
	d = restartSameDaemon(t, d, "upgraded.log")
	if got := showInstalled(t, d, vehicleLane).Pin; got != beforeMicro.Pin {
		t.Fatalf("restart without explicit update changed installed %s", vehicleLane)
	}
	nodeScript(t, "", `
		import { workflow } from '@polyforge/workflow';
		const [factory, workspace, a, b] = process.argv.slice(1);
		const { lanes } = workflow({ factory, workspace, version: 1 });
		for (const name of [a, b]) {
			const seed = (await lanes.seeds()).find(s => s.name === name);
			if (!seed?.installedHash) throw new Error('no installed ' + name);
			await lanes.installBuiltin(name, { seedHash: seed.hash, expect: 'installed', ifHash: seed.installedHash });
		}
	`, factory, d.workspace, vehicleLane, "develop")
	want := showInstalled(t, d, vehicleLane).Pin
	if want == beforeMicro.Pin {
		t.Fatal("explicit update did not install the new lane content")
	}
	upgradedDevelop := showInstalled(t, d, "develop")
	if upgradedDevelop.Pin == beforeDevelop.Pin || !strings.Contains(upgradedDevelop.Files["_shared/steps/review.md"], "release b") {
		t.Fatal("explicit update did not carry the upgraded shared brief")
	}
	wi := fileLaneWork(t, d, "a work item after the interrupted upgrade", vehicleLane, envelopeMicro())
	dir := filepath.Join(laneCapsule(d, wi), "lane")
	d.pf(t, "submit", wi)
	waitUntil(t, 90*time.Second, "claim briefs to reach the capsule", func() bool {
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
}
