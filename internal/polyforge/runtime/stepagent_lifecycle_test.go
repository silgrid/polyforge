package runtime

// stepagent_lifecycle_test.go: the daemon-owned subagent extension's
// process lifecycle (polyforge#200 AC1/AC2), driven for real: a Go
// wrapper loads the EMBEDDED extension bytes into a throwaway node
// project (node's native type stripping runs the .ts as shipped; the
// bare imports resolve through symlinks to the installed pi package) and
// calls the registered tool against a stub ExtensionAPI, while a fake
// `pi` on PATH plays the child with scriptable signal behaviour. The
// assertions read REAL process state (/proc pids, pgids, signal logs) —
// never just the tool's own report.
//
// Linux-only by contract (the owner's Q7 ruling: Linux must run, macOS is
// not required in the same round): the /proc reads have no darwin twin in
// this harness, and the production host is a Linux container.

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/polyforge/runtime/stepagentassets"
)

// extDriverMjs is the node side of the wrapper: it imports the real
// extension, captures the registered tool, runs one scripted scenario and
// prints one PFEXT-RESULT line. The execute call is raced against a
// deadline so a hung extension (the very defect this pins) still yields a
// bounded, non-zero answer — the run never relies on an outer timeout.
const extDriverMjs = `import * as fs from "node:fs";
const scenario = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
for (const [k, v] of Object.entries(scenario.env || {})) process.env[k] = String(v);
const mod = await import("./index.ts");
let tool;
mod.default({ registerTool: (t) => (tool = t) });
function pgidOf(pid) {
	const stat = fs.readFileSync("/proc/" + pid + "/stat", "utf8");
	const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
	return parseInt(rest[2], 10); // field 5 of stat, 3rd after (state, ppid)
}
const out = { ownPgid: pgidOf(process.pid) };
if (scenario.showSchema) out.schema = JSON.stringify(tool.parameters);
const emit = () => { console.log("PFEXT-RESULT " + JSON.stringify(out)); process.exit(0); };
try {
	const ac = new AbortController();
	if (scenario.preAborted) ac.abort();
	if (scenario.abortAfterMs) setTimeout(() => ac.abort(), scenario.abortAfterMs);
	const ctx = { cwd: process.cwd(), model: undefined, thinkingLevel: undefined, hasUI: false, isProjectTrusted: () => true };
	const t0 = Date.now();
	const hangTimer = setTimeout(() => {
		out.hung = true;
		out.resolvedMs = Date.now() - t0;
		emit();
	}, scenario.deadlineMs || 30000);
	hangTimer.unref();
	let raced;
	try {
		const r = await Promise.race([
			tool.execute("c1", scenario.params, ac.signal, undefined, ctx).then((v) => ({ v }), (e) => ({ e })),
			new Promise((res) => setTimeout(() => res({ hung: true }), scenario.deadlineMs || 30000)),
		]);
		raced = r;
	} finally {
		clearTimeout(hangTimer);
	}
	out.resolvedMs = Date.now() - t0;
	if (raced.hung) { out.hung = true; emit(); }
	if (raced.e) out.thrown = String((raced.e && raced.e.message) || raced.e);
	else out.result = raced.v;
	// r1#3/r1#4: at the moment the call resolved — this driver still
	// alive — the child must be PROVED dead (or zombie): its death may
	// never be attributable to this driver exiting.
	if (!out.hung && scenario.childPidFile) {
		try {
			const pid = Number.parseInt(fs.readFileSync(scenario.childPidFile, "utf8").trim(), 10);
			let dead = true;
			try {
				const stat = fs.readFileSync("/proc/" + pid + "/stat", "utf8");
				dead = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] === "Z";
			} catch {
				dead = true; // no /proc entry: gone
			}
			out.childDeadAtResolve = dead;
		} catch {
			out.childDeadAtResolve = false; // no pid recorded: not proved
		}
	}
	if (scenario.lateAbortMs) {
		await new Promise((res) => setTimeout(res, scenario.lateAbortMs));
		ac.abort();
		await new Promise((res) => setTimeout(res, 200));
	}
	emit();
} catch (e) {
	out.driverError = String((e && e.stack) || e);
	emit();
}
`

