package cli

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

// TestCellAddWritesTheFileAndRefusesArgvKeys: pf cell add writes the named
// Cell's file (the key from stdin), refuses a key on argv, an existing
// file and a reserved name; with no daemon the change waits for the next
// Host start.
func TestCellAddWritesTheFileAndRefusesArgvKeys(t *testing.T) {
	dir := cellScopeFixture(t)
	run := func(stdin string, argv ...string) (int, string, string) {
		var stdout, stderr strings.Builder
		code := Run(argv, strings.NewReader(stdin), &stdout, &stderr)
		return code, stdout.String(), stderr.String()
	}
	if code, _, errOut := run("", "cell", "add", "beta", "--server", "http://hub-b:1", "--api-key", "k"); code == 0 || !strings.Contains(errOut, "stdin") {
		t.Fatalf("--api-key must be refused: %d %s", code, errOut)
	}
	if code, _, errOut := run("kb\n", "cell", "add", "default", "--server", "http://hub-b:1"); code == 0 || !strings.Contains(errOut, "reserved") {
		t.Fatalf("default is reserved: %d %s", code, errOut)
	}
	code, out, errOut := run("kb\n", "cell", "add", "beta", "--server", "http://hub-b:1", "--model-source", "shared-default")
	if code != 0 {
		t.Fatalf("add: %d %s %s", code, out, errOut)
	}
	raw, err := os.ReadFile(filepath.Join(dir, "cli-beta.toml"))
	if err != nil || !strings.Contains(string(raw), `server = "http://hub-b:1"`) || !strings.Contains(string(raw), `api_key = "kb"`) || !strings.Contains(string(raw), `source = "shared-default"`) {
		t.Fatalf("cli-beta.toml: %v\n%s", err, raw)
	}
	if !strings.Contains(out, "next start") {
		t.Fatalf("with no daemon the add waits for the next start: %q", out)
	}
	if code, _, errOut := run("kb\n", "cell", "add", "beta", "--server", "http://hub-b:1"); code == 0 || !strings.Contains(errOut, "already exists") {
		t.Fatalf("an existing file must be refused: %d %s", code, errOut)
	}
}

// TestCellRefusedInStepAndTaskMode: every pf cell verb is refused inside an
// agent with DAEMON-403, before anything is written.
func TestCellRefusedInStepAndTaskMode(t *testing.T) {
	for _, marker := range []string{"PF_WI_ID", "PF_TASK_ID"} {
		t.Run(marker, func(t *testing.T) {
			dir := cellScopeFixture(t)
			t.Setenv(marker, "x")
			t.Setenv("PF_DAEMON_ID", "m-x")
			var stdout, stderr strings.Builder
			code := Run([]string{"cell", "add", "gamma", "--server", "http://hub-g:1", "--api-key", "k"}, strings.NewReader("k\n"), &stdout, &stderr)
			if code == 0 || !strings.Contains(stderr.String(), "DAEMON-403") {
				t.Fatalf("exit %d %s", code, stderr.String())
			}
			if _, err := os.Stat(filepath.Join(dir, "cli-gamma.toml")); err == nil {
				t.Fatal("a refused agent call wrote a Cell file")
			}
		})
	}
}

// TestCellCleanupRefusesDefaultAndBadArgs: the local refusals of
// `pf cell cleanup` happen before any daemon call.
func TestCellCleanupRefusesDefaultAndBadArgs(t *testing.T) {
	cellScopeFixture(t)
	for _, argv := range [][]string{
		{"cell", "cleanup", "default", "--confirm", "default"},
		{"cell", "cleanup"},
		{"cell", "cleanup", "alpha", "--bogus"},
	} {
		var stdout, stderr strings.Builder
		if code := Run(argv, strings.NewReader(""), &stdout, &stderr); code == 0 || !strings.Contains(stderr.String(), "cell cleanup") {
			t.Fatalf("%v: exit %d %s", argv, code, stderr.String())
		}
	}
}

