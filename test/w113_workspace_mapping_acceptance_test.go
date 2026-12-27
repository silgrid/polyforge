package test

// w113_workspace_mapping_acceptance_test.go: the
// acceptance suite — authored against the SPEC (the capsule's
// artifacts/e2e-scenarios.md, which mirrors spec.md's Acceptance
// criteria and Scenario blocks), BEFORE the implementation lands. It
// pins the workspace→projects mapping contract through the project's
// real e2e surfaces only: the pf/aihub/fakepi binaries, the `pf` CLI,
// the daemon's UDS face, the config file, tools/install.sh, real git
// and the real filesystem — never implementation internals.
//
// Suite posture (see artifacts/e2e-scenarios.md for the full mapping):
//   - New-behavior bars are RED on the pre-implementation tree
//     (e2e-author's baseline run) — assertion-level reds, never build reds: this
//     file compiles and vets against the tree as it stands today;
//     every failure is an exit-code/output/filesystem/process
//     assertion, not a compile error. They must go green when the
//     change lands the spec.
//   - Kept-face guards (read-only `--project` pass-through on
//     `pf queue`, usage errors exiting 2) are green BOTH before and
//     after the change where the surrounding config surface allows.
//
// Daemon argv discipline: every `pf daemon` this suite launches is
// driven through the surviving flag surface only (--socket,
// --machine-id, --data-dir, --workflows-dir, --pi-bin,
// --config) — never through the mapping-retired workspace/project
// flags. The only `--project` bytes in this file are LIVE CLI surface
// (queue / file create / remember / recall), which the
// change keeps.

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
)

// ---------------------------------------------------------------------------
// Workspace fixtures.
// ---------------------------------------------------------------------------

// Each project here belongs to the default hub.
type w113WS struct {
	key      string // section key exactly as written (~/… or absolute)
	projects []string
}

func w113ConfigFile(t *testing.T, path, server, apiKey, socket string, ws []w113WS) string {
	t.Helper()
	if server == "" {
		server = "http://127.0.0.1:1"
	}
	var host map[string]any
	if socket != "" {
		host = map[string]any{"socket": socket}
	}
	workspaces := map[string]map[string]any{}
	for _, w := range ws {
		workspaces[w.key] = fixtureWorkspace("default", w.projects...)
	}
	return fixtureConfig(t, path, host, map[string]map[string]any{"default": fixtureHub(server, apiKey)}, workspaces)
}

// Keep invalid path and duplicate table declarations intact for both real readers.
func w113InvalidMapping(t *testing.T, workspaces ...w113WS) string {
	t.Helper()
	var b strings.Builder
	b.WriteString("[hub.default]\nserver = \"http://127.0.0.1:1\"\napi_key = \"w113key\"\nuser_id = \"usr_root\"\n")
	for i, ws := range workspaces {
		fmt.Fprintf(&b, "[workspace.%q]\nname = \"fixture-%d\"\n", ws.key, i)
		for _, project := range ws.projects {
			fmt.Fprintf(&b, "[workspace.%q.project.%q]\nhub = \"default\"\n", ws.key, project)
		}
	}
	return fixtureRawConfig(t, "", b.String())
}

// ---------------------------------------------------------------------------
// The pf CLI as a real process, on a controlled hermetic environment.
// ---------------------------------------------------------------------------

// w113Env describes the environment one w113 CLI run gets: a scratch
// HOME and XDG_CONFIG_HOME (so no ambient config leaks in), optional
// connection env (PF_SERVER/PF_API_KEY/PF_USER_ID — the surviving env
// face), an optional --config global flag, an optional daemon socket
// env, and extra vars (the retired ones under test).
type w113Env struct {
	home   string
	config string // --config global flag; "" = none
	socket string // PF_DAEMON_SOCKET; "" = none
	json   bool   // --json global flag before the verb
	noConn bool   // omit PF_SERVER/PF_API_KEY/PF_USER_ID
	extra  []string
}

