package cli

// w350_resolver_test.go (D2): the cwd step of the profile
// resolver reads the Host's effective index and nothing else — a Cell file
// missing on disk never demotes a mapped cwd — and a business command
// whose effective index cannot be read fails closed (DAEMON-410 naming the
// index) before any request leaves the CLI; an explicit route (a chat
// WorkRef, --profile) is unaffected.

import (
	"encoding/json"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/silgrid/polyforge/internal/polyforge/cellcfg"
)

func TestW350EffectiveIndexIsTheOnlyCwdSource(t *testing.T) {
	clearEnv(t)
	t.Setenv("XDG_CONFIG_HOME", t.TempDir()) // no cli-alpha.toml on disk at all
	wsA := t.TempDir()
	sock := fakeProfilesHost(t, []cellcfg.IndexEntry{{Profile: "alpha", Workspace: wsA}})
	t.Setenv("PF_DAEMON_SOCKET", sock)
	if r := profileOf(t, wsA); r.Profile != "alpha" || r.Source != ProfileSourceCwd {
		t.Fatalf("the Host's effective mapping must win over the files on disk: %+v", r)
	}
	if r := profileOf(t, t.TempDir()); r.Profile != "default" || r.Source != ProfileSourceDefault {
		t.Fatalf("an unmapped cwd with a readable index answers default: %+v", r)
	}
}

// w350BrokenHost serves GET /profiles 500 and counts every other request.
func w350BrokenHost(t *testing.T) (string, *atomic.Int32) {
	t.Helper()
	sock := filepath.Join(shortTempDir(t), "b.sock")
	lst, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	var other atomic.Int32
	srv := &http.Server{Handler: recordingHandler(t, sock, asFront, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/profiles" {
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`{"code":"DAEMON-500","detail":"index unreadable"}`))
			return
		}
		other.Add(1)
		_, _ = w.Write([]byte(`{}`))
	}))}
	go srv.Serve(lst)
	t.Cleanup(func() { srv.Close() })
	return sock, &other
}

func TestW350UnreadableIndexFailsBusinessClosed(t *testing.T) {
	sock, other := w350BrokenHost(t)
	for _, argv := range [][]string{
		{"--json", "projects", "list"}, // the AIHub proxy client
		{"submit", "wi_x"},             // the daemon client
	} {
		code, stdout, stderr := runPf(t, map[string]string{"PF_DAEMON_SOCKET": sock}, argv...)
		out := stdout + stderr
		if code != 1 || !strings.Contains(out, "DAEMON-410") || !strings.Contains(out, "effective workspace index") ||
			!strings.Contains(out, "nothing was sent") || !strings.Contains(out, "pf daemon ensure") {
			t.Fatalf("pf %v with an unreadable index: exit %d (%q)", argv, code, out)
		}
	}
	if n := other.Load(); n != 0 {
		t.Fatalf("%d business request(s) left the CLI after the index read failed", n)
	}
	// --profile is a resolution of its own: the index is not needed
	if code, _, stderr := runPf(t, map[string]string{"PF_DAEMON_SOCKET": sock}, "--profile", "alpha", "submit", "wi_x"); strings.Contains(stderr, "effective workspace index") {
		t.Fatalf("an explicit --profile must not need the index: exit %d (%q)", code, stderr)
	}
	// a local verb keeps its on-disk fallback
	if code, _, stderr := runPf(t, map[string]string{"PF_DAEMON_SOCKET": sock}, "profile"); code != 0 {
		t.Fatalf("pf profile with an unreadable index: exit %d (%q)", code, stderr)
	}
}