// rotateKeyDaemon is a fake Host for `pf cell rotate-key`: verify-key
// answers Hub user usr_1 for k-good and DAEMON-409 for any other key (it
// records the file bytes it saw, so a test can prove nothing was written
// before the verification); the apply answers a pending-drain rotation.
type rotateKeyDaemon struct {
	file string // the Cell file the verify must see unchanged

	mu         sync.Mutex
	seenAtCall string
	calls      []string
}

// recorded answers the calls and the file bytes the verify saw.
func (f *rotateKeyDaemon) recorded() ([]string, string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.calls...), f.seenAtCall
}

func (f *rotateKeyDaemon) serve(t *testing.T) string {
	t.Helper()
	return newFakeDaemon(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		f.mu.Lock()
		defer f.mu.Unlock()
		f.calls = append(f.calls, r.Method+" "+r.URL.Path)
		switch {
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/verify-key"):
			raw, _ := os.ReadFile(f.file)
			f.seenAtCall = string(raw)
			var req struct {
				APIKey string `json:"api_key"`
			}
			_ = json.Unmarshal(body, &req)
			if req.APIKey != "k-good" {
				w.WriteHeader(http.StatusConflict)
				_, _ = w.Write([]byte(`{"code":"DAEMON-409","detail":"verify-key: the AIHub did not verify the new api_key (AUTH-401: invalid api key) — an unverified key is never taken; nothing was changed"}`))
				return
			}
			profile := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/profiles/"), "/verify-key")
			_ = json.NewEncoder(w).Encode(KeyVerifyResponse{Profile: profile, User: "usr_1"})
		case r.Method == http.MethodPost && r.URL.Path == "/profiles":
			_ = json.NewEncoder(w).Encode(ConfigReloadResponse{Outcomes: []ConfigKeyOutcome{{
				Key: "api_key", Class: "connection-change", Status: "pending-drain",
				Detail: "pending: same-identity api_key rotation drains — new submits wait, the Cell switches by itself once idle",
			}}})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
}

// TestCellRotateKeyVerifiesThenWritesAndApplies: a key the Host verifies
// lands in the Cell's file (named and default Cells alike) only after the
// verification, the Host is asked to apply the file, and neither the
// human nor the --json answer carries the key.
func TestCellRotateKeyVerifiesThenWritesAndApplies(t *testing.T) {
	for _, tc := range []struct{ profile, file, old string }{
		{"alpha", "cli-alpha.toml", `api_key = "ka"`},
		{"default", "cli.toml", `api_key = "kd"`},
	} {
		for _, asJSON := range []bool{true, false} {
			t.Run(fmt.Sprintf("%s/json=%v", tc.profile, asJSON), func(t *testing.T) {
				dir := cellScopeFixture(t)
				path := filepath.Join(dir, tc.file)
				fake := &rotateKeyDaemon{file: path}
				t.Setenv("PF_DAEMON_SOCKET", fake.serve(t))
				argv := []string{"cell", "rotate-key", tc.profile}
				if asJSON {
					argv = append([]string{"--json"}, argv...)
				}
				var stdout, stderr strings.Builder
				if code := Run(argv, strings.NewReader("k-good\n"), &stdout, &stderr); code != 0 {
					t.Fatalf("exit %d: %s %s", code, stdout.String(), stderr.String())
				}
				calls, seen := fake.recorded()
				if !strings.Contains(seen, tc.old) {
					t.Fatalf("the file changed before the verification:\n%s", seen)
				}
				raw, _ := os.ReadFile(path)
				if !strings.Contains(string(raw), `api_key = "k-good"`) || strings.Contains(string(raw), tc.old) {
					t.Fatalf("the verified key was not written:\n%s", raw)
				}
				if want := []string{"POST /profiles/" + tc.profile + "/verify-key", "POST /profiles"}; strings.Join(calls, ",") != strings.Join(want, ",") {
					t.Fatalf("daemon calls = %v, want %v", calls, want)
				}
				if strings.Contains(stdout.String()+stderr.String(), "k-good") {
					t.Fatalf("the key leaked into the output:\n%s\n%s", stdout.String(), stderr.String())
				}
				if !asJSON {
					if !strings.Contains(stdout.String(), "usr_1") || !strings.Contains(stdout.String(), "pending-drain") {
						t.Fatalf("human answer: %q", stdout.String())
					}
					return
				}
				var res rotateKeyResult
				if err := json.Unmarshal([]byte(stdout.String()), &res); err != nil {
					t.Fatalf("--json answer: %v (%q)", err, stdout.String())
				}
				if res.Profile != tc.profile || res.Path != path || res.HubUser != "usr_1" || res.Status != "pending-drain" || len(res.Outcomes) != 1 {
					t.Fatalf("--json answer: %+v", res)
				}
			})
		}
	}
}

// TestCellRotateKeyRefusalsKeepTheOldKey: a key the Host does not verify,
// no daemon to verify with, an empty stdin, a key on argv and an unknown
// Cell are all refused — the Cell's file keeps its bytes, nothing is
// applied, and no answer carries the key.
func TestCellRotateKeyRefusalsKeepTheOldKey(t *testing.T) {
	for _, tc := range []struct {
		name, stdin, want string
		argv              []string
		daemon            bool
		wantCalls         []string
	}{
		{name: "unverified", stdin: "k-bad\n", argv: []string{"cell", "rotate-key", "alpha"}, daemon: true, want: "DAEMON-409", wantCalls: []string{"POST /profiles/alpha/verify-key"}},
		{name: "unverified-json", stdin: "k-bad\n", argv: []string{"--json", "cell", "rotate-key", "alpha"}, daemon: true, want: `"code":"DAEMON-409"`, wantCalls: []string{"POST /profiles/alpha/verify-key"}},
		{name: "no-daemon", stdin: "k-good\n", argv: []string{"cell", "rotate-key", "alpha"}, want: "DAEMON-410"},
		{name: "empty-stdin", stdin: "", argv: []string{"cell", "rotate-key", "alpha"}, daemon: true, want: "required on stdin"},
		{name: "blank-stdin", stdin: "  \n", argv: []string{"cell", "rotate-key", "alpha"}, daemon: true, want: "required on stdin"},
		{name: "argv-key", stdin: "", argv: []string{"cell", "rotate-key", "alpha", "--api-key", "k-good"}, daemon: true, want: "stdin"},
		{name: "unknown-cell", stdin: "k-good\n", argv: []string{"cell", "rotate-key", "ghost"}, daemon: true, want: "DAEMON-404"},
		{name: "invalid-name", stdin: "k-good\n", argv: []string{"cell", "rotate-key", "../alpha"}, daemon: true, want: "DAEMON-404"},
		{name: "no-profile", stdin: "k-good\n", argv: []string{"cell", "rotate-key"}, daemon: true, want: "exactly one profile"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := cellScopeFixture(t)
			path := filepath.Join(dir, "cli-alpha.toml")
			before, _ := os.ReadFile(path)
			fake := &rotateKeyDaemon{file: path}
			if tc.daemon {
				t.Setenv("PF_DAEMON_SOCKET", fake.serve(t))
			}
			var stdout, stderr strings.Builder
			code := Run(tc.argv, strings.NewReader(tc.stdin), &stdout, &stderr)
			if code == 0 || !strings.Contains(stderr.String(), tc.want) {
				t.Fatalf("exit %d, want a refusal naming %q: %s %s", code, tc.want, stdout.String(), stderr.String())
			}
			if after, _ := os.ReadFile(path); string(after) != string(before) {
				t.Fatalf("a refusal changed the Cell's file:\n%s", after)
			}
			if calls, _ := fake.recorded(); strings.Join(calls, ",") != strings.Join(tc.wantCalls, ",") {
				t.Fatalf("daemon calls = %v, want %v", calls, tc.wantCalls)
			}
			for _, k := range []string{"k-bad", "k-good"} {
				if strings.Contains(stdout.String()+stderr.String(), k) {
					t.Fatalf("the key leaked into the output:\n%s\n%s", stdout.String(), stderr.String())
				}
			}
		})
	}
}
