// carries: packages/hub/src/cells/*, packages/hub/src/engine/*, apps/pf/src/verbs/exec/*, apps/station/src/engine/*, packages/contract/src/contract/socket.ts, packages/execution/src/guard/*, packages/execution/src/butler/*, packages/hub/src/aihub/*, test/w348_cell_e2e_acceptance_test.go
package test

// Each station has its own socket and state. The clients and project sessions
// must agree on routing even when the same directory belongs to two hubs.

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
)

// ---------------------------------------------------------------------------
// Configuration fixtures: the Host file and one file per named Cell.
// ---------------------------------------------------------------------------

type w348WS struct {
	path     string
	projects []string
}

func w348ProjectList(projects []string) string {
	parts := make([]string, len(projects))
	for i, p := range projects {
		parts[i] = strconv.Quote(p)
	}
	return "[" + strings.Join(parts, ", ") + "]"
}

func w348ConfigText(server, apiKey, socket, userID string, maxJobs, cellMax int, ws []w348WS, extra string) string {
	var b strings.Builder
	if server != "" {
		fmt.Fprintf(&b, "server = %q\n", server)
	}
	if apiKey != "" {
		fmt.Fprintf(&b, "api_key = %q\n", apiKey)
	}
	if userID != "" {
		fmt.Fprintf(&b, "user_id = %q\n", userID)
	}
	if socket != "" {
		fmt.Fprintf(&b, "daemon_socket = %q\n", socket)
	}
	if maxJobs > 0 || cellMax > 0 {
		b.WriteString("\n[daemon]\n")
		if maxJobs > 0 {
			fmt.Fprintf(&b, "max_concurrent_jobs = %d\n", maxJobs)
		}
		if cellMax > 0 {
			fmt.Fprintf(&b, "cell_max_concurrent_jobs = %d\n", cellMax)
		}
	}
	for _, w := range ws {
		fmt.Fprintf(&b, "\n[workspace.%q]\nprojects = %s\n", w.path, w348ProjectList(w.projects))
	}
	if extra != "" {
		b.WriteString("\n")
		b.WriteString(extra)
		b.WriteString("\n")
	}
	return b.String()
}