// w113IdentityHome answers a scratch HOME whose ~/.gitconfig names a
// default git identity, as a set-up station HOME does (dev.30 GITID: pf
// doctor's "git identity" row warns on a HOME without one, and names
// every clone that resolves no committer identity). The doctor runs that
// stand for a healthy machine, or that judge another row by the clones
// it names, take this HOME; the bare w113Env HOME stays identity-less.
func w113IdentityHome(t *testing.T) string {
	t.Helper()
	home := t.TempDir()
	if err := os.WriteFile(filepath.Join(home, ".gitconfig"), []byte("[user]\n\tname = pf-e2e\n\temail = pf-e2e@invalid\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return home
}

// w113Pf runs the real pf binary once and returns (combined output,
// exit code) with NO assertion on the code.
func w113Pf(t *testing.T, inst *v1Install, e w113Env, args ...string) (string, int) {
	t.Helper()
	pfPath := filepath.Join(v1Bins(t), "pf")
	if inst != nil && inst.pfPath != "" {
		pfPath = inst.pfPath
	}
	if e.home == "" {
		e.home = t.TempDir()
	}
	xdg := filepath.Join(e.home, ".config")
	if err := os.MkdirAll(xdg, 0o755); err != nil {
		t.Fatal(err)
	}
	env := []string{
		"PATH=" + os.Getenv("PATH"),
		"HOME=" + e.home,
		"XDG_CONFIG_HOME=" + xdg,
	}
	if !e.noConn && inst != nil {
		env = append(env,
			"PF_SERVER="+inst.url,
			"PF_API_KEY="+inst.adminKey,
			"PF_USER_ID=usr_root",
		)
	}
	if e.socket != "" {
		env = append(env, "PF_DAEMON_SOCKET="+e.socket)
	}
	env = append(env, e.extra...)
	argv := make([]string, 0, len(args)+4)
	if e.config != "" {
		argv = append(argv, "--config", e.config)
	}
	if e.json {
		argv = append(argv, "--json")
	}
	argv = append(argv, args...)
	cmd := exec.Command(pfPath, argv...)
	cmd.Env = env
	var out strings.Builder
	v1BusinessCmd(t, cmd)
	cmd.Stdout, cmd.Stderr = &out, &out
	code := 0
	if err := cmd.Run(); err != nil {
		ee, ok := err.(*exec.ExitError)
		if !ok {
			t.Fatalf("pf %v: %v", argv, err)
		}
		code = ee.ExitCode()
	}
	return out.String(), code
}

// w113PfWant asserts one w113 CLI run's exit code and returns the
// combined output (wantExit < 0 = must succeed).
func w113PfWant(t *testing.T, inst *v1Install, wantExit int, e w113Env, args ...string) string {
	t.Helper()
	out, code := w113Pf(t, inst, e, args...)
	if wantExit < 0 && code != 0 {
		t.Fatalf("pf %v: exit %d, want success (output %q)", args, code, out)
	}
	if wantExit >= 0 && code != wantExit {
		t.Fatalf("pf %v: exit %d, want %d (output %q)", args, code, wantExit, out)
	}
	return out
}

// ---------------------------------------------------------------------------
// The daemon as a real process on the post-change flag surface.
// ---------------------------------------------------------------------------

// w113Daemon is one `pf daemon` process driven only through surviving
// flags: --socket, --machine-id, --data-dir,
// --workflows-dir, --pi-bin and (optionally) --config. The aihub
// server comes from the config file the spec makes the shared source.
type w113Daemon struct {
	t         *testing.T
	pfPath    string
	fakepi    string
	root      string
	sock      string
	dataDir   string
	cwd       string
	workspace string
	machineID string
	config    string // --config value; "" = the standard XDG location
	home      string
	xdg       string
	planDir   string // FAKEPI_PLANS ("" = none; refusal paths never spawn)
	extraArgs []string
	extraEnv  []string
	cmd       *exec.Cmd
	logPath   string
	logFile   *os.File
	waitExit  chan error
}

type w113DOpt func(*w113Daemon)

func w113DOptSock(s string) w113DOpt    { return func(d *w113Daemon) { d.sock = s } }
func w113DOptDataDir(p string) w113DOpt { return func(d *w113Daemon) { d.dataDir = p } }
func w113DOptConfig(p string) w113DOpt  { return func(d *w113Daemon) { d.config = p } }
func w113DOptHome(h string) w113DOpt    { return func(d *w113Daemon) { d.home = h } }

func w113DOptArgs(a ...string) w113DOpt {
	return func(d *w113Daemon) { d.extraArgs = append(d.extraArgs, a...) }
}

// w113NewDaemon prepares (without starting) a daemon on the surviving
// flag surface. inst may be nil for refusal paths that never reach the
// wire (the binary cache is shared either way).
func w113NewDaemon(t *testing.T, inst *v1Install, opts ...w113DOpt) *w113Daemon {
	t.Helper()
	d := &w113Daemon{
		t:         t,
		pfPath:    filepath.Join(v1Bins(t), "pf"),
		fakepi:    filepath.Join(v1Bins(t), "fakepi"),
		root:      v1Root(t),
		sock:      filepath.Join(shortTmp(t, "w113sock"), "d.sock"),
		dataDir:   t.TempDir(),
		machineID: "m-w113",
		home:      t.TempDir(),
		logPath:   filepath.Join(t.TempDir(), "w113daemon.log"),
	}
	if inst != nil {
		d.planDir = inst.planDir
	}
	for _, o := range opts {
		o(d)
	}
	d.cwd = d.dataDir
	d.xdg = filepath.Join(d.home, ".config")
	if err := os.MkdirAll(d.xdg, 0o755); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { d.stop() })
	return d
}

// start launches the daemon and requires its UDS face to answer: the
// expect-serve shape (the new-behavior bars). A daemon that exits
// during startup fails HERE — an assertion-level red on the
// pre-implementation tree (it exits on the retired workspace
// requirement or the config parse long before anything serves).
func (d *w113Daemon) start() {
	d.t.Helper()
	served, output, code := d.boot(30 * time.Second)
	if !served {
		d.t.Fatalf("w113 daemon exited during startup: exit %d (log tail: %s)", code, output)
	}
}

// processEnv is the daemon process's whole environment: its own HOME
// and XDG root, the fakepi watchdog's pid, a git identity, the run's
// hermetic git config, the fakepi plans and the test's extra entries.
func (d *w113Daemon) processEnv() []string {
	env := []string{
		"PATH=" + os.Getenv("PATH"),
		"HOME=" + d.home,
		"XDG_CONFIG_HOME=" + d.xdg,
		// the fakepi orphan watchdog's pid (see proc_hygiene_test.go)
		fakepiTestPIDEnv + "=" + os.Getenv(fakepiTestPIDEnv),
		"GIT_AUTHOR_NAME=pf-e2e",
		"GIT_AUTHOR_EMAIL=pf-e2e@invalid",
		"GIT_COMMITTER_NAME=pf-e2e",
		"GIT_COMMITTER_EMAIL=pf-e2e@invalid",
		// the run's hermetic git config (testenv): it carries the
		// insteadOf lines that rewrite the harness's forge-shaped project
		// repo URLs (leaseableProjectRepos) back to their local bare
		// repositories — without it the daemon's claim clone dials
		// https://forge.invalid
		"GIT_CONFIG_GLOBAL=" + os.Getenv("GIT_CONFIG_GLOBAL"),
		"GIT_CONFIG_NOSYSTEM=1",
	}
	if d.planDir != "" {
		env = append(env, "FAKEPI_PLANS="+d.planDir)
	}
	return append(env, d.extraEnv...)
}

// boot launches the daemon process and waits up to bound for EITHER its
// UDS face to answer (served=true; the process keeps running under the
// registered cleanup) or the process to exit (served=false, with the
// combined log output and exit code). A daemon that neither serves nor
// exits inside the bound fails the test.
func (d *w113Daemon) boot(bound time.Duration) (served bool, output string, code int) {
	d.t.Helper()
	logf, err := os.Create(d.logPath)
	if err != nil {
		d.t.Fatal(err)
	}
	d.logFile = logf
	args := []string{
		"--socket", d.sock,
		"--machine-id", d.machineID,
		"--data-dir", d.dataDir,
		"--workflows-dir", strippedWorkflowsDir(d.t, filepath.Join(d.root, "workflows")),
		"--pi-bin", d.fakepi,
		// never the host's real claude; a test opts in through extraArgs
		// (a later --claude-bin wins)
		"--claude-bin", "/nonexistent/claude-test-guard",
		// retries paced in milliseconds, not minutes (a later flag wins)
	}
	if d.config != "" {
		args = append(args, "--config", d.config)
	}
	args = append(args, d.extraArgs...)
	cmd := underTest.command(d.pfPath, args)
	cmd.Env = d.processEnv()
	cmd.Dir = d.cwd
	// The release entry's /usr/bin/env assignment takes precedence over cmd.Env.
	if d.workspace != "" {
		for i, arg := range cmd.Args {
			if strings.HasPrefix(arg, "PF_STATION_WORKSPACE=") {
				cmd.Args[i] = "PF_STATION_WORKSPACE=" + d.workspace
			}
		}
	}
	cmd.Stdout, cmd.Stderr = logf, logf
	ownGroup(cmd)
	underTest.prepare(cmd)
	if err := cmd.Start(); err != nil {
		d.t.Fatal(err)
	}
	d.cmd = cmd
	d.waitExit = make(chan error, 1)
	go func() { d.waitExit <- cmd.Wait() }()

	// Readiness is an answered request, not a bare dial (awaitStart).
	answered, exited, degraded, werr := awaitStart(d.sock, d.logPath, time.Now().Add(bound), d.waitExit)
	switch {
	case answered:
		return true, d.logTail(), 0
	case degraded: // the release entry's refused start (A-F2-1): verified alive and serving its pages, then stopped
		out := d.logTail()
		d.stop()
		return false, out, exitDegraded
	case exited:
		d.cmd = nil
		c := -1
		if ee, ok := werr.(*exec.ExitError); ok {
			c = ee.ExitCode()
		}
		return false, d.logTail(), c
	}
	d.stop()
	d.t.Fatalf("w113 daemon neither served nor exited within %v (log tail: %s)", bound, d.logTail())
	return false, "", 0
}

// logTail returns the last ~4KB of the daemon log.
func (d *w113Daemon) logTail() string {
	raw, err := os.ReadFile(d.logPath)
	if err != nil {
		return fmt.Sprintf("(unreadable log: %v)", err)
	}
	if len(raw) > 4096 {
		raw = raw[len(raw)-4096:]
	}
	return string(raw)
}

// stop terminates the daemon (SIGTERM, group SIGKILL fallback, then a
// group kill for stragglers). Idempotent.
func (d *w113Daemon) stop() {
	if d.logFile != nil {
		_ = d.logFile.Close()
	}
	if d.cmd == nil || d.cmd.Process == nil {
		return
	}
	_ = d.cmd.Process.Signal(syscall.SIGTERM)
	select {
	case <-d.waitExit:
	case <-time.After(10 * time.Second):
		killGroup(d.cmd)
		<-d.waitExit
	}
	killGroup(d.cmd)
	d.cmd = nil
}

// crash kills the daemon hard (the crash-restart lever).
func (d *w113Daemon) crash() {
	d.t.Helper()
	if d.cmd == nil || d.cmd.Process == nil {
		d.t.Fatal("w113 crash: daemon not running")
	}
	// drain a push the daemon had in flight (see v1Daemon.crash)
	gits := gitDescendants(d.cmd.Process.Pid)
	_ = d.cmd.Process.Kill()
	<-d.waitExit
	d.cmd = nil
	waitPIDsGone(gits, 10*time.Second)
}

// socketExists reports whether the UDS socket file is on disk.
func (d *w113Daemon) socketExists() bool {
	_, err := os.Stat(d.sock)
	return err == nil
}

// pf runs the real pf CLI against THIS daemon's socket with no exit
// assertion, returning (combined output, exit code).
func (d *w113Daemon) pf(inst *v1Install, args ...string) (string, int) {
	d.t.Helper()
	return w113Pf(d.t, inst, w113Env{socket: d.sock}, args...)
}

// pfWant runs the CLI against this daemon's socket asserting the exit
// code and returning the combined output.
func (d *w113Daemon) pfWant(inst *v1Install, wantExit int, args ...string) string {
	d.t.Helper()
	return w113PfWant(d.t, inst, wantExit, w113Env{socket: d.sock}, args...)
}

// ---------------------------------------------------------------------------
// Work items in arbitrary projects (the harness's newWI is pinned to
// the e2e project; the mapping scenarios need more).
// ---------------------------------------------------------------------------

func w113SessionDaemon(t *testing.T, inst *v1Install, opts ...w113DOpt) *w113Daemon {
	t.Helper()
	d := w113NewDaemon(t, inst, opts...)
	// Headless sessions authorize cwd descendants. All mapped workspaces are under this test's temp root.
	d.cwd = filepath.Dir(t.TempDir())
	d.workspace = d.cwd
	d.extraEnv = append(d.extraEnv, "PF_STATION_PI="+inst.fakepiPath,
		"PF_STATION_STATE="+filepath.Join(d.dataDir, "station"), "PF_STATION_WORKSPACE="+d.cwd)
	return d
}

func w113RunDir(d *w113Daemon, wi string) string {
	return filepath.Join(d.dataDir, "cells", "default", "capsules", wi)
}

func w113SessionWI(t *testing.T, inst *v1Install, project, goal string, actions []map[string]any) string {
	t.Helper()
	wi := w113NewWI(t, inst, project, goal, actions)
	prepareSessionPlan(t, inst, wi)
	return wi
}

func w113WaitRunDone(t *testing.T, dir string, bound time.Duration) {
	t.Helper()
	waitUntil(t, bound, "run never completed at "+dir, func() bool {
		return boundaryStatus(t, dir) == "done"
	})
}

func w113MappedPair(t *testing.T, d *w113Daemon, wiA, wiB, wsA, wsB string) {
	t.Helper()
	w113Claimed(t, d, wiA, "e2e", wsA)
	w113Claimed(t, d, wiB, "acme-ops", wsB)
}

// w113Claimed waits until the ticket's run is open, then checks where it went.
func w113Claimed(t *testing.T, d *w113Daemon, wi, project, ws string) {
	t.Helper()
	dir := w113RunDir(d, wi)
	waitUntil(t, 90*time.Second, "run never opened for "+wi, func() bool { return boundaryStatus(t, dir) != "" })
	w113CheckRoute(t, d, wi, project, ws)
}

// The run's project alone cannot prove which workspace actually received the wake.
func w113CheckRoute(t *testing.T, d *w113Daemon, wi, project, ws string) {
	t.Helper()
	dir := w113RunDir(d, wi)
	var run struct {
		WI   string
		Lane struct{ Project string }
	}
	b, err := os.ReadFile(filepath.Join(dir, "run.json"))
	if err != nil || json.Unmarshal(b, &run) != nil || run.WI != wi || run.Lane.Project != project {
		t.Fatalf("run for %s/%s: %+v (%v)", project, wi, run, err)
	}
	if home, err := os.Readlink(dir); err != nil || filepath.Dir(home) != filepath.Join(ws, "capsules") || !strings.HasPrefix(filepath.Base(home), project+"-") {
		t.Fatalf("capsule of %s is %q, want it in %s (%v)", wi, home, ws, err)
	}
	waitUntil(t, 30*time.Second, fmt.Sprintf("no %s butler wake for %s in %s", project, wi, ws), func() bool {
		return w113Woken(t, d, wi, project, ws)
	})
}

// w113Woken reports whether the ticket's butler was woken; one of another project, connection or directory fails.
func w113Woken(t *testing.T, d *w113Daemon, wi, project, ws string) bool {
	t.Helper()
	root := filepath.Join(d.dataDir, "station", "sessions")
	found := false
	for _, id := range w113TopLevel(t, root) {
		if strings.HasPrefix(id, ".") { // A session being made: renamed into place once it is whole.
			continue
		}
		var meta struct {
			Cwd    string
			Butler struct{ Cell, Project string }
		}
		b, err := os.ReadFile(filepath.Join(root, id, "meta.json"))
		if err != nil || json.Unmarshal(b, &meta) != nil {
			t.Fatalf("session %s metadata: %v", id, err)
		}
		if meta.Butler.Project == "" {
			continue
		}
		b, err = os.ReadFile(filepath.Join(root, id, "history.jsonl"))
		if os.IsNotExist(err) { // A mapped project can be idle.
			continue
		}
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(b), "# "+wi+" — ") {
			if meta.Butler.Project != project || meta.Butler.Cell != "default" || meta.Cwd != ws {
				t.Fatalf("%s reached %+v, want default/%s at %s", wi, meta, project, ws)
			}
			found = true
		}
	}
	return found
}

