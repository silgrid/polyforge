package test

// engine_host_test.go: the seam between the black-box suite and the
// implementation under test (polyforge#286 dev.28, PFTS plan-test R0). The
// suite drives pf, the engine and the AIHub only as processes, reads the
// engine's state only through the pf CLI, and judges disk and wire shapes
// with the frozen oracle (conformance/go/oracle); this file is the one place
// that knows which binaries those processes are and how the engine starts.
//
// The implementation under test is the TS rewrite (polyforge#286 dev.29):
// the TS pf CLI and the TS station, with the Go AIHub (cmd/aihub). Switches
// (unset = this tree's own build):
//
//	PF_UNDER_TEST=<path>      the pf CLI under test. Default: this tree's
//	                          TS pf, bundled by packages/pf-cli/scripts/
//	                          build.mjs (its first line names this node). A
//	                          native binary is linked into the run's bin dir
//	                          like a built one; anything else (a script, a
//	                          node entry) is symlinked there, so the path a
//	                          step's PATH and fakepi resolve stays <bin>/pf.
//	AIHUB_UNDER_TEST=<argv>   the AIHub server command: a whitespace-split
//	                          argv prefix the harness appends
//	                          `--data-dir D --listen ADDR` (and nothing
//	                          else) to. Default `<bin>/aihub`, built from
//	                          ./cmd/aihub.
//	ENGINE_UNDER_TEST=ts [<argv>]
//	                          the TS station (tsStationHost): unset or `ts`
//	                          alone runs this tree's dev entry, `node
//	                          --conditions=source <root>/packages/
//	                          pf-station/src/main.ts`; a tail after `ts` is
//	                          that station's argv prefix instead (e.g. the
//	                          workstation service's src.ts, the release
//	                          entry). The node process itself is the
//	                          station (no fork): it holds the listening
//	                          socket, as v1ListensOn judges by pid. Any
//	                          other value is refused.
//	FAKEPI_BIN=<path>         a prebuilt fakepi; default built from
//	                          ./test/fakepi (it must be linked, never
//	                          symlinked: fakepi finds its pf beside itself).
//	PFV1_PREBUILT_BINS=<dir>  test/e2e-parallel.sh's prebuilt pf, aihub and
//	                          fakepi; PF_UNDER_TEST and FAKEPI_BIN override
//	                          one each.
//
// The engine flag vocabulary every launcher passes (and the station's
// dev entry maps onto its own launch): --socket, --server, --api-key,
// --machine-id, --data-dir, --workflows-dir, --pi-bin, --claude-bin,
// --config, --git-remote-base, --auto and the supervision bounds
// (--silence-window, --tool-window, --step-timeout, --stall-window,
// --model-error-grace). --pi-bin/--claude-bin are the harness injection
// points fakepi needs (plan-test §1.1: a hard requirement on the engine).
//
// No test of this package links an implementation package: the suite
// drives pf, the station and the AIHub only as processes.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/pfstatus"
)

// engineHost starts the engine under test and points pf CLIs at it.
type engineHost interface {
	// command answers the (unstarted) engine process for one launch: pf
	// is the pf under test, flags the engine flag vocabulary above.
	command(pf string, flags []string) *exec.Cmd
	// cliEnv answers the env entries that address a pf CLI at the engine
	// listening at endpoint (the --socket value of its launch).
	cliEnv(endpoint string) []string
	// prepare finishes one launch's process after its environment is set
	// and before Start (every launcher calls it).
	prepare(cmd *exec.Cmd)
	// isEngineArgv reports whether a live process's argv is this host's
	// engine (the station's entry) — the scenarios that count engine
	// processes per data dir.
	isEngineArgv(argv []string) bool
	// front serves the data-plane stand-in v1BusinessEnv uses: an endpoint
	// a pf CLI can be addressed at (cliEnv) that forwards /aihub/<path> to
	// hub with key as the credential and relays everything else to the
	// engine at inner ("" = none).
	front(t *testing.T, hub, key, inner string) string
}

// underTest is the engine host of this run (ENGINE_UNDER_TEST).
var underTest = selectEngineHost(os.Getenv("ENGINE_UNDER_TEST"))

