package test

// engine_host_test.go: the seam between the black-box suite and the
// implementation under test (polyforge#286 dev.28, PFTS plan-test R0). The
// suite drives pf, the engine and the AIHub only as processes, reads the
// engine's state only through the pf CLI, and judges disk and wire shapes
// with the frozen oracle (conformance/go/oracle); this file is the one place
// that knows which binaries those processes are and how the engine starts.
//
// Switches (unset = the Go build of this tree, exactly as before):
//
//	PF_UNDER_TEST=<path>      the pf CLI under test. A native binary is
//	                          linked into the run's bin dir like a built
//	                          one; anything else (a script, a node entry)
//	                          is symlinked there, so the path a step's PATH
//	                          and fakepi resolve stays <bin>/pf.
//	AIHUB_UNDER_TEST=<argv>   the AIHub server command: a whitespace-split
//	                          argv prefix the harness appends
//	                          `--data-dir D --listen ADDR` (and nothing
//	                          else) to. Default `<bin>/pf aihub`.
//	ENGINE_UNDER_TEST=<argv>  the engine command prefix the harness
//	                          appends the engine flags to (the flag
//	                          vocabulary below). Default `<bin>/pf daemon`.
//	ENGINE_UNDER_TEST=ts [<argv>]
//	                          the TS station (polyforge#286 dev.29,
//	                          tsStationHost): `ts` alone runs this tree's
//	                          dev entry, `node --conditions=source
//	                          <root>/packages/pf-station/src/main.ts`; a
//	                          tail after `ts` is that station's argv prefix
//	                          instead (e.g. a bundled station). The node
//	                          process itself is the station (no fork): it
//	                          holds the listening socket, as v1ListensOn
//	                          judges by pid.
//	FAKEPI_BIN=<path>         a prebuilt fakepi; default built from
//	                          ./test/fakepi (it must be linked, never
//	                          symlinked: fakepi finds its pf beside itself).
//	PFV1_PREBUILT_BINS=<dir>  test/e2e-parallel.sh's prebuilt pf + fakepi;
//	                          PF_UNDER_TEST and FAKEPI_BIN override one each.
//
// The engine flag vocabulary every launcher passes (and a dev.29 engine
// host maps onto its own launch): --socket, --server, --api-key,
// --machine-id, --data-dir, --workflows-dir, --pi-bin, --claude-bin,
// --config, --git-remote-base, --auto and the supervision bounds
// (--silence-window, --tool-window, --step-timeout, --stall-window,
// --model-error-grace). --pi-bin/--claude-bin are the harness injection
// points fakepi needs (plan-test §1.1: a hard requirement on the engine).
//
// Graybox tests (in-process runtime/observe/driver, `cli.Run`) carry the
// `gobox` build tag: they die with the Go engine, so a default build of
// this package links no internal/polyforge package (`go list -deps -test
// ./test`). test/e2e-parallel.sh builds with -tags gobox while the Go
// engine exists (E2E_TAGS overrides).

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
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/pfstatus"
)

// engineHost starts the engine under test and points pf CLIs at it.
type engineHost interface {
	// kind names the implementation: engineGo (the Go `pf daemon`) or
	// engineTS (the TS station). Only the obsolete registry
	// (obsolete_test.go) and the reports read it; every scenario drives
	// both through the same three seams below.
	kind() string
	// command answers the (unstarted) engine process for one launch: pf
	// is the pf under test, flags the engine flag vocabulary above.
	command(pf string, flags []string) *exec.Cmd
	// cliEnv answers the env entries that address a pf CLI at the engine
	// listening at endpoint (the --socket value of its launch).
	cliEnv(endpoint string) []string
	// isEngineArgv reports whether a live process's argv is an engine of
	// this host's kind (the Go `pf daemon` subcommand, the TS station's
	// entry) — the scenarios that count engine processes per data dir.
	isEngineArgv(argv []string) bool
	// front serves the data-plane stand-in v1BusinessEnv uses: an endpoint
	// a pf CLI can be addressed at (cliEnv) that forwards /aihub/<path> to
	// hub with key as the credential and relays everything else to the
	// engine at inner ("" = none).
	front(t *testing.T, hub, key, inner string) string
}

// The engine kinds (engineHost.kind).
const (
	engineGo = "go"
	engineTS = "ts"
)

// underTest is the engine host of this run (ENGINE_UNDER_TEST).
var underTest = selectEngineHost(os.Getenv("ENGINE_UNDER_TEST"))

// selectEngineHost answers the engine host a switch value names: `ts`
// (optionally followed by the station's argv prefix) is the TS station,
// anything else the Go engine (whose command reads the switch as its argv
// prefix when it starts one).
func selectEngineHost(v string) engineHost {
	f := strings.Fields(v)
	if len(f) == 0 || f[0] != engineTS {
		return goDaemonHost{}
	}
	return tsStationHost{argv: f[1:]}
}

// goDaemonHost is the Go engine: `pf daemon` on a unix socket.
type goDaemonHost struct{}

func (goDaemonHost) kind() string { return engineGo }

func (goDaemonHost) isEngineArgv(argv []string) bool {
	for _, a := range argv {
		if a == "daemon" {
			return true
		}
	}
	return false
}

func (goDaemonHost) command(pf string, flags []string) *exec.Cmd {
	argv := commandPrefix("ENGINE_UNDER_TEST", pf, "daemon")
	return exec.Command(argv[0], append(argv[1:], flags...)...)
}

func (goDaemonHost) cliEnv(endpoint string) []string {
	return []string{"PF_DAEMON_SOCKET=" + endpoint}
}

func (goDaemonHost) front(t *testing.T, hub, key, inner string) string {
	return v1CellFront(t, hub, key, inner)
}

// tsStationHost is the TS station (polyforge#286 dev.29 E6, F20): one
// node process serving the station's unix socket. Its dev entry takes the
// engine flag vocabulary above unchanged (packages/pf-station/src/main.ts;
// lanes/D29/E6/interface.md §2), the pf CLI addresses it by
// PF_DAEMON_SOCKET, the UDS routes and their JSON are dev.28's (owner
// 12-03: "CLI→引擎仍走工作站监听的 UDS、路由与 JSON 不变"), so cliEnv and
// front are the Go host's. A step or task process is known by the
// per-dispatch token it carries (PF_STEP_TOKEN / PF_TASK_TOKEN, sent as
// Authorization: Bearer), never by its process tree: a scenario that needs
// "a step" runs its probe inside a real dispatch (agentProbeEnv,
// w53_task_write_verb_guard_repro_test.go).
type tsStationHost struct {
	argv []string // the station's argv prefix; empty = this tree's dev entry
}

func (tsStationHost) kind() string { return engineTS }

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

func (h tsStationHost) command(_ string, flags []string) *exec.Cmd {
	argv := h.argv
	if len(argv) == 0 {
		argv = tsStationDevEntry()
	}
	return exec.Command(argv[0], append(append([]string(nil), argv[1:]...), flags...)...)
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
// AIHUB_UNDER_TEST, else `<bins>/pf aihub`, with the data dir and listen
// address appended.
func aihubCommand(bins, dataDir, listen string) *exec.Cmd {
	argv := commandPrefix("AIHUB_UNDER_TEST", filepath.Join(bins, "pf"), "aihub")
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
