// Package testenv gives test binaries a hermetic process environment.
//
// Several production paths default to the operator's real home: the daemon
// data dir (~/.local/share/polyforge), the shared cli.toml
// (~/.config/polyforge), $XDG_RUNTIME_DIR scratch, the harness session
// store (~/.pi). A test that forgets an explicit flag would otherwise read
// or WRITE the real install. Every test package calls Main from its
// TestMain so HOME and the XDG/POLYFORGE_* roots point at a throwaway
// directory for the whole package run.
//
// tmux is hermetic as well: TMUX_TMPDIR names a scratch dir and TMUX is
// unset, so a test that reaches tmux starts its own private server.
//
// Git configuration is hermetic too: GIT_CONFIG_GLOBAL names a scratch
// global config carrying only a test identity and git's automatic
// housekeeping turned off, and GIT_CONFIG_NOSYSTEM
// drops the system file, so no test reads (or, through
// `git config --global`, WRITES) the operator's real ~/.gitconfig, and no
// operator setting (core.hooksPath, url.insteadOf, ...) changes what a
// test observes. Main also guards the real file: its content is hashed
// before and after the run and a change fails the package. It guards the
// null device the same way: /dev/null must still be a character device
// after the run, because a regular file there breaks every `2>/dev/null`
// and any git that reads it as config.
//
// The machine's own station settings never reach a test either: every
// PF_STATION_* entry is dropped and PF_STATION_STATE names a directory under
// the throwaway HOME, so a station a test starts (the workstation service,
// the boot loader) never writes the live station's state directory.
//
// TMPDIR is private to the run (GOTMPDIR is unset, so t.TempDir() uses it
// too) and must be empty again at its end: temp files and dirs the tests —
// or the processes they start with the inherited environment — make land
// there, so anything left is this run's leak, attributable even while
// other test processes share the machine's /tmp. A leftover fails the
// package; tests use t.TempDir() or remove what they made in t.Cleanup.
// Output meant to outlive the run goes under OrigTempDir().
package testenv

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

const activeEnv = "TESTENV_ISOLATED"

// origTmpEnv carries the temp dir the test binary started with (see
// OrigTempDir) into re-exec'd helpers as well.
const origTmpEnv = "TESTENV_ORIG_TMPDIR"

// OrigTempDir is the temp dir the test binary was started with, before
// Main pointed TMPDIR at the run's private one: the place for output that
// must outlive the run (instrumented-coverage data, say), which the
// leftover check would otherwise report and delete.
func OrigTempDir() string {
	if d := os.Getenv(origTmpEnv); d != "" {
		return d
	}
	return os.TempDir()
}

// Test git identity written into the scratch global config.
const (
	TestGitName  = "pf-test"
	TestGitEmail = "pf-test@invalid"
)

// gitNoAutoHousekeeping turns off the gc and maintenance a git command may
// start by itself after its work.
const gitNoAutoHousekeeping = "[gc]\n\tauto = 0\n[maintenance]\n\tauto = false\n"

// Main isolates the process environment, runs the package's tests and
// exits. Use as: func TestMain(m *testing.M) { testenv.Main(m) }.
//
// atExit checks run after the tests, while the isolated environment is
// still in place; an error from any of them is reported and fails the
// run (e.g. the acceptance package asserts no process it started is
// still alive).
func Main(m *testing.M, atExit ...func() error) {
	code, err := run(m, atExit)
	if err != nil {
		fmt.Fprintln(os.Stderr, "testenv:", err)
		os.Exit(2)
	}
	os.Exit(code)
}