// w113NewWI files one vehicle-lane execution ticket in the given project
// and scripts its agent with the given plan actions.
func w113NewWI(t *testing.T, inst *v1Install, project, goal string, actions []map[string]any) string {
	t.Helper()
	raw, err := inst.client.CreateWorkItem(aihubclient.CreateWorkItemRequest{
		Project:    project,
		Goal:       goal,
		Content:    strPtr(v1AcceptanceContent),
		BundleName: strPtr(vehicleLane),
		Attrs:      nil,
	})
	if err != nil {
		t.Fatalf("create work item in %s: %v", project, err)
	}
	raw = handOver(t, inst.client, raw)
	var wi struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &wi); err != nil {
		t.Fatalf("create work item answer: %v (%s)", err, raw)
	}
	inst.setPlan(t, wi.ID, actions)
	inst.trackWI(wi.ID)
	return wi.ID
}

// w113EnsureProject creates the project if it is not there yet.
func w113EnsureProject(t *testing.T, inst *v1Install, name string) {
	t.Helper()
	if _, err := inst.client.CreateProject(aihubclient.ProjectCreateRequest{
		Name: name, Description: "w113 scratch project",
	}); err != nil {
		t.Fatalf("create project %s: %v", name, err)
	}
}

// w113TopLevel lists the entry names of dir.
func w113TopLevel(t *testing.T, dir string) []string {
	t.Helper()
	ents, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("read %s: %v", dir, err)
	}
	var names []string
	for _, e := range ents {
		names = append(names, e.Name())
	}
	return names
}

// w113WaitCapsule polls until the capsule dir exists.
func w113WaitCapsule(t *testing.T, capDir string, bound time.Duration) {
	t.Helper()
	waitUntil(t, bound, fmt.Sprintf("capsule never materialized at %s", capDir), func() bool {
		_, err := os.Stat(capDir)
		return err == nil
	})
}

// ---------------------------------------------------------------------------
// Doctor --json decoding (the minimum shape the spec pins).
// ---------------------------------------------------------------------------

// w113DoctorCheck is one check record of `pf --json doctor`.
type w113DoctorCheck struct {
	Name   string `json:"name"`
	Status string `json:"status"`
	Detail string `json:"detail"`
}

// w113DoctorDoc is the minimum --json document shape.
type w113DoctorDoc struct {
	OK     bool              `json:"ok"`
	Checks []w113DoctorCheck `json:"checks"`
}

// w113DoctorJSON extracts and decodes the doctor JSON document from the
// CLI's combined output (tolerating surrounding text), failing the test
// when no document decodes.
func w113DoctorJSON(t *testing.T, out string) *w113DoctorDoc {
	t.Helper()
	s := w113JSONDocOf(out)
	var doc w113DoctorDoc
	if err := json.Unmarshal([]byte(s), &doc); err != nil {
		t.Fatalf("doctor --json output is not the pinned {ok, checks} shape: %v (output %q)", err, out)
	}
	return &doc
}

// w113FailingCheck returns the first failing check whose name+detail
// contains any of the needles (case-insensitive); nil when none does.
func w113FailingCheck(doc *w113DoctorDoc, needles ...string) *w113DoctorCheck {
	for i := range doc.Checks {
		c := &doc.Checks[i]
		if c.Status != "fail" {
			continue
		}
		hay := strings.ToLower(c.Name + " " + c.Detail)
		for _, n := range needles {
			if strings.Contains(hay, strings.ToLower(n)) {
				return c
			}
		}
	}
	return nil
}

// w113JSONDocOf trims surrounding text off a CLI --json output.
func w113JSONDocOf(s string) string {
	s = strings.TrimSpace(s)
	if i := strings.Index(s, "{"); i > 0 {
		s = s[i:]
	}
	if j := strings.LastIndex(s, "}"); j >= 0 {
		s = s[:j+1]
	}
	return s
}

// ---------------------------------------------------------------------------
// S01 — Mapping loads for CLI and daemon: ~ expanded, absolute keys.
// ---------------------------------------------------------------------------