// extProject lays out the throwaway node project: node_modules symlinks
// into the installed pi package, the embedded extension bytes, a worker
// definition, the driver script and a bin/ for the fake pi.
func extProject(t *testing.T) string {
	t.Helper()
	if _, err := exec.LookPath("node"); err != nil {
		t.Fatalf("node is required to drive the embedded subagent extension: %v", err)
	}
	pkg := piPackageDir(t)
	dir := t.TempDir()
	nm := filepath.Join(dir, "node_modules", "@earendil-works")
	if err := os.MkdirAll(nm, 0o755); err != nil {
		t.Fatal(err)
	}
	// The pi package's own node_modules does not nest itself: the
	// pi-coding-agent entry links to the package directory itself.
	targets := map[string]string{
		"pi-agent-core":   filepath.Join(pkg, "node_modules", "@earendil-works", "pi-agent-core"),
		"pi-ai":           filepath.Join(pkg, "node_modules", "@earendil-works", "pi-ai"),
		"pi-tui":          filepath.Join(pkg, "node_modules", "@earendil-works", "pi-tui"),
		"pi-coding-agent": pkg,
	}
	for m, target := range targets {
		if err := os.Symlink(target, filepath.Join(nm, m)); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(filepath.Join(pkg, "node_modules", "typebox"), filepath.Join(dir, "node_modules", "typebox")); err != nil {
		t.Fatal(err)
	}
	for _, rel := range []string{"index.ts", "agents.ts"} {
		b, err := stepagentassets.FS.ReadFile("extensions/subagent/" + rel)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, rel), b, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	agentDir := filepath.Join(dir, "agentdir", "agents")
	if err := os.MkdirAll(agentDir, 0o755); err != nil {
		t.Fatal(err)
	}
	worker := "---\nname: worker\ndescription: test worker\n---\ntest worker body\n"
	if err := os.WriteFile(filepath.Join(agentDir, "worker.md"), []byte(worker), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(dir, "bin"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "driver.mjs"), []byte(extDriverMjs), 0o644); err != nil {
		t.Fatal(err)
	}
	// r1#3/r1#4: the fake pis live while the SENTINEL file exists — never
	// while the node driver lives — so a death can never be attributed to
	// the driver exiting. The cleanup drops the sentinel and hard-kills
	// whatever the fakes recorded, bounded.
	sentinel := filepath.Join(dir, "sentinel")
	if err := os.WriteFile(sentinel, []byte("live\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = os.Remove(sentinel)
		if raw, err := os.ReadFile(filepath.Join(dir, "pids")); err == nil {
			for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
				if pid, err := strconv.Atoi(strings.TrimSpace(line)); err == nil && pid > 1 {
					_ = syscall.Kill(pid, syscall.SIGKILL)
				}
			}
		}
	})
	return dir
}

// piPackageDir resolves the installed @earendil-works/pi-coding-agent
// package directory from the pi binary on PATH.
func piPackageDir(t *testing.T) string {
	t.Helper()
	piBin, err := exec.LookPath("pi")
	if err != nil {
		t.Fatalf("pi is required to resolve the extension's dependencies: %v", err)
	}
	real, err := filepath.EvalSymlinks(piBin)
	if err != nil {
		t.Fatal(err)
	}
	for d := filepath.Dir(real); ; d = filepath.Dir(d) {
		b, err := os.ReadFile(filepath.Join(d, "package.json"))
		if err == nil && bytes.Contains(b, []byte(`"@earendil-works/pi-coding-agent"`)) {
			return d
		}
		if d == filepath.Dir(d) {
			t.Fatalf("could not locate the pi package above %s", real)
		}
	}
}

// extRun runs one scenario against the driver and returns the parsed
// PFEXT-RESULT object. The driver bounds its own wait (deadlineMs), so a
// hung extension answers bounded and non-zero instead of hanging the
// test.
type extRunOut struct {
	OwnPgid    int            `json:"ownPgid"`
	ExecPath   string         `json:"execPath"`
	ResolvedMs int64          `json:"resolvedMs"`
	Hung       bool           `json:"hung"`
	Thrown     string         `json:"thrown"`
	DriverErr  string         `json:"driverError"`
	Schema     string         `json:"schema"`
	Result     map[string]any `json:"result"`
	// ChildDeadAtResolve: at the moment execute resolved (nil when the
	// scenario drove no child): the child was proved dead or zombie.
	ChildDeadAtResolve *bool `json:"childDeadAtResolve"`
}

func extRun(t *testing.T, dir string, scenario map[string]any, fakePi string) extRunOut {
	t.Helper()
	scenarioPath := filepath.Join(dir, "scenario.json")
	blob, _ := json.Marshal(scenario)
	if err := os.WriteFile(scenarioPath, blob, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "bin", "pi"), []byte(fakePi), 0o755); err != nil {
		t.Fatal(err)
	}
	nodeBin, _ := exec.LookPath("node")
	cmd := exec.Command(nodeBin, "driver.mjs", scenarioPath)
	cmd.Dir = dir
	scenario["childPidFile"] = filepath.Join(dir, "child.pid")
	_ = os.Remove(scenario["childPidFile"].(string))
	blob, _ = json.Marshal(scenario)
	if err := os.WriteFile(scenarioPath, blob, 0o644); err != nil {
		t.Fatal(err)
	}
	driverTmp, err := os.MkdirTemp("", "pfext-driver-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(driverTmp) })
	cmd.Env = append(os.Environ(),
		"PATH="+filepath.Join(dir, "bin")+":"+os.Getenv("PATH"),
		"PI_CODING_AGENT_DIR="+filepath.Join(dir, "agentdir"),
		"FAKEPI_SENTINEL="+filepath.Join(dir, "sentinel"),
		// a hung call never unwinds its prompt temp dir; scope it so the
		// test still cleans it (the production teardown would).
		"TMPDIR="+driverTmp,
	)
	var outBuf bytes.Buffer
	cmd.Stdout = &outBuf
	cmd.Stderr = &outBuf
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	select {
	case <-done:
	case <-time.After(60 * time.Second):
		_ = cmd.Process.Kill()
		t.Fatalf("driver still running after 60s; output:\n%s", outBuf.String())
	}
	line := ""
	for _, l := range strings.Split(outBuf.String(), "\n") {
		if strings.HasPrefix(l, "PFEXT-RESULT ") {
			line = strings.TrimPrefix(l, "PFEXT-RESULT ")
		}
	}
	if line == "" {
		t.Fatalf("no PFEXT-RESULT line; driver output:\n%s", outBuf.String())
	}
	var res extRunOut
	if err := json.Unmarshal([]byte(line), &res); err != nil {
		t.Fatalf("bad PFEXT-RESULT %q: %v", line, err)
	}
	return res
}