func run(m *testing.M, atExit []func() error) (int, error) {
	// A test binary re-exec'd as a helper subprocess inherits the already
	// isolated environment: do not create (and leak) another home.
	if os.Getenv(activeEnv) != "" {
		return m.Run(), nil
	}
	// The operator's real global git config files, located BEFORE HOME is
	// relocated, and their content fingerprint: the guard below fails the
	// run if a test modified (or created) one.
	guarded := realGitConfigs()
	before := fingerprint(guarded)

	os.Setenv(activeEnv, "1")
	home, err := os.MkdirTemp("", "pf-test-home-")
	if err != nil {
		return 0, err
	}
	defer os.RemoveAll(home)
	os.Setenv(origTmpEnv, os.TempDir())
	tmp, err := shortTmpDir()
	if err != nil {
		// no usable /tmp (a sandbox, a minimal container): the caller's
		// temp dir still works, only long socket paths may not
		fmt.Fprintf(os.Stderr, "testenv: warning: %v; the private TMPDIR goes under %s instead (unix socket paths may exceed 107 bytes)\n", err, os.TempDir())
		if tmp, err = os.MkdirTemp("", "pf"); err != nil {
			return 0, err
		}
	}
	defer os.RemoveAll(tmp)

	// Hermetic git: a scratch global config holding the test identity
	// (commits in test repos need one), and no system config. Automatic
	// housekeeping is off: a commit in a clone of a repo past gc.auto's
	// loose-object threshold starts a detached gc that outlives the test
	// and its temp dir.
	gitGlobal := filepath.Join(home, ".gitconfig")
	ident := "[user]\n\tname = " + TestGitName + "\n\temail = " + TestGitEmail + "\n" + gitNoAutoHousekeeping
	if err := os.WriteFile(gitGlobal, []byte(ident), 0o600); err != nil {
		return 0, err
	}
	os.Setenv("GIT_CONFIG_GLOBAL", gitGlobal)
	os.Setenv("GIT_CONFIG_NOSYSTEM", "1")

	// Tests that shell out to the go toolchain (the acceptance harness
	// builds binaries) must keep the real build/module caches.
	if realHome, herr := os.UserHomeDir(); herr == nil {
		if os.Getenv("GOCACHE") == "" {
			cache := os.Getenv("XDG_CACHE_HOME")
			if cache == "" {
				cache = filepath.Join(realHome, ".cache")
			}
			os.Setenv("GOCACHE", filepath.Join(cache, "go-build"))
		}
		if os.Getenv("GOPATH") == "" {
			os.Setenv("GOPATH", filepath.Join(realHome, "go"))
		}
	}

	runtimeDir := filepath.Join(home, "run")
	if err := os.MkdirAll(runtimeDir, 0o700); err != nil {
		return 0, err
	}
	// A private tmux server: `pf daemon ensure` and the
	// doctor talk to the default tmux server, which is keyed by
	// TMUX_TMPDIR once TMUX is unset — never the operator's live one.
	tmuxDir := filepath.Join(home, "tmux")
	if err := os.MkdirAll(tmuxDir, 0o700); err != nil {
		return 0, err
	}
	for k, v := range map[string]string{
		"HOME":               home,
		"XDG_CONFIG_HOME":    filepath.Join(home, ".config"),
		"XDG_DATA_HOME":      filepath.Join(home, ".local", "share"),
		"XDG_STATE_HOME":     filepath.Join(home, ".local", "state"),
		"XDG_CACHE_HOME":     filepath.Join(home, ".cache"),
		"XDG_RUNTIME_DIR":    runtimeDir,
		"POLYFORGE_DATA_DIR": filepath.Join(home, ".local", "share", "polyforge"),
		"TMUX_TMPDIR":        tmuxDir,
		"TMPDIR":             tmp,
		// node keeps its compile cache in os.tmpdir() unless told otherwise
		"NODE_COMPILE_CACHE": filepath.Join(home, ".cache", "node-compile-cache"),
	} {
		os.Setenv(k, v)
	}
	// Ambient daemon/connection settings must not leak in either.
	// (GOTMPDIR too: t.TempDir() prefers it to the private TMPDIR. The
	// step-process Cell facts are the same leak class: a step dispatched
	// on a machine serving several Cells carries PF_CELL, PF_CELL_SERVER,
	// PF_DEPLOY_ENV and PF_CELL_TARGETS — the last naming the operator's
	// deploy configuration file — and the deploy acceptance tests must
	// not see a serving-Cell machine the test world never built.
	// PF_CAPSULE is the same class: a step's capsule root, whose
	// runtime-state/target-branch.json makes the verify-scope engine take
	// an epic child ticket's target branch as the default diff base, while
	// the tests' synthetic repositories build only origin/main.)
	for _, k := range []string{"PF_DAEMON_SOCKET", "POLYFORGE_CONFIG_DIR", "PF_WI_ID", "PF_DAEMON_ID", "POLYFORGE_MACHINE_ID", "TMUX", "TMUX_PANE", "PI_CODING_AGENT_DIR", "GOTMPDIR", "PF_CELL", "PF_CELL_SERVER", "PF_DEPLOY_ENV", "PF_CELL_TARGETS", "PF_CAPSULE"} {
		os.Unsetenv(k)
	}
	// The machine's own station: a polyforge host runs the tests too, and
	// its settings (PF_STATION_*: state directory, pf, web, origin, ...)
	// would point every station a test starts at the live one — the
	// workstation service writes components/host-info.json into its state
	// directory when it starts, and an unset one means the default under
	// /var/lib (the boot loader). The run gets a state directory of its own
	// under the throwaway HOME, and none of the other settings.
	for _, kv := range os.Environ() {
		if k, _, _ := strings.Cut(kv, "="); strings.HasPrefix(k, "PF_STATION_") {
			os.Unsetenv(k)
		}
	}
	os.Setenv("PF_STATION_STATE", filepath.Join(home, "station-state"))
	code := m.Run()
	for _, check := range atExit {
		if cerr := check(); cerr != nil {
			fmt.Fprintln(os.Stderr, "testenv: FAIL:", cerr)
			code = 1
		}
	}
	if after := fingerprint(guarded); !bytes.Equal(before, after) {
		fmt.Fprintf(os.Stderr, "testenv: FAIL: the operator's real global git config changed during the test run (%v): a test wrote past the hermetic GIT_CONFIG_GLOBAL\n", guarded)
		code = 1
	}
	if nerr := nullDeviceErr(os.DevNull); nerr != nil {
		fmt.Fprintf(os.Stderr, "testenv: FAIL: %s is no longer a character device after the test run (%v): a test or a process it started replaced it\n", os.DevNull, nerr)
		code = 1
	}
	if left, lerr := leftovers(tmp, 20); lerr != nil {
		fmt.Fprintf(os.Stderr, "testenv: FAIL: the private TMPDIR %s cannot be checked (a test removed or locked it?): %v\n", tmp, lerr)
		code = 1
	} else if len(left) > 0 {
		fmt.Fprintf(os.Stderr, "testenv: FAIL: the tests left temp entries in their private TMPDIR %s — a test (or a process it started) made them and never removed them; use t.TempDir() or remove them in t.Cleanup:\n  %s\n", tmp, strings.Join(left, "\n  "))
		code = 1
	}
	return code, nil
}