func TestMappingTildeExpansionAndRouting(t *testing.T) {
	inst := newV1Install(t)
	w113EnsureProject(t, inst, "acme-ops")

	home := t.TempDir()
	tildeWS := filepath.Join(home, "w113home")
	if err := os.MkdirAll(tildeWS, 0o755); err != nil {
		t.Fatal(err)
	}
	absWS := t.TempDir()
	cfg := w113ConfigFile(t, filepath.Join(t.TempDir(), "config.toml"),
		inst.url, inst.adminKey, "", []w113WS{{key: absWS, projects: []string{"acme-ops"}}})
	// The settings writer expands ~ in its own HOME. Preserve the literal key for both readers.
	fixtureRawConfig(t, cfg, w3Text(t, cfg)+`
[workspace."~/w113home"]
name = "w113home"
[workspace."~/w113home".project.e2e]
hub = "default"
`)

	d := w113SessionDaemon(t, inst, w113DOptConfig(cfg), w113DOptHome(home))
	d.start()
	defer d.stop()

	wiA := w113SessionWI(t, inst, "e2e", "w113 tilde-keyed workspace claim", envelopeVehicle())
	wiB := w113SessionWI(t, inst, "acme-ops", "w113 absolute-keyed workspace claim", envelopeVehicle())
	env := w113Env{home: home, config: cfg, socket: d.sock, noConn: true}
	w113PfWant(t, inst, -1, env, "submit", wiA)
	w113PfWant(t, inst, -1, env, "submit", wiB)

	w113MappedPair(t, d, wiA, wiB, tildeWS, absWS)

	// The host projection names both workspaces; a ticket's own verbs need no project.
	host := w113PfWant(t, inst, -1, env, "watch", "--host")
	for _, ws := range []string{tildeWS, absWS} {
		if !strings.Contains(host, ws) {
			t.Fatalf("pf watch --host does not name %s: %q", ws, host)
		}
	}
	w113PfWant(t, inst, -1, env, "watch", wiA, "--once")
}

// ---------------------------------------------------------------------------
// S02 — Relative and trailing-separator workspace keys are load errors.
// ---------------------------------------------------------------------------

// TestMappingInvalidKeysRejected pins the key-normalization half of
// criterion #1 (relative keys and trailing path separators are load
// errors, not silently normalized) for BOTH readers: the CLI and the
// daemon. Each fixture carries one VALID section first so a pre-change
// flat-parse error names the first section line, never the offending
// key — the red is genuinely about the new key validation.
func TestMappingInvalidKeysRejected(t *testing.T) {
	inst := &v1Install{pfPath: filepath.Join(v1Bins(t), "pf")}
	goodWS := t.TempDir()
	cases := []struct {
		name string
		key  string
		want string // the offending-key text the error must name
	}{
		{"relative key", "rel/w113rel", "w113rel"},
		{"trailing separator", t.TempDir() + "/w113trail/", "w113trail"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			cfg := w113InvalidMapping(t,
				w113WS{key: goodWS, projects: []string{"e2e"}},
				w113WS{key: c.key, projects: []string{"acme-ops"}})
			// CLI reader.
			out, code := w113Pf(t, inst, w113Env{config: cfg, noConn: true}, "queue")
			if code != 1 {
				t.Fatalf("pf queue on invalid key %q: exit %d, want 1 (output %q)", c.key, code, out)
			}
			if !strings.Contains(out, c.want) {
				t.Fatalf("pf queue on invalid key %q: error does not name the offending key %q (output %q)", c.key, c.want, out)
			}
			// Daemon reader.
			d := w113NewDaemon(t, nil, w113DOptConfig(cfg))
			served, doutput, dcode := d.boot(30 * time.Second)
			if served {
				d.stop()
				t.Fatalf("daemon started on invalid workspace key %q", c.key)
			}
			if dcode != refusedStartCode() {
				t.Fatalf("daemon on invalid key %q: exit %d, want %d (output %q)", c.key, dcode, refusedStartCode(), doutput)
			}
			if !strings.Contains(doutput, c.want) {
				t.Fatalf("daemon on invalid key %q: error does not name the offending key %q (output %q)", c.key, c.want, doutput)
			}
			if d.socketExists() {
				t.Fatalf("daemon on invalid key %q still created its socket", c.key)
			}
		})
	}
}

// ---------------------------------------------------------------------------
// S03 — Old-shape config (flat project key) refused everywhere.
// ---------------------------------------------------------------------------

func w113FlatProject(t *testing.T, inst *v1Install) string {
	t.Helper()
	return fixtureRawConfig(t, "", "project = \"e2e\"\n[hub.default]\nserver = "+strconv.Quote(inst.url)+"\napi_key = \"w113key\"\nuser_id = \"usr_root\"\n")
}

// TestOldShapeConfigRefusedEverywhere pins criterion #2: a config
// carrying the flat `project` key is refused by every pf command and
// the daemon as an unknown top-level key (naming the key and the file).
func TestOldShapeConfigRefusedEverywhere(t *testing.T) {
	inst := newV1Install(t)
	cfgPath := w113FlatProject(t, inst)
	assertRefused := func(what, out string, code, want int) {
		t.Helper()
		if code != want {
			t.Fatalf("%s on old-shape config: exit %d, want %d (output %q)", what, code, want, out)
		}
		for _, tok := range []string{`unknown key "project" in ` + cfgPath} {
			if !strings.Contains(out, tok) {
				t.Fatalf("%s on old-shape config: error misses the %q guidance token (output %q)", what, tok, out)
			}
		}
	}
	// The CLI readers.
	out, code := w113Pf(t, inst, w113Env{config: cfgPath}, "queue")
	assertRefused("pf queue", out, code, 1)
	out, code = w113Pf(t, inst, w113Env{config: cfgPath},
		"remember", "--type", "experience.debug", "w113 old-shape memory")
	assertRefused("pf remember", out, code, 1)
	out, code = w113Pf(t, inst, w113Env{config: cfgPath}, "recall", "w113 query")
	assertRefused("pf recall", out, code, 1)
	// The daemon reader.
	d := w113NewDaemon(t, nil, w113DOptConfig(cfgPath))
	served, doutput, dcode := d.boot(30 * time.Second)
	if served {
		d.stop()
		t.Fatal("daemon started on an old-shape config")
	}
	assertRefused("pf daemon", doutput, dcode, refusedStartCode())
	if d.socketExists() {
		t.Fatal("daemon on an old-shape config still created its socket")
	}
}

// ---------------------------------------------------------------------------
// S09 — daemon --config default = standard config.toml location; explicit
// --config overrides.
// ---------------------------------------------------------------------------

// TestDaemonDefaultConfigLocation pins criterion #6: the daemon
// with no --config loads the mapping from the standard XDG config.toml
// location (and routes claims by it), and an explicit --config naming a
// different mapping overrides the default.
func TestDaemonDefaultConfigLocation(t *testing.T) {
	inst := newV1Install(t)
	home := t.TempDir()
	defaultWS := filepath.Join(home, "w113default")
	if err := os.MkdirAll(defaultWS, 0o755); err != nil {
		t.Fatal(err)
	}
	std := fixtureConfigPath(home)
	w113ConfigFile(t, std, inst.url, inst.adminKey, "",
		[]w113WS{{key: defaultWS, projects: []string{"e2e"}}})

	d := w113SessionDaemon(t, inst, w113DOptHome(home)) // NO --config
	d.start()
	wiA := w113SessionWI(t, inst, "e2e", "w113 default-config-location claim", envelopeVehicle())
	d.pfWant(inst, 0, "submit", wiA)
	w113Claimed(t, d, wiA, "e2e", defaultWS)
	d.stop()

	// The override: an explicit --config with a different mapping wins
	// over the standard location.
	otherWS := t.TempDir()
	cfg2 := w113ConfigFile(t, filepath.Join(t.TempDir(), "config.toml"),
		inst.url, inst.adminKey, "",
		[]w113WS{{key: otherWS, projects: []string{"e2e"}}})
	d2 := w113SessionDaemon(t, inst, w113DOptHome(home), w113DOptConfig(cfg2),
		w113DOptSock(d.sock), w113DOptDataDir(d.dataDir))
	d2.start()
	defer d2.stop()
	wiB := w113SessionWI(t, inst, "e2e", "w113 explicit-config-override claim", envelopeVehicle())
	d2.pfWant(inst, 0, "submit", wiB)
	w113Claimed(t, d2, wiB, "e2e", otherWS)
}