func TestW350ExplicitRouteReplacesTheRefusal(t *testing.T) {
	sock, other := w350BrokenHost(t)
	clearEnv(t)
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	ctx := &Context{Cfg: Config{DaemonSocket: sock}, FlagSocket: sock, Stdout: os.Stdout, Stderr: os.Stderr}
	d := ctx.daemon()
	if _, err := d.Status(); err == nil || !strings.Contains(err.Error(), "effective workspace index") {
		t.Fatalf("an unresolved client must refuse: %v", err)
	}
	if other.Load() != 0 {
		t.Fatal("the refusal dialed the daemon")
	}
	d.Profile = "alpha" // e.g. a chat subscription's WorkRef.profile
	if _, err := d.Status(); err != nil && strings.Contains(err.Error(), "effective workspace index") {
		t.Fatalf("an explicit route must replace the refusal: %v", err)
	}
	if other.Load() != 1 {
		t.Fatalf("the explicitly routed request did not reach the daemon (%d)", other.Load())
	}
}

// ---------------------------------------------------------------------------
// polyforge#291: one directory, several Cells. The cwd step tells the Cells
// of a shared directory apart by the project the invocation names
// (--project, a <project>#<seq> or <project>-<seq> work item, a file
// create's inferred project); without one it refuses DAEMON-400 naming
// every candidate and its projects — nothing is sent.

// w291Request is one business request the fake Host received.
type w291Request struct{ method, path, profile string }

// w291Host serves GET /profiles with idx and records every other request
// (its X-PF-Profile included), answering each with an empty object.
func w291Host(t *testing.T, idx []cellcfg.IndexEntry) (string, func() []w291Request) {
	t.Helper()
	sock := filepath.Join(shortTempDir(t), "s.sock")
	lst, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	var got []w291Request
	srv := &http.Server{Handler: recordingHandler(t, sock, asFront, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/profiles" {
			_ = json.NewEncoder(w).Encode(ProfilesResponse{Index: idx})
			return
		}
		mu.Lock()
		got = append(got, w291Request{r.Method, r.URL.Path, r.Header.Get("X-PF-Profile")})
		mu.Unlock()
		_, _ = w.Write([]byte(`{}`))
	}))}
	go srv.Serve(lst)
	t.Cleanup(func() { srv.Close() })
	return sock, func() []w291Request {
		mu.Lock()
		defer mu.Unlock()
		return append([]w291Request(nil), got...)
	}
}