// selectEngineHost answers the engine host a switch value names: unset or
// `ts` is the TS station's dev entry, `ts <argv>` that station argv. Any
// other value panics at package start: the Go engine it once named is
// deleted (polyforge#286 dev.29), and a run must not silently test
// something else.
func selectEngineHost(v string) engineHost {
	f := strings.Fields(v)
	if len(f) > 0 && f[0] != "ts" {
		panic(fmt.Sprintf("ENGINE_UNDER_TEST=%q: only `ts [<station argv>]` (or unset) names an engine; the Go `pf daemon` is deleted", v))
	}
	if len(f) == 0 {
		return tsStationHost{}
	}
	return tsStationHost{argv: f[1:]}
}

// tsStationHost is the TS station (polyforge#286 dev.29 E6, F20): one
// node process serving the station's unix socket. Its dev entry takes the
// engine flag vocabulary above unchanged (packages/pf-station/src/main.ts;
// lanes/D29/E6/interface.md §2), the pf CLI addresses it by
// PF_DAEMON_SOCKET, the UDS routes and their JSON are dev.28's (owner
// 12-03: "CLI→引擎仍走工作站监听的 UDS、路由与 JSON 不变"), so cliEnv and
// front speak dev.28's face. A step or task process is known by the
// per-dispatch token it carries (PF_STEP_TOKEN / PF_TASK_TOKEN, sent as
// Authorization: Bearer), never by its process tree: a scenario that needs
// "a step" runs its probe inside a real dispatch (agentProbeEnv,
// w53_task_write_verb_guard_repro_test.go).
type tsStationHost struct {
	argv []string // the station's argv prefix; empty = this tree's dev entry
}

// isEngineArgv: the station's entry (the last element of its argv
// prefix: main.ts for the dev entry) is one of argv's first elements.
func (h tsStationHost) isEngineArgv(argv []string) bool {
	prefix := h.argv
	if len(prefix) == 0 {
		prefix = tsStationDevEntry()
	}
	entry := prefix[len(prefix)-1]
	for i := 0; i < len(argv) && i < len(prefix)+1; i++ {
		if argv[i] == entry {
			return true
		}
	}
	return false
}

func (h tsStationHost) command(pf string, flags []string) *exec.Cmd {
	argv := h.argv
	if len(argv) == 0 {
		argv = tsStationDevEntry()
	}
	flags, envFile := tsHarnessWrappers(flags)
	cmd := exec.Command(argv[0], append(append([]string(nil), argv[1:]...), flags...)...)
	if envFile != "" {
		tsWrapperEnv.Store(cmd, envFile)
	}
	if pf != "" {
		tsPfDir.Store(cmd, filepath.Dir(pf))
	}
	return cmd
}

// tsPfDir maps an (unstarted) station launch to the directory of the pf
// under test (command's pf argument).
var tsPfDir sync.Map // *exec.Cmd -> the pf under test's directory

// prepare puts the pf under test first on the station's PATH
// (stationPath) and writes the launch's harness environment file
// (tsHarnessWrappers).
func (tsStationHost) prepare(cmd *exec.Cmd) {
	env := cmd.Env
	if env == nil {
		env = os.Environ()
	}
	if dir, ok := tsPfDir.LoadAndDelete(cmd); ok {
		env = stationPath(env, dir.(string))
		cmd.Env = env
	}
	v, ok := tsWrapperEnv.LoadAndDelete(cmd)
	if !ok {
		return
	}
	_ = os.WriteFile(v.(string), []byte(tsHarnessEnvScript(env)), 0o600)
}

// stationPath answers env with its PATH (the last PATH entry, as exec
// applies it) rewritten for the station: pfDir first, and no other
// directory that holds a `pf` — the station takes the pf a step calls
// from its own PATH (packages/pf-station/src/engine/station.ts, lookPath
// 'pf'), so a pf installed on the machine running the suite (e.g.
// ~/.local/bin/pf) must never be the one it finds.
func stationPath(env []string, pfDir string) []string {
	path := ""
	out := make([]string, 0, len(env)+1)
	for _, kv := range env {
		if v, ok := strings.CutPrefix(kv, "PATH="); ok {
			path = v
			continue
		}
		out = append(out, kv)
	}
	parts := []string{pfDir}
	for _, d := range filepath.SplitList(path) {
		if d == "" || d == pfDir {
			continue
		}
		if fi, err := os.Stat(filepath.Join(d, "pf")); err == nil && !fi.IsDir() {
			continue
		}
		parts = append(parts, d)
	}
	return append(out, "PATH="+strings.Join(parts, string(os.PathListSeparator)))
}

