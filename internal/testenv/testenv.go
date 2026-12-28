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

const origTmpEnv = "TESTENV_ORIG_TMPDIR"

func OrigTempDir() string {
	if d := os.Getenv(origTmpEnv); d != "" {
		return d
	}
	return os.TempDir()
}

const (
	TestGitName  = "pf-test"
	TestGitEmail = "pf-test@invalid"
)

const gitNoAutoHousekeeping = "[gc]\n\tauto = 0\n[maintenance]\n\tauto = false\n"

func Main(m *testing.M, atExit ...func() error) {
	code, err := run(m, atExit)
	if err != nil {
		fmt.Fprintln(os.Stderr, "testenv:", err)
		os.Exit(2)
	}
	os.Exit(code)
}

func run(m *testing.M, atExit []func() error) (int, error) {
	// A test binary re-exec'd as a helper inherits the isolated environment: do not create another home.
	if os.Getenv(activeEnv) != "" {
		return m.Run(), nil
	}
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
		fmt.Fprintf(os.Stderr, "testenv: warning: %v; the private TMPDIR goes under %s instead (unix socket paths may exceed 107 bytes)\n", err, os.TempDir())
		if tmp, err = os.MkdirTemp("", "pf"); err != nil {
			return 0, err
		}
	}
	defer os.RemoveAll(tmp)

	// A commit in a clone past gc.auto's threshold starts a detached gc that outlives the test and its temp dir.
	gitGlobal := filepath.Join(home, ".gitconfig")
	ident := "[user]\n\tname = " + TestGitName + "\n\temail = " + TestGitEmail + "\n" + gitNoAutoHousekeeping
	if err := os.WriteFile(gitGlobal, []byte(ident), 0o600); err != nil {
		return 0, err
	}
	os.Setenv("GIT_CONFIG_GLOBAL", gitGlobal)
	os.Setenv("GIT_CONFIG_NOSYSTEM", "1")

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
	// tmux picks its server by TMUX_TMPDIR once TMUX is unset: never the operator's live one.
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
	// A step runs these tests too: GOTMPDIR is what t.TempDir() prefers to TMPDIR, and PF_CAPSULE would make the
	// verify-scope engine diff against the ticket's target branch.
	for _, k := range []string{"PF_DAEMON_SOCKET", "POLYFORGE_CONFIG_DIR", "PF_WI_ID", "PF_DAEMON_ID", "POLYFORGE_MACHINE_ID", "TMUX", "TMUX_PANE", "PI_CODING_AGENT_DIR", "GOTMPDIR", "PF_CELL", "PF_CELL_SERVER", "PF_DEPLOY_ENV", "PF_CELL_TARGETS", "PF_CAPSULE"} {
		os.Unsetenv(k)
	}
	// The machine's own settings would point a station a test starts at the live one's state directory; unset, it would
	// write under /var/lib.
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

// A regular file at /dev/null breaks every `2>/dev/null` and any git that reads it as config.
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

// Tests bind unix sockets inside t.TempDir(), and a Linux socket path holds 107 bytes.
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

// A missing file hashes as absent, so creating one is a change too.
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