// extGroupFact walks /proc for the node driver's live descendants — the
// child pi (and, later, its grandchildren) — with their identities.
func extDescendants(t *testing.T, pid int) []procIdent {
	t.Helper()
	pids, err := procListAll()
	if err != nil {
		t.Fatal(err)
	}
	children := map[int64][]int{}
	idents := map[int]procIdent{}
	for _, p := range pids {
		state, ppid, _, start, ok := procStat(p)
		if !ok || state == "Z" {
			continue
		}
		children[ppid] = append(children[ppid], p)
		idents[p] = procIdent{pid: p, start: start}
	}
	var out []procIdent
	queue := []int{pid}
	seen := map[int]bool{pid: true}
	for len(queue) > 0 {
		p := queue[0]
		queue = queue[1:]
		for _, c := range children[int64(p)] {
			if seen[c] {
				continue
			}
			seen[c] = true
			out = append(out, idents[c])
			queue = append(queue, c)
		}
	}
	return out
}

func extPgidOf(t *testing.T, pid int) int {
	t.Helper()
	_, _, pgrp, _, ok := procStat(pid)
	if !ok {
		t.Fatalf("no stat for pid %d", pid)
	}
	return int(pgrp)
}

func extAlive(pid int) bool {
	state, _, _, _, ok := procStat(pid)
	return ok && state != "Z"
}