// The harness binaries' environment under the TS station. The Go engine
// handed a step its own whole environment minus PF_*/POLYFORGE_* (the
// operator's `pf daemon ensure` / `pf supervise` had already reduced it to
// the allow-list); the TS station applies the allow-list itself
// (pf-engine runtime/proc/env.ts daemonEnvNames, stepenv.ts), so what the
// harness gives the engine for its fake harnesses — FAKEPI_PLANS,
// FAKEPI_TEST_PID, a scenario's knobs, the git identity — would never reach
// them. tsHarnessWrappers points --pi-bin / --claude-bin at a per-launch
// wrapper that sources the launch's environment file and exec's the real
// binary in place (same pid, same os.Executable, so fakepi still finds its
// pf beside itself); prepare writes that file from the launch's
// environment. A name the step already carries (the station's additions,
// the allow-list) is never overridden — Go's order, the additions last —
// and credential-looking names are never written (tsHarnessEnvScript).
var (
	tsWrapperEnv sync.Map // *exec.Cmd -> its environment file
	tsWrapperSeq struct {
		sync.Mutex
		n int
	}
)

// tsHarnessWrappers answers flags with each existing --pi-bin /
// --claude-bin value replaced by a wrapper, and the environment file the
// wrappers source ("" = nothing wrapped). The wrappers live in the run's
// bin dir (removed at package exit).
func tsHarnessWrappers(flags []string) ([]string, string) {
	if v1BinDir == "" {
		return flags, ""
	}
	out := append([]string(nil), flags...)
	dir, envFile := "", ""
	for i := 0; i < len(out); i++ {
		name, val, inline := out[i], "", false
		if k, v, ok := strings.Cut(name, "="); ok && (k == "--pi-bin" || k == "--claude-bin" || k == "-pi-bin" || k == "-claude-bin") {
			name, val, inline = k, v, true
		} else if (name == "--pi-bin" || name == "--claude-bin" || name == "-pi-bin" || name == "-claude-bin") && i+1 < len(out) {
			val = out[i+1]
		} else {
			continue
		}
		if fi, err := os.Stat(val); err != nil || fi.IsDir() {
			if !inline {
				i++
			}
			continue
		}
		if dir == "" {
			tsWrapperSeq.Lock()
			tsWrapperSeq.n++
			n := tsWrapperSeq.n
			tsWrapperSeq.Unlock()
			dir = filepath.Join(v1BinDir, fmt.Sprintf("ts-launch-%d", n))
			if err := os.MkdirAll(dir, 0o700); err != nil {
				return flags, ""
			}
			envFile = filepath.Join(dir, "harness-env.sh")
		}
		wrapper := filepath.Join(dir, strings.TrimLeft(name, "-"))
		script := "#!/bin/sh\n# T0 harness wrapper (engine_host_test.go tsHarnessWrappers)\n. " + shellQuote(envFile) + "\nexec " + shellQuote(val) + " \"$@\"\n"
		if err := os.WriteFile(wrapper, []byte(script), 0o700); err != nil {
			return flags, ""
		}
		if inline {
			out[i] = name + "=" + wrapper
		} else {
			out[i+1] = wrapper
			i++
		}
	}
	return out, envFile
}

// tsStepAllowed mirrors the TS station's step allow-list (pf-engine
// runtime/proc/env.ts daemonEnvNames + the LC_ family): names it passes or
// sets itself, which a wrapper never touches.
var tsStepAllowed = map[string]bool{}

func init() {
	for _, n := range strings.Fields(`PATH HOME USER LOGNAME SHELL TZ TMPDIR LANG PWD
		http_proxy https_proxy no_proxy all_proxy HTTP_PROXY HTTPS_PROXY NO_PROXY ALL_PROXY
		SSL_CERT_FILE SSL_CERT_DIR npm_config_registry
		XDG_RUNTIME_DIR XDG_CONFIG_HOME XDG_DATA_HOME XDG_STATE_HOME XDG_CACHE_HOME
		POLYFORGE_DATA_DIR POLYFORGE_SUPERVISOR
		GOPATH GOROOT GOPROXY GOPRIVATE GONOSUMDB GONOPROXY GOFLAGS GOTOOLCHAIN GO111MODULE GOCACHE GOMODCACHE GOCOVERDIR
		GIT_HTTP_LOW_SPEED_LIMIT GIT_HTTP_LOW_SPEED_TIME
		DOCKER_HOST DOCKER_CONTEXT DOCKER_CONFIG DOCKER_CERT_PATH DOCKER_TLS_VERIFY BUILDAH_ISOLATION`) {
		tsStepAllowed[n] = true
	}
}

