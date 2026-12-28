package test

// The one place that knows which binaries the suite drives; the tests link no implementation package. Unset means this tree's
// own build:
//
//	PF_UNDER_TEST=<path>            the pf CLI
//	AIHUB_UNDER_TEST=<argv>         the AIHub; `--data-dir D --listen ADDR` is appended
//	ENGINE_UNDER_TEST=ts [<argv>]   the station; the node process itself must hold the listening socket (v1ListensOn)
//	FAKEPI_BIN=<path>               linked, never symlinked: fakepi finds its pf beside itself
//	PFV1_PREBUILT_BINS=<dir>        all three prebuilt; the two paths above override one each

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

type engineHost interface {
	// command answers the unstarted engine process for one launch.
	command(pf string, flags []string) *exec.Cmd
	// cliEnv addresses a pf CLI at the engine listening at endpoint, the --socket value of its launch.
	cliEnv(endpoint string) []string
	// prepare must be called by every launcher once the environment is set, before Start.
	prepare(cmd *exec.Cmd)
	// isEngineArgv reports whether a live process's argv is this host's engine.
	isEngineArgv(argv []string) bool
	// front answers an endpoint for cliEnv that forwards /aihub/<path> to hub with key as the credential and everything else to
	// the engine at inner ("" = none).
	front(t *testing.T, hub, key, inner string) string
}

var underTest = selectEngineHost(os.Getenv("ENGINE_UNDER_TEST"))

// Any other value panics: a run must not silently test something else than it was asked to.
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

// tsStationHost is the TS station, one node process that takes the engine's flags and serves its unix socket.
type tsStationHost struct {
	argv []string // the station's argv prefix; empty = this tree's dev entry
}

// isEngineArgv looks for the station's entry, the last element of its argv prefix.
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

var tsPfDir sync.Map // *exec.Cmd -> the pf under test's directory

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

// stationPath puts pfDir first and drops every other directory that holds a pf: the station takes the pf a step calls from its
// own PATH, and must never find one installed on the machine running the suite.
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

// The station passes a step only allow-listed names, so what the fake harnesses need (FAKEPI_*, a scenario's knobs, the git
// identity) would never reach them. A per-launch wrapper around --pi-bin and --claude-bin sources those from a file and exec's
// the real binary in place, so that fakepi still finds its pf beside itself.
var (
	tsWrapperEnv sync.Map // *exec.Cmd -> its environment file
	tsWrapperSeq struct {
		sync.Mutex
		n int
	}
)

// tsHarnessWrappers wraps each existing --pi-bin and --claude-bin; it answers the environment file the wrappers source, "" when
// nothing was wrapped.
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

// tsStepAllowed must mirror daemonEnvNames in packages/session/src/runtime/proc/env.ts; a wrapper never touches these names.
var tsStepAllowed = map[string]bool{}

func init() {
	for _, n := range strings.Fields(`PATH HOME USER LOGNAME SHELL TZ TMPDIR LANG PWD
		http_proxy https_proxy no_proxy all_proxy HTTP_PROXY HTTPS_PROXY NO_PROXY ALL_PROXY
		SSL_CERT_FILE SSL_CERT_DIR npm_config_registry
		XDG_RUNTIME_DIR XDG_CONFIG_HOME XDG_DATA_HOME XDG_STATE_HOME XDG_CACHE_HOME
		POLYFORGE_DATA_DIR POLYFORGE_CONFIG_DIR POLYFORGE_SUPERVISOR
		GOPATH GOROOT GOPROXY GOPRIVATE GONOSUMDB GONOPROXY GOFLAGS GOTOOLCHAIN GO111MODULE GOCACHE GOMODCACHE GOCOVERDIR
		GIT_HTTP_LOW_SPEED_LIMIT GIT_HTTP_LOW_SPEED_TIME
		DOCKER_HOST DOCKER_CONTEXT DOCKER_CONFIG DOCKER_CERT_PATH DOCKER_TLS_VERIFY BUILDAH_ISOLATION`) {
		tsStepAllowed[n] = true
	}
}

var shellName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

// tsHarnessEnvScript leaves out the names the station owns (PF_*, POLYFORGE_*, the allow-list) and credential-looking ones,
// which are never written to disk. The last duplicate wins, as in exec.Cmd.Env, and a value the step already has stays.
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