// nullDeviceErr answers nil when path is a character device, and an error
// naming what it is instead (missing, a regular file of N bytes, ...)
// otherwise. It only stats the path.
func nullDeviceErr(path string) error {
	st, err := os.Lstat(path)
	if err != nil {
		return fmt.Errorf("%s: %w", path, err)
	}
	mode := st.Mode()
	switch {
	case mode&fs.ModeDevice != 0 && mode&fs.ModeCharDevice != 0:
		return nil
	case mode.IsRegular():
		return fmt.Errorf("%s is a regular file of %d bytes", path, st.Size())
	default:
		return fmt.Errorf("%s is not a character device (mode %v)", path, mode)
	}
}

// shortTmpDir makes the run's private TMPDIR as /tmp/pfXXXX (4 random
// alphanumerics) — under /tmp rather than $TMPDIR, and as short as that:
// tests bind unix sockets inside t.TempDir() (TMPDIR + a test name cut to
// 64 bytes + up to 10 digits + /001), and a Linux socket path is bound to
// 107 bytes. With this prefix "<that>/polyforge.sock" peaks at 105.
func shortTmpDir() (string, error) {
	const abc = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
	b := make([]byte, 4)
	for range 100 {
		if _, err := rand.Read(b); err != nil {
			return "", err
		}
		for i := range b {
			b[i] = abc[int(b[i])%len(abc)]
		}
		dir := "/tmp/pf" + string(b)
		err := os.Mkdir(dir, 0o700)
		if err == nil {
			return dir, nil
		}
		if !errors.Is(err, fs.ErrExist) {
			return "", err
		}
	}
	return "", errors.New("no free /tmp/pfXXXX name after 100 tries")
}

// leftovers lists the entries of dir by name (at most max, then a count of
// the rest); nil when dir is empty.
func leftovers(dir string, max int) ([]string, error) {
	ents, err := os.ReadDir(dir)
	if err != nil || len(ents) == 0 {
		return nil, err
	}
	names := make([]string, 0, len(ents))
	for _, e := range ents {
		names = append(names, e.Name())
	}
	sort.Strings(names)
	if len(names) > max {
		names = append(names[:max], fmt.Sprintf("... and %d more", len(names)-max))
	}
	return names, nil
}

// realGitConfigs names the operator's real global git config files: the
// classic ~/.gitconfig and the XDG $XDG_CONFIG_HOME/git/config (default
// ~/.config/git/config). nil when no home is resolvable.
func realGitConfigs() []string {
	realHome, err := os.UserHomeDir()
	if err != nil {
		return nil
	}
	xdg := os.Getenv("XDG_CONFIG_HOME")
	if xdg == "" {
		xdg = filepath.Join(realHome, ".config")
	}
	return []string{filepath.Join(realHome, ".gitconfig"), filepath.Join(xdg, "git", "config")}
}

// fingerprint hashes the files' contents (a missing file hashes as
// absent, so creating one is a change too).
func fingerprint(paths []string) []byte {
	h := sha256.New()
	for _, p := range paths {
		raw, err := os.ReadFile(p)
		switch {
		case err == nil:
			fmt.Fprintf(h, "%s present %d\n", p, len(raw))
			h.Write(raw)
		case errors.Is(err, fs.ErrNotExist):
			fmt.Fprintf(h, "%s absent\n", p)
		default:
			fmt.Fprintf(h, "%s unreadable %v\n", p, err)
		}
	}
	return h.Sum(nil)
}