var shellName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

// tsHarnessEnvScript renders the entries of env a wrapper carries: not
// PF_*/POLYFORGE_* (no engine hands those to a step), not allow-listed
// (tsStepAllowed: the station's own), not credential-looking (never
// written to disk), a shell-safe name; the last duplicate wins, as in
// exec.Cmd.Env. Each export yields to a value the step already has.
func tsHarnessEnvScript(env []string) string {
	vals := map[string]string{}
	var order []string
	for _, kv := range env {
		k, v, ok := strings.Cut(kv, "=")
		if !ok || !shellName.MatchString(k) || strings.HasPrefix(k, "PF_") || strings.HasPrefix(k, "POLYFORGE_") ||
			tsStepAllowed[k] || strings.HasPrefix(k, "LC_") || credentialLooking(k) {
			continue
		}
		if _, seen := vals[k]; !seen {
			order = append(order, k)
		}
		vals[k] = v
	}
	var b strings.Builder
	for _, k := range order {
		fmt.Fprintf(&b, "[ -n \"${%s+x}\" ] || export %s=%s\n", k, k, shellQuote(vals[k]))
	}
	return b.String()
}

// credentialLooking: ANTHROPIC_*, or a name ending in TOKEN, KEY or SECRET,
// or containing PASSWORD/PASSWD (case-insensitive) — the TS station's own
// credential test (env.ts suspectDaemonEnv).
func credentialLooking(name string) bool {
	up := strings.ToUpper(name)
	return strings.HasPrefix(up, "ANTHROPIC_") || strings.HasSuffix(up, "TOKEN") || strings.HasSuffix(up, "KEY") ||
		strings.HasSuffix(up, "SECRET") || strings.Contains(up, "PASSWORD") || strings.Contains(up, "PASSWD")
}

func (tsStationHost) cliEnv(endpoint string) []string {
	return []string{"PF_DAEMON_SOCKET=" + endpoint}
}

func (tsStationHost) front(t *testing.T, hub, key, inner string) string {
	return v1CellFront(t, hub, key, inner)
}

// tsStationDevEntry answers this tree's station dev entry: node (from
// PATH; "node" when absent, so the start fails loudly) with the source
// export condition on packages/pf-station/src/main.ts. The tests run with
// cwd = test/, so the module root is "..".
func tsStationDevEntry() []string {
	node, err := exec.LookPath("node")
	if err != nil {
		node = "node"
	}
	root, err := filepath.Abs("..")
	if err != nil {
		root = ".."
	}
	return []string{node, "--conditions=source", filepath.Join(root, "packages", "pf-station", "src", "main.ts")}
}

// commandPrefix answers the argv prefix of a switchable command: the
// switch's whitespace-split value, else def (the pf under test and its
// subcommand).
func commandPrefix(env string, def ...string) []string {
	if v := strings.Fields(os.Getenv(env)); len(v) > 0 {
		return v
	}
	return def
}

// aihubCommand answers the (unstarted) AIHub server process of an install:
// AIHUB_UNDER_TEST, else `<bins>/aihub`, with the data dir and listen
// address appended.
func aihubCommand(bins, dataDir, listen string) *exec.Cmd {
	argv := commandPrefix("AIHUB_UNDER_TEST", filepath.Join(bins, "aihub"))
	return exec.Command(argv[0], append(argv[1:], "--data-dir", dataDir, "--listen", listen)...)
}

// pfUnderTest answers the pf CLI of this run's bin dir (v1Bins built or
// linked it); "" before any bin dir exists.
func pfUnderTest() string {
	if v1BinDir == "" {
		return ""
	}
	return filepath.Join(v1BinDir, "pf")
}