func extWaitGone(t *testing.T, pid int, bound time.Duration, what string) {
	t.Helper()
	deadline := time.Now().Add(bound)
	for extAlive(pid) {
		if time.Now().After(deadline) {
			t.Fatalf("%s (pid %d) still alive after %s", what, pid, bound)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// Every long-lived fake pi records its pid, announces one assistant
// message and then idles while the SENTINEL file exists — its death can
// never be attributed to the node driver exiting (r1#3/r1#4); the
// project's cleanup drops the sentinel and hard-kills the recorded pids.

// fakePiIgnoreTERM records TERM and survives it (the AC1 "ignores TERM"
// shape).
const fakePiIgnoreTERM = `#!/bin/bash
echo "started" >> "$FAKEPI_DIR/started"
echo $$ >> "$FAKEPI_DIR/pids"
echo $$ > "$FAKEPI_DIR/child.pid"
echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"working"}]}}'
trap 'echo TERM >> "$FAKEPI_DIR/signals"' TERM
while [ -f "$FAKEPI_SENTINEL" ]; do sleep 0.1; done
`

// fakePiPlain announces one assistant message and exits 0.
const fakePiPlain = `#!/bin/bash
echo "started" >> "$FAKEPI_DIR/started"
echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"done"}]}}'
exit 0
`

// fakePiHonorTERM exits cleanly on TERM after announcing one message.
const fakePiHonorTERM = `#!/bin/bash
echo "started" >> "$FAKEPI_DIR/started"
echo $$ >> "$FAKEPI_DIR/pids"
echo $$ > "$FAKEPI_DIR/child.pid"
echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"working"}]}}'
trap 'echo TERM >> "$FAKEPI_DIR/signals"; exit 0' TERM
while [ -f "$FAKEPI_SENTINEL" ]; do sleep 0.1; done
`

// extReadLines reads a fake-pi record file (absent = empty).
func extReadLines(t *testing.T, dir, name string) []string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(dir, name))
	if err != nil {
		return nil
	}
	var out []string
	for _, l := range strings.Split(strings.TrimSpace(string(b)), "\n") {
		if l != "" {
			out = append(out, l)
		}
	}
	return out
}

// TestPiSubagentLifecycleAbortGroup pins AC1: the child pi stays in the
// step's process group (never detached / setsid), an aborted call
// escalates TERM to KILL after a bounded grace and resolves only once the
// child is REALLY gone (the old proc.killed check never escalated: an
// ignore-TERM child hung the call forever), and a pre-aborted call never
// spawns.
func TestPiSubagentLifecycleAbortGroup(t *testing.T) {
	dir := extProject(t)
	workerParams := map[string]any{"agent": "worker", "task": "do work"}

	// (a) the ignore-TERM child: abort must TERM, escalate to KILL after
	// the injected grace, and resolve only after the child died.
	scenario := map[string]any{
		"params":       workerParams,
		"abortAfterMs": 300,
		"deadlineMs":   20000,
		"env":          map[string]any{"PF_SUBAGENT_TERM_GRACE_MS": "400", "PF_SUBAGENT_KILL_WAIT_MS": "3000", "FAKEPI_DIR": dir},
	}
	nodeBin, _ := exec.LookPath("node")
	res := extRun(t, dir, scenario, fakePiIgnoreTERM)
	if res.Hung {
		t.Fatalf("the aborted call never resolved: the TERM escalation is missing (the proc.killed bug)")
	}
	if res.Thrown == "" || !strings.Contains(strings.ToLower(res.Thrown), "abort") {
		t.Fatalf("an aborted call must surface as an error, got thrown=%q result=%v", res.Thrown, res.Result)
	}
	if strings.Contains(res.Thrown, "cleanup incomplete") {
		t.Fatalf("a clean stop of an ignore-TERM child must not report cleanup incomplete: %q", res.Thrown)
	}
	if res.ChildDeadAtResolve == nil || !*res.ChildDeadAtResolve {
		t.Fatalf("the ignore-TERM child must be PROVED dead at the moment the call resolved (the KILL), got %v", res.ChildDeadAtResolve)
	}
	if res.ResolvedMs < 400 {
		t.Fatalf("resolved after %dms: the KILL must wait out the TERM grace (400ms injected), not resolve on send", res.ResolvedMs)
	}
	if sigs := extReadLines(t, dir, "signals"); len(sigs) == 0 || sigs[0] != "TERM" {
		t.Fatalf("the child must have received TERM first, got %v", sigs)
	}

	// (b) same process group: while a call runs, the child's pgid equals
	// the driver's — observed live from /proc, not from the tool's report.
	scenario = map[string]any{
		"params":     workerParams,
		"deadlineMs": 3000,
		"env":        map[string]any{"FAKEPI_DIR": dir},
	}
	scenarioPath := filepath.Join(dir, "scenario.json")
	blob, _ := json.Marshal(scenario)
	if err := os.WriteFile(scenarioPath, blob, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "bin", "pi"), []byte(fakePiIgnoreTERM), 0o755); err != nil {
		t.Fatal(err)
	}
	driverTmp, err := os.MkdirTemp("", "pfext-driver-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(driverTmp) })
	cmd := exec.Command(nodeBin, "driver.mjs", scenarioPath)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(),
		"PATH="+filepath.Join(dir, "bin")+":"+os.Getenv("PATH"),
		"PI_CODING_AGENT_DIR="+filepath.Join(dir, "agentdir"),
		"FAKEPI_SENTINEL="+filepath.Join(dir, "sentinel"),
		"TMPDIR="+driverTmp,
	)
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	driverPgid := extPgidOf(t, cmd.Process.Pid)
	var childPgid int
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		for _, d := range extDescendants(t, cmd.Process.Pid) {
			if _, _, pgrp, _, ok := procStat(d.pid); ok {
				childPgid = int(pgrp)
			}
		}
		if childPgid != 0 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	_ = cmd.Wait()
	if childPgid == 0 {
		t.Fatalf("no child pi process observed under the driver")
	}
	if childPgid != driverPgid {
		t.Fatalf("the child pi left the step's process group: driver pgid %d, child pgid %d (AC1: same group)", driverPgid, childPgid)
	}

	// (c) TERM honoured: the child dies on TERM, the call resolves fast
	// (before the grace) with the abort error.
	scenario = map[string]any{
		"params":       workerParams,
		"abortAfterMs": 300,
		"deadlineMs":   20000,
		"env":          map[string]any{"PF_SUBAGENT_TERM_GRACE_MS": "5000", "FAKEPI_DIR": dir},
	}
	res = extRun(t, dir, scenario, fakePiHonorTERM)
	if res.Hung || res.Thrown == "" || !strings.Contains(strings.ToLower(res.Thrown), "abort") {
		t.Fatalf("TERM-honoured abort must resolve promptly as an error: hung=%v thrown=%q", res.Hung, res.Thrown)
	}
	if res.ResolvedMs >= 5000 {
		t.Fatalf("a TERM-honoured child must not wait out the whole grace (resolved %dms)", res.ResolvedMs)
	}
	if strings.Contains(res.Thrown, "cleanup incomplete") {
		t.Fatalf("a clean TERM stop must not report cleanup incomplete: %q", res.Thrown)
	}
	if res.ChildDeadAtResolve == nil || !*res.ChildDeadAtResolve {
		t.Fatalf("the child must be proved dead at resolve, got %v", res.ChildDeadAtResolve)
	}

	// (d) pre-aborted: the controller is already aborted when the tool
	// runs — no child may be spawned at all.
	scenario = map[string]any{
		"params":     workerParams,
		"preAborted": true,
		"deadlineMs": 20000,
		"env":        map[string]any{"FAKEPI_DIR": dir},
	}
	os.Remove(filepath.Join(dir, "started"))
	res = extRun(t, dir, scenario, fakePiHonorTERM)
	if res.Hung {
		t.Fatalf("a pre-aborted call hung")
	}
	if res.Thrown == "" || !strings.Contains(strings.ToLower(res.Thrown), "abort") {
		t.Fatalf("a pre-aborted call must surface the abort, got thrown=%q", res.Thrown)
	}
	if lines := extReadLines(t, dir, "started"); len(lines) != 0 {
		t.Fatalf("a pre-aborted call must not spawn a child; the fake pi started %d time(s)", len(lines))
	}
}

// fakePiEscapees spawns the AC2 escapee shapes: a grandchild in its OWN
// process group that holds the child's stdout pipe open, and a
// double-forked marked escapee reparented away. Both inherit the call's
// env markers.
const fakePiEscapees = `#!/bin/bash
echo "started" >> "$FAKEPI_DIR/started"
echo $$ >> "$FAKEPI_DIR/pids"
echo $$ > "$FAKEPI_DIR/child.pid"
echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"working"}]}}'
setsid sleep 300 &
sh -c 'sh -c "sleep 300 < /dev/null > /dev/null 2>&1 &" '
trap 'echo TERM >> "$FAKEPI_DIR/signals"' TERM
while [ -f "$FAKEPI_SENTINEL" ]; do sleep 0.1; done
`