// ---------------------------------------------------------------------------
// S10 — zero [workspace] sections: daemon refuses startup with
// guidance, before listening.
// ---------------------------------------------------------------------------

// TestDaemonNoMappingRefusesStartup (renamed in meaning by the
// single-host multi-AIHub work, spec requirement "A Cell with no workspace
// MUST load"): a config with a complete connection and zero [workspace]
// sections does not refuse startup — the Host serves, the default Cell's
// data plane works, and its execution plane is closed with the reason on
// GET /status (submits are refused naming it).
func TestDaemonNoMappingRefusesStartup(t *testing.T) {
	cfg := w113ConfigFile(t, filepath.Join(t.TempDir(), "config.toml"),
		"http://127.0.0.1:1", "w113key", "", nil)
	d := w113NewDaemon(t, nil, w113DOptConfig(cfg))
	d.start()
	defer d.stop()
	raw, err := engineStatusRaw(d.sock, 120*time.Second)
	if err != nil || !strings.Contains(string(raw), "no workspace configured") {
		t.Fatalf("the mapping-less Host must serve with its execution plane closed: %v %s", err, raw)
	}
}

// ---------------------------------------------------------------------------
// S11 — every mapped workspace validated at launch.
// ---------------------------------------------------------------------------

// TestDaemonValidatesAllMappedWorkspaces pins the first half of
// criterion #8: startup fails naming a mapped workspace whose directory
// is missing on disk. (The "daemon writes only capsules/ inside each"
// half is asserted live in S01/S12 after real claims.)
func TestDaemonValidatesAllMappedWorkspaces(t *testing.T) {
	existing := t.TempDir()
	missing := filepath.Join(t.TempDir(), "w113gone")
	cfg := w113ConfigFile(t, filepath.Join(t.TempDir(), "config.toml"),
		"http://127.0.0.1:1", "w113key", "",
		[]w113WS{
			{key: existing, projects: []string{"e2e"}},
			{key: missing, projects: []string{"acme-ops"}},
		})
	d := w113NewDaemon(t, nil, w113DOptConfig(cfg))
	served, output, code := d.boot(30 * time.Second)
	if served {
		d.stop()
		t.Fatalf("daemon started with a missing mapped workspace %s", missing)
	}
	if code != refusedStartCode() {
		t.Fatalf("daemon with missing workspace: exit %d, want %d (output %q)", code, refusedStartCode(), output)
	}
	if !strings.Contains(output, "w113gone") {
		t.Fatalf("daemon with missing workspace: refusal does not name it (output %q)", output)
	}
	if d.socketExists() {
		t.Fatal("daemon with a missing workspace still created its socket")
	}
}

// ---------------------------------------------------------------------------
// S13 — unmapped project claim refused loudly, before any side effect.
// ---------------------------------------------------------------------------

// TestUnmappedProjectClaimRefused : a claim for a work item whose project exists on aihub but is NOT in
// the machine's mapping is rejected with an error naming the project
// and pointing at the mapping / `pf doctor`, BEFORE any capsule is
// created and before the aihub-side claim state changes.
func TestUnmappedProjectClaimRefused(t *testing.T) {
	inst := newV1Install(t)
	w113EnsureProject(t, inst, "ghostproj") // exists on aihub, deliberately unmapped
	wsA := filepath.Join(t.TempDir(), "w113wsA")
	if err := os.MkdirAll(wsA, 0o755); err != nil {
		t.Fatal(err)
	}
	cfg := w113ConfigFile(t, filepath.Join(t.TempDir(), "config.toml"),
		inst.url, inst.adminKey, "",
		[]w113WS{{key: wsA, projects: []string{"e2e"}}})
	d := w113NewDaemon(t, inst, w113DOptConfig(cfg))
	d.start()
	defer d.stop()

	wi := w113NewWI(t, inst, "ghostproj", "w113 unmapped-project claim refusal", envelopeVehicle())
	before := inst.wiStatus(t, wi)
	for _, argv := range [][]string{
		{"submit", wi},
	} {
		out, code := d.pf(inst, argv...)
		if code != 1 {
			t.Fatalf("pf %v: exit %d, want 1 (output %q)", argv, code, out)
		}
		if !strings.Contains(out, "ghostproj") {
			t.Fatalf("pf %v: rejection does not name the unmapped project (output %q)", argv, out)
		}
		if !strings.Contains(out, "doctor") && !strings.Contains(out, "[workspace") && !strings.Contains(out, "mapping") {
			t.Fatalf("pf %v: rejection does not point at the mapping (output %q)", argv, out)
		}
	}
	// No capsule was created for the unmapped project anywhere.
	if _, err := os.Stat(w113RunDir(d, wi)); !os.IsNotExist(err) {
		t.Fatalf("expected no capsule for unmapped project ghostproj: %v", err)
	}
	w113EmptyWorkspace(t, wsA)
	// The server-side claim state is unchanged.
	if after := inst.wiStatus(t, wi); after != before {
		t.Fatalf("aihub-side status of %s changed under the refused claim: %q -> %q", wi, before, after)
	}
}

// ---------------------------------------------------------------------------
// S14 — in-flight capsules keep their homes across a crash-restart.
// ---------------------------------------------------------------------------

func w113EmptyWorkspace(t *testing.T, ws string) {
	t.Helper()
	w113WorkspaceHolds(t, ws)
}

func w113WorkspaceHolds(t *testing.T, ws string, capsules ...string) {
	t.Helper()
	// The host's workflows are in its data dir: nothing is installed in a workspace.
	if got := w113TopLevel(t, ws); len(got) != 1 || got[0] != "capsules" {
		t.Fatalf("workspace %s top level = %v, want [capsules]", ws, got)
	}
	if got := w113TopLevel(t, filepath.Join(ws, "capsules")); !slices.Equal(got, capsules) {
		t.Fatalf("workspace %s holds the capsules %v, want %v", ws, got, capsules)
	}
}