// engineCLI runs one pf CLI read against the engine at endpoint and
// answers its stdout (the --json document). A non-zero exit is an error
// carrying stderr: the engine is down, not serving yet, or refused.
func engineCLI(endpoint string, timeout time.Duration, args ...string) ([]byte, error) {
	pf := pfUnderTest()
	if pf == "" {
		return nil, fmt.Errorf("engine read before the bin dir exists")
	}
	cfg, err := hermeticConfigFile()
	if err != nil {
		return nil, err
	}
	cmd := exec.Command(pf, append([]string{"--config", cfg, "--json"}, args...)...)
	cmd.Env = append(os.Environ(), underTest.cliEnv(endpoint)...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	select {
	case err = <-done:
	case <-time.After(timeout):
		_ = cmd.Process.Kill()
		<-done
		return nil, fmt.Errorf("pf %v: no answer within %v", args, timeout)
	}
	if err != nil {
		return nil, fmt.Errorf("pf %v: %v: %s", args, err, strings.TrimSpace(stderr.String()))
	}
	return stdout.Bytes(), nil
}

// hermeticCfg guards the one empty config file engine reads share.
var hermeticCfg struct {
	sync.Mutex
	path string
}

// hermeticConfigFile answers an empty cli.toml in the run's bin dir (the
// engine reads' --config: no ambient config file is read; the bin dir is
// removed at package exit, so the private TMPDIR still ends empty).
func hermeticConfigFile() (string, error) {
	hermeticCfg.Lock()
	defer hermeticCfg.Unlock()
	if hermeticCfg.path != "" {
		if _, err := os.Stat(hermeticCfg.path); err == nil {
			return hermeticCfg.path, nil
		}
	}
	if v1BinDir == "" {
		return "", fmt.Errorf("engine read before the bin dir exists")
	}
	path := filepath.Join(v1BinDir, "engine-read-cli.toml")
	if err := os.WriteFile(path, []byte("# hermetic engine-read config: deliberately empty\n"), 0o600); err != nil {
		return "", err
	}
	hermeticCfg.path = path
	return path, nil
}

// engineStatusRaw answers the engine's status document (`pf --json ops
// status`: the Host aggregate, no Cell selected).
func engineStatusRaw(endpoint string, timeout time.Duration) (json.RawMessage, error) {
	return engineCLI(endpoint, timeout, "ops", "status")
}

// engineStatus is engineStatusRaw decoded with the oracle.
func engineStatus(endpoint string) (*pfstatus.StatusResponse, json.RawMessage, error) {
	raw, err := engineStatusRaw(endpoint, 120*time.Second)
	if err != nil {
		return nil, nil, err
	}
	var st pfstatus.StatusResponse
	if err := json.Unmarshal(raw, &st); err != nil {
		return nil, raw, fmt.Errorf("status undecodable: %v (%s)", err, raw)
	}
	return &st, raw, nil
}

// engineHarnesses answers the engine's view of the step harness binaries
// of the default Cell: GET /status?harnesses=1 on the engine's socket (the
// read `pf --json doctor`'s cells.default.harnesses relays). It is read
// here directly, not through the doctor, so the suite's harness facts do not
// hang on the doctor's report (polyforge#286 owner ruling 12-04: the doctor's
// `harness claude` row joins the workstation's harness list). A non-2xx
// answer or an undecodable body is an error.
func engineHarnesses(endpoint string) (map[string]pfstatus.HarnessStatus, error) {
	client := &http.Client{Timeout: 120 * time.Second, Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", endpoint)
		},
	}}
	resp, err := client.Get("http://daemon/status?harnesses=1")
	if err != nil {
		return nil, fmt.Errorf("GET /status?harnesses=1: %v", err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, fmt.Errorf("GET /status?harnesses=1: %v", err)
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("GET /status?harnesses=1: HTTP %d: %s", resp.StatusCode, body)
	}
	var st pfstatus.StatusResponse
	if err := json.Unmarshal(body, &st); err != nil {
		return nil, fmt.Errorf("GET /status?harnesses=1: undecodable: %v (%s)", err, body)
	}
	if st.Harnesses == nil {
		if h, ok := underTest.(tsStationHost); ok && len(h.argv) == 0 {
			return nil, fmt.Errorf("%w (%s)", errAwaitsReleaseEntry, body)
		}
		return nil, fmt.Errorf("GET /status?harnesses=1: no harness facts (%s)", body)
	}
	return st.Harnesses, nil
}

