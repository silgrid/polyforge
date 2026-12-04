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
	// command answers the (unstarted) engine process for one launch: pf
	// is the pf under test, flags the engine flag vocabulary above.
	command(pf string, flags []string) *exec.Cmd
	// cliEnv answers the env entries that address a pf CLI at the engine
	// listening at endpoint (the --socket value of its launch).
	cliEnv(endpoint string) []string
	// front serves the data-plane stand-in v1BusinessEnv uses: an endpoint
	// a pf CLI can be addressed at (cliEnv) that forwards /aihub/<path> to
	// hub with key as the credential and relays everything else to the
	// engine at inner ("" = none).
	front(t *testing.T, hub, key, inner string) string
}

// underTest is the engine host of this run.
var underTest engineHost = goDaemonHost{}

// goDaemonHost is the Go engine: `pf daemon` on a unix socket.
type goDaemonHost struct{}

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
		return nil, fmt.Errorf("GET /status?harnesses=1: no harness facts (%s)", body)
	}
	return st.Harnesses, nil
}

// engineWatch answers one work item's watch snapshot document (`pf --json
// watch <wi> --once`).
func engineWatch(endpoint, wi string) (json.RawMessage, error) {
	return engineCLI(endpoint, 120*time.Second, "watch", wi, "--once")
}