// w291Fixture: Cells alpha (a1, a2 in shared; a3 elsewhere) and beta (b1 in
// shared) on disk and in the Host's effective index; the cwd is shared.
func w291Fixture(t *testing.T) (shared string, env map[string]string, requests func() []w291Request) {
	t.Helper()
	xdg := t.TempDir()
	shared, elsewhere := t.TempDir(), t.TempDir()
	cfgDir := filepath.Join(xdg, "polyforge")
	if err := os.MkdirAll(cfgDir, 0o755); err != nil {
		t.Fatal(err)
	}
	for name, body := range map[string]string{
		"cli-alpha.toml": "server = \"http://alpha.invalid:1\"\napi_key = \"ka\"\n\n[workspace.\"" + shared + "\"]\nprojects = [\"a1\", \"a2\"]\n\n[workspace.\"" + elsewhere + "\"]\nprojects = [\"a3\"]\n",
		"cli-beta.toml":  "server = \"http://beta.invalid:1\"\napi_key = \"kb\"\n\n[workspace.\"" + shared + "\"]\nprojects = [\"b1\"]\n",
	} {
		if err := os.WriteFile(filepath.Join(cfgDir, name), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	sock, requests := w291Host(t, []cellcfg.IndexEntry{
		{Profile: "alpha", Workspace: shared, Projects: []string{"a1", "a2"}},
		{Profile: "alpha", Workspace: elsewhere, Projects: []string{"a3"}},
		{Profile: "beta", Workspace: shared, Projects: []string{"b1"}},
	})
	t.Chdir(shared)
	return shared, map[string]string{"PF_DAEMON_SOCKET": sock, "XDG_CONFIG_HOME": xdg}, requests
}

// TestW291SharedCwdRoutesByProject: every project-naming verb run in a
// directory two Cells map reaches the Cell that maps the named project —
// the first request it sends carries that Cell's X-PF-Profile.
func TestW291SharedCwdRoutesByProject(t *testing.T) {
	for _, c := range []struct {
		argv []string
		want string
	}{
		{[]string{"submit", "a1#3"}, "alpha"},
		{[]string{"watch", "b1#2", "--once"}, "beta"},
		{[]string{"cancel", "a2-7"}, "alpha"},
		{[]string{"answer", "b1#5", "--text", "ok", "--by", "u"}, "beta"},
		{[]string{"pause", "a1#3"}, "alpha"},
		{[]string{"resume", "b1#3"}, "beta"},
		{[]string{"wrap", "a2#9"}, "alpha"},
		{[]string{"override", "b1#3"}, "beta"},
		{[]string{"params", "a1#3"}, "alpha"},
		{[]string{"file", "show", "b1#1"}, "beta"},
		{[]string{"file", "edit", "a1#1", "--goal", "g"}, "alpha"},
		{[]string{"queue", "--project", "b1"}, "beta"},
		{[]string{"recall", "--project", "a1", "needle"}, "alpha"},
		{[]string{"remember", "--project", "b1", "--type", "fact.x", "body"}, "beta"},
		{[]string{"task", "spawn", "--project", "b1", "look"}, "beta"},
		{[]string{"file", "create", "--project", "a2", "--goal", "g"}, "alpha"},
		{[]string{"ops", "end-session", "b1#4", "--reason", "stuck"}, "beta"},
		// a project only alpha maps (elsewhere) still names alpha
		{[]string{"queue", "--project", "a3"}, "alpha"},
	} {
		_, env, requests := w291Fixture(t)
		runPf(t, env, c.argv...)
		got := requests()
		if len(got) == 0 {
			t.Fatalf("pf %v sent no request", c.argv)
		}
		if got[0].profile != c.want {
			t.Fatalf("pf %v: first request %s %s routed to %q, want %q", c.argv, got[0].method, got[0].path, got[0].profile, c.want)
		}
	}
}

// TestW291SharedCwdWithoutProjectIsRefused: in a directory two Cells map, a
// command naming no project (or one no single candidate maps) is
// DAEMON-400 naming both Cells and their projects, and sends nothing.
func TestW291SharedCwdWithoutProjectIsRefused(t *testing.T) {
	for _, argv := range [][]string{
		{"submit", "wi_x"},
		{"watch", "wi_x", "--once"},
		{"--json", "projects", "list"},
		{"queue", "--project", "ghost"},
		{"ops", "role"},
	} {
		shared, env, requests := w291Fixture(t)
		code, stdout, stderr := runPf(t, env, argv...)
		out := stdout + stderr
		for _, want := range []string{"DAEMON-400", shared, "Cell alpha maps project(s) a1, a2", "Cell beta maps project(s) b1", "--project", "--profile", "nothing was sent"} {
			if !strings.Contains(out, want) {
				t.Fatalf("pf %v: exit %d, output lacks %q: %q", argv, code, want, out)
			}
		}
		if code != 1 {
			t.Fatalf("pf %v: exit %d, want 1", argv, code)
		}
		if got := requests(); len(got) != 0 {
			t.Fatalf("pf %v: an ambiguous Cell sent %d request(s): %+v", argv, len(got), got)
		}
	}
	// file create's inference names every project with its Cell
	_, env, requests := w291Fixture(t)
	code, _, stderr := runPf(t, env, "file", "create", "--goal", "g")
	if code != 1 || !strings.Contains(stderr, "--project is required") || !strings.Contains(stderr, "a1 (Cell alpha), a2 (Cell alpha), b1 (Cell beta)") {
		t.Fatalf("file create in a shared directory: exit %d (%q)", code, stderr)
	}
	if got := requests(); len(got) != 0 {
		t.Fatalf("file create sent %d request(s) without a project", len(got))
	}
	// Host-level commands are not Cell-scoped: they never meet the refusal
	for _, argv := range [][]string{{"ops", "status"}, {"watch", "decisions"}} {
		before := len(requests())
		if _, stdout, stderr := runPf(t, env, argv...); strings.Contains(stdout+stderr, "DAEMON-400") || len(requests()) == before || requests()[before].profile != "" {
			t.Fatalf("pf %v is Host-level and must reach the Host unprofiled in a shared directory: %q %q %+v", argv, stdout, stderr, requests())
		}
	}
	// --profile names the Cell itself; the hint of pf profile selects one
	before := len(requests())
	if code, _, _ := runPf(t, env, "--profile", "beta", "submit", "wi_x"); len(requests()) == before || requests()[before].profile != "beta" {
		t.Fatalf("--profile must route in a shared directory: exit %d %+v", code, requests())
	}
	code, stdout, stderr := runPf(t, env, "--json", "profile", "--project", "b1")
	if code != 0 || !strings.Contains(stdout, `"profile":"beta"`) || !strings.Contains(stdout, `"source":"cwd"`) {
		t.Fatalf("pf profile --project b1: exit %d (%q %q)", code, stdout, stderr)
	}
	if code, _, stderr := runPf(t, env, "profile"); code != 1 || !strings.Contains(stderr, "DAEMON-400") {
		t.Fatalf("pf profile without a project in a shared directory: exit %d (%q)", code, stderr)
	}
}

// TestW291InferenceBindsTheOnlyProject: a shared directory whose Cells map
// exactly one project there infers it and routes to its Cell.
func TestW291InferenceBindsTheOnlyProject(t *testing.T) {
	shared := t.TempDir()
	sock, requests := w291Host(t, []cellcfg.IndexEntry{
		{Profile: "alpha", Workspace: shared, Projects: []string{"only"}},
		{Profile: "beta", Workspace: shared, Projects: []string{}},
	})
	xdg := t.TempDir()
	if err := os.MkdirAll(filepath.Join(xdg, "polyforge"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(xdg, "polyforge", "cli-alpha.toml"), []byte("server = \"http://a.invalid:1\"\napi_key = \"k\"\n\n[workspace.\""+shared+"\"]\nprojects = [\"only\"]\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Chdir(shared)
	runPf(t, map[string]string{"PF_DAEMON_SOCKET": sock, "XDG_CONFIG_HOME": xdg}, "file", "create", "--goal", "g")
	if got := requests(); len(got) == 0 || got[0].profile != "alpha" {
		t.Fatalf("the one project of a shared directory must be inferred and route to its Cell: %+v", got)
	}
}

// TestW291DiskIndexAmbiguity: with the Host down, a local verb's on-disk
// index refuses a shared directory the same way.
func TestW291DiskIndexAmbiguity(t *testing.T) {
	sock, _ := w350BrokenHost(t)
	_, env, _ := w291Fixture(t)
	env["PF_DAEMON_SOCKET"] = sock
	if code, _, stderr := runPf(t, env, "profile"); code != 1 || !strings.Contains(stderr, "DAEMON-400") || !strings.Contains(stderr, "Cell beta maps project(s) b1") {
		t.Fatalf("pf profile over the disk index in a shared directory: exit %d (%q)", code, stderr)
	}
	code, stdout, stderr := runPf(t, env, "--json", "profile", "--project", "a2")
	if code != 0 || !strings.Contains(stdout, `"profile":"alpha"`) || !strings.Contains(stdout, `"source":"disk"`) {
		t.Fatalf("pf profile --project a2 over the disk index: exit %d (%q %q)", code, stdout, stderr)
	}
}

func TestW291ProjectOfRef(t *testing.T) {
	for ref, want := range map[string]string{
		"polyforge#291": "polyforge", "ieops-polyforge-12": "ieops-polyforge", "a-b#3": "a-b",
		"wi_0123456789ab": "", "plain": "", "p#": "", "#3": "", "p-x": "", "": "",
	} {
		if got := projectOfRef(ref); got != want {
			t.Errorf("projectOfRef(%q) = %q, want %q", ref, got, want)
		}
	}
}

// TestW291ConfigScopeInSharedDirectory: a project-keyed pf config key
// selects the Cell mapping its project; a key naming no project
// (memory_policy.default, a flat key, pf config list) needs --profile or
// --host there; config validate judges every Cell file regardless.
func TestW291ConfigScopeInSharedDirectory(t *testing.T) {
	shared, env, _ := w291Fixture(t)
	xdg := env["XDG_CONFIG_HOME"]
	code, stdout, stderr := runPf(t, env, "config", "set", "memory_policy.b1.record", `["beta note"]`, "--cwd", shared)
	if code != 0 {
		t.Fatalf("config set memory_policy.b1: exit %d (%q %q)", code, stdout, stderr)
	}
	beta, _ := os.ReadFile(filepath.Join(xdg, "polyforge", "cli-beta.toml"))
	alpha, _ := os.ReadFile(filepath.Join(xdg, "polyforge", "cli-alpha.toml"))
	if !strings.Contains(string(beta), "beta note") || strings.Contains(string(alpha), "beta note") {
		t.Fatalf("the b1 policy must land in beta's file only:\nbeta: %s\nalpha: %s", beta, alpha)
	}
	for _, argv := range [][]string{
		{"config", "set", "memory_policy.default.record", `["x"]`, "--cwd", shared},
		{"config", "list"},
		{"config", "get", "user_id"},
	} {
		code, _, stderr := runPf(t, env, argv...)
		if code != 1 || !strings.Contains(stderr, "DAEMON-400") || !strings.Contains(stderr, "Cell beta maps project(s) b1") {
			t.Fatalf("pf %v in a shared directory: exit %d (%q), want DAEMON-400", argv, code, stderr)
		}
	}
	if code, stdout, stderr := runPf(t, env, "--profile", "alpha", "config", "get", "user_id"); code != 0 {
		t.Fatalf("--profile names the config scope in a shared directory: exit %d (%q %q)", code, stdout, stderr)
	}
	if code, stdout, stderr := runPf(t, env, "config", "validate"); strings.Contains(stdout+stderr, "DAEMON-400") {
		t.Fatalf("config validate must not need the cwd's Cell: exit %d (%q %q)", code, stdout, stderr)
	}
}

// TestW291SessionRoleRequestReachesEveryCell: the session-start adapters'
// `pf ops role interactive --if-unset` in a directory two Cells map asks
// both Cells (the human's session works with each); an explicit move —
// runner, --force — still names its Cell and is refused, nothing sent.
func TestW291SessionRoleRequestReachesEveryCell(t *testing.T) {
	_, env, requests := w291Fixture(t)
	code, stdout, stderr := runPf(t, env, "ops", "role", "interactive", "--if-unset")
	if code != 0 || !strings.Contains(stdout, "Cell alpha") || !strings.Contains(stdout, "Cell beta") {
		t.Fatalf("pf ops role interactive --if-unset in a shared directory: exit %d (%q %q)", code, stdout, stderr)
	}
	var got []string
	for _, r := range requests() {
		if r.method == "POST" && r.path == "/machine/role" {
			got = append(got, r.profile)
		}
	}
	if strings.Join(got, ",") != "alpha,beta" {
		t.Fatalf("the session role request must reach every Cell of the directory, in Cell order: %v", got)
	}
	code, stdout, _ = runPf(t, env, "--json", "ops", "role", "interactive", "--if-unset")
	var doc struct {
		Cells []json.RawMessage `json:"cells"`
	}
	if code != 0 || json.Unmarshal([]byte(stdout), &doc) != nil || len(doc.Cells) != 2 {
		t.Fatalf("--json answers one entry per Cell under cells: exit %d %q", code, stdout)
	}
	for _, argv := range [][]string{
		{"ops", "role", "runner"},
		{"ops", "role", "interactive", "--force"},
		{"ops", "role", "interactive"},
	} {
		before := len(requests())
		code, _, stderr := runPf(t, env, argv...)
		if code != 1 || !strings.Contains(stderr, "DAEMON-400") || len(requests()) != before {
			t.Fatalf("pf %v names no Cell in a shared directory: exit %d (%q), %d request(s) sent", argv, code, stderr, len(requests())-before)
		}
	}
}