// errAwaitsReleaseEntry: the TS station's dev entry injects no harness
// list (lanes/D29/E6 F20: the release entry, the workstation service,
// injects it), so a harness read against `ENGINE_UNDER_TEST=ts` has
// nothing to judge. Main-session ruling 12-04: such a case is not a
// failure under the dev entry; it is listed apart ("等发布入口") and rerun
// against the released station entry. skipAwaitsReleaseEntry is the one
// place that turns it into a skip, under the awaitsReleaseEntrySkip prefix
// a report greps for.
var errAwaitsReleaseEntry = errors.New("GET /status?harnesses=1: the TS station's dev entry injects no harness list (awaits the release entry)")

// awaitsReleaseEntrySkip prefixes the skip of a case that waits for the
// released station entry.
const awaitsReleaseEntrySkip = "AWAITS-RELEASE-ENTRY: "

// skipAwaitsReleaseEntry skips t when err is errAwaitsReleaseEntry.
func skipAwaitsReleaseEntry(t *testing.T, err error) {
	t.Helper()
	if errors.Is(err, errAwaitsReleaseEntry) {
		t.Skip(awaitsReleaseEntrySkip + err.Error())
	}
}

// engineReload asks the engine at endpoint to re-read its config — POST
// /config/reload, with X-PF-Profile naming a Cell other than the default
// one (the Host applies that Cell's file: adds an absent Cell, repairs an
// invalid one, reloads a serving one). It is the station interface the
// deleted `pf [--profile P] config reload` drove (polyforge#286 dev.29:
// cut-list M5 drops the verb, the route stays; allowed difference
// A-C4-5). It answers the HTTP status and the body; a transport failure
// is status 0 with the error as the body.
func engineReload(endpoint, profile string) (int, string) {
	client := &http.Client{Timeout: 120 * time.Second, Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", endpoint)
		},
	}}
	req, err := http.NewRequest(http.MethodPost, "http://daemon/config/reload", strings.NewReader("{}"))
	if err != nil {
		return 0, err.Error()
	}
	req.Header.Set("Content-Type", "application/json")
	if profile != "" && profile != "default" {
		req.Header.Set("X-PF-Profile", profile)
	}
	resp, err := client.Do(req)
	if err != nil {
		return 0, err.Error()
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, strings.TrimSpace(string(body))
}

// engineReloadOK is engineReload that fails t unless the engine answered 200.
func engineReloadOK(t *testing.T, endpoint, profile string) string {
	t.Helper()
	code, body := engineReload(endpoint, profile)
	if code != http.StatusOK {
		t.Fatalf("POST /config/reload (profile %q) on %s: HTTP %d: %s", profile, endpoint, code, body)
	}
	return body
}

// engineWatch answers one work item's watch snapshot document (`pf --json
// watch <wi> --once`).
func engineWatch(endpoint, wi string) (json.RawMessage, error) {
	return engineCLI(endpoint, 120*time.Second, "watch", wi, "--once")
}

// TestTSHarnessWrapperCarriesTheHarnessEnv pins tsHarnessWrappers: an
// existing --pi-bin is replaced by a wrapper that exec's it with the
// launch's harness names (FAKEPI_*, a scenario knob, the git identity),
// never a PF_* name, an allow-listed one or a credential-looking one, and
// never over a value the step already carries.
func TestTSHarnessWrapperCarriesTheHarnessEnv(t *testing.T) {
	v1Bins(t)
	envBin, err := exec.LookPath("env")
	if err != nil {
		t.Skip("no env binary")
	}
	flags, envFile := tsHarnessWrappers([]string{"--socket", "/x.sock", "--pi-bin", envBin, "--claude-bin", "/nonexistent/claude-test-guard"})
	if envFile == "" || flags[3] == envBin || flags[5] != "/nonexistent/claude-test-guard" {
		t.Fatalf("wrapped flags %v (env file %q): want --pi-bin wrapped, the missing --claude-bin kept", flags, envFile)
	}
	launch := []string{"PATH=/launch/path", "FAKEPI_PLANS=/plans", "W53_KNOB=a 'quoted' value", "GIT_AUTHOR_NAME=pf-e2e",
		"PF_E2E_RUN=x", "POLYFORGE_X=y", "ANTHROPIC_API_KEY=never", "MY_TOKEN=never", "FAKEPI_TEST_PID=1", "FAKEPI_TEST_PID=2"}
	if err := os.WriteFile(envFile, []byte(tsHarnessEnvScript(launch)), 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(flags[3])
	cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "GIT_AUTHOR_NAME=set-by-the-station"}
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("the wrapper: %v", err)
	}
	got := map[string]string{}
	for _, kv := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		if k, v, ok := strings.Cut(kv, "="); ok {
			got[k] = v
		}
	}
	for k, want := range map[string]string{"FAKEPI_PLANS": "/plans", "W53_KNOB": "a 'quoted' value", "FAKEPI_TEST_PID": "2", "GIT_AUTHOR_NAME": "set-by-the-station", "PATH": os.Getenv("PATH")} {
		if got[k] != want {
			t.Errorf("%s = %q, want %q", k, got[k], want)
		}
	}
	for _, k := range []string{"PF_E2E_RUN", "POLYFORGE_X", "ANTHROPIC_API_KEY", "MY_TOKEN"} {
		if _, ok := got[k]; ok {
			t.Errorf("the wrapper carried %s", k)
		}
	}
	raw, _ := os.ReadFile(envFile)
	if strings.Contains(string(raw), "never") {
		t.Errorf("a credential-looking value reached the environment file: %s", raw)
	}
}