func w348WriteFile(t *testing.T, path, text string) string {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

// ---------------------------------------------------------------------------
// The pf CLI as a real process under a curated environment.
// ---------------------------------------------------------------------------

type w348Env struct {
	home    string
	xdg     string
	sock    string
	dataDir string
	extra   []string
}

func w348Run(t *testing.T, e w348Env, dir, stdin string, args ...string) (string, int) {
	t.Helper()
	pfPath := filepath.Join(v1Bins(t), "pf")
	if e.home == "" {
		e.home = t.TempDir()
	}
	if e.xdg == "" {
		e.xdg = filepath.Join(e.home, ".config")
	}
	if err := os.MkdirAll(e.xdg, 0o755); err != nil {
		t.Fatal(err)
	}
	env := []string{
		"PATH=" + os.Getenv("PATH"),
		"HOME=" + e.home,
		"XDG_CONFIG_HOME=" + e.xdg,
	}
	if e.sock != "" {
		env = append(env, "PF_DAEMON_SOCKET="+e.sock)
	}
	if e.dataDir != "" {
		env = append(env, "POLYFORGE_DATA_DIR="+e.dataDir)
	}
	env = append(env, e.extra...)
	cmd := exec.Command(pfPath, submitAllowNoPrechecks(args)...)
	cmd.Env = env
	cmd.Dir = dir
	if stdin != "" {
		cmd.Stdin = strings.NewReader(stdin)
	}
	var out strings.Builder
	cmd.Stdout, cmd.Stderr = &out, &out
	code := 0
	if err := cmd.Run(); err != nil {
		if ee, ok := err.(*exec.ExitError); ok {
			code = ee.ExitCode()
		} else {
			code = -1
			out.WriteString("\n[run error: " + err.Error() + "]")
		}
	}
	return out.String(), code
}

func w348RunWant(t *testing.T, wantExit int, e w348Env, dir string, args ...string) string {
	t.Helper()
	out, code := w348Run(t, e, dir, "", args...)
	if wantExit < 0 && code != 0 {
		t.Fatalf("pf %v: exit %d, want success (output %q)", args, code, out)
	}
	if wantExit >= 0 && code != wantExit {
		t.Fatalf("pf %v: exit %d, want %d (output %q)", args, code, wantExit, out)
	}
	return out
}

func w348JSON(t *testing.T, what, out string) map[string]any {
	t.Helper()
	var doc map[string]any
	if err := json.Unmarshal([]byte(w113JSONDocOf(out)), &doc); err != nil {
		t.Fatalf("%s: output is not a JSON document: %v (%q)", what, err, out)
	}
	return doc
}

func w348Field(doc any, path ...string) (any, bool) {
	cur := doc
	for _, p := range path {
		m, ok := cur.(map[string]any)
		if !ok {
			return nil, false
		}
		cur, ok = m[p]
		if !ok {
			return nil, false
		}
	}
	return cur, true
}

// w348FindKey returns the first value stored under key anywhere in doc.
func w348FindKey(doc any, key string) (any, bool) {
	switch x := doc.(type) {
	case map[string]any:
		if v, ok := x[key]; ok {
			return v, true
		}
		for _, child := range x {
			if v, ok := w348FindKey(child, key); ok {
				return v, true
			}
		}
	case []any:
		for _, child := range x {
			if v, ok := w348FindKey(child, key); ok {
				return v, true
			}
		}
	}
	return nil, false
}

func w348Num(t *testing.T, doc any, path ...string) float64 {
	t.Helper()
	v, ok := w348Field(doc, path...)
	if !ok {
		t.Fatalf("document carries no %v (got %v)", path, doc)
	}
	f, ok := v.(float64)
	if !ok {
		t.Fatalf("%v is not a number: %v", path, v)
	}
	return f
}

// ---------------------------------------------------------------------------
// A Host machine: one config dir, one data dir, one socket, one daemon.
// ---------------------------------------------------------------------------

type w348Host struct {
	t       *testing.T
	home    string
	xdg     string
	dataDir string
	sock    string
	cmd     *exec.Cmd
	logf    *os.File
	logPath string
	wait    chan error
	mapped  []w348WS
	// stationEnv is added to the environment of the station w348LaunchWithPlans starts (a crash point)
	stationEnv []string
}

func w348NewHost(t *testing.T) *w348Host {
	t.Helper()
	h := &w348Host{
		t:       t,
		home:    t.TempDir(),
		xdg:     filepath.Join(t.TempDir(), ".config"),
		dataDir: t.TempDir(),
		sock:    filepath.Join(shortTmp(t, "w348sock"), "d.sock"),
		logPath: filepath.Join(t.TempDir(), "daemon.log"),
	}
	if err := os.MkdirAll(filepath.Join(h.xdg, "polyforge"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(h.stop)
	return h
}

func (h *w348Host) hostConfigPath() string {
	return filepath.Join(h.xdg, "polyforge", "cli.toml")
}

func (h *w348Host) cellConfigPath(profile string) string {
	return filepath.Join(h.xdg, "polyforge", "cli-"+profile+".toml")
}

func (h *w348Host) writeHost(server, apiKey string, maxJobs int, ws []w348WS) string {
	h.t.Helper()
	h.mapped = append(h.mapped, ws...)
	return w348WriteFile(h.t, h.hostConfigPath(),
		w348ConfigText(server, apiKey, h.sock, "usr_root", maxJobs, 0, ws, ""))
}

func (h *w348Host) writeCell(profile, server, apiKey string, cellMax int, ws []w348WS) string {
	h.t.Helper()
	h.mapped = append(h.mapped, ws...)
	return w348WriteFile(h.t, h.cellConfigPath(profile),
		w348ConfigText(server, apiKey, "", "usr_root", 0, cellMax, ws, ""))
}

func (h *w348Host) env() w348Env {
	return w348Env{home: h.home, xdg: h.xdg, sock: h.sock, dataDir: h.dataDir}
}

func (h *w348Host) envWith(extra ...string) w348Env {
	e := h.env()
	e.extra = append(append([]string{}, e.extra...), extra...)
	return e
}

func (h *w348Host) pf(dir string, args ...string) (string, int) {
	return w348Run(h.t, h.env(), dir, "", args...)
}

func (h *w348Host) pfEnv(extra []string, dir string, args ...string) (string, int) {
	return w348Run(h.t, h.envWith(extra...), dir, "", args...)
}

func (h *w348Host) logTail() string {
	raw, err := os.ReadFile(h.logPath)
	if err != nil {
		return fmt.Sprintf("(unreadable log: %v)", err)
	}
	if len(raw) > 4096 {
		raw = raw[len(raw)-4096:]
	}
	return string(raw)
}

// boot starts the daemon and waits for EITHER its UDS face to answer
// (served=true) or the process to exit (served=false).
func (h *w348Host) boot(bound time.Duration) (served bool, output string, code int) {
	h.t.Helper()
	logf, err := os.Create(h.logPath)
	if err != nil {
		h.t.Fatal(err)
	}
	h.logf = logf
	binDir := v1Bins(h.t)
	// Registered AFTER v1Bins' process sweep, so LIFO teardown stops the
	// daemon before the sweep inspects the bin dir.
	h.t.Cleanup(h.stop)
	args := []string{
		"--socket", h.sock,
		"--data-dir", h.dataDir,
		"--workflows-dir", copyWorkflowsTrees(h.t, nil, filepath.Join(v1Root(h.t), "workflows")),
		"--pi-bin", filepath.Join(binDir, "fakepi"),
		"--claude-bin", "/nonexistent/claude-test-guard",
	}
	cmd := underTest.command(filepath.Join(binDir, "pf"), args)
	cmd.Env = []string{
		"PATH=" + os.Getenv("PATH"),
		"HOME=" + h.home,
		"XDG_CONFIG_HOME=" + h.xdg,
		fakepiTestPIDEnv + "=" + os.Getenv(fakepiTestPIDEnv),
		"GIT_AUTHOR_NAME=pf-e2e",
		"GIT_AUTHOR_EMAIL=pf-e2e@invalid",
		"GIT_COMMITTER_NAME=pf-e2e",
		"GIT_COMMITTER_EMAIL=pf-e2e@invalid",
	}
	cmd.Dir = h.dataDir
	cmd.Stdout, cmd.Stderr = logf, logf
	ownGroup(cmd)
	underTest.prepare(cmd)
	if err := cmd.Start(); err != nil {
		h.t.Fatal(err)
	}
	h.cmd = cmd
	h.wait = make(chan error, 1)
	go func() { h.wait <- cmd.Wait() }()
	answered, exited, degraded, werr := awaitStart(h.sock, h.logPath, time.Now().Add(bound), h.wait)
	switch {
	case answered:
		return true, h.logTail(), 0
	case degraded: // the release entry's refused start (A-F2-1): verified alive and serving its pages, then stopped
		out := h.logTail()
		h.stop()
		return false, out, exitDegraded
	case exited:
		h.cmd = nil
		c := -1
		if ee, ok := werr.(*exec.ExitError); ok {
			c = ee.ExitCode()
		}
		return false, h.logTail(), c
	}
	h.stop()
	h.t.Fatalf("daemon neither served nor exited within %v (log tail: %s)", bound, h.logTail())
	return false, "", 0
}

func (h *w348Host) start(bound time.Duration) {
	h.t.Helper()
	served, output, code := h.boot(bound)
	if !served {
		h.t.Fatalf("daemon exited during startup: exit %d (log tail: %s)", code, output)
	}
}

func (h *w348Host) stop() {
	if h.logf != nil {
		_ = h.logf.Close()
		h.logf = nil
	}
	if h.cmd == nil || h.cmd.Process == nil {
		return
	}
	_ = h.cmd.Process.Signal(syscall.SIGTERM)
	select {
	case <-h.wait:
	case <-time.After(10 * time.Second):
		killGroup(h.cmd)
		<-h.wait
	}
	killGroup(h.cmd)
	h.cmd = nil
}

func (h *w348Host) alive() bool {
	if h.cmd == nil || h.cmd.Process == nil {
		return false
	}
	return h.cmd.Process.Signal(syscall.Signal(0)) == nil
}

// w348UDS answers one request on the daemon's Unix socket.
func w348UDS(t *testing.T, sock, method, path string, headers map[string]string, body string) (int, string) {
	t.Helper()
	client := &http.Client{
		Timeout: 10 * time.Second,
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
				return net.Dial("unix", sock)
			},
		},
	}
	req, err := http.NewRequest(method, "http://localhost"+path, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := client.Do(req)
	if err != nil {
		return 0, err.Error()
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(raw)
}

// w348DaemonPIDs lists the live pf daemon processes started with this
// Host's data dir: a process whose argv carries the exact argument `daemon`
// and the data dir as its own argument (`--data-dir <dir>`, or the `=` form).
// A substring match also counted other processes naming the data dir — the
// daemon's own `docker ps --filter label=pf.verify.daemon=<data dir>` while it
// sweeps leftover verification containers, or a supervising
// `sh -c` loop — and made the no-restart check flaky.
func w348DaemonPIDs(t *testing.T, dataDir string) []int {
	t.Helper()
	ents, err := os.ReadDir("/proc")
	if err != nil {
		return nil
	}
	var out []int
	for _, e := range ents {
		pid, err := strconv.Atoi(e.Name())
		if err != nil {
			continue
		}
		raw, err := os.ReadFile("/proc/" + e.Name() + "/cmdline")
		if err != nil {
			continue
		}
		if w348IsDaemonArgv(underTest, strings.Split(strings.TrimRight(string(raw), "\x00"), "\x00"), dataDir) {
			out = append(out, pid)
		}
	}
	sort.Ints(out)
	return out
}

// w348IsDaemonArgv reports whether argv is an engine of host's kind (a Go
// `pf daemon`, the TS station) started with dataDir.
func w348IsDaemonArgv(host engineHost, argv []string, dataDir string) bool {
	isDaemon, hasDir := host.isEngineArgv(argv), false
	for i, a := range argv {
		switch {
		case (a == "--data-dir" || a == "-data-dir") && i+1 < len(argv) && argv[i+1] == dataDir:
			hasDir = true
		case a == "--data-dir="+dataDir || a == "-data-dir="+dataDir:
			hasDir = true
		}
	}
	return isDaemon && hasDir
}

// ---------------------------------------------------------------------------
// Old (pre-Cell) layout fixtures for the migration scenarios.
// ---------------------------------------------------------------------------

const w348OldMachineKey = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

func w348OldLayout(t *testing.T, dataDir string) {
	t.Helper()
	for _, d := range []string{"events", "git", "bar-runs", "step-agent", "step-agent-sessions", "claude-config", "summarize-cwd"} {
		if err := os.MkdirAll(filepath.Join(dataDir, d), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	w348WriteFile(t, filepath.Join(dataDir, "daemon-id"), "m-w348-old\n")
	w348WriteFile(t, filepath.Join(dataDir, "machine-key"), w348OldMachineKey+"\n")
	w348WriteFile(t, filepath.Join(dataDir, "runtime-state.json"), "{}\n")
	w348WriteFile(t, filepath.Join(dataDir, "events", "0000000001.json"), `{"kind":"submitted"}`+"\n")
	w348WriteFile(t, filepath.Join(dataDir, "git", "keep"), "old git state\n")
	w348WriteFile(t, filepath.Join(dataDir, "step-agent", "AGENTS.md"), "old harness asset\n")
	w348WriteFile(t, filepath.Join(dataDir, "claude-config", "settings.json"), `{"env":{}}`+"\n")
	w348WriteFile(t, filepath.Join(dataDir, "summarize-cwd", ".keep"), "")
	w348WriteFile(t, filepath.Join(dataDir, "chats.json"), `{"version":1,"chats":{"pi:session-w348":"chat_w348"}}`+"\n")
	w348WriteFile(t, filepath.Join(dataDir, "chat-subs.json"),
		`{"version":1,"chats":{"chat-w348":{"subs":{"wi_old":{"wi":"wi_old","cursor":3}}}}}`+"\n")
}

func w348ReadString(t *testing.T, path string) string {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	return string(raw)
}

func w348Exists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}

// w348HubProjects answers the project names one Hub currently records: the
// server-side evidence for "no request reached this Hub". Deactivated
// projects are included — the probe counts every row the Hub keeps.
func w348HubProjects(t *testing.T, inst *v1Install) map[string]bool {
	t.Helper()
	raw, err := inst.client.ListProjects(true)
	if err != nil {
		t.Fatalf("list projects on the Hub: %v", err)
	}
	var doc struct {
		Items []struct {
			Name string `json:"name"`
		} `json:"items"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("list projects answer is unreadable: %v (%s)", err, raw)
	}
	out := map[string]bool{}
	for _, it := range doc.Items {
		out[it.Name] = true
	}
	return out
}

// w348ReportsCellCeiling reports whether the document carries the optional
// Cell ceiling as the config key or as a per-Cell effective value.
func w348ReportsCellCeiling(doc any, want float64) bool {
	if v, ok := w348FindKey(doc, "cell_max_concurrent_jobs"); ok && v == want {
		return true
	}
	var walk func(v any) bool
	walk = func(v any) bool {
		switch x := v.(type) {
		case map[string]any:
			name, _ := x["profile"].(string)
			if name == "" {
				name, _ = x["name"].(string)
			}
			if name == "alpha" {
				for _, key := range []string{"max_concurrent", "effective", "effective_max_concurrent_jobs"} {
					if n, ok := x[key].(float64); ok && n == want {
						return true
					}
				}
			}
			for _, child := range x {
				if walk(child) {
					return true
				}
			}
		case []any:
			for _, child := range x {
				if walk(child) {
					return true
				}
			}
		}
		return false
	}
	return walk(doc)
}

// ---------------------------------------------------------------------------
// Scenario 1 — one Host process and one socket serve two Cells.
// ---------------------------------------------------------------------------

func TestOneHostOneSocketServesTwoCells(t *testing.T) {
	def := newV1Install(t)
	alpha := newV1Install(t)
	h := w348NewHost(t)
	h.writeHost(def.url, def.adminKey, 2, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	h.writeCell("alpha", alpha.url, alpha.adminKey, 0, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	h.start(30 * time.Second)

	if pids := w348DaemonPIDs(t, h.dataDir); len(pids) != 1 {
		t.Fatalf("one Host must be one process; found %d daemons for %s", len(pids), h.dataDir)
	}
	status, body := w348UDS(t, h.sock, "GET", "/profiles", map[string]string{"X-PF-Profile": "alpha"}, "")
	if status != 200 {
		t.Fatalf("GET /profiles: status %d (%s) — the one Host must answer its Cells' registry", status, body)
	}
	low := strings.ToLower(body)
	for _, want := range []string{"default", "alpha"} {
		if !strings.Contains(low, want) {
			t.Fatalf("GET /profiles does not name Cell %q: %s", want, body)
		}
	}
	// Both Cells answer over the same socket (the one UDS face): alpha's
	// Hub answers a Cell-scoped business read routed through this Host.
	w113EnsureProject(t, alpha, "alpha-only")
	out, code := h.pf("", "--profile", "alpha", "--json", "projects", "list")
	if code != 0 || !strings.Contains(out, "alpha-only") {
		t.Fatalf("alpha's Hub did not answer over the same Host: exit %d (%q)", code, out)
	}
}

// ---------------------------------------------------------------------------
// Scenario 2 — every business call egresses from its Cell's Hub.
// ---------------------------------------------------------------------------

func TestBusinessCallsEgressFromTheirCellHub(t *testing.T) {
	def := newV1Install(t)
	alpha := newV1Install(t)
	if _, err := alpha.client.CreateProject(aihubclient.ProjectCreateRequest{Name: "alpha-only"}); err != nil {
		t.Fatalf("create alpha-only project on alpha's Hub: %v", err)
	}
	h := w348NewHost(t)
	h.writeHost(def.url, def.adminKey, 2, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	h.writeCell("alpha", alpha.url, alpha.adminKey, 0, []w348WS{{path: t.TempDir(), projects: []string{"alpha-only"}}})
	h.start(30 * time.Second)

	defList := w348RunWant(t, -1, h.env(), "", "--json", "projects", "list")
	if strings.Contains(defList, "alpha-only") {
		t.Fatalf("the default Cell saw alpha's Hub project: %q", defList)
	}
	alphaList, code := h.pf("", "--profile", "alpha", "--json", "projects", "list")
	if code != 0 {
		t.Fatalf("pf --profile alpha projects list: exit %d (%q)", code, alphaList)
	}
	if !strings.Contains(alphaList, "alpha-only") {
		t.Fatalf("alpha's business call did not egress through alpha's Hub: %q", alphaList)
	}
	get, code := h.pf("", "--profile", "alpha", "--json", "projects", "get", "alpha-only")
	if code != 0 || !strings.Contains(get, "alpha-only") {
		t.Fatalf("alpha's management call did not reach alpha's Hub: exit %d (%q)", code, get)
	}
}

// ---------------------------------------------------------------------------
// Scenario 3 — daemon down: no direct Hub fallback; local repair still works.
// ---------------------------------------------------------------------------

func TestDaemonDownNoDirectFallbackLocalRepairWorks(t *testing.T) {
	def := newV1Install(t)
	h := w348NewHost(t)
	h.writeHost(def.url, def.adminKey, 2, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	h.start(30 * time.Second)
	h.stop()

	out, code := h.pf("", "--json", "projects", "list")
	if code == 0 {
		t.Fatalf("a business command succeeded with the daemon down — it must fail explicitly, never dial a Hub directly: %q", out)
	}
	direct := h.envWith("PF_SERVER="+def.url, "PF_API_KEY="+def.adminKey)
	out, code = w348Run(t, direct, "", "", "--json", "projects", "list")
	if code == 0 {
		t.Fatalf("PF_SERVER/PF_API_KEY bypassed the stopped daemon (direct fallback): %q", out)
	}
	if got := w348RunWant(t, 0, h.env(), "", "config", "validate"); strings.Contains(strings.ToLower(got), "unknown") {
		t.Fatalf("local config validate must still work with the daemon down: %q", got)
	}
}

// ---------------------------------------------------------------------------
// Scenario 4 — --profile > PF_PROFILE > cwd > default.
// ---------------------------------------------------------------------------

func TestProfileResolverOrder(t *testing.T) {
	wsDefault, wsAlpha, neutral := t.TempDir(), t.TempDir(), t.TempDir()
	h := w348NewHost(t)
	h.writeHost("http://127.0.0.1:1", "w348-default-key", 2, []w348WS{{path: wsDefault, projects: []string{"e2e"}}})
	h.writeCell("alpha", "http://127.0.0.1:2", "w348-alpha-key", 0, []w348WS{{path: wsAlpha, projects: []string{"e2e"}}})
	h.start(30 * time.Second)

	profileOf := func(e w348Env, dir, flagProfile string) string {
		t.Helper()
		var pre []string
		if flagProfile != "" {
			pre = append(pre, "--profile", flagProfile)
		}
		p, out, code := h.resolvedCell(t, e, dir, pre...)
		if code != 0 {
			t.Fatalf("the resolver probe %v in %s: exit %d (%q)", pre, dir, code, out)
		}
		return p
	}
	if got := profileOf(h.envWith("PF_PROFILE=alpha"), wsAlpha, "default"); got != "default" {
		t.Fatalf("--profile default must win over PF_PROFILE=alpha and cwd=%s; got %q", wsAlpha, got)
	}
	if got := profileOf(h.envWith("PF_PROFILE=alpha"), wsDefault, ""); got != "alpha" {
		t.Fatalf("PF_PROFILE=alpha must win over cwd=%s; got %q", wsDefault, got)
	}
	if got := profileOf(h.env(), wsAlpha, ""); got != "alpha" {
		t.Fatalf("cwd=%s maps alpha, got %q", wsAlpha, got)
	}
	if got := profileOf(h.env(), neutral, ""); got != "default" {
		t.Fatalf("an unmatched cwd must resolve to default, got %q", got)
	}
}

// ---------------------------------------------------------------------------
// Scenario 5 — an unknown profile fails explicitly and sends no request.
// ---------------------------------------------------------------------------

func TestUnknownProfileFailsNamingItsFile(t *testing.T) {
	def := newV1Install(t)
	alpha := newV1Install(t)
	h := w348NewHost(t)
	h.writeHost(def.url, def.adminKey, 2, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	h.writeCell("alpha", alpha.url, alpha.adminKey, 0, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	h.start(30 * time.Second)

	out, code := h.pf("", "--profile", "beta", "--json", "projects", "list")
	if code == 0 {
		t.Fatalf("--profile beta succeeded; an unknown profile must fail explicitly: %q", out)
	}
	low := strings.ToLower(out)
	if !strings.Contains(low, "beta") || !strings.Contains(low, "cli-beta.toml") {
		t.Fatalf("the refusal must name beta and the expected cli-beta.toml; got %q", out)
	}
	out, code = h.pf("", "--profile", "beta", "projects", "create", "--name", "ghost")
	if code == 0 {
		t.Fatalf("a side-effecting call for an unknown profile succeeded: %q", out)
	}
	for name, inst := range map[string]*v1Install{"default": def, "alpha": alpha} {
		if w348HubProjects(t, inst)["ghost"] {
			t.Fatalf("a request reached %s's Hub for the unknown profile (ghost exists)", name)
		}
	}
}

// ---------------------------------------------------------------------------
// Scenario 6 — Host-scope commands ignore profile routing; shutdown is Host-level.
// ---------------------------------------------------------------------------

func TestHostScopeIgnoresProfileAndShutdownIsHostLevel(t *testing.T) {
	wsAlpha := t.TempDir()
	h := w348NewHost(t)
	h.writeHost("http://127.0.0.1:1", "w348-default-key", 2, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	h.writeCell("alpha", "http://127.0.0.1:2", "w348-alpha-key", 0, []w348WS{{path: wsAlpha, projects: []string{"e2e"}}})
	h.start(30 * time.Second)

	out, code := h.pfEnv([]string{"PF_PROFILE=alpha"}, wsAlpha, "--json", "ops", "status")
	if code != 0 {
		t.Fatalf("PF_PROFILE=alpha pf ops status: exit %d (%q)", code, out)
	}
	if got := w348Num(t, w348JSON(t, "ops status", out), "queue", "max_concurrent"); got != 2 {
		t.Fatalf("pf ops status under PF_PROFILE=alpha reports %v, want the Host aggregate ceiling 2", got)
	}
	w348RunWant(t, 0, h.envWith("PF_PROFILE=alpha"), wsAlpha, "ops", "max", "3")
	out = w348RunWant(t, -1, h.env(), "", "--json", "ops", "status")
	if got := w348Num(t, w348JSON(t, "ops status", out), "queue", "max_concurrent"); got != 3 {
		t.Fatalf("PF_PROFILE=alpha changed only a Cell: the Host ceiling is %v, want 3", got)
	}
	if out, code = h.pf("", "--profile", "alpha", "--json", "ops", "status"); code != 0 {
		t.Fatalf("pf --profile alpha ops status: exit %d (%q)", code, out)
	}
	// Shutdown is Host-level: the one shutdown is the Host process's
	// graceful path (SIGTERM, how the launcher stops it). polyforge#286
	// dev.29 deletes `pf ops shutdown` and POST /shutdown (BRIEF R2, allowed
	// difference C5-1), and with them the per-Cell shutdown request this
	// once refused: no Cell-scoped stop exists to refuse.
	if !h.alive() {
		t.Fatalf("the Host stopped before its shutdown")
	}
	if err := h.cmd.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatalf("SIGTERM the Host: %v", err)
	}
	deadline := time.Now().Add(15 * time.Second)
	for h.alive() && time.Now().Before(deadline) {
		time.Sleep(50 * time.Millisecond)
	}
	if h.alive() {
		t.Fatalf("the Host's graceful shutdown did not stop it")
	}
}

// ---------------------------------------------------------------------------
// Scenario 7 — per-command connection overrides are refused, not ignored.
// ---------------------------------------------------------------------------

func TestBusinessConnectionOverridesAreRefused(t *testing.T) {
	def := newV1Install(t)
	alpha := newV1Install(t)
	h := w348NewHost(t)
	h.writeHost(def.url, def.adminKey, 2, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	h.writeCell("alpha", alpha.url, alpha.adminKey, 0, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	h.start(30 * time.Second)

	out, code := h.pf("", "projects", "create", "--name", "ghost-a", "--server", alpha.url, "--api-key", alpha.adminKey)
	if code == 0 {
		t.Fatalf("--server/--api-key on a business verb were accepted: %q", out)
	}
	low := strings.ToLower(out)
	if !strings.Contains(low, "server") || (!strings.Contains(low, "config") && !strings.Contains(low, "cell")) {
		t.Fatalf("the refusal must name the offending option and the Cell configuration route; got %q", out)
	}
	out, code = h.pfEnv([]string{"PF_SERVER=" + alpha.url, "PF_API_KEY=" + alpha.adminKey}, "",
		"projects", "create", "--name", "ghost-b")
	if code == 0 {
		t.Fatalf("PF_SERVER/PF_API_KEY routed a business command: %q", out)
	}
	low = strings.ToLower(out)
	if !strings.Contains(low, "pf_server") && !strings.Contains(low, "server") {
		t.Fatalf("the environment-override refusal must name PF_SERVER; got %q", out)
	}
	for _, ghost := range []string{"ghost-a", "ghost-b"} {
		if w348HubProjects(t, alpha)[ghost] {
			t.Fatalf("the refused override still sent %s to alpha's Hub", ghost)
		}
	}
}

// ---------------------------------------------------------------------------
// Scenario 8 — a step agent cannot drive Cell lifecycle or configuration writes.
// ---------------------------------------------------------------------------

func TestStepAgentCannotLifecycleOrConfigWrite(t *testing.T) {
	h := w348NewHost(t)
	h.writeHost("http://127.0.0.1:1", "w348-default-key", 2, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	h.start(30 * time.Second)
	stepEnv := []string{"PF_WI_ID=wi_w348_step", "PF_DAEMON_ID=m-w348-step"}

	// Cell lifecycle: dev.29 has no `pf cell` verb (cut-list O1, allowed
	// difference A-C4-6), so a step reaches the lifecycle only at the
	// engine's face — POST /profiles, refused DAEMON-403 to a live step by
	// TestStepProcessRefusedAtDaemonFace's probe list.
	out, code := h.pfEnv(stepEnv, "", "config", "set", "max_concurrent_jobs", "9", "--host")
	if code == 0 || !strings.Contains(out, "DAEMON-403") {
		t.Fatalf("a step agent must be refused a Host configuration write with DAEMON-403; exit %d (%q)", code, out)
	}
	out = w348RunWant(t, -1, h.env(), "", "--json", "config", "list")
	items, _ := w348JSON(t, "config list", out)["items"].([]any)
	found := false
	for _, it := range items {
		m, _ := it.(map[string]any)
		if k, _ := m["key"].(string); k != "max_concurrent_jobs" {
			continue
		}
		found = true
		if v, _ := m["value"].(float64); v != 2 {
			t.Fatalf("the refused step-agent write changed max_concurrent_jobs to %v, want 2", m["value"])
		}
	}
	if !found {
		t.Fatalf("config list carries no max_concurrent_jobs item: %q", out)
	}
}

// ---------------------------------------------------------------------------
// Scenario 9 — a Cell is added at runtime by writing its file and reloading.
// ---------------------------------------------------------------------------

func TestCellAddedAtRuntimeByReload(t *testing.T) {
	def := newV1Install(t)
	alpha := newV1Install(t)
	if _, err := alpha.client.CreateProject(aihubclient.ProjectCreateRequest{Name: "alpha-only"}); err != nil {
		t.Fatalf("create alpha-only project: %v", err)
	}
	h := w348NewHost(t)
	h.writeHost(def.url, def.adminKey, 2, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	h.start(30 * time.Second)
	if out, code := h.pf("", "--profile", "alpha", "--json", "projects", "list"); code == 0 {
		t.Fatalf("alpha answered before it was configured: %q", out)
	}
	// The operator adds the Cell by writing its file; the Host needs the
	// explicit reload (no filesystem watching in phase 1).
	h.writeCell("alpha", alpha.url, alpha.adminKey, 0, []w348WS{{path: t.TempDir(), projects: []string{"alpha-only"}}})
	engineReloadOK(t, h.sock, "alpha") // the reload route (`pf config reload` is gone, cut-list M5)
	out, code := h.pf("", "--profile", "alpha", "--json", "projects", "list")
	if code != 0 || !strings.Contains(out, "alpha-only") {
		t.Fatalf("the added Cell was not served after reload: exit %d (%q)", code, out)
	}
	if status, body := w348UDS(t, h.sock, "GET", "/profiles", nil, ""); status != 200 || !strings.Contains(strings.ToLower(body), "alpha") {
		t.Fatalf("GET /profiles does not carry the added Cell: %d (%s)", status, body)
	}
	// No restart happened: the original Host process is still the one serving.
	if pids := w348DaemonPIDs(t, h.dataDir); len(pids) != 1 {
		t.Fatalf("adding a Cell restarted the Host; found %d daemons", len(pids))
	}
}

// ---------------------------------------------------------------------------
// Scenario 10 — removal retains state, and a different identity cannot take
// the same name back.
// ---------------------------------------------------------------------------

func TestRemovedCellKeepsStateAndRestoreIdentityIsChecked(t *testing.T) {
	def := newV1Install(t)
	alpha := newV1Install(t)
	h := w348NewHost(t)
	h.writeHost(def.url, def.adminKey, 2, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	h.writeCell("alpha", alpha.url, alpha.adminKey, 0, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	h.start(30 * time.Second)

	// Remove alpha the way dev.29 does (`pf cell remove` and its DELETE
	// route are gone: cut-list O1, TS-SPLIT §9.1 R-3; `pf cell` keeps only
	// the read-only list): its file goes and the Host applies the profile — a reload of
	// a profile whose file is gone removes the Cell, state dir kept.
	if err := os.Remove(h.cellConfigPath("alpha")); err != nil {
		t.Fatal(err)
	}
	engineReloadOK(t, h.sock, "alpha")
	if !w348Exists(filepath.Join(h.dataDir, "cells", "alpha")) {
		t.Fatalf("removing alpha destroyed its retained state dir cells/alpha")
	}
	if out, code := h.pf("", "--profile", "alpha", "--json", "projects", "list"); code == 0 {
		t.Fatalf("the removed Cell still serves: %q", out)
	}
	// Restoring the same name with a different AIHub is refused with the
	// "create a new profile" route.
	h.writeCell("alpha", def.url, def.adminKey, 0, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	_, reload := engineReload(h.sock, "alpha") // the reload route (`pf config reload` is gone, cut-list M5)
	restore, code := h.pf("", "--profile", "alpha", "--json", "projects", "list")
	if code == 0 {
		t.Fatalf("alpha was restored under a different AIHub identity: %q", restore)
	}
	if combined := strings.ToLower(reload + restore); !strings.Contains(combined, "new profile") {
		t.Fatalf("the identity-mismatch refusal must point at a new profile name; got %q", reload+restore)
	}
}

// ---------------------------------------------------------------------------
// Scenario 11 — an invalid named Cell is isolated; an invalid Host blocks start.
// ---------------------------------------------------------------------------

func TestInvalidNamedCellIsIsolatedButInvalidHostBlocks(t *testing.T) {
	def := newV1Install(t)
	h := w348NewHost(t)
	h.writeHost(def.url, def.adminKey, 2, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	w348WriteFile(t, h.cellConfigPath("alpha"), "server = \n")
	h.start(30 * time.Second)
	status, body := w348UDS(t, h.sock, "GET", "/profiles", nil, "")
	if status != 200 {
		t.Fatalf("GET /profiles: status %d (%s) — the valid default Cell must still serve", status, body)
	}
	low := strings.ToLower(body)
	if !strings.Contains(low, "alpha") || (!strings.Contains(low, "invalid") && !strings.Contains(low, "error")) {
		t.Fatalf("the syntax-invalid named Cell must be reported invalid and visible: %s", body)
	}
	if out := w348RunWant(t, -1, h.env(), "", "--json", "projects", "list"); !strings.Contains(out, "e2e") {
		t.Fatalf("the valid default Cell stopped serving beside an invalid named Cell: %q", out)
	}
	// An invalid Host/default file still blocks startup, naming the file.
	h2 := w348NewHost(t)
	w348WriteFile(t, h2.hostConfigPath(), "server = \n")
	served, output, code := h2.boot(20 * time.Second)
	if served {
		h2.stop()
		t.Fatalf("the Host started on an invalid cli.toml")
	}
	if code == 0 || !strings.Contains(output, "cli.toml") {
		t.Fatalf("an invalid Host file must refuse to start and name cli.toml; exit %d (log %q)", code, output)
	}
}

// ---------------------------------------------------------------------------
// Scenario 12 — conflicting named Cells are both invalid, no load-order winner.
// ---------------------------------------------------------------------------

func TestConflictingCellsAreBothInvalid(t *testing.T) {
	def := newV1Install(t)
	shared := newV1Install(t)
	h := w348NewHost(t)
	h.writeHost(def.url, def.adminKey, 2, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	h.writeCell("alpha", shared.url, shared.adminKey, 0, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	h.writeCell("beta", shared.url, shared.adminKey, 0, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	h.start(30 * time.Second)
	if out := w348RunWant(t, -1, h.env(), "", "--json", "projects", "list"); !strings.Contains(out, "e2e") {
		t.Fatalf("the default Cell stopped serving beside two conflicting named Cells: %q", out)
	}
	status, body := w348UDS(t, h.sock, "GET", "/profiles", nil, "")
	if status != 200 {
		t.Fatalf("GET /profiles: status %d (%s)", status, body)
	}
	low := strings.ToLower(body)
	for _, want := range []string{"alpha", "beta", "invalid"} {
		if !strings.Contains(low, want) {
			t.Fatalf("the conflict report does not carry %q (both conflicting parties must be invalid): %s", want, body)
		}
	}
}

// ---------------------------------------------------------------------------
// Scenario 13 — one Hub going away degrades only its Cell.
// ---------------------------------------------------------------------------

func TestHubFailureDegradesOnlyItsCell(t *testing.T) {
	def := newV1Install(t)
	alpha := newV1Install(t)
	h := w348NewHost(t)
	h.writeHost(def.url, def.adminKey, 2, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	h.writeCell("alpha", alpha.url, alpha.adminKey, 0, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	h.start(30 * time.Second)
	if out, code := h.pf("", "--profile", "alpha", "--json", "projects", "list"); code != 0 {
		t.Fatalf("alpha did not serve while its Hub was reachable: %q", out)
	}
	alpha.stopAihub()

	out, code := h.pf("", "--profile", "alpha", "--json", "projects", "list")
	if code == 0 {
		t.Fatalf("alpha's query succeeded after its Hub went away: %q", out)
	}
	low := strings.ToLower(out)
	namesCell := strings.Contains(low, "alpha") || strings.Contains(out, alpha.url)
	if !namesCell || (!strings.Contains(low, "error") && !strings.Contains(low, "connect") && !strings.Contains(low, "refus") && !strings.Contains(low, "unreach")) {
		t.Fatalf("alpha's failure must name the Cell and report the error explicitly, never as an empty result: %q", out)
	}
	if out := w348RunWant(t, -1, h.env(), "", "--json", "projects", "list"); !strings.Contains(out, "e2e") {
		t.Fatalf("the default Cell stopped serving because alpha's Hub went away: %q", out)
	}
	status, body := w348UDS(t, h.sock, "GET", "/profiles", nil, "")
	if status != 200 {
		t.Fatalf("GET /profiles: status %d (%s)", status, body)
	}
	if low := strings.ToLower(body); !strings.Contains(low, "alpha") || (!strings.Contains(low, "degrad") && !strings.Contains(low, "error")) {
		t.Fatalf("the degraded Cell must be visible on /profiles: %s", body)
	}
}

// ---------------------------------------------------------------------------
// Scenario 14 — status reports the two-level counts and the background bound.
// ---------------------------------------------------------------------------

func TestStatusReportsTwoLevelCountsAndBackgroundBound(t *testing.T) {
	h := w348NewHost(t)
	h.writeHost("http://127.0.0.1:1", "w348-default-key", 2, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	h.writeCell("alpha", "http://127.0.0.1:2", "w348-alpha-key", 1, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	h.start(30 * time.Second)

	out := w348RunWant(t, -1, h.env(), "", "--json", "ops", "status")
	doc := w348JSON(t, "ops status", out)
	if got := w348Num(t, doc, "queue", "max_concurrent"); got != 2 {
		t.Fatalf("the Host ceiling must be 2, got %v", got)
	}
	bg, ok := w348FindKey(doc, "background_model_calls")
	if !ok {
		t.Fatalf("ops status carries no background_model_calls bound: %q", out)
	}
	if bound, ok := w348Field(bg, "bound"); !ok || bound != float64(2) {
		t.Fatalf("background_model_calls.bound must be 2, got %v (%q)", bg, out)
	}
	if !strings.Contains(strings.ToLower(out), "alpha") {
		t.Fatalf("ops status has no per-Cell block naming alpha: %q", out)
	}
	if !w348ReportsCellCeiling(doc, 1) {
		t.Fatalf("ops status must report alpha's optional Cell ceiling 1 (persisted/effective), got %q", out)
	}
}

// ---------------------------------------------------------------------------
// Scenario 15 — a pre-Cell data directory is refused, never auto-migrated.
// ---------------------------------------------------------------------------

func TestOldLayoutIsRefusedAtStartup(t *testing.T) {
	h := w348NewHost(t)
	h.writeHost("http://127.0.0.1:1", "w348-default-key", 2, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	w348OldLayout(t, h.dataDir)
	served, output, code := h.boot(20 * time.Second)
	if served {
		h.stop()
		t.Fatalf("the new runtime started on a pre-Cell data directory (no layout-version); it must refuse and name `pf migrate cell-layout`")
	}
	if code == 0 || !strings.Contains(output, "pf migrate cell-layout") {
		t.Fatalf("the old-layout refusal must name `pf migrate cell-layout`; exit %d (log %q)", code, output)
	}
	if w348Exists(filepath.Join(h.dataDir, "cells", "default")) {
		t.Fatalf("the refused startup wrote Cell state under cells/default")
	}
}

// ---------------------------------------------------------------------------
// Scenario 16 — plan writes nothing; apply migrates and preserves identity
// (the retired chat-subs.json is no longer annotated).
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Scenario 17 — rollback is allowed inside the pre-new-write window.
// ---------------------------------------------------------------------------

// ===========================================================================
// Appended scenarios — owner-approved append-only amendment (review s20#1 /
// s20#2). Every line above this marker is byte-identical to the original
// authoring commit; only additions follow.
// ===========================================================================

// w348ProfilesRows indexes GET /profiles by profile name.
func w348ProfilesRows(t *testing.T, body string) map[string]map[string]any {
	t.Helper()
	var doc struct {
		Profiles []map[string]any `json:"profiles"`
	}
	if err := json.Unmarshal([]byte(body), &doc); err != nil {
		t.Fatalf("GET /profiles is not a profile document: %v (%q)", err, body)
	}
	out := map[string]map[string]any{}
	for _, row := range doc.Profiles {
		if name, ok := row["profile"].(string); ok {
			out[name] = row
		}
	}
	return out
}

func w348ProfileRow(t *testing.T, body, profile string) map[string]any {
	t.Helper()
	rows := w348ProfilesRows(t, body)
	row, ok := rows[profile]
	if !ok {
		t.Fatalf("GET /profiles carries no row for %q: %s", profile, body)
	}
	return row
}

// w348CellMachineID reads the per-Cell machine id the step-agent ownership
// check keys on.
func w348CellMachineID(t *testing.T, h *w348Host, profile string) string {
	t.Helper()
	return strings.TrimSpace(w348ReadString(t, filepath.Join(h.dataDir, "cells", profile, "daemon-id")))
}

// w348StatusDoc reads the Host aggregate status once (`pf --json ops
// status`).
func w348StatusDoc(t *testing.T, h *w348Host) map[string]any {
	t.Helper()
	raw, err := engineStatusRaw(h.sock, 120*time.Second)
	if err != nil {
		t.Fatalf("GET /status: %v", err)
	}
	return w348JSON(t, "status", string(raw))
}

func w348Jobs(doc map[string]any) []map[string]any {
	raw, _ := doc["jobs"].([]any)
	out := make([]map[string]any, 0, len(raw))
	for _, it := range raw {
		if m, ok := it.(map[string]any); ok {
			out = append(out, m)
		}
	}
	return out
}

// w348WaitJobStatus polls GET /status until the job of (profile, wi) carries
// want (bounded; the daemon's dispatch is asynchronous).
func w348WaitJobStatus(t *testing.T, h *w348Host, profile, wi, want string, bound time.Duration) map[string]any {
	t.Helper()
	deadline := time.Now().Add(bound)
	last := ""
	for time.Now().Before(deadline) {
		doc := w348StatusDoc(t, h)
		for _, j := range w348Jobs(doc) {
			p, _ := j["profile"].(string)
			id, _ := j["work_item_id"].(string)
			if p != profile || id != wi {
				continue
			}
			st, _ := j["status"].(string)
			last = st
			if st != want {
				continue
			}
			if want != "running" {
				return j
			}
			// The claim alone can appear before the project launches its first step.
			dir := filepath.Join(h.dataDir, "cells", profile, "capsules", wi)
			for _, event := range fakeJournal(t, dir) {
				if event["type"] == "spawn" && event["wi"] == wi {
					return j
				}
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("job %s/%s never reached %q within %v (last %q, log tail: %s)", profile, wi, want, bound, last, h.logTail())
	return nil
}

// w348WaitTerminal waits (bounded) until the work item wi, run by the
// Host's Cell connected to inst, reached its terminal close: wrapped or
// failed at inst's hub. The hub is the authority, not GET /status: a job
// leaves /status the moment its close settles, so a poll that misses the
// short sealing window (a loaded host polls sparsely) would wait for a
// state that never shows again.
func w348WaitTerminal(t *testing.T, h *w348Host, inst *v1Install, wi string, bound time.Duration) {
	t.Helper()
	last := ""
	deadline := time.Now().Add(bound)
	for time.Now().Before(deadline) {
		if last = inst.wiStatus(t, wi); last == "done" || last == "failed" {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Fatalf("work item %s never reached its terminal close within %v (hub status %q, log tail: %s)", wi, bound, last, h.logTail())
}

// w348WaitProfiles polls GET /profiles until pred holds (bounded).
func w348WaitProfiles(t *testing.T, h *w348Host, what string, pred func(map[string]map[string]any) bool, bound time.Duration) map[string]map[string]any {
	t.Helper()
	deadline := time.Now().Add(bound)
	var last string
	for time.Now().Before(deadline) {
		status, body := w348UDS(t, h.sock, "GET", "/profiles", nil, "")
		if status == 200 {
			rows := w348ProfilesRows(t, body)
			if pred(rows) {
				return rows
			}
			last = body
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("GET /profiles never matched %q within %v (last %q)", what, bound, last)
	return nil
}

// TestPendingCellMappingDoesNotPreRoute — AC3: a Cell's newer on-disk
// workspace mapping is not routing fact before the Cell applies it. The
// fixture is a PARSEABLE cli-alpha.toml naming wsNew: without a reload the
// resolver and the effective index must ignore it, and the same mapping
// must route once `pf --profile alpha config reload` applies it (proving
// the earlier non-route was the pending gate, not an unreadable file).
func TestPendingCellMappingDoesNotPreRoute(t *testing.T) {
	def := newV1Install(t)
	alpha := newV1Install(t)
	wsDefault, wsAlpha, wsNew := t.TempDir(), t.TempDir(), t.TempDir()
	h := w348NewHost(t)
	h.writeHost(def.url, def.adminKey, 2, []w348WS{{path: wsDefault, projects: []string{"e2e"}}})
	w348WriteCellWithModel(t, h, "alpha", alpha.url, alpha.adminKey, 0, []w348WS{{path: wsAlpha, projects: []string{"e2e"}}})
	h.start(30 * time.Second)

	if p, out, code := h.resolvedCell(t, h.env(), wsAlpha); code != 0 || p != "alpha" {
		t.Fatalf("the original alpha mapping did not route before the change: %q (exit %d, %q)", p, code, out)
	}
	// The on-disk file now names wsNew and is parseable (same server and
	// key, a model declaration) but nothing reloaded it. No reader may treat
	// the pending mapping as routing fact.
	w348WriteFile(t, h.cellConfigPath("alpha"),
		w348ConfigText(alpha.url, alpha.adminKey, "", "usr_root", 0, 0,
			[]w348WS{{path: wsNew, projects: []string{"e2e"}}},
			"[model]\nsource = \"shared-default\""))
	p, out, code := h.resolvedCell(t, h.env(), wsNew)
	if code != 0 {
		t.Fatalf("the resolver from the not-yet-applied mapping: exit %d (%q)", code, out)
	}
	if p == "alpha" {
		t.Fatalf("the not-yet-applied on-disk mapping pre-routed business traffic to alpha: %q", out)
	}
	status, body := w348UDS(t, h.sock, "GET", "/profiles", nil, "")
	if status != 200 {
		t.Fatalf("GET /profiles: %d (%s)", status, body)
	}
	if strings.Contains(body, wsNew) {
		t.Fatalf("the not-yet-applied mapping entered the effective workspace index: %s", body)
	}
	// The old mapping still routes, because the Cell still serves it.
	p, out, code = h.resolvedCell(t, h.env(), wsAlpha)
	if code != 0 {
		t.Fatalf("the resolver from the effective mapping: exit %d (%q)", code, out)
	}
	if p != "alpha" {
		t.Fatalf("the still-effective alpha mapping stopped routing: %q", out)
	}
	// Applying exactly that file proves the mapping was routable all along.
	engineReload(h.sock, "alpha") // the reload route (`pf config reload` is gone, cut-list M5)
	deadline := time.Now().Add(30 * time.Second)
	last := ""
	for time.Now().Before(deadline) {
		status, body = w348UDS(t, h.sock, "GET", "/profiles", nil, "")
		if status == 200 && strings.Contains(body, wsNew) {
			last = body
			break
		}
		last = body
		time.Sleep(50 * time.Millisecond)
	}
	if !strings.Contains(last, wsNew) {
		t.Fatalf("the applied alpha mapping never entered the effective workspace index: %s", last)
	}
	p, out, code = h.resolvedCell(t, h.env(), wsNew)
	if code != 0 {
		t.Fatalf("the resolver from the applied mapping: exit %d (%q)", code, out)
	}
	if p != "alpha" {
		t.Fatalf("the applied mapping is not routable (got %q): %q", p, out)
	}
}

// TestStepAgentNamingAnotherCellIsRefused — AC4: a step agent whose Cell
// is default may not act on alpha, whatever header it sends; no side effect
// reaches alpha's Hub.
func TestStepAgentNamingAnotherCellIsRefused(t *testing.T) {
	def := newV1Install(t)
	alpha := newV1Install(t)
	h := w348NewHost(t)
	h.writeHost(def.url, def.adminKey, 2, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	w348WriteCellWithModel(t, h, "alpha", alpha.url, alpha.adminKey, 0, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	h.start(30 * time.Second)
	mid := w348CellMachineID(t, h, "default")
	stepEnv := []string{"PF_WI_ID=wi_w348_cross", "PF_DAEMON_ID=" + mid}

	out, code := h.pfEnv(stepEnv, "", "--profile", "alpha", "watch", "wi_w348_cross", "--once")
	if code == 0 || !strings.Contains(out, "DAEMON-403") || !strings.Contains(strings.ToLower(out), "owning cell") {
		t.Fatalf("a step agent of default naming alpha must be refused DAEMON-403: exit %d (%q)", code, out)
	}
	out, code = h.pfEnv(stepEnv, "", "--profile", "alpha", "projects", "create", "--name", "cross-ghost")
	if code == 0 || !strings.Contains(out, "DAEMON-403") {
		t.Fatalf("a step agent's side-effecting cross-Cell request was not refused: exit %d (%q)", code, out)
	}
	if w348HubProjects(t, alpha)["cross-ghost"] {
		t.Fatalf("the refused cross-Cell request reached alpha's Hub")
	}
	out, _ = h.pfEnv(stepEnv, "", "watch", "wi_w348_cross", "--once")
	// The owning Cell's own read reaches the route; the unknown WI is a lookup
	// result, never the cross-Cell ownership refusal.
	if strings.Contains(out, "DAEMON-403") {
		t.Fatalf("the owning Cell's own read was refused as cross-Cell: %q", out)
	}
}

// TestUserChangeIsRefusedRequiringANewProfile — AC5: a credential for a
// different user cannot replace alpha in place; alpha keeps its identity,
// history and Hub.
func TestUserChangeIsRefusedRequiringANewProfile(t *testing.T) {
	def := newV1Install(t)
	alpha := newV1Install(t)
	if _, err := alpha.client.CreateProject(aihubclient.ProjectCreateRequest{Name: "alpha-only"}); err != nil {
		t.Fatalf("create alpha-only: %v", err)
	}
	rawUser, err := alpha.client.CreateUser(aihubclient.UserCreateRequest{DisplayName: "w348 other", Email: "w348-other@invalid", Role: "writer"})
	if err != nil {
		t.Fatalf("create another user: %v", err)
	}
	var other struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(rawUser, &other); err != nil || other.ID == "" {
		t.Fatalf("create user answer: %s (%v)", rawUser, err)
	}
	rawKey, err := alpha.client.CreateApiKey(aihubclient.ApiKeyCreateRequest{UserID: other.ID, Name: "w348-other-key"})
	if err != nil {
		t.Fatalf("mint another user's key: %v", err)
	}
	var issued struct {
		Plain string `json:"plain"`
	}
	if err := json.Unmarshal(rawKey, &issued); err != nil || issued.Plain == "" {
		t.Fatalf("mint key answer: %s (%v)", rawKey, err)
	}
	h := w348NewHost(t)
	h.writeHost(def.url, def.adminKey, 2, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	w348WriteCellWithModel(t, h, "alpha", alpha.url, alpha.adminKey, 0, []w348WS{{path: t.TempDir(), projects: []string{"alpha-only"}}})
	h.start(30 * time.Second)
	if out, code := h.pf("", "--profile", "alpha", "--json", "projects", "list"); code != 0 || !strings.Contains(out, "alpha-only") {
		t.Fatalf("alpha did not serve before the identity change: exit %d (%q)", code, out)
	}

	// Same server, another user: identity changed -> create a new profile.
	w348WriteCellWithModel(t, h, "alpha", alpha.url, issued.Plain, 0, []w348WS{{path: t.TempDir(), projects: []string{"alpha-only"}}})
	code, out := engineReload(h.sock, "alpha") // the reload route (`pf config reload` is gone, cut-list M5)
	reload := out
	if code == http.StatusOK {
		t.Fatalf("a different user's credential was accepted in place: %q", out)
	}
	low := strings.ToLower(reload)
	if !strings.Contains(low, "new profile") && !strings.Contains(low, "unverified") && !strings.Contains(low, "identity could not be verified") {
		t.Fatalf("a different user's credential must be refused in place (new profile or unverified identity): %q", reload)
	}
	if out, code := h.pf("", "--profile", "alpha", "--json", "projects", "list"); code != 0 || !strings.Contains(out, "alpha-only") {
		t.Fatalf("the refused identity change disturbed alpha's old identity: exit %d (%q)", code, out)
	}
}

// TestVersionMismatchBlocksHostWhileLocalRepairWorks — AC9: an unknown
// layout version blocks the runtime, while a local repair verb still works.
func TestVersionMismatchBlocksHostWhileLocalRepairWorks(t *testing.T) {
	h := w348NewHost(t)
	h.writeHost("http://127.0.0.1:1", "w348-default-key", 2, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	w348WriteFile(t, filepath.Join(h.dataDir, "layout-version"), "cells-v99\n")
	served, output, code := h.boot(20 * time.Second)
	if served {
		h.stop()
		t.Fatalf("the Host started on an unknown layout version")
	}
	low := strings.ToLower(output)
	if code == 0 || (!strings.Contains(low, "layout-version") && !strings.Contains(low, "layout version")) {
		t.Fatalf("the version-mismatch refusal must name the layout version; exit %d (log %q)", code, output)
	}
	if out := w348RunWant(t, 0, h.env(), "", "config", "validate"); strings.Contains(strings.ToLower(out), "unknown") {
		t.Fatalf("local repair stopped working beside a version mismatch: %q", out)
	}
}

// TestNoWorkspaceCellServesDataPlaneWithExecutionDisabled — AC8: a Cell
// with a complete connection and no workspace loads, answers Hub data-plane
// queries, and reports execution disabled until mapped.
func TestNoWorkspaceCellServesDataPlaneWithExecutionDisabled(t *testing.T) {
	def := newV1Install(t)
	alpha := newV1Install(t)
	if _, err := alpha.client.CreateProject(aihubclient.ProjectCreateRequest{Name: "alpha-only"}); err != nil {
		t.Fatalf("create alpha-only: %v", err)
	}
	wi := alpha.newWI(t, "w348 no-workspace cell", envelopeMicro(), nil)
	h := w348NewHost(t)
	h.writeHost(def.url, def.adminKey, 2, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	w348WriteCellWithModel(t, h, "alpha", alpha.url, alpha.adminKey, 0, nil)
	h.start(30 * time.Second)

	out, code := h.pf("", "--profile", "alpha", "--json", "projects", "list")
	if code != 0 || !strings.Contains(out, "alpha-only") {
		t.Fatalf("a no-workspace Cell must answer Hub data-plane queries: exit %d (%q)", code, out)
	}
	status, body := w348UDS(t, h.sock, "GET", "/profiles", nil, "")
	if status != 200 {
		t.Fatalf("GET /profiles: %d (%s)", status, body)
	}
	row := w348ProfileRow(t, body, "alpha")
	if valid, _ := row["valid"].(bool); !valid {
		t.Fatalf("the complete no-workspace Cell must be valid: %s", body)
	}
	if disabled, _ := row["execution_disabled"].(string); disabled == "" {
		t.Fatalf("the no-workspace Cell must report execution disabled: %v", row)
	}
	if ws, _ := row["workspaces"].([]any); len(ws) != 0 {
		t.Fatalf("the no-workspace Cell reports a mapped workspace: %v", row["workspaces"])
	}
	out, code = h.pf("", "--profile", "alpha", "submit", wi)
	if code == 0 {
		t.Fatalf("execution started on a no-workspace Cell: %q", out)
	}
	if low := strings.ToLower(out); !strings.Contains(low, "workspace") && !strings.Contains(low, "execution") {
		t.Fatalf("the no-workspace execution refusal must name the reason: %q", out)
	}
}

// TestInvalidNamedCellProfileRowIsInvalid — review s20#2: parse
// /profiles and assert alpha's row carries valid=false (not a substring).
func TestInvalidNamedCellProfileRowIsInvalid(t *testing.T) {
	def := newV1Install(t)
	h := w348NewHost(t)
	h.writeHost(def.url, def.adminKey, 2, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	w348WriteFile(t, h.cellConfigPath("alpha"), "server = \n")
	h.start(30 * time.Second)
	status, body := w348UDS(t, h.sock, "GET", "/profiles", nil, "")
	if status != 200 {
		t.Fatalf("GET /profiles: %d (%s)", status, body)
	}
	row := w348ProfileRow(t, body, "alpha")
	if valid, ok := row["valid"].(bool); !ok || valid {
		t.Fatalf("alpha's /profiles row must carry valid=false: %v", row)
	}
	if reason, _ := row["reason"].(string); reason == "" {
		t.Fatalf("alpha's invalid row must carry a reason: %v", row)
	}
	if row := w348ProfileRow(t, body, "default"); row["valid"] != true {
		t.Fatalf("the valid default row must stay valid: %v", row)
	}
}

// TestConflictingCellProfileRowsAreBothInvalid — review s20#2: parse
// /profiles and assert valid=false on BOTH conflicting rows.
func TestConflictingCellProfileRowsAreBothInvalid(t *testing.T) {
	def := newV1Install(t)
	shared := newV1Install(t)
	h := w348NewHost(t)
	h.writeHost(def.url, def.adminKey, 2, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	w348WriteCellWithModel(t, h, "alpha", shared.url, shared.adminKey, 0, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	h.writeCell("beta", shared.url, shared.adminKey, 0, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	h.start(30 * time.Second)
	status, body := w348UDS(t, h.sock, "GET", "/profiles", nil, "")
	if status != 200 {
		t.Fatalf("GET /profiles: %d (%s)", status, body)
	}
	rows := w348ProfilesRows(t, body)
	for _, profile := range []string{"alpha", "beta"} {
		row, ok := rows[profile]
		if !ok {
			t.Fatalf("the conflict report drops %q: %s", profile, body)
		}
		if valid, ok := row["valid"].(bool); !ok || valid {
			t.Fatalf("%s must be invalid in its own row (no load-order winner): %v", profile, row)
		}
	}
	if row := rows["default"]; row == nil || row["valid"] != true {
		t.Fatalf("the default Cell must stay valid beside a conflict: %v", rows["default"])
	}
}

func w348SessionWI(t *testing.T, inst *v1Install, title string, actions []map[string]any) string {
	t.Helper()
	return w348ProjectWI(t, inst, v1Project, title, actions)
}

func w348ProjectWI(t *testing.T, inst *v1Install, project, title string, actions []map[string]any) string {
	t.Helper()
	wi := w113NewWI(t, inst, project, title, nil)
	// Each dispatch opens a new session; a recovered step consumes its next action.
	steps := map[string][]map[string]any{}
	for _, action := range actions {
		id := action["id"].(string)
		steps[id] = append(steps[id], action)
	}
	writePlanExtra(t, inst, wi, nil, nil, map[string]any{"session_turn": true, "by_step": steps})
	return wi
}

func w348StartWithPlans(t *testing.T, h *w348Host, plans, workflowsDir string) {
	t.Helper()
	logf, err := os.Create(h.logPath)
	if err != nil {
		t.Fatal(err)
	}
	h.logf = logf
	binDir := v1Bins(t)
	t.Cleanup(h.stop)
	args := []string{
		"--socket", h.sock,
		"--data-dir", h.dataDir,
		"--workflows-dir", workflowsDir,
		"--pi-bin", filepath.Join(binDir, "fakepi"),
		"--claude-bin", "/nonexistent/claude-test-guard",
	}
	workspace := filepath.Dir(h.dataDir)
	state := filepath.Join(h.dataDir, "station")
	// The station authorizes session directories by registration, not by hub mapping.
	// Shared directories have one entry, and a restart must use the original state.
	if h.wait == nil {
		seen := map[string]bool{}
		rows := []map[string]string{}
		for _, ws := range h.mapped {
			path := w348Physical(t, ws.path)
			if !seen[path] {
				seen[path] = true
				rows = append(rows, map[string]string{"path": path, "name": filepath.Base(path), "addedAt": time.Now().UTC().Format(time.RFC3339)})
			}
		}
		registry, err := json.Marshal(map[string]any{"version": 1, "workspaces": rows})
		if err != nil {
			t.Fatal(err)
		}
		w348WriteFile(t, filepath.Join(state, "workspaces.json"), string(registry))
	}
	t.Cleanup(func() {
		if !t.Failed() {
			return
		}
		logs, err := filepath.Glob(filepath.Join(workspace, "*", "logs", "fakepi.jsonl"))
		if err != nil {
			t.Error(err)
		}
		for _, file := range logs {
			for _, event := range fakeJournal(t, filepath.Dir(filepath.Dir(file))) {
				if event["type"] == "project_error" {
					t.Logf("project session %v %v: %v", event["wi"], event["event"], event["detail"])
				}
			}
		}
	})
	cmd := underTest.command(filepath.Join(binDir, "pf"), args)
	for i, arg := range cmd.Args {
		if strings.HasPrefix(arg, "PF_STATION_WORKSPACE=") {
			cmd.Args[i] = "PF_STATION_WORKSPACE=" + workspace
		}
	}
	cmd.Env = []string{
		"PATH=" + os.Getenv("PATH"),
		"HOME=" + h.home,
		"XDG_CONFIG_HOME=" + h.xdg,
		fakepiTestPIDEnv + "=" + os.Getenv(fakepiTestPIDEnv),
		"PF_STATION_PI=" + filepath.Join(binDir, "fakepi"),
		"PF_STATION_STATE=" + state,
		"PF_STATION_WORKSPACE=" + workspace,
		"FAKEPI_PLANS=" + plans,
		"GIT_AUTHOR_NAME=pf-e2e",
		"GIT_AUTHOR_EMAIL=pf-e2e@invalid",
		"GIT_COMMITTER_NAME=pf-e2e",
		"GIT_COMMITTER_EMAIL=pf-e2e@invalid",
	}
	cmd.Env = append(cmd.Env, h.stationEnv...)
	cmd.Dir = workspace
	cmd.Stdout, cmd.Stderr = logf, logf
	ownGroup(cmd)
	underTest.prepare(cmd)
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	h.cmd = cmd
	h.wait = make(chan error, 1)
	go func() { h.wait <- cmd.Wait() }()
}

func w348LaunchWithPlans(t *testing.T, h *w348Host, plans, workflowsDir string, bound time.Duration) {
	t.Helper()
	w348StartWithPlans(t, h, plans, workflowsDir)
	answered, exited, werr := awaitAnsweredFace(h.sock, time.Now().Add(bound), h.wait)
	if exited {
		h.cmd = nil
		c := -1
		if ee, ok := werr.(*exec.ExitError); ok {
			c = ee.ExitCode()
		}
		t.Fatalf("daemon exited during startup: exit %d (log tail: %s)", c, h.logTail())
	}
	if !answered {
		h.stop()
		t.Fatalf("daemon never answered on %s within %v (log tail: %s)", h.sock, bound, h.logTail())
	}
}

// w348Kill9 kills the Host process hard (the crash-restart scenarios).
func w348Kill9(t *testing.T, h *w348Host) {
	t.Helper()
	if h.cmd == nil || h.cmd.Process == nil {
		t.Fatal("kill -9: Host not running")
	}
	_ = h.cmd.Process.Kill()
	select {
	case <-h.wait:
	case <-time.After(10 * time.Second):
		t.Fatal("the killed Host did not exit")
	}
	h.cmd = nil
}

// w348HeldPlan scripts a fix step that holds its job running until the test
// releases dir (holdAction), and then review.
func w348HeldPlan(dir string) []map[string]any {
	return []map[string]any{holdAction("fix", dir), {"do": "envelope", "id": "review", "outcome": "completed"}}
}

// w348RotatedKey mints a fresh same-user key on inst's Hub.
func w348RotatedKey(t *testing.T, inst *v1Install, name string) string {
	t.Helper()
	raw, err := inst.client.CreateApiKey(aihubclient.ApiKeyCreateRequest{UserID: "usr_root", Name: name})
	if err != nil {
		t.Fatalf("mint rotated key: %v", err)
	}
	var issued struct {
		Plain string `json:"plain"`
	}
	if err := json.Unmarshal(raw, &issued); err != nil || issued.Plain == "" {
		t.Fatalf("mint rotated key answer: %s (%v)", raw, err)
	}
	return issued.Plain
}

// TestFollowUpUsesPFProfileNotTheCwd — AC4, after (the
// chat subscription that once named the WorkRef's Cell is retired): an
// answer from a default-mapped cwd lands on alpha when PF_PROFILE names
// it — the cwd / PF_PROFILE rules every Cell-scoped command follows: the
// running job is alpha's and the message is recorded for its step.
func TestFollowUpUsesPFProfileNotTheCwd(t *testing.T) {
	def := newV1Install(t)
	alpha := newV1Install(t)
	plans := t.TempDir()
	def.planDir, alpha.planDir = plans, plans
	hold := t.TempDir()
	wi := w348SessionWI(t, alpha, "w348 follow-up on WorkRef.profile", w348HeldPlan(hold))
	wsDefault, wsAlpha := t.TempDir(), t.TempDir()
	h := w348NewHost(t)
	h.writeHost(def.url, def.adminKey, 2, []w348WS{{path: wsDefault, projects: []string{"e2e"}}})
	w348WriteCellWithModel(t, h, "alpha", alpha.url, alpha.adminKey, 0, []w348WS{{path: wsAlpha, projects: []string{"e2e"}}})
	w348LaunchWithPlans(t, h, plans, alpha.workflowsPath(), 30*time.Second)

	if out, code := h.pf("", "--profile", "alpha", "submit", wi); code != 0 {
		t.Fatalf("submit alpha job: exit %d (%q)", code, out)
	}
	w348WaitJobStatus(t, h, "alpha", wi, "running", 30*time.Second)
	waitHeld(t, hold, 30*time.Second)
	// The cwd points at default; PF_PROFILE routes this answer to alpha.
	out, code := h.pfEnv([]string{"PF_PROFILE=alpha"}, wsDefault,
		"answer", wi, "--text", "continue", "--by", "usr_root")
	if code != 0 || !strings.Contains(out, "message recorded for step fix") {
		t.Fatalf("follow-up on the alpha WorkRef failed: exit %d (%q)", code, out)
	}
	releaseHold(t, hold)
	// the work item ran to its end on alpha
	w348WaitTerminal(t, h, alpha, wi, 60*time.Second)
}

// TestKeyRotationDrainsAndSwitchesAfterIdle — AC5: a same-identity key
// rotation is accepted pending, refuses new submits, and applies by itself
// once the Cell is idle.
func TestKeyRotationDrainsAndSwitchesAfterIdle(t *testing.T) {
	def := newV1Install(t)
	alpha := newV1Install(t)
	plans := t.TempDir()
	def.planDir, alpha.planDir = plans, plans
	hold := []map[string]any{
		{"do": "envelope", "id": "fix", "outcome": "completed", "ms": 12000},
		{"do": "envelope", "id": "review", "outcome": "completed"},
	}
	wi := w348SessionWI(t, alpha, "w348 rotation drain", hold)
	wsAlpha := t.TempDir()
	h := w348NewHost(t)
	h.writeHost(def.url, def.adminKey, 3, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	w348WriteCellWithModel(t, h, "alpha", alpha.url, alpha.adminKey, 0, []w348WS{{path: wsAlpha, projects: []string{"e2e"}}})
	w348LaunchWithPlans(t, h, plans, alpha.workflowsPath(), 30*time.Second)
	if out, code := h.pf("", "--profile", "alpha", "submit", wi); code != 0 {
		t.Fatalf("submit alpha job: exit %d (%q)", code, out)
	}
	w348WaitJobStatus(t, h, "alpha", wi, "running", 30*time.Second)

	rotated := w348RotatedKey(t, alpha, "w348-rotation")
	w348WriteCellWithModel(t, h, "alpha", alpha.url, rotated, 0, []w348WS{{path: wsAlpha, projects: []string{"e2e"}}})
	code, out := engineReload(h.sock, "alpha") // the reload route (`pf config reload` is gone, cut-list M5)
	if code != http.StatusOK {
		t.Fatalf("the same-identity rotation was not accepted: HTTP %d (%q)", code, out)
	}
	rows := w348WaitProfiles(t, h, "alpha draining", func(rows map[string]map[string]any) bool {
		row := rows["alpha"]
		if row == nil {
			return false
		}
		draining, _ := row["draining"].(bool)
		pending, _ := row["pending_change"].(string)
		return draining || pending != ""
	}, 10*time.Second)
	if pending, _ := rows["alpha"]["pending_change"].(string); pending == "" {
		t.Logf("alpha reports draining without a pending_change name: %v", rows["alpha"])
	}

	wi2 := w348SessionWI(t, alpha, "w348 rotation new submit", envelopeMicro())
	out, code = h.pf("", "--profile", "alpha", "submit", wi2)
	if code == 0 || !strings.Contains(out, "DAEMON-409") {
		t.Fatalf("a new submit was accepted while the rotation drained: exit %d (%q)", code, out)
	}
	// The running work is never killed: it reaches its terminal state.
	w348WaitTerminal(t, h, alpha, wi, 60*time.Second)
	w348WaitProfiles(t, h, "alpha idle after drain", func(rows map[string]map[string]any) bool {
		row := rows["alpha"]
		if row == nil {
			return false
		}
		draining, _ := row["draining"].(bool)
		return !draining
	}, 30*time.Second)
	if out, code := h.pf("", "--profile", "alpha", "--json", "projects", "list"); code != 0 {
		t.Fatalf("alpha stopped serving after the rotation: exit %d (%q)", code, out)
	}
}

// TestKill9DuringDrainRestoresEffectiveAndPending — AC5 (owner ruling
// r2): kill -9 during a pending drain restores the held job and the effective
// connection first; the pending change is not applied early.
func TestKill9DuringDrainRestoresEffectiveAndPending(t *testing.T) {
	def := newV1Install(t)
	alpha := newV1Install(t)
	plans := t.TempDir()
	def.planDir, alpha.planDir = plans, plans
	// the crash ends the holding process: fix's second dispatch holds again
	before, after := t.TempDir(), t.TempDir()
	wi := w348SessionWI(t, alpha, "w348 kill9 drain", w348HoldPlan(before, after))
	wsAlpha := t.TempDir()
	h := w348NewHost(t)
	h.writeHost(def.url, def.adminKey, 3, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	w348WriteCellWithModel(t, h, "alpha", alpha.url, alpha.adminKey, 0, []w348WS{{path: wsAlpha, projects: []string{"e2e"}}})
	w348LaunchWithPlans(t, h, plans, alpha.workflowsPath(), 30*time.Second)
	if out, code := h.pf("", "--profile", "alpha", "submit", wi); code != 0 {
		t.Fatalf("submit alpha job: exit %d (%q)", code, out)
	}
	w348WaitJobStatus(t, h, "alpha", wi, "running", 30*time.Second)
	waitHeld(t, before, 30*time.Second)

	rotated := w348RotatedKey(t, alpha, "w348-kill9-rotation")
	w348WriteCellWithModel(t, h, "alpha", alpha.url, rotated, 0, []w348WS{{path: wsAlpha, projects: []string{"e2e"}}})
	if code, out := engineReload(h.sock, "alpha"); code != http.StatusOK {
		t.Fatalf("rotation refused before the crash: HTTP %d (%q)", code, out)
	}
	w348WaitProfiles(t, h, "alpha draining", func(rows map[string]map[string]any) bool {
		row := rows["alpha"]
		draining, _ := row["draining"].(bool)
		pending, _ := row["pending_change"].(string)
		return row != nil && (draining || pending != "")
	}, 10*time.Second)

	w348Kill9(t, h)
	w348LaunchWithPlans(t, h, plans, alpha.workflowsPath(), 30*time.Second)

	// The held job is restored and the effective (old) connection still
	// serves; the newer on-disk key stays pending, never applied early.
	w348WaitJobStatus(t, h, "alpha", wi, "running", 30*time.Second)
	waitHeld(t, after, 30*time.Second)
	rows := w348ProfilesRows(t, func() string {
		status, body := w348UDS(t, h.sock, "GET", "/profiles", nil, "")
		if status != 200 {
			t.Fatalf("GET /profiles after restart: %d (%s)", status, body)
		}
		return body
	}())
	row := rows["alpha"]
	if row == nil {
		t.Fatalf("alpha disappeared after the crash-restart")
	}
	draining, _ := row["draining"].(bool)
	pending, _ := row["pending_change"].(string)
	if !draining && pending == "" {
		t.Fatalf("the pending rotation was applied early by the restart: %v", row)
	}
	if out, code := h.pf("", "--profile", "alpha", "--json", "projects", "list"); code != 0 {
		t.Fatalf("the restored effective connection does not serve: exit %d (%q)", code, out)
	}
	// Held work still takes a message while the change waits (A1).
	out, code := h.pf("", "--profile", "alpha", "answer", wi, "--text", "continue", "--by", "usr_root")
	if code != 0 {
		t.Fatalf("the restored held work takes no message: exit %d (%q)", code, out)
	}
	releaseHold(t, after)
	w348WaitTerminal(t, h, alpha, wi, 60*time.Second)
}

// w348WriteCellWithModel writes a named Cell as an upgraded file: it keeps an
// older release's [model] source, which still loads and is never read, so
// every scenario using it also runs a Cell through the retired table.
func w348WriteCellWithModel(t *testing.T, h *w348Host, profile, server, apiKey string, cellMax int, ws []w348WS) string {
	t.Helper()
	h.mapped = append(h.mapped, ws...)
	return w348WriteFile(t, h.cellConfigPath(profile),
		w348ConfigText(server, apiKey, "", "usr_root", 0, cellMax, ws, "[model]\nsource = \"shared-default\""))
}

// w348WriteHostWithModel writes the Host file (no [model] table).
func w348WriteHostWithModel(t *testing.T, h *w348Host, server, apiKey string, maxJobs int, ws []w348WS) string {
	t.Helper()
	return h.writeHost(server, apiKey, maxJobs, ws)
}

// w348LongPlan is one long fix turn followed by a normal completion.
func w348LongPlan(ms int) []map[string]any {
	return []map[string]any{
		{"do": "envelope", "id": "fix", "outcome": "completed", "ms": ms},
		{"do": "envelope", "id": "review", "outcome": "completed"},
	}
}

// TestWaitingJobFreesItsSlot — AC7: a job parked on a human with no
// executing process holds no execution slot; a queued job starts beside it.
func TestWaitingJobFreesItsSlot(t *testing.T) {
	def := newV1Install(t)
	alpha := newV1Install(t)
	plans := t.TempDir()
	def.planDir, alpha.planDir = plans, plans
	held := w348SessionWI(t, alpha, "w348 waiting frees slot (held)", w348LongPlan(30000))
	h := w348NewHost(t)
	w348WriteHostWithModel(t, h, def.url, def.adminKey, 1, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	w348WriteCellWithModel(t, h, "alpha", alpha.url, alpha.adminKey, 0, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	w348LaunchWithPlans(t, h, plans, alpha.workflowsPath(), 30*time.Second)
	if out, code := h.pf("", "--profile", "alpha", "submit", held); code != 0 {
		t.Fatalf("submit held job: exit %d (%q)", code, out)
	}
	w348WaitJobStatus(t, h, "alpha", held, "running", 30*time.Second)
	if out, code := h.pf("", "--profile", "alpha", "pause", held); code != 0 {
		t.Fatalf("pause the held job: exit %d (%q)", code, out)
	}
	w348WaitJobStatus(t, h, "alpha", held, "paused", 30*time.Second)
	next := w348SessionWI(t, def, "w348 waiting frees slot (queued)", envelopeMicro())
	if out, code := h.pf("", "submit", next); code != 0 {
		t.Fatalf("submit queued job: exit %d (%q)", code, out)
	}
	// Exercise slot admission immediately. The project session takes the
	// handoff and finishes the job on the normal twenty-second wake cycle.
	deadline := time.Now().Add(60 * time.Second)
	for _, args := range [][]string{{"run", "start", next}, {"run", "step", next, "fix"}} {
		if out, code := h.pf("", args...); code != 0 {
			t.Fatalf("%v: exit %d (%q)", args, code, out)
		}
	}
	w348WaitTerminal(t, h, def, next, time.Until(deadline))
	if st := def.wiStatus(t, next); st != "done" {
		t.Fatalf("the second work item closed %q, want done", st)
	}
	if job := w348WaitJobStatus(t, h, "alpha", held, "paused", 1*time.Second); job == nil {
		t.Fatalf("the paused job disappeared")
	}
}

// w348RRInjectLateDefault is the round-robin scenario's fault injection,
// test-only and off unless W348_RR_INJECT_LATE_DEFAULT_MS is set: before the
// default job is submitted it waits (bounded by that many milliseconds) for
// alpha's second job to start running — the default job then reaches its
// queue only after alpha's first job released the slot, the late enqueue a
// loaded host can produce. A bound that passes without the start is no
// failure: the scenario goes on.
func w348RRInjectLateDefault(t *testing.T, h *w348Host, a2 string) {
	t.Helper()
	raw := os.Getenv("W348_RR_INJECT_LATE_DEFAULT_MS")
	if raw == "" {
		return
	}
	ms, err := strconv.Atoi(raw)
	if err != nil || ms <= 0 {
		t.Fatalf("W348_RR_INJECT_LATE_DEFAULT_MS=%q is not a positive millisecond count", raw)
	}
	deadline := time.Now().Add(time.Duration(ms) * time.Millisecond)
	for time.Now().Before(deadline) {
		for _, j := range w348Jobs(w348StatusDoc(t, h)) {
			id, _ := j["work_item_id"].(string)
			st, _ := j["status"].(string)
			if id == a2 && st == "running" {
				t.Logf("injection: alpha's second job started before the default job was submitted")
				return
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Logf("injection: alpha's second job did not start within %dms; submitting the default job", ms)
}

// w348BarrierPlan is a fix turn that holds its job running until the test
// creates barrier (polled every 0.1 s by the fake's Run; past boundS seconds
// the Run exits 1 and the turn goes on), then completes normally.
func w348BarrierPlan(barrier string, boundS int) []map[string]any {
	wait := fmt.Sprintf(`i=0; while [ ! -e '%s' ]; do i=$((i+1)); if [ "$i" -gt %d ]; then exit 1; fi; sleep 0.1; done`, barrier, boundS*10)
	return []map[string]any{
		{"do": "envelope", "id": "fix", "run": []string{wait}, "outcome": "completed", "ms": 200},
		{"do": "envelope", "id": "review", "outcome": "completed"},
	}
}

// w348MarkedPlan is w348LongPlan whose fix turn first appends name to the
// order file — the job's own record of when it was actually dispatched.
func w348MarkedPlan(orderFile, name string, ms int) []map[string]any {
	plan := w348LongPlan(ms)
	plan[0]["run"] = []string{fmt.Sprintf(`printf '%%s\n' '%s' >> '%s'`, name, orderFile)}
	return plan
}

// w348WaitCellPending polls GET /status until every named Cell's row
// carries the wanted pending (queued, not started) count (bounded).
func w348WaitCellPending(t *testing.T, h *w348Host, want map[string]int, bound time.Duration) {
	t.Helper()
	deadline := time.Now().Add(bound)
	var last []any
	for time.Now().Before(deadline) {
		last, _ = w348StatusDoc(t, h)["cells"].([]any)
		hit := 0
		for _, it := range last {
			row, _ := it.(map[string]any)
			p, _ := row["profile"].(string)
			n, ok := row["pending"].(float64)
			if w, named := want[p]; named && ok && int(n) == w {
				hit++
			}
		}
		if hit == len(want) {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("the Cells' pending counts never reached %v within %v (last cells %v, log tail: %s)", want, bound, last, h.logTail())
}

// w348WaitFirstLine polls file until it holds a first full line and
// answers it (bounded).
func w348WaitFirstLine(t *testing.T, file string, bound time.Duration) string {
	t.Helper()
	deadline := time.Now().Add(bound)
	for time.Now().Before(deadline) {
		if raw, err := os.ReadFile(file); err == nil {
			if line, _, full := strings.Cut(string(raw), "\n"); full {
				return line
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("%s held no full line within %v", file, bound)
	return ""
}

// TestRoundRobinServesTheOtherCellBeforeTheBusyOne — AC7: with one Host
// slot, a startable Cell that did not just run gets the next slot ahead of a
// second queued job on the Cell that just finished.
func TestRoundRobinServesTheOtherCellBeforeTheBusyOne(t *testing.T) {
	def := newV1Install(t)
	alpha := newV1Install(t)
	plans := t.TempDir()
	def.planDir, alpha.planDir = plans, plans
	// a1 holds the one slot until both other jobs are queued (the barrier),
	// never for a fixed turn length a loaded host can outrun; a2 and d1 each
	// record their own dispatch in the order file.
	barrier := filepath.Join(plans, "rr-barrier")
	order := filepath.Join(plans, "rr-order")
	a1 := w348SessionWI(t, alpha, "w348 rr alpha first", w348BarrierPlan(barrier, 120))
	h := w348NewHost(t)
	w348WriteHostWithModel(t, h, def.url, def.adminKey, 1, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	w348WriteCellWithModel(t, h, "alpha", alpha.url, alpha.adminKey, 0, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	w348LaunchWithPlans(t, h, plans, alpha.workflowsPath(), 30*time.Second)
	if out, code := h.pf("", "--profile", "alpha", "submit", a1); code != 0 {
		t.Fatalf("submit alpha first: exit %d (%q)", code, out)
	}
	w348WaitJobStatus(t, h, "alpha", a1, "running", 30*time.Second)
	// Queue alpha's SECOND job before the default job: FIFO (and a race
	// between per-Cell dispatch ticks) would start it next, so only a
	// round-robin over runnable Cells can give the slot to default.
	// Creating a ready ticket earlier would let the project pick it up before a1.
	a2 := w348SessionWI(t, alpha, "w348 rr alpha second", w348MarkedPlan(order, "a2", 4000))
	if out, code := h.pf("", "--profile", "alpha", "submit", a2); code != 0 {
		t.Fatalf("submit alpha second queued: exit %d (%q)", code, out)
	}
	w348RRInjectLateDefault(t, h, a2)
	d1 := w348SessionWI(t, def, "w348 rr default", w348MarkedPlan(order, "d1", 4000))
	if out, code := h.pf("", "submit", d1); code != 0 {
		t.Fatalf("submit default queued: exit %d (%q)", code, out)
	}
	w348WaitCellPending(t, h, map[string]int{"alpha": 1, "default": 1}, 30*time.Second)
	if err := os.WriteFile(barrier, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	w348WaitTerminal(t, h, alpha, a1, 60*time.Second)
	deadline := time.Now().Add(30 * time.Second)
	started := ""
	for time.Now().Before(deadline) {
		for _, j := range w348Jobs(w348StatusDoc(t, h)) {
			st, _ := j["status"].(string)
			if st != "running" {
				continue
			}
			id, _ := j["work_item_id"].(string)
			p, _ := j["profile"].(string)
			if id == d1 {
				started = p
			}
			if id == a2 {
				started = "alpha-second"
			}
		}
		if started != "" {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if started != "default" {
		t.Fatalf("round-robin did not serve the idle Cell next; the slot went to %q (log tail: %s)", started, h.logTail())
	}
	if first := w348WaitFirstLine(t, order, 60*time.Second); first != "d1" {
		t.Fatalf("round-robin did not dispatch the idle Cell's job first; the order file starts with %q (log tail: %s)", first, h.logTail())
	}
}

// TestLoweringTheCeilingKillsNothing — AC7: lowering the Host ceiling
// stops new starts only; running work keeps running.
func TestLoweringTheCeilingKillsNothing(t *testing.T) {
	def := newV1Install(t)
	alpha := newV1Install(t)
	plans := t.TempDir()
	def.planDir, alpha.planDir = plans, plans
	a := w348SessionWI(t, alpha, "w348 lower alpha", w348LongPlan(10000))
	d := w348SessionWI(t, def, "w348 lower default", w348LongPlan(10000))
	h := w348NewHost(t)
	w348WriteHostWithModel(t, h, def.url, def.adminKey, 2, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	w348WriteCellWithModel(t, h, "alpha", alpha.url, alpha.adminKey, 0, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	w348LaunchWithPlans(t, h, plans, alpha.workflowsPath(), 30*time.Second)
	if out, code := h.pf("", "--profile", "alpha", "submit", a); code != 0 {
		t.Fatalf("submit alpha: exit %d (%q)", code, out)
	}
	if out, code := h.pf("", "submit", d); code != 0 {
		t.Fatalf("submit default: exit %d (%q)", code, out)
	}
	w348WaitJobStatus(t, h, "alpha", a, "running", 30*time.Second)
	w348WaitJobStatus(t, h, "default", d, "running", 30*time.Second)
	w348RunWant(t, 0, h.env(), "", "ops", "max", "1")
	for _, job := range []struct{ profile, wi string }{{"alpha", a}, {"default", d}} {
		doc := w348StatusDoc(t, h)
		found := false
		for _, j := range w348Jobs(doc) {
			p, _ := j["profile"].(string)
			id, _ := j["work_item_id"].(string)
			if p != job.profile || id != job.wi {
				continue
			}
			found = true
			if st, _ := j["status"].(string); st == "failed" || st == "canceled" {
				t.Fatalf("lowering the ceiling killed %s/%s: %v", job.profile, job.wi, j)
			}
		}
		if !found {
			t.Fatalf("lowering the ceiling dropped %s/%s from the job table", job.profile, job.wi)
		}
	}
}

// w348WorkspaceYAML gives a workspace the task model candidates the task
// lane reads.
func w348WorkspaceYAML(t *testing.T, path, project string) {
	t.Helper()
	w348WriteFile(t, filepath.Join(path, ".polyforge.yaml"),
		"steps:\n  "+project+":\n    task:\n      models: [\"pi:e2e\"]\n")
}

// TestUnknownOutcomeIsNotResent — AC6: a side-effecting request whose
// response is lost after the Hub applied it is not blindly resent.
func TestUnknownOutcomeIsNotResent(t *testing.T) {
	def := newV1Install(t)
	alpha := newV1Install(t)
	// posts is written on the proxy's handler goroutine and read here.
	var posts atomic.Int32
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	proxy := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		req, err := http.NewRequest(r.Method, alpha.url+r.URL.RequestURI(), strings.NewReader(string(body)))
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadGateway)
			return
		}
		req.Header = r.Header.Clone()
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadGateway)
			return
		}
		defer resp.Body.Close()
		if r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/projects") {
			posts.Add(1)
			// The Hub applied the create; the caller never sees the answer.
			_, _ = io.Copy(io.Discard, resp.Body)
			if hj, ok := w.(http.Hijacker); ok {
				if conn, _, err := hj.Hijack(); err == nil {
					_ = conn.Close()
					return
				}
			}
			http.Error(w, "answer lost", http.StatusBadGateway)
			return
		}
		for k, vals := range resp.Header {
			for _, v := range vals {
				w.Header().Add(k, v)
			}
		}
		w.WriteHeader(resp.StatusCode)
		_, _ = io.Copy(w, resp.Body)
	})}
	go func() { _ = proxy.Serve(ln) }()
	t.Cleanup(func() { _ = proxy.Close() })
	proxyURL := "http://" + ln.Addr().String()

	h := w348NewHost(t)
	h.writeHost(def.url, def.adminKey, 2, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	h.writeCell("alpha", proxyURL, alpha.adminKey, 0, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	h.start(30 * time.Second)
	out, code := h.pf("", "--profile", "alpha", "projects", "create", "--name", "once-only")
	if code == 0 {
		t.Fatalf("a create whose answer was lost reported success: %q", out)
	}
	if n := posts.Load(); n != 1 {
		t.Fatalf("the side-effecting request was sent %d times (a blind retry); it must be sent once", n)
	}
	if !w348HubProjects(t, alpha)["once-only"] {
		t.Fatalf("the Hub did not apply the one create")
	}
}

// ---------------------------------------------------------------------------
// Appended amendment (review s23#1), rewritten later: the chat
// delivery it pinned is retired; a decision of a named Cell is an entry of
// the Host decision feed carrying its WorkRef.
// ---------------------------------------------------------------------------

// TestDaemonArgvMatchesOnlyTheDaemon pins the process match the
// no-restart check counts with: the daemon itself, never another process
// that merely names the data dir.
func TestDaemonArgvMatchesOnlyTheDaemon(t *testing.T) {
	dir := "/tmp/w348-host"
	// the TS station: its entry, not a `daemon` word
	ts := tsStationHost{argv: []string{"/usr/bin/node", "--conditions=source", "/repo/apps/station/src/main.ts"}}
	for _, c := range []struct {
		argv []string
		want bool
	}{
		{[]string{"/usr/bin/node", "--conditions=source", "/repo/apps/station/src/main.ts", "--data-dir", dir}, true},
		{[]string{"/usr/bin/node", "/repo/apps/station/src/main.ts", "--data-dir=" + dir}, true},
		{[]string{"/bin/pf", "daemon", "--data-dir", dir}, false},
		{[]string{"docker", "ps", "--filter", "label=pf.verify.daemon=" + dir}, false},
		{[]string{"/usr/bin/node", "--conditions=source", "/repo/apps/station/src/main.ts", "--data-dir", dir + "-other"}, false},
	} {
		if got := w348IsDaemonArgv(ts, c.argv, dir); got != c.want {
			t.Errorf("w348IsDaemonArgv(ts, %q) = %v, want %v", c.argv, got, c.want)
		}
	}
}

// ---------------------------------------------------------------------------
// Appended amendment (polyforge#291): one directory may be a workspace of
// several Cells when the projects they map there are disjoint. A capsule is
// named <project>-<seq>, so the Cells never collide in it, and the CLI tells
// them apart by the project the invocation names.
// ---------------------------------------------------------------------------

// w348ProfilesBody reads GET /profiles once.
func w348ProfilesBody(t *testing.T, h *w348Host) string {
	t.Helper()
	status, body := w348UDS(t, h.sock, "GET", "/profiles", nil, "")
	if status != 200 {
		t.Fatalf("GET /profiles: %d (%s)", status, body)
	}
	return body
}

// w348IndexProjects answers the projects GET /profiles' effective index
// maps for profile in workspace (both sides symlink-resolved); ok=false when
// the index carries no such row.
func w348IndexProjects(t *testing.T, body, profile, workspace string) ([]string, bool) {
	t.Helper()
	var doc struct {
		Index []struct {
			Profile   string   `json:"profile"`
			Workspace string   `json:"workspace"`
			Projects  []string `json:"projects"`
		} `json:"index"`
	}
	if err := json.Unmarshal([]byte(body), &doc); err != nil {
		t.Fatalf("GET /profiles is not a profile document: %v (%q)", err, body)
	}
	want := w348Physical(t, workspace)
	for _, e := range doc.Index {
		if e.Profile == profile && w348Physical(t, e.Workspace) == want {
			return e.Projects, true
		}
	}
	return nil, false
}

// w348Physical answers a path's symlink-resolved spelling.
func w348Physical(t *testing.T, path string) string {
	t.Helper()
	p, err := filepath.EvalSymlinks(path)
	if err != nil {
		t.Fatalf("resolve %s: %v", path, err)
	}
	return p
}

// w348WantAmbiguousCwd asserts the resolver's refusal of a cwd several
// Cells map that the invocation's project does not tell apart: exit 1,
// DAEMON-400, and every candidate Cell named with the projects it maps
// there (cells: profile → project).
func w348WantAmbiguousCwd(t *testing.T, what, out string, code int, cells map[string]string) {
	t.Helper()
	if code != 1 || !strings.Contains(out, "DAEMON-400") {
		t.Fatalf("%s from a directory two Cells map must be refused DAEMON-400 (exit 1); exit %d (%q)", what, code, out)
	}
	for profile, project := range cells {
		if want := "Cell " + profile + " maps project(s) " + project; !strings.Contains(out, want) {
			t.Fatalf("%s: the ambiguity refusal must name every candidate Cell and its projects (%q): %q", what, want, out)
		}
	}
}

// w348ResolvedCell answers the Cell a `pf <pre...>` invocation run in dir
// resolves to (the profile resolver: --profile, then PF_PROFILE, then the
// cwd's mapping, then default), with the command's output and exit code
// ("" when it did not resolve). It reads `pf --json config get server`,
// whose file is the resolved Cell's (cli.toml for default,
// cli-<profile>.toml for a named Cell), and maps the server back to the
// Cell whose file names it — the scenarios give every Cell its own
// server. polyforge#286 dev.29 drops the `pf profile` probe this read
// replaces (cut-list §1.5 "cell / profile 删 CLI 外壳"); the resolver it
// printed is the one every Cell-scoped verb uses.
func (h *w348Host) resolvedCell(t *testing.T, e w348Env, dir string, pre ...string) (string, string, int) {
	t.Helper()
	out, code := w348Run(t, e, dir, "", append(append([]string(nil), pre...), "--json", "config", "get", "server")...)
	if code != 0 {
		return "", out, code
	}
	server, _ := w348JSON(t, "config get server", out)["value"].(string)
	servers := map[string]string{} // server -> Cell
	files, _ := filepath.Glob(filepath.Join(h.xdg, "polyforge", "cli*.toml"))
	re := regexp.MustCompile(`(?m)^server\s*=\s*"([^"]*)"`)
	for _, f := range files {
		raw, err := os.ReadFile(f)
		if err != nil {
			continue
		}
		m := re.FindSubmatch(raw)
		if m == nil {
			continue
		}
		name := strings.TrimSuffix(filepath.Base(f), ".toml")
		profile := "default"
		if name != "cli" {
			profile = strings.TrimPrefix(name, "cli-")
		}
		if prev, dup := servers[string(m[1])]; dup && prev != profile {
			t.Fatalf("Cells %s and %s share the server %s: the resolved Cell cannot be told by its server", prev, profile, m[1])
		}
		servers[string(m[1])] = profile
	}
	p, ok := servers[server]
	if !ok {
		t.Fatalf("`pf config get server` in %s answered %q, which no Cell file names (%v)", dir, server, servers)
	}
	return p, out, 0
}

// w348WantResolves asserts that an invocation naming no Cell, run in dir,
// resolves to profile by the cwd (w348ResolvedCell).
func w348WantResolves(t *testing.T, h *w348Host, dir, profile string) {
	t.Helper()
	got, out, code := h.resolvedCell(t, h.env(), dir)
	if code != 0 || got != profile {
		t.Fatalf("an invocation in %s must resolve to %s by the cwd; got %q (exit %d, %q)", dir, profile, got, code, out)
	}
}

// w348NoJobs asserts the Host runs no job at all: a refused command started
// nothing.
func w348NoJobs(t *testing.T, h *w348Host, what string) {
	t.Helper()
	if jobs := w348Jobs(w348StatusDoc(t, h)); len(jobs) != 0 {
		t.Fatalf("%s started work: GET /status lists %v", what, jobs)
	}
}

func w348SetAside(t *testing.T, h *w348Host) []string {
	t.Helper()
	var out []string
	for _, profile := range []string{"default", "alpha"} {
		dir := filepath.Join(h.dataDir, "cells", profile, "capsules")
		ents, err := os.ReadDir(dir)
		if err != nil {
			t.Fatalf("read %s: %v", dir, err)
		}
		for _, e := range ents {
			if strings.Contains(e.Name(), ".quarantined.") {
				out = append(out, filepath.Join(profile, e.Name()))
			}
		}
	}
	return out
}

// A shared cwd must not make a run visible in the other hub's recovery tree.
func w348WantCapsule(t *testing.T, h *w348Host, inst *v1Install, profile, wi, project string) {
	t.Helper()
	name := wiPathName(t, inst, wi)
	if !strings.HasPrefix(name, project+"-") {
		t.Fatalf("the capsule of %s is not named <project>-<seq> for %s: %q", wi, project, name)
	}
	for _, hub := range []string{"default", "alpha"} {
		dir := filepath.Join(h.dataDir, "cells", hub, "capsules", wi)
		if hub != profile {
			if w348Exists(dir) {
				t.Fatalf("capsule %s (%s) leaked into %s", name, wi, hub)
			}
			continue
		}
		run := w348JSON(t, name, w348ReadString(t, filepath.Join(dir, "run.json")))
		if got, _ := w348Field(run, "lane", "project"); got != project || run["wi"] != wi {
			t.Fatalf("%s/%s: capsule wi=%v project=%v, want %s and %s", hub, name, run["wi"], got, wi, project)
		}
	}
}

// w348HoldPlan holds the fix step (before) across a crash: the crash ends
// the holding process, and fix's next dispatch holds again (after).
func w348HoldPlan(before, after string) []map[string]any {
	return []map[string]any{
		holdAction("fix", before),
		holdAction("fix", after),
		{"do": "envelope", "id": "review", "outcome": "completed"},
	}
}

// TestSharedDirectoryDisjointProjectsServeBothCells: the
// default Cell maps directory shared for project e2e, alpha maps the same
// directory for alpha-only. Both Cells serve, each index row carries its
// projects; from cwd=shared a <project>#<seq> picks the Cell for submit and
// answer, both capsules stay in their own recovery trees, and a
// command naming no project (a bare wi_ id, projects list) is refused
// DAEMON-400 naming both Cells and starts nothing.
func TestSharedDirectoryDisjointProjectsServeBothCells(t *testing.T) {
	def := newV1Install(t)
	alpha := newV1Install(t)
	w113EnsureProject(t, alpha, "alpha-only")
	plans := t.TempDir()
	def.planDir, alpha.planDir = plans, plans
	wiDef := w348SessionWI(t, def, "w291 shared dir default", envelopeMicro())
	hold := t.TempDir()
	wiAlpha := w348ProjectWI(t, alpha, "alpha-only", "w291 shared dir alpha", w348HeldPlan(hold))
	shared := t.TempDir()
	h := w348NewHost(t)
	w348WriteHostWithModel(t, h, def.url, def.adminKey, 2, []w348WS{{path: shared, projects: []string{"e2e"}}})
	w348WriteCellWithModel(t, h, "alpha", alpha.url, alpha.adminKey, 0, []w348WS{{path: shared, projects: []string{"alpha-only"}}})
	w348LaunchWithPlans(t, h, plans, alpha.workflowsPath(), 30*time.Second)

	body := w348ProfilesBody(t, h)
	rows := w348ProfilesRows(t, body)
	for _, profile := range []string{"default", "alpha"} {
		row := rows[profile]
		if row == nil || row["valid"] != true || row["state"] != "serving" {
			t.Fatalf("a directory mapped by two Cells with disjoint projects must leave %s valid and serving: %v (%s)", profile, row, body)
		}
		if why, _ := row["execution_disabled"].(string); why != "" {
			t.Fatalf("%s's execution plane is closed: %q", profile, why)
		}
	}
	for profile, project := range map[string]string{"default": "e2e", "alpha": "alpha-only"} {
		got, ok := w348IndexProjects(t, body, profile, shared)
		if !ok || len(got) != 1 || got[0] != project {
			t.Fatalf("the index row of %s in the shared directory must carry exactly [%s]: %v (found %v, %s)", profile, project, got, ok, body)
		}
	}

	// The project picks the Cell from the shared directory: proven below by
	// the <project>#<seq> submits, each of which lands on its own Cell (the
	// `pf profile --project` probe is gone in dev.29).

	// No project named: the Cell is ambiguous, nothing is sent or started.
	defBefore := def.wiStatus(t, wiDef)
	both := map[string]string{"default": "e2e", "alpha": "alpha-only"}
	out, code := h.pf(shared, "submit", wiDef)
	w348WantAmbiguousCwd(t, "submit of a bare wi_ id", out, code, both)
	out, code = h.pf(shared, "--json", "projects", "list")
	w348WantAmbiguousCwd(t, "projects list", out, code, both)
	_, out, code = h.resolvedCell(t, h.env(), shared)
	w348WantAmbiguousCwd(t, "the resolver (config get server)", out, code, both)
	w348NoJobs(t, h, "the refused commands")
	if got := def.wiStatus(t, wiDef); got != defBefore {
		t.Fatalf("the refused bare-id submit moved %s at the hub: %q -> %q", wiDef, defBefore, got)
	}

	// The <project>#<seq> slug names the Cell.
	slugDef, slugAlpha := wiSlug(t, def, wiDef), wiSlug(t, alpha, wiAlpha)
	if out, code := h.pf(shared, "submit", slugDef); code != 0 {
		t.Fatalf("submit %s from the shared directory: exit %d (%q)", slugDef, code, out)
	}
	if out, code := h.pf(shared, "submit", slugAlpha); code != 0 {
		t.Fatalf("submit %s from the shared directory: exit %d (%q)", slugAlpha, code, out)
	}
	w348WaitJobStatus(t, h, "alpha", wiAlpha, "running", 30*time.Second)
	waitHeld(t, hold, 30*time.Second)
	w348WaitTerminal(t, h, def, wiDef, 60*time.Second)
	if st := def.wiStatus(t, wiDef); st != "done" {
		t.Fatalf("the default Cell's work item did not wrap: %s (log tail: %s)", st, h.logTail())
	}
	w348WantCapsule(t, h, def, "default", wiDef, "e2e")
	w348WantCapsule(t, h, alpha, "alpha", wiAlpha, "alpha-only")

	out, code = h.pf(shared, "answer", slugAlpha, "--text", "continue", "--by", "usr_root")
	if code != 0 {
		t.Fatalf("answer %s from the shared directory: exit %d (%q)", slugAlpha, code, out)
	}
	releaseHold(t, hold)
	w348WaitTerminal(t, h, alpha, wiAlpha, 60*time.Second)
	if st := alpha.wiStatus(t, wiAlpha); st != "done" {
		t.Fatalf("alpha's work item did not wrap after the answer: %s (log tail: %s)", st, h.logTail())
	}
	if aside := w348SetAside(t, h); len(aside) != 0 {
		t.Fatalf("a Cell set a capsule of the shared directory aside: %v", aside)
	}
}

// TestSharedDirectoryKill9RestoresBothCells under the
// crash-equals-shutdown rule: with one directory mapped by two Cells
// (disjoint projects), each Cell's work item holds mid-step, the Host is
// killed -9 and relaunched; both jobs are restored running in their own
// Cells, neither Cell sets the other's capsule aside, and each answer by its
// <project>#<seq> from the shared directory reaches its item, which runs to
// the end.
func TestSharedDirectoryKill9RestoresBothCells(t *testing.T) {
	def := newV1Install(t)
	alpha := newV1Install(t)
	w113EnsureProject(t, alpha, "alpha-only")
	plans := t.TempDir()
	def.planDir, alpha.planDir = plans, plans
	defBefore, defAfter, alphaBefore, alphaAfter := t.TempDir(), t.TempDir(), t.TempDir(), t.TempDir()
	wiDef := w348SessionWI(t, def, "w291 kill9 shared default", w348HoldPlan(defBefore, defAfter))
	wiAlpha := w348ProjectWI(t, alpha, "alpha-only", "w291 kill9 shared alpha", w348HoldPlan(alphaBefore, alphaAfter))
	shared := t.TempDir()
	h := w348NewHost(t)
	w348WriteHostWithModel(t, h, def.url, def.adminKey, 2, []w348WS{{path: shared, projects: []string{"e2e"}}})
	w348WriteCellWithModel(t, h, "alpha", alpha.url, alpha.adminKey, 0, []w348WS{{path: shared, projects: []string{"alpha-only"}}})
	w348LaunchWithPlans(t, h, plans, alpha.workflowsPath(), 30*time.Second)

	slugDef, slugAlpha := wiSlug(t, def, wiDef), wiSlug(t, alpha, wiAlpha)
	for _, slug := range []string{slugDef, slugAlpha} {
		if out, code := h.pf(shared, "submit", slug); code != 0 {
			t.Fatalf("submit %s from the shared directory: exit %d (%q)", slug, code, out)
		}
	}
	w348WaitJobStatus(t, h, "default", wiDef, "running", 30*time.Second)
	w348WaitJobStatus(t, h, "alpha", wiAlpha, "running", 30*time.Second)
	waitHeld(t, defBefore, 30*time.Second)
	waitHeld(t, alphaBefore, 30*time.Second)
	w348WantCapsule(t, h, def, "default", wiDef, "e2e")
	w348WantCapsule(t, h, alpha, "alpha", wiAlpha, "alpha-only")

	w348Kill9(t, h)
	w348LaunchWithPlans(t, h, plans, alpha.workflowsPath(), 30*time.Second)

	// Each Cell restores its own held job, in place.
	for _, job := range []struct {
		profile, wi string
	}{{"default", wiDef}, {"alpha", wiAlpha}} {
		w348WaitJobStatus(t, h, job.profile, job.wi, "running", 30*time.Second)
	}
	waitHeld(t, defAfter, 30*time.Second)
	waitHeld(t, alphaAfter, 30*time.Second)
	w348WantCapsule(t, h, def, "default", wiDef, "e2e")
	w348WantCapsule(t, h, alpha, "alpha", wiAlpha, "alpha-only")
	if aside := w348SetAside(t, h); len(aside) != 0 {
		t.Fatalf("a Cell's recovery set a capsule of the shared directory aside: %v (log tail: %s)", aside, h.logTail())
	}

	for _, slug := range []string{slugDef, slugAlpha} {
		if out, code := h.pf(shared, "answer", slug, "--text", "continue", "--by", "usr_root"); code != 0 {
			t.Fatalf("answer %s from the shared directory after the crash: exit %d (%q)", slug, code, out)
		}
	}
	releaseHold(t, defAfter)
	releaseHold(t, alphaAfter)
	w348WaitTerminal(t, h, def, wiDef, 60*time.Second)
	w348WaitTerminal(t, h, alpha, wiAlpha, 60*time.Second)
	if st := def.wiStatus(t, wiDef); st != "done" {
		t.Fatalf("the default Cell's restored item did not wrap: %s (log tail: %s)", st, h.logTail())
	}
	if st := alpha.wiStatus(t, wiAlpha); st != "done" {
		t.Fatalf("alpha's restored item did not wrap: %s (log tail: %s)", st, h.logTail())
	}
	if aside := w348SetAside(t, h); len(aside) != 0 {
		t.Fatalf("a capsule of the shared directory was set aside after the answers: %v", aside)
	}
}

// TestSharedDirectorySameProjectInvalidatesTheNamedCell:
// one directory and one project name exactly one Cell. The default Cell maps
// shared for e2e and alpha maps the same directory (through a symlink) for
// e2e too: alpha's row is invalid and its reason names the resolved
// directory and the project, the default Cell is the baseline and still
// serves, and the invalid Cell makes the directory ambiguous for nothing.
func TestSharedDirectorySameProjectInvalidatesTheNamedCell(t *testing.T) {
	def := newV1Install(t)
	alpha := newV1Install(t)
	shared := t.TempDir()
	link := filepath.Join(t.TempDir(), "shared-link")
	if err := os.Symlink(shared, link); err != nil {
		t.Fatal(err)
	}
	h := w348NewHost(t)
	h.writeHost(def.url, def.adminKey, 2, []w348WS{{path: shared, projects: []string{"e2e"}}})
	h.writeCell("alpha", alpha.url, alpha.adminKey, 0, []w348WS{{path: link, projects: []string{"e2e"}}})
	h.start(30 * time.Second)

	body := w348ProfilesBody(t, h)
	rows := w348ProfilesRows(t, body)
	row := rows["alpha"]
	if row == nil {
		t.Fatalf("the conflict report drops alpha: %s", body)
	}
	if valid, ok := row["valid"].(bool); !ok || valid {
		t.Fatalf("alpha maps e2e in the default Cell's directory and must be invalid: %v", row)
	}
	reason, _ := row["reason"].(string)
	want := "workspace " + w348Physical(t, shared) + " maps project(s) e2e in both Cells (a directory's project names one Cell)"
	if !strings.Contains(reason, want) {
		t.Fatalf("alpha's reason must name the resolved directory and the project (%q): %q", want, reason)
	}
	if drow := rows["default"]; drow == nil || drow["valid"] != true || drow["state"] != "serving" {
		t.Fatalf("the default Cell is the baseline and must stay valid and serving: %v", drow)
	}
	if _, ok := w348IndexProjects(t, body, "alpha", shared); ok {
		t.Fatalf("the invalid Cell still has a row in the effective index: %s", body)
	}

	if out := w348RunWant(t, -1, h.env(), "", "--json", "projects", "list"); !strings.Contains(out, "e2e") {
		t.Fatalf("the default Cell stopped serving beside the invalid alpha: %q", out)
	}
	// Only the default Cell maps the directory: the cwd resolves to it.
	w348WantResolves(t, h, shared, "default")
}

// TestVerifyKeyRouteRefusesAnotherUser: the
// verify half of TestW348RotateKeyVerifiesBeforeWriting without the `pf
// cell rotate-key` shell dev.29 drops (owner 12-04 O-a) — the Host's POST /profiles/{p}/verify-key, the station interface
// the launcher's rotation calls. Another user's key and a key the Hub does
// not know are refused DAEMON-409, the Cell's file stays byte for byte, and
// no answer echoes a key; the Cell's own user's key verifies.
func TestVerifyKeyRouteRefusesAnotherUser(t *testing.T) {
	def := newV1Install(t)
	alpha := newV1Install(t)
	rawUser, err := alpha.client.CreateUser(aihubclient.UserCreateRequest{DisplayName: "w348 verify other", Email: "w348-verify-other@invalid", Role: "writer"})
	if err != nil {
		t.Fatalf("create another user: %v", err)
	}
	var other struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(rawUser, &other); err != nil || other.ID == "" {
		t.Fatalf("create user answer: %s (%v)", rawUser, err)
	}
	rawKey, err := alpha.client.CreateApiKey(aihubclient.ApiKeyCreateRequest{UserID: other.ID, Name: "w348-verify-other-key"})
	if err != nil {
		t.Fatalf("mint another user's key: %v", err)
	}
	var otherKey struct {
		Plain string `json:"plain"`
	}
	if err := json.Unmarshal(rawKey, &otherKey); err != nil || otherKey.Plain == "" {
		t.Fatalf("mint key answer: %s (%v)", rawKey, err)
	}
	h := w348NewHost(t)
	h.writeHost(def.url, def.adminKey, 2, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	cellPath := w348WriteCellWithModel(t, h, "alpha", alpha.url, alpha.adminKey, 0, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	h.start(30 * time.Second)
	before, err := os.ReadFile(cellPath)
	if err != nil {
		t.Fatal(err)
	}
	verify := func(key string) (int, string) {
		body, _ := json.Marshal(map[string]string{"api_key": key})
		return w348UDS(t, h.sock, "POST", "/profiles/alpha/verify-key", nil, string(body))
	}
	for name, key := range map[string]string{"another user's key": otherKey.Plain, "an unknown key": "pfk_w348_unknown_key_value"} {
		status, body := verify(key)
		if status != http.StatusConflict || !strings.Contains(body, "DAEMON-409") {
			t.Fatalf("%s must be refused DAEMON-409: HTTP %d %s", name, status, body)
		}
		if strings.Contains(body, key) {
			t.Fatalf("the refusal of %s echoes the key: %s", name, body)
		}
	}
	if after, err := os.ReadFile(cellPath); err != nil || string(after) != string(before) {
		t.Fatalf("a refused verification changed alpha's file (%v)", err)
	}
	status, body := verify(alpha.adminKey)
	if status != http.StatusOK || strings.Contains(body, alpha.adminKey) {
		t.Fatalf("alpha's own user's key must verify without an echo: HTTP %d %s", status, body)
	}
}