func w113CrashFix(t *testing.T, inst *v1Install, d *w113Daemon, project, goal string) (string, int) {
	t.Helper()
	d.start()
	wi := w113SessionWI(t, inst, project, goal, []map[string]any{
		{"do": "envelope", "id": "fix", "outcome": "completed", "ms": 4000},
		{"do": "envelope", "id": "fix", "outcome": "completed"},
		{"do": "envelope", "id": "review", "outcome": "completed"},
	})
	t.Cleanup(func() { killOrphans(wi) })
	d.pfWant(inst, 0, "submit", wi)
	dir := w113RunDir(d, wi)
	w113WaitCapsule(t, dir, 60*time.Second)
	waitUntil(t, 60*time.Second, "fix did not start a process", func() bool {
		r := lifecycleState(t, dir)
		return r.WI == wi && r.Step == "fix" && r.Status == "active" && r.Awaiting == "session" && r.Session != "" && len(lifecycleSpawns(t, dir)) > 0
	})
	pid := recoveryPID(t, dir, wi)
	if err := os.WriteFile(filepath.Join(dir, "w113-marker.txt"), []byte("in flight\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if !v26bAlive(pid) {
		t.Fatalf("fix exited before crash (pid %d)", pid)
	}
	d.crash()
	return wi, pid
}

func w113CheckHome(t *testing.T, dir, wi string, pid int) {
	t.Helper()
	want := []string{".claims", ".members", ".submitted", wi}
	if got := w113TopLevel(t, filepath.Dir(dir)); !slices.Equal(got, want) {
		t.Fatalf("capsules dir holds %v, want %v", got, want)
	}
	if left := w113TopLevel(t, filepath.Join(filepath.Dir(dir), ".submitted")); len(left) != 0 {
		t.Fatalf("submissions outlived their runs: %v", left)
	}
	w113CheckScene(t, dir, wi, pid)
}

func w113CheckScene(t *testing.T, dir, wi string, pid int) {
	t.Helper()
	if raw, err := os.ReadFile(filepath.Join(dir, "w113-marker.txt")); err != nil || string(raw) != "in flight\n" {
		t.Fatalf("marker file lost or changed: %q, %v", raw, err)
	}
	if r := lifecycleState(t, dir); r.WI != wi {
		t.Fatalf("wrong work item in %s: %+v", dir, r)
	}
	if v26bAlive(pid) {
		t.Fatalf("orphan fix survived recovery (pid %d)", pid)
	}
	for _, row := range lifecycleLedger(t, dir) {
		if row.Change.Kind == "step.ended" && row.Change.Cause == "station_restart" {
			return
		}
	}
	t.Fatal("missing interrupted step in ledger")
}

func TestInflightCapsulesKeepHomesAcrossRestart(t *testing.T) { // suite: kill9
	inst := newV1Install(t)
	wsA := filepath.Join(t.TempDir(), "w113wsA")
	if err := os.MkdirAll(wsA, 0o755); err != nil {
		t.Fatal(err)
	}
	cfg := w113ConfigFile(t, filepath.Join(t.TempDir(), "config.toml"),
		inst.url, inst.adminKey, "",
		[]w113WS{{key: wsA, projects: []string{"e2e"}}})
	sock := filepath.Join(shortTmp(t, "w113sock"), "d.sock")
	dataDir := t.TempDir()

	d := w113SessionDaemon(t, inst,
		w113DOptConfig(cfg), w113DOptSock(sock), w113DOptDataDir(dataDir))
	d.workspace = wsA
	wi, pid := w113CrashFix(t, inst, d, "e2e", "w113 in-flight capsule keeps its home")
	capDir := w113RunDir(d, wi)

	// Restart on the SAME socket/data/mapping/machine: recovery must
	// find the capsule in place and finish the workflow.
	d2 := w113SessionDaemon(t, inst,
		w113DOptConfig(cfg), w113DOptSock(sock), w113DOptDataDir(dataDir))
	d2.workspace = wsA
	d2.start()
	defer d2.stop()
	w113WaitRunDone(t, capDir, 180*time.Second)
	inst.waitWIStatus(t, wi, "done", 60*time.Second)
	w113CheckHome(t, capDir, wi, pid)
	lifecycleHandoffs(t, capDir)
	w113CheckRoute(t, d2, wi, "e2e", wsA)
}

// ---------------------------------------------------------------------------
// S15 — unmapped mid-flight WI fails loudly; the capsule is not
// relocated.
// ---------------------------------------------------------------------------

func TestUnmappedMidflightWIBlocksThenResumes(t *testing.T) {
	inst := newV1Install(t)
	w113EnsureProject(t, inst, "acme-ops")
	wsA := filepath.Join(t.TempDir(), "w113wsA")
	wsX := filepath.Join(t.TempDir(), "w113wsX")
	for _, ws := range []string{wsA, wsX} {
		if err := os.MkdirAll(ws, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	fullCfgPath := filepath.Join(t.TempDir(), "config.toml")
	w113ConfigFile(t, fullCfgPath, inst.url, inst.adminKey, "",
		[]w113WS{
			{key: wsA, projects: []string{"e2e"}},
			{key: wsX, projects: []string{"acme-ops"}},
		})
	sock := filepath.Join(shortTmp(t, "w113sock"), "d.sock")
	dataDir := t.TempDir()

	d := w113SessionDaemon(t, inst,
		w113DOptConfig(fullCfgPath), w113DOptSock(sock), w113DOptDataDir(dataDir))
	wi, pid := w113CrashFix(t, inst, d, "acme-ops", "w113 unmapped mid-flight work item")
	capX := w113RunDir(d, wi)

	// The operator rewrote the config WITHOUT wsX's mapping (the failed
	// re-add): the daemon still starts and blocks that work item alone.
	section := map[string]string{"workspace": wsX}
	original, cas := fixtureSection(t, fullCfgPath, section)
	if err := fixtureUpdate(t, fullCfgPath, section, nil, cas); err != nil {
		t.Fatal(err)
	}
	d2 := w113SessionDaemon(t, inst,
		w113DOptConfig(fullCfgPath), w113DOptSock(sock), w113DOptDataDir(dataDir))
	served, output, _ := d2.boot(30 * time.Second)
	if !served {
		t.Fatalf("an unmapped mid-flight project must not stop the daemon: %s", output)
	}
	inst.waitWIStatus(t, wi, "parked", 60*time.Second)
	const reason = "Project acme-ops is not mapped on this machine"
	if !strings.Contains(wiRawWithEvents(t, inst, wi), reason) {
		t.Fatalf("park event missing mapping reason %q", reason)
	}
	waitUntil(t, 20*time.Second, "the unmapped WI is still held by the daemon", func() bool {
		st, _, err := engineStatus(d2.sock)
		return err == nil && len(st.Jobs) == 0 && inst.sessionOf(t, wi).Fingerprint == "" && !v26bAlive(pid)
	})
	// Relinquishing the claim quarantines the old checkout beside where it was, in a workspace no project maps now.
	name := wiPathName(t, inst, wi)
	copies := asideScenes(t, filepath.Join(wsX, "capsules", name))
	if len(copies) != 1 {
		t.Fatalf("quarantined runs: %v", copies)
	}
	parked := copies[0]
	if r := lifecycleState(t, parked); r.Status != "needs_owner" || r.Session != "" {
		t.Fatalf("unmapped run: %+v", r)
	}
	w113CheckScene(t, parked, wi, pid)
	ledger := lifecycleLedger(t, parked)
	last := ledger[len(ledger)-1].Change
	if last.Kind != "decision" || last.Action != "park" || last.Why != reason {
		t.Fatalf("unexpected park decision: %+v", last)
	}
	w113EmptyWorkspace(t, wsA)
	w113WorkspaceHolds(t, wsX, filepath.Base(parked))

	// The operator restores the mapping and the human resumes: the work
	// item is re-claimed under its project's workspace and finishes.
	d2.stop()
	absent, cas := fixtureSection(t, fullCfgPath, section)
	if absent != nil {
		t.Fatal("removed workspace still registered")
	}
	if err := fixtureUpdate(t, fullCfgPath, section, original, cas); err != nil {
		t.Fatal(err)
	}
	d3 := w113SessionDaemon(t, inst,
		w113DOptConfig(fullCfgPath), w113DOptSock(sock), w113DOptDataDir(dataDir))
	d3.start()
	defer d3.stop()
	if out := d3.pfWant(inst, 0, "answer", wi, "--text", "continue"); !strings.Contains(out, "message") {
		t.Fatalf("answer: %q", out)
	}
	inst.waitWIStatus(t, wi, "done", 180*time.Second)
	if status := boundaryStatus(t, capX); status != "done" {
		t.Fatalf("resumed run: %s", status)
	}
	want := []string{".claims", ".members", ".submitted", wi}
	if got := w113TopLevel(t, filepath.Dir(capX)); !slices.Equal(got, want) {
		t.Fatalf("unexpected checkouts after reclaim: %v, want %v", got, want)
	}
	w113EmptyWorkspace(t, wsA)
	w113WorkspaceHolds(t, wsX, name, filepath.Base(parked))
	lifecycleHandoffs(t, capX)
	w113CheckRoute(t, d3, wi, "acme-ops", wsX)
}

// ---------------------------------------------------------------------------
// S17 — placement verbs without --project fail with mapping guidance.
// ---------------------------------------------------------------------------

// TestPlacementVerbsRequireProject : every
// placement verb without --project fails stating --project is required.
// `pf file create` also points at the mapping (`[workspace]` sections /
// `pf doctor`); the remember / recall required-error carries no mapping
// mention (the mapping check runs on a given --project, S18).
func TestPlacementVerbsRequireProject(t *testing.T) {
	inst := newV1Install(t)
	ws := t.TempDir()
	cfg := w113ConfigFile(t, filepath.Join(t.TempDir(), "config.toml"),
		inst.url, inst.adminKey, "",
		[]w113WS{{key: ws, projects: []string{"e2e"}}})
	out, code := w113Pf(t, inst, w113Env{config: cfg}, "file", "create", "--goal", "w113 no project")
	if code != 1 {
		t.Fatalf("pf file create: exit %d, want 1 (output %q)", code, out)
	}
	if !strings.Contains(out, "project") || !strings.Contains(out, "required") {
		t.Fatalf("pf file create: error does not state --project is required (output %q)", out)
	}
	if !strings.Contains(out, "[workspace") && !strings.Contains(out, "doctor") && !strings.Contains(out, "mapping") {
		t.Fatalf("pf file create: error does not point at the mapping (output %q)", out)
	}
	for _, argv := range [][]string{
		{"remember", "--type", "experience.debug", "w113 no project memory"},
		{"recall", "w113 no project query"},
	} {
		out, code := w113Pf(t, inst, w113Env{config: cfg}, argv...)
		if code != 1 {
			t.Fatalf("pf %v: exit %d, want 1 (output %q)", argv, code, out)
		}
		if !strings.Contains(out, "project") || !strings.Contains(out, "required") {
			t.Fatalf("pf %v: error does not state --project is required (output %q)", argv, out)
		}
	}
}

// ---------------------------------------------------------------------------
// S18 — placement verbs validate --project against the mapping;
// WI-anchored verbs unchanged.
// ---------------------------------------------------------------------------

// TestPlacementVerbsValidateProject : placement
// verbs with an unmapped --project fail with a naming error; with a
// mapped --project they succeed. (The WI-anchored-verbs half lives in
// S12's observe check.)
func TestPlacementVerbsValidateProject(t *testing.T) {
	inst := newV1Install(t)
	ws := t.TempDir()
	cfg := w113ConfigFile(t, filepath.Join(t.TempDir(), "config.toml"),
		inst.url, inst.adminKey, "",
		[]w113WS{{key: ws, projects: []string{"e2e"}}})

	// Unmapped: every placement verb (file create, remember, recall —
	// repo review 2026-10-16 D-5; the owner superseded the 2026-10-13
	// C15 "not mapping-restricted" ruling on 2026-10-16) fails naming the
	// project and the mapping requirement, even for an aihub-known project.
	w113EnsureProject(t, inst, "w113offmap")
	for _, argv := range [][]string{
		{"file", "create", "--project", "w113offmap", "--goal", "w113 unmapped placement"},
		{"remember", "--project", "w113offmap", "--type", "experience.debug", "w113 unmapped memory"},
		{"recall", "--project", "w113offmap", "w113 unmapped query"},
	} {
		out, code := w113Pf(t, inst, w113Env{config: cfg}, argv...)
		if code != 1 {
			t.Fatalf("pf %v (unmapped): exit %d, want 1 (output %q)", argv, code, out)
		}
		if !strings.Contains(out, "w113offmap") {
			t.Fatalf("pf %v (unmapped): error does not name the unmapped project (output %q)", argv, out)
		}
		if !strings.Contains(out, "[workspace") && !strings.Contains(out, "doctor") && !strings.Contains(out, "mapping") {
			t.Fatalf("pf %v (unmapped): error does not point at the mapping (output %q)", argv, out)
		}
	}

	// Mapped: each verb succeeds.
	out := w113PfWant(t, inst, -1, w113Env{config: cfg},
		"file", "create", "--project", "e2e", "--goal", "w113 mapped placement goal")
	if !strings.Contains(out, "w113 mapped placement goal") {
		t.Fatalf("pf file create (mapped): output does not carry the created item (output %q)", out)
	}
	w113PfWant(t, inst, -1, w113Env{config: cfg},
		"remember", "--project", "e2e", "--type", "experience.debug", "w113 mapped memory")
	w113PfWant(t, inst, -1, w113Env{config: cfg},
		"recall", "--project", "e2e", "w113 mapped query")
}

// ---------------------------------------------------------------------------
// S19 — queue without --project: one merged presentation, per-row
// project identity.
// ---------------------------------------------------------------------------

// TestQueueMergedAllMapped :
// `pf queue` without --project lists work items from ALL mapped
// projects in one merged presentation with each row's project
// identifiable, and `pf --json queue` emits one merged items array in
// which every record carries its project.
func TestQueueMergedAllMapped(t *testing.T) {
	inst := newV1Install(t)
	w113EnsureProject(t, inst, "acme-ops")
	ws := t.TempDir()
	cfg := w113ConfigFile(t, filepath.Join(t.TempDir(), "config.toml"),
		inst.url, inst.adminKey, "",
		[]w113WS{{key: ws, projects: []string{"e2e", "acme-ops"}}})
	goalA := "w113 merged queue presentation alpha"
	goalB := "w113 merged queue presentation beta"
	w113NewWI(t, inst, "e2e", goalA, nil)
	w113NewWI(t, inst, "acme-ops", goalB, nil)

	out := w113PfWant(t, inst, -1, w113Env{config: cfg}, "queue")
	for _, tok := range []string{goalA, goalB, "e2e", "acme-ops"} {
		if !strings.Contains(out, tok) {
			t.Fatalf("pf queue (all mapped) output misses %q — the merged presentation must identify each row's project: %q", tok, out)
		}
	}

	jout := w113PfWant(t, inst, -1, w113Env{config: cfg, json: true}, "queue")
	type w113Item struct {
		Project string `json:"project"`
	}
	var items []w113Item
	var wrapper struct {
		Items []w113Item `json:"items"`
	}
	if err := json.Unmarshal([]byte(w113JSONDocOf(jout)), &wrapper); err == nil && len(wrapper.Items) > 0 {
		items = wrapper.Items
	} else {
		var bare []w113Item
		if err := json.Unmarshal([]byte(w113JSONDocOf(jout)), &bare); err == nil && len(bare) > 0 {
			items = bare
		}
	}
	if len(items) < 2 {
		t.Fatalf("pf --json queue (all mapped) emitted %d item(s), want the merged items of both projects (output %q)", len(items), jout)
	}
	seen := map[string]bool{}
	for _, it := range items {
		if it.Project == "" {
			t.Fatalf("a merged queue item record carries no project identity (output %q)", jout)
		}
		seen[it.Project] = true
	}
	if !seen["e2e"] || !seen["acme-ops"] {
		t.Fatalf("the merged queue items do not cover all mapped projects (seen %v, output %q)", seen, jout)
	}
}

// ---------------------------------------------------------------------------
// S20 — queue --project passes through unvalidated.
// ---------------------------------------------------------------------------

// TestQueueProjectPassThrough pins the second half of the criterion:
// `pf queue --project X` passes X to aihub unvalidated (mapped or
// not) — the mapping governs placement, not knowledge. The flag-only
// half (no config in play) is the kept face, green before AND after;
// the config-bearing half is the new bar.
func TestQueueProjectPassThrough(t *testing.T) {
	inst := newV1Install(t)
	w113EnsureProject(t, inst, "extraproj")
	goal := "w113 pass-through extraproj item"
	w113NewWI(t, inst, "extraproj", goal, nil)

	// Kept face: no config, pure flag+env — works before and after.
	out := w113PfWant(t, inst, -1, w113Env{}, "queue", "--project", "extraproj")
	if !strings.Contains(out, goal) {
		t.Fatalf("pf queue --project extraproj (no config): the project's items are not shown (output %q)", out)
	}
	// A project aihub itself does not know: aihub's own answer is
	// surfaced — never a local mapping rejection.
	out2, code2 := w113Pf(t, inst, w113Env{}, "queue", "--project", "w113nothere")
	if code2 != 0 && code2 != 1 {
		t.Fatalf("pf queue --project w113nothere: exit %d, want aihub's own answer (0 or 1; output %q)", code2, out2)
	}
	for _, tok := range []string{"[workspace", "doctor", "mapping"} {
		if strings.Contains(out2, tok) {
			t.Fatalf("pf queue --project w113nothere: local mapping rejection surfaced for a read-only query (token %q, output %q)", tok, out2)
		}
	}

	// New bar: with a mapping-bearing config, an unmapped --project
	// still passes through unvalidated.
	ws := t.TempDir()
	cfg := w113ConfigFile(t, filepath.Join(t.TempDir(), "config.toml"),
		inst.url, inst.adminKey, "",
		[]w113WS{{key: ws, projects: []string{"e2e"}}})
	out3 := w113PfWant(t, inst, -1, w113Env{config: cfg}, "queue", "--project", "extraproj")
	if !strings.Contains(out3, goal) {
		t.Fatalf("pf queue --project extraproj (mapping-bearing config): pass-through did not show the project's items (output %q)", out3)
	}
}

// ---------------------------------------------------------------------------
// S21 — queue without --project and without mapping fails loudly.
// ---------------------------------------------------------------------------

// TestQueueNoMappingFailsLoudly : `pf queue`
// without --project and without any mapping fails with guidance to add
// a mapping or pass --project — it does not silently list nothing.
func TestQueueNoMappingFailsLoudly(t *testing.T) {
	inst := &v1Install{pfPath: filepath.Join(v1Bins(t), "pf")}
	cfg := w113ConfigFile(t, filepath.Join(t.TempDir(), "config.toml"),
		"http://127.0.0.1:1", "w113key", "", nil)
	out, code := w113Pf(t, inst, w113Env{config: cfg, noConn: true}, "queue")
	if code != 1 {
		t.Fatalf("pf queue with no mapping: exit %d, want 1 (output %q)", code, out)
	}
	if !strings.Contains(out, "mapping") && !strings.Contains(out, "[workspace") && !strings.Contains(out, "doctor") {
		t.Fatalf("pf queue with no mapping: no guidance to add a mapping or pass --project (output %q)", out)
	}
}

// ---------------------------------------------------------------------------
// Auto-run must drain every mapped ready queue without individual submits.
// ---------------------------------------------------------------------------
func TestDrainIteratesAllMappedProjects(t *testing.T) {
	inst := newV1Install(t)
	w113EnsureProject(t, inst, "acme-ops")
	wsA := filepath.Join(t.TempDir(), "w113wsA")
	wsB := filepath.Join(t.TempDir(), "w113wsB")
	for _, ws := range []string{wsA, wsB} {
		if err := os.MkdirAll(ws, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	cfg := w113ConfigFile(t, filepath.Join(t.TempDir(), "config.toml"),
		inst.url, inst.adminKey, "",
		[]w113WS{
			{key: wsA, projects: []string{"e2e"}},
			{key: wsB, projects: []string{"acme-ops"}},
		})
	for _, project := range []string{"e2e", "acme-ops"} {
		fixtureProjectSettings(t, cfg, project, map[string]any{"butler": map[string]any{"auto_run": true}})
	}
	d := w113SessionDaemon(t, inst, w113DOptConfig(cfg))
	d.start()
	defer d.stop()

	// File after startup so its ready snapshot cannot stand in for live discovery.
	wiA := w113SessionWI(t, inst, "e2e", "w113 drain across workspaces alpha", envelopeVehicle())
	wiB := w113SessionWI(t, inst, "acme-ops", "w113 drain across workspaces beta", envelopeVehicle())
	w113MappedPair(t, d, wiA, wiB, wsA, wsB)
}

// ---------------------------------------------------------------------------
// S24 — doctor: healthy machine.
// ---------------------------------------------------------------------------

// TestDoctorHealthyMachine: healthy face:
// with a valid invertible mapping, a reachable aihub, a responding
// daemon socket and working auth, every check passes and the exit code
// is 0 (human and --json; the JSON emits ok=true with no failing
// check).
func TestDoctorHealthyMachine(t *testing.T) {
	inst := newV1Install(t)
	// pf is on the PATH the daemon and pf inherit (tools/install.sh's
	// layout): a step's `pf step …` resolves under the step PATH, which the
	// `daemon command path` row checks
	t.Setenv("PATH", filepath.Dir(inst.pfPath)+string(os.PathListSeparator)+os.Getenv("PATH"))
	ws := t.TempDir()
	cfgPath := filepath.Join(t.TempDir(), "config.toml")
	d := w113NewDaemon(t, inst, w113DOptConfig(cfgPath))
	models := []string{fixtureHostChain[0]}
	fixtureProjectSettings(t, cfgPath, "e2e", map[string]any{"memory_policy": map[string]any{"record": []string{"r"}}})
	project := map[string]any{"hub": "default"}
	fixtureConfig(t, cfgPath, map[string]any{"socket": d.sock, "default_models": models},
		map[string]map[string]any{"default": fixtureHub(inst.url, inst.adminKey)},
		map[string]map[string]any{ws: {"project": map[string]any{"e2e": project}}})
	d.start()
	defer d.stop()

	// a healthy machine's HOME names a default git identity (the
	// "git identity" row)
	home := w113IdentityHome(t)
	out := w113PfWant(t, inst, -1, w113Env{home: home, config: cfgPath}, "doctor")
	if out == "" {
		t.Fatal("pf doctor (healthy, human): no output")
	}
	jout := w113PfWant(t, inst, -1, w113Env{home: home, config: cfgPath, json: true}, "doctor")
	doc := w113DoctorJSON(t, jout)
	if !doc.OK {
		t.Fatalf("pf doctor --json (healthy): ok is false (checks %+v, output %q)", doc.Checks, jout)
	}
	// the step tiers catalog row is retired (it went with the capability tier)
	for _, c := range doc.Checks {
		if c.Name == "step tiers catalog" {
			t.Fatalf("pf doctor --json (healthy): the retired %q row is back (output %q)", c.Name, jout)
		}
	}
	for _, c := range doc.Checks {
		switch c.Name {
		case "claude statusline", "pi package",
			"claude install layout", "pi install layout", "v1 harness leftovers", "retired chat state":
			continue // the harness family: no harness in the scratch HOME
		case "harness diagram guidance", "harness concise guidance":
			continue // skip when no harness is installed, as here
		case "daemon supervision":
			// this test runs its daemon directly, not under
			// the tmux restart loop — a warn, never a fail
			if c.Status == "fail" {
				t.Fatalf("daemon supervision failed: %s", c.Detail)
			}
			continue
		case "disk watermark":
			// the row reads the real host's filesystem, so a
			// fuller host warns; only that watermark warn is tolerated
			if c.Status == "warn" && strings.Contains(c.Detail, "above the 70% watermark") {
				continue
			}
		}
		if c.Status != "pass" {
			t.Fatalf("pf doctor --json (healthy): check %q is %q, want pass (output %q)", c.Name, c.Status, jout)
		}
	}
}

// ---------------------------------------------------------------------------
// S33 — the vNext design docs describe the mapping as the current
// contract.
// ---------------------------------------------------------------------------

// TestDesignDocsTeachMappingContract automated
// floor: the live design docs — reference.md (the current-system
// reference) and 08-capsule-base-migration.md — describe the
// `[workspace."<path>"]` mapping shape. (The current-surface-vs-history
// judgment is the manual document-only review in
// artifacts/e2e-scenarios.md.)
func TestDesignDocsTeachMappingContract(t *testing.T) {
	root := v1Root(t)
	docs := []string{
		filepath.Join(root, "docs", "design", "polyforge-vnext", "reference.md"),
		filepath.Join(root, "docs", "design", "polyforge-vnext", "08-capsule-base-migration.md"),
	}
	for _, doc := range docs {
		raw, err := os.ReadFile(doc)
		if err != nil {
			t.Fatalf("design doc %s: %v", doc, err)
		}
		if !strings.Contains(string(raw), "[workspace") {
			t.Fatalf("design doc %s does not teach the [workspace.\"<path>\"] mapping shape", doc)
		}
	}
}

// ---------------------------------------------------------------------------
// S34 — SKILL.md and the five verb fragments teach the new contract.
// ---------------------------------------------------------------------------

// TestSkillsTeachMappingContract automated
// floor: SKILL.md's config-contract section and the file, queue,
// remember and recall fragments all teach the
// `[workspace` mapping shape. (The teaching-quality judgment is the
// manual document-only review in artifacts/e2e-scenarios.md.)
func TestSkillsTeachMappingContract(t *testing.T) {
	root := v1Root(t)
	files := []string{
		filepath.Join(root, "skills", "polyforge", "SKILL.md"),
		filepath.Join(root, "skills", "polyforge", "verbs", "file.md"),
		filepath.Join(root, "skills", "polyforge", "verbs", "queue.md"),
		filepath.Join(root, "skills", "polyforge", "verbs", "remember.md"),
		filepath.Join(root, "skills", "polyforge", "verbs", "recall.md"),
	}
	for _, f := range files {
		raw, err := os.ReadFile(f)
		if err != nil {
			t.Fatalf("skill file %s: %v", f, err)
		}
		if !strings.Contains(string(raw), "[workspace") {
			t.Fatalf("skill file %s does not teach the [workspace.\"<path>\"] mapping shape", f)
		}
	}
}

// ---------------------------------------------------------------------------
// S36 — greppable floor: daemon sources carry no retired env tokens.
// ---------------------------------------------------------------------------

// w113ExitNeedsOperator mirrors daemon.ExitNeedsOperator (78): a daemon that
// refuses to start for an operator-fixable reason (config, workspace,
// mapping) exits 78 so its supervision loop stops instead of restarting it
// every 5s (repo review 2026-10-16 B-14). The pf CLI verbs still exit 1.
const w113ExitNeedsOperator = 78