// exitDegraded is the code a start helper (w113Daemon.boot, w348Host.boot)
// answers for a refused start the release entry survives (F2 degraded
// mode, the main session's product ruling 12-04; allowed difference A-F2-1):
// the workstation service keeps serving its pages when its
// in-process engine refuses to start, so no exit code ever comes. The
// helper has verified the degraded state (awaitStart) and stopped the
// process before answering it; the refusal text stays the caller's to
// judge against Go's. The Go daemon and the dev entry exit 78 instead.
const exitDegraded = -78

// engineDegradesOnRefusal reports whether the engine under test is the
// release entry (`ENGINE_UNDER_TEST="ts <argv>"`: the workstation service,
// the engine in its process): it degrades on a refused start instead of
// exiting.
func engineDegradesOnRefusal() bool {
	h, ok := underTest.(tsStationHost)
	return ok && len(h.argv) > 0
}

// refusedStartCode is the code a refused start answers under this run's
// engine: Go's daemon.ExitNeedsOperator (78), or exitDegraded under the
// release entry.
func refusedStartCode() int {
	if engineDegradesOnRefusal() {
		return exitDegraded
	}
	return w113ExitNeedsOperator
}

// engineRefusalLine is the engine's refused-start line on the log (Go
// daemon/main.go "pf daemon: refusing to start: …", the TS station's
// main.ts and the service's src.ts alike).
var engineRefusalLine = regexp.MustCompile(`(?m)^pf daemon: refusing to start: `)

// stationPagesLine is the workstation service's listening line.
var stationPagesLine = regexp.MustCompile(`Workstation listening on (\S+)`)

// awaitStart waits until the engine face at sock answers, the process
// exits (exit), or — under the release entry only — the degraded refusal
// shows: the process still running, its log at logPath carrying the
// engine's refusal and its pages' listening line, the pages answering
// HTTP, and the engine face not answering.
func awaitStart(sock, logPath string, deadline time.Time, exit <-chan error) (answered, exited, degraded bool, werr error) {
	for {
		if _, err := engineStatusRaw(sock, 5*time.Second); err == nil {
			return true, false, false, nil
		}
		select {
		case werr := <-exit:
			return false, true, false, werr
		default:
		}
		if engineDegradesOnRefusal() && degradedRefusal(sock, logPath) {
			select {
			case werr := <-exit: // it exited meanwhile after all: an exit, not a degraded station
				return false, true, false, werr
			default:
				return false, false, true, nil
			}
		}
		if time.Now().After(deadline) {
			return false, false, false, nil
		}
		time.Sleep(25 * time.Millisecond)
	}
}

// degradedRefusal: the log carries the engine's refusal and the pages'
// listening line, the pages answer, the engine face does not.
func degradedRefusal(sock, logPath string) bool {
	raw, err := os.ReadFile(logPath)
	if err != nil || !engineRefusalLine.Match(raw) {
		return false
	}
	m := stationPagesLine.FindSubmatch(raw)
	if m == nil {
		return false
	}
	c := &http.Client{Timeout: 5 * time.Second}
	resp, err := c.Get("http://" + string(m[1]) + "/")
	if err != nil {
		return false
	}
	_ = resp.Body.Close()
	_, err = engineStatusRaw(sock, 2*time.Second)
	return err != nil
}