// extMarkerPids scans /proc for live processes whose environment carries
// PF_WI_ID=<wi> — the same fact the daemon's L4 sweep works from.
func extMarkerPids(t *testing.T, wi string) []int {
	t.Helper()
	self := os.Getpid()
	entries, err := os.ReadDir(procRoot)
	if err != nil {
		t.Fatal(err)
	}
	var out []int
	for _, e := range entries {
		pid, err := strconv.Atoi(e.Name())
		if err != nil || pid <= 1 || pid == self {
			continue
		}
		state, _, _, _, ok := procStat(pid)
		if !ok || state == "Z" {
			continue
		}
		env, err := os.ReadFile(filepath.Join(procRoot, e.Name(), "environ"))
		if err != nil {
			continue
		}
		for _, kv := range strings.Split(string(env), "\x00") {
			if kv == "PF_WI_ID="+wi {
				out = append(out, pid)
				break
			}
		}
	}
	return out
}

// extSweepMarkerPids hard-sweeps every live process carrying
// PF_WI_ID=<wi>: a failed earlier run of one of these tests leaves its
// escapee sleeps behind (nothing in the failed run cleaned them), and the
// next run's marker scan must not see them. The scan and the sweep read
// the WHOLE host's /proc, so the callers scope <wi> to this test process
// (runMarker): with a constant marker, the same test running in another
// process killed this run's fake pi and sibling, and counted its own.
func extSweepMarkerPids(t *testing.T, wi string) {
	t.Helper()
	for range 2 {
		for _, pid := range extMarkerPids(t, wi) {
			_ = syscall.Kill(pid, syscall.SIGKILL)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// TestPiSubagentLifecycleDescendants pins the Q3B descendant identity: a
// stopped call kills its OWN child's descendants — the detached-pgroup
// grandchild holding stdout and the double-forked marked escapee — and
// nothing else: a process of the same WI and daemon under a DIFFERENT
// call marker survives.
func TestPiSubagentLifecycleDescendants(t *testing.T) {
	dir := extProject(t)
	wi := runMarker("wi-pf200-u2-descendants")
	const daemon = "dm-pf200-u2"
	extSweepMarkerPids(t, wi)
	t.Cleanup(func() { extSweepMarkerPids(t, wi) })

	// the sibling: same WI and daemon markers, a DIFFERENT call marker —
	// it is exactly what a triple-marker match must spare.
	sibling := exec.Command("sleep", "300")
	sibling.Env = append(os.Environ(), "PF_WI_ID="+wi, "PF_DAEMON_ID="+daemon, "PF_SUBAGENT_ID=sibling-call")
	if err := sibling.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = sibling.Process.Kill(); _ = sibling.Wait() }()

	scenario := map[string]any{
		"params":       map[string]any{"agent": "worker", "task": "do work"},
		"abortAfterMs": 400,
		"deadlineMs":   20000,
		"env": map[string]any{
			"PF_WI_ID":                  wi,
			"PF_DAEMON_ID":              daemon,
			"PF_SUBAGENT_TERM_GRACE_MS": "300",
			"PF_SUBAGENT_KILL_WAIT_MS":  "1000",
			"FAKEPI_DIR":                dir,
		},
	}
	res := extRun(t, dir, scenario, fakePiEscapees)
	if res.Hung {
		t.Fatalf("the aborted call never resolved: the stop must collect the child's descendants")
	}
	if res.Thrown == "" || !strings.Contains(strings.ToLower(res.Thrown), "abort") {
		t.Fatalf("an aborted call must surface as an error, got thrown=%q", res.Thrown)
	}
	if strings.Contains(res.Thrown, "cleanup incomplete") {
		t.Fatalf("a stop that collected the whole tree must not report cleanup incomplete: %q", res.Thrown)
	}
	if res.ChildDeadAtResolve == nil || !*res.ChildDeadAtResolve {
		t.Fatalf("the child must be proved dead at resolve (not by this driver exiting), got %v", res.ChildDeadAtResolve)
	}

	// settle: the sweep is done when the call resolved, but give the
	// kernel a bounded moment before reading the process list.
	deadline := time.Now().Add(3 * time.Second)
	var left []int
	for time.Now().Before(deadline) {
		left = extMarkerPids(t, wi)
		if len(left) == 1 {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if len(left) != 1 || left[0] != sibling.Process.Pid {
		t.Fatalf("after the aborted call only the sibling call-marker process may carry the WI marker; left=%v sibling=%d", left, sibling.Process.Pid)
	}
}

// fakePiTimeoutVictim announces one message, spawns the same escapee
// shapes as u2 and idles past any short timeout.
const fakePiTimeoutVictim = `#!/bin/bash
echo "started" >> "$FAKEPI_DIR/started"
echo $$ >> "$FAKEPI_DIR/pids"
echo $$ > "$FAKEPI_DIR/child.pid"
echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"working"}]}}'
setsid sleep 300 &
trap 'echo TERM >> "$FAKEPI_DIR/signals"' TERM
while [ -f "$FAKEPI_SENTINEL" ]; do sleep 0.1; done
`

// extResultDetails digs result.details.results[0] out of the driver's
// parsed PFEXT-RESULT for the per-child assertions.
func extResultDetails(res extRunOut) map[string]any {
	details, _ := res.Result["details"].(map[string]any)
	if details == nil {
		return nil
	}
	results, _ := details["results"].([]any)
	if len(results) == 0 {
		return nil
	}
	r0, _ := results[0].(map[string]any)
	return r0
}

func extResultText(res extRunOut) string {
	content, _ := res.Result["content"].([]any)
	for _, c := range content {
		cm, _ := c.(map[string]any)
		if cm == nil {
			continue
		}
		if txt, _ := cm["text"].(string); txt != "" {
			return txt
		}
	}
	return ""
}

// TestPiSubagentLifecycleTimeout pins AC2: the per-task wall-clock timeout
// is configurable (default 1800), validated (positive integers only),
// measured from the child's actual start, and a timeout stops the child
// AND its descendants and is reported as a failure that says so — never
// as a success, never silently.
func TestPiSubagentLifecycleTimeout(t *testing.T) {
	dir := extProject(t)
	wi := runMarker("wi-pf200-u3-timeout")
	const daemon = "dm-pf200-u3"
	extSweepMarkerPids(t, wi)
	t.Cleanup(func() { extSweepMarkerPids(t, wi) })

	// (a) the schema declares the parameter and its default on every mode.
	res := extRun(t, dir, map[string]any{
		"params":     map[string]any{"agent": "worker", "task": "x"},
		"showSchema": true,
		"deadlineMs": 20000,
		"env":        map[string]any{"FAKEPI_DIR": dir},
	}, fakePiPlain)
	var schema map[string]any
	if err := json.Unmarshal([]byte(res.Schema), &schema); err != nil {
		t.Fatalf("no tool schema in the driver result: %v (result=%v)", err, res.Result)
	}
	prop := func(m map[string]any, k string) map[string]any {
		props, _ := m["properties"].(map[string]any)
		p, _ := props[k].(map[string]any)
		return p
	}
	if p := prop(schema, "timeoutSeconds"); p == nil || !strings.Contains(fmt.Sprint(p["description"]), "1800") {
		t.Fatalf("timeoutSeconds must be declared with its 1800 default, got %v", p)
	}
	for _, mode := range []string{"tasks", "chain"} {
		items, _ := prop(schema, mode)["items"].(map[string]any)
		if p := prop(items, "timeoutSeconds"); p == nil {
			t.Fatalf("%s items must declare timeoutSeconds too (single/parallel/chain share the default)", mode)
		}
	}

	// (b) validation: 0, negative and non-integer values are rejected
	// with an error and NO child is spawned.
	for _, bad := range []any{0, -5, 2.5} {
		os.Remove(filepath.Join(dir, "started"))
		res = extRun(t, dir, map[string]any{
			"params":     map[string]any{"agent": "worker", "task": "x", "timeoutSeconds": bad},
			"deadlineMs": 20000,
			"env":        map[string]any{"FAKEPI_DIR": dir},
		}, fakePiHonorTERM)
		if res.Hung || res.Thrown != "" {
			t.Fatalf("timeoutSeconds=%v must be a structured tool error, got hung=%v thrown=%q", bad, res.Hung, res.Thrown)
		}
		if isErr, _ := res.Result["isError"].(bool); !isErr {
			t.Fatalf("timeoutSeconds=%v must be an error result, got %v", bad, res.Result)
		}
		if txt := extResultText(res); !strings.Contains(txt, "timeoutSeconds") {
			t.Fatalf("the rejection must name timeoutSeconds, got %q", txt)
		}
		if lines := extReadLines(t, dir, "started"); len(lines) != 0 {
			t.Fatalf("timeoutSeconds=%v must not spawn a child; the fake pi started %d time(s)", bad, len(lines))
		}
	}

	// (c) a timeout stops the child and its descendants and says so.
	sibling := exec.Command("sleep", "300")
	sibling.Env = append(os.Environ(), "PF_WI_ID="+wi, "PF_DAEMON_ID="+daemon, "PF_SUBAGENT_ID=sibling-call")
	if err := sibling.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = sibling.Process.Kill(); _ = sibling.Wait() }()
	os.Remove(filepath.Join(dir, "started"))
	res = extRun(t, dir, map[string]any{
		"params":     map[string]any{"agent": "worker", "task": "do work", "timeoutSeconds": 1},
		"deadlineMs": 20000,
		"env": map[string]any{
			"PF_WI_ID":                  wi,
			"PF_DAEMON_ID":              daemon,
			"PF_SUBAGENT_TERM_GRACE_MS": "300",
			"PF_SUBAGENT_KILL_WAIT_MS":  "1000",
			"FAKEPI_DIR":                dir,
		},
	}, fakePiTimeoutVictim)
	if res.Hung {
		t.Fatalf("the timed-out call never resolved")
	}
	if res.Thrown != "" {
		t.Fatalf("a timeout is a structured result, not a thrown error: %q", res.Thrown)
	}
	if isErr, _ := res.Result["isError"].(bool); !isErr {
		t.Fatalf("a timeout must be an error result, got %v", res.Result)
	}
	if txt := extResultText(res); !strings.Contains(strings.ToLower(txt), "timed out") {
		t.Fatalf("the result text must say the child timed out, got %q", txt)
	}
	det := extResultDetails(res)
	if det == nil {
		t.Fatalf("no per-child details in the result: %v", res.Result)
	}
	if timed, _ := det["timedOut"].(bool); !timed {
		t.Fatalf("details.results[0].timedOut must be true, got %v", det)
	}
	if got := det["timeoutSeconds"]; got != float64(1) {
		t.Fatalf("details.results[0].timeoutSeconds must carry the effective value 1, got %v", got)
	}
	if res.ResolvedMs < 1000 {
		t.Fatalf("the timer must run the full timeoutSeconds (resolved %dms)", res.ResolvedMs)
	}
	if strings.Contains(extResultText(res), "cleanup incomplete") {
		t.Fatalf("a timeout whose stop collected the whole tree must not report cleanup incomplete: %q", extResultText(res))
	}
	if res.ChildDeadAtResolve == nil || !*res.ChildDeadAtResolve {
		t.Fatalf("the timed-out child must be proved dead at resolve (not by this driver exiting), got %v", res.ChildDeadAtResolve)
	}
	// settle, then: only the sibling call-marker process may remain.
	deadline := time.Now().Add(3 * time.Second)
	var left []int
	for time.Now().Before(deadline) {
		left = extMarkerPids(t, wi)
		if len(left) == 1 {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if len(left) != 1 || left[0] != sibling.Process.Pid {
		t.Fatalf("after the timeout only the sibling call-marker process may carry the WI marker; left=%v sibling=%d", left, sibling.Process.Pid)
	}
}

// ---------------------------------------------------------------------------
// polyforge#228 AC1: the fake-child base on the PRODUCTION invocation path.
//
// The lifecycle harness above runs its node driver from a plain temp dir,
// so getPiInvocation answers the PATH branch (`pi`). Production runs the
// extension from inside the installed pi package, where the CLI branch
// answers `process.execPath + <cli script>`. This harness puts the driver
// under a directory literally named pi-coding-agent — the CLI shape
// getPiInvocation keys on — so the child the extension derives is the
// production one, and the child records its own argv. A PATH `pi` that
// writes a sentinel stands in as the counter-proof: it must never run.

// piChildRecord is what the fake CLI child recorded about its own birth.
type piChildRecord struct {
	ExecPath string            `json:"execPath"`
	Argv     []string          `json:"argv"`
	Cwd      string            `json:"cwd"`
	Pid      int               `json:"pid"`
	Ppid     int               `json:"ppid"`
	Env      map[string]string `json:"env"`
}

// piCLIProject lays out the throwaway node project whose entry script lives
// under <root>/pi-coding-agent/ (the CLI shape). It returns the project
// root and the node binary the parent runs on.
func piCLIProject(t *testing.T) (string, string) {
	t.Helper()
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Fatalf("node is required to drive the embedded subagent extension: %v", err)
	}
	pkg := piPackageDir(t)
	root := filepath.Join(t.TempDir(), "pi-coding-agent")
	nm := filepath.Join(root, "node_modules", "@earendil-works")
	if err := os.MkdirAll(nm, 0o755); err != nil {
		t.Fatal(err)
	}
	targets := map[string]string{
		"pi-agent-core":   filepath.Join(pkg, "node_modules", "@earendil-works", "pi-agent-core"),
		"pi-ai":           filepath.Join(pkg, "node_modules", "@earendil-works", "pi-ai"),
		"pi-tui":          filepath.Join(pkg, "node_modules", "@earendil-works", "pi-tui"),
		"pi-coding-agent": pkg,
	}
	for m, target := range targets {
		if err := os.Symlink(target, filepath.Join(nm, m)); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(filepath.Join(pkg, "node_modules", "typebox"), filepath.Join(root, "node_modules", "typebox")); err != nil {
		t.Fatal(err)
	}
	for _, rel := range []string{"index.ts", "agents.ts"} {
		b, err := stepagentassets.FS.ReadFile("extensions/subagent/" + rel)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(root, rel), b, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	agentDir := filepath.Join(root, "agentdir", "agents")
	if err := os.MkdirAll(agentDir, 0o755); err != nil {
		t.Fatal(err)
	}
	worker := "---\nname: worker\ndescription: test worker\n---\ntest worker body\n"
	if err := os.WriteFile(filepath.Join(agentDir, "worker.md"), []byte(worker), 0o644); err != nil {
		t.Fatal(err)
	}
	// the CLI script the extension's getPiInvocation resolves: the harness
	// bytes are the delivered fake child base, so a stamp/deviation is this
	// test's to keep current.
	harness, err := os.ReadFile(filepath.Join("testdata", "pi_child_harness.mjs"))
	if err != nil {
		t.Fatalf("the fake child base testdata/pi_child_harness.mjs is missing: %v", err)
	}
	if err := os.WriteFile(filepath.Join(root, "driver.mjs"), harness, 0o644); err != nil {
		t.Fatal(err)
	}
	// the PATH counter-proof: any execution of this `pi` leaves its sentinel.
	if err := os.MkdirAll(filepath.Join(root, "bin"), 0o755); err != nil {
		t.Fatal(err)
	}
	sentinel := "#!/bin/sh\nprintf 'PATH_PI_RAN\\n' > \"$FAKEPI_SENTINEL\"\nprintf 'PATH-branch child must never run\\n' >&2\nexit 1\n"
	if err := os.WriteFile(filepath.Join(root, "bin", "pi"), []byte(sentinel), 0o755); err != nil {
		t.Fatal(err)
	}
	return root, nodeBin
}

// piCLIRun runs the harness as the parent with the CLI shape and returns
// the extension result plus the child's own record.
func piCLIRun(t *testing.T, root, nodeBin string, scenario map[string]any) (extRunOut, piChildRecord) {
	t.Helper()
	scenarioPath := filepath.Join(root, "scenario.json")
	blob, _ := json.Marshal(scenario)
	if err := os.WriteFile(scenarioPath, blob, 0o644); err != nil {
		t.Fatal(err)
	}
	tmp := t.TempDir()
	cmd := exec.Command(nodeBin, filepath.Join(root, "driver.mjs"), scenarioPath)
	cmd.Dir = root
	cmd.Env = append(os.Environ(),
		"PATH="+filepath.Join(root, "bin")+":"+os.Getenv("PATH"),
		"PI_CODING_AGENT_DIR="+filepath.Join(root, "agentdir"),
		"FAKEPI_SENTINEL="+filepath.Join(root, "path-pi-ran"),
		"FAKEPI_ARGV_FILE="+filepath.Join(root, "child-argv.json"),
		"TMPDIR="+tmp,
	)
	var outBuf bytes.Buffer
	cmd.Stdout = &outBuf
	cmd.Stderr = &outBuf
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	select {
	case <-done:
	case <-time.After(60 * time.Second):
		_ = cmd.Process.Kill()
		t.Fatalf("the CLI-shaped driver still ran after 60s; output:\n%s", outBuf.String())
	}
	line := ""
	for _, l := range strings.Split(outBuf.String(), "\n") {
		if strings.HasPrefix(l, "PFEXT-RESULT ") {
			line = strings.TrimPrefix(l, "PFEXT-RESULT ")
		}
	}
	if line == "" {
		t.Fatalf("no PFEXT-RESULT line; driver output:\n%s", outBuf.String())
	}
	var res extRunOut
	if err := json.Unmarshal([]byte(line), &res); err != nil {
		t.Fatalf("bad PFEXT-RESULT %q: %v", line, err)
	}
	raw, err := os.ReadFile(filepath.Join(root, "child-argv.json"))
	if err != nil {
		t.Fatalf("the fake CLI child recorded no argv (harness missing or not on the production path): %v", err)
	}
	var child piChildRecord
	if err := json.Unmarshal(raw, &child); err != nil {
		t.Fatalf("the child argv record is not JSON: %v (%q)", err, raw)
	}
	return res, child
}

// TestPiSubagentChildArgvOnProductionPath: the child the embedded extension
// derives on the production CLI path is `process.execPath + <cli script>`
// with the five isolation flags (and the startup protocol flags) in its
// argv, the per-call marker in its env, and no PATH `pi` executed.
func TestPiSubagentChildArgvOnProductionPath(t *testing.T) {
	root, nodeBin := piCLIProject(t)
	res, child := piCLIRun(t, root, nodeBin, map[string]any{
		"params": map[string]any{"agent": "worker", "task": "argv probe"},
	})
	if res.DriverErr != "" || res.Thrown != "" {
		t.Fatalf("the extension call failed: driverError=%q thrown=%q", res.DriverErr, res.Thrown)
	}
	// the production branch: same runtime binary as the parent, the CLI
	// script as argv[1].
	if child.ExecPath == "" || child.ExecPath != res.ExecPath {
		t.Fatalf("child execPath %q, want the parent's %q (process.execPath branch)", child.ExecPath, res.ExecPath)
	}
	if len(child.Argv) == 0 || !strings.HasSuffix(child.Argv[0], filepath.Join("pi-coding-agent", "driver.mjs")) {
		t.Fatalf("child argv[1] (the CLI script) = %v, want the pi-coding-agent entry", child.Argv)
	}
	want := []string{"--mode", "json", "-p", "--no-session", "--no-skills", "--no-context-files", "--no-prompt-templates", "--no-extensions", "--no-approve"}
	if len(child.Argv) < 1+len(want) || !reflect.DeepEqual(child.Argv[1:1+len(want)], want) {
		t.Fatalf("child isolation argv = %v, want the startup protocol then the five flags %v", child.Argv, want)
	}
	for _, flag := range []string{"--no-skills", "--no-context-files", "--no-prompt-templates", "--no-extensions", "--no-approve"} {
		if n := countArg(child.Argv, flag); n != 1 {
			t.Errorf("flag %s appears %d times in %v, want exactly once", flag, n, child.Argv)
		}
	}
	if child.Env["PF_SUBAGENT_ID"] == "" {
		t.Fatalf("the child carries no PF_SUBAGENT_ID marker: %v", child.Env)
	}
	if _, err := os.Stat(filepath.Join(root, "path-pi-ran")); err == nil {
		t.Fatal("the PATH `pi` ran: the extension did not use process.execPath")
	}
	det := extResultDetails(res)
	if det == nil || det["agent"] != "worker" || det["exitCode"] != float64(0) {
		t.Fatalf("the call did not run the worker child: %v", res.Result)
	}
}

func countArg(argv []string, want string) int {
	n := 0
	for _, a := range argv {
		if a == want {
			n++
		}
	}
	return n
}