// Without node on PATH the bare name makes the start fail loudly.
func tsStationDevEntry() []string {
	node, err := exec.LookPath("node")
	if err != nil {
		node = "node"
	}
	root, err := filepath.Abs("..")
	if err != nil {
		root = ".."
	}
	return []string{node, "--conditions=source", filepath.Join(root, "apps", "station", "test", "engine", "main.ts")}
}

func commandPrefix(env string, def ...string) []string {
	if v := strings.Fields(os.Getenv(env)); len(v) > 0 {
		return v
	}
	return def
}

func aihubCommand(bins, dataDir, listen string) *exec.Cmd {
	argv := commandPrefix("AIHUB_UNDER_TEST", filepath.Join(bins, "aihub"))
	return exec.Command(argv[0], append(argv[1:], "--data-dir", dataDir, "--listen", listen)...)
}

// pfUnderTest is "" before any bin dir exists.
func pfUnderTest() string {
	if v1BinDir == "" {
		return ""
	}
	return filepath.Join(v1BinDir, "pf")
}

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

var hermeticCfg struct {
	sync.Mutex
	path string
}

// hermeticConfigFile is empty, so that no ambient config file is read. It lies in the bin dir: the private TMPDIR must end empty.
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
	path := filepath.Join(v1BinDir, "config.toml")
	if err := os.WriteFile(path, []byte("# hermetic engine-read config: deliberately empty\n"), 0o600); err != nil {
		return "", err
	}
	hermeticCfg.path = path
	return path, nil
}

// --host asks for the host aggregate, not the default hub's status.
func engineStatusRaw(endpoint string, timeout time.Duration) (json.RawMessage, error) {
	return engineCLI(endpoint, timeout, "watch", "--host")
}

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

// engineHarnesses reads the engine's socket and not `pf doctor`, whose `harness claude` row also covers the workstation's list.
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

// errAwaitsReleaseEntry: only the release entry injects a harness list, so the dev entry has nothing to judge.
var errAwaitsReleaseEntry = errors.New("GET /status?harnesses=1: the TS station's dev entry injects no harness list (awaits the release entry)")

// engineReload posts /config/reload, with X-PF-Profile naming a Cell other than the default one. A transport failure is status 0
// with the error as the body.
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

func engineReloadOK(t *testing.T, endpoint, profile string) string {
	t.Helper()
	code, body := engineReload(endpoint, profile)
	if code != http.StatusOK {
		t.Fatalf("POST /config/reload (profile %q) on %s: HTTP %d: %s", profile, endpoint, code, body)
	}
	return body
}

func engineWatch(endpoint, wi string) (json.RawMessage, error) {
	return engineCLI(endpoint, 120*time.Second, "watch", wi, "--once")
}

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
		"PF_E2E_RUN=x", "POLYFORGE_X=y", "POLYFORGE_CONFIG_DIR=/account/config", "ANTHROPIC_API_KEY=never", "MY_TOKEN=never", "FAKEPI_TEST_PID=1", "FAKEPI_TEST_PID=2"}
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
	for _, k := range []string{"PF_E2E_RUN", "POLYFORGE_X", "POLYFORGE_CONFIG_DIR", "ANTHROPIC_API_KEY", "MY_TOKEN"} {
		if _, ok := got[k]; ok {
			t.Errorf("the wrapper carried %s", k)
		}
	}
	raw, _ := os.ReadFile(envFile)
	if strings.Contains(string(raw), "never") {
		t.Errorf("a credential-looking value reached the environment file: %s", raw)
	}
}

// exitDegraded stands for a refused start under the release entry: the workstation service keeps serving its pages when its
// engine refuses to start, so no exit code ever comes. The dev entry exits 78 instead.
const exitDegraded = -78

// engineDegradesOnRefusal is true for the release entry, whose service holds the engine in its own process.
func engineDegradesOnRefusal() bool {
	h, ok := underTest.(tsStationHost)
	return ok && len(h.argv) > 0
}

func refusedStartCode() int {
	if engineDegradesOnRefusal() {
		return exitDegraded
	}
	return w113ExitNeedsOperator
}

// engineRefusalLine is printed by both entries.
var engineRefusalLine = regexp.MustCompile(`(?m)^pf daemon: refusing to start: `)

var stationPagesLine = regexp.MustCompile(`Workstation listening on (\S+)`)

// awaitStart also answers degraded when, under the release entry only, the pages are up and the engine has refused to start.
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
