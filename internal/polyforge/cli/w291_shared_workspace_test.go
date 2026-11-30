package cli

// w291_shared_workspace_test.go (polyforge#291, step two): the verbs that
// answer over every Cell of a directory several Cells map — queue without
// --project, msg contacts, task list (a CELL column, `cell` in --json),
// pf init (each Cell's own file), the --cwd reads (the union, each
// project named with its Cell) — pf doctor's shared-directory rows (a
// directory judged once; the capsule rows count this Cell's capsules), and
// the writes of a Cell's [workspace] mapping (config set|unset, cell add,
// first boot) judged against the other Cells' files before they land.

import (
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/aihub"
	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/capsule"
	"github.com/silgrid/polyforge/internal/polyforge/cellcfg"
	"github.com/silgrid/polyforge/internal/polyforge/mapping"
)

// w291ListHost is w291Fixture's Host answering the over-every-Cell reads
// per X-PF-Profile: each Cell's projects list one queued item, its
// members one contact and its task list one task.
func w291ListHost(t *testing.T, idx []cellcfg.IndexEntry) string {
	t.Helper()
	sock := filepath.Join(shortTempDir(t), "l.sock")
	lst, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cell := r.Header.Get("X-PF-Profile")
		path := strings.TrimPrefix(r.URL.Path, "/aihub")
		switch {
		case r.URL.Path == "/profiles":
			_ = json.NewEncoder(w).Encode(ProfilesResponse{Index: idx})
		case path == "/api/v1/work-items":
			p := r.URL.Query().Get("project")
			io.WriteString(w, `{"items":[{"id":"wi_`+p+`","slug":"`+p+`#1","project":"`+p+`","status":"queued","goal":"g-`+cell+`"}]}`)
		case strings.HasSuffix(path, "/members"):
			io.WriteString(w, `{"contacts":[{"id":"u1","display_name":"`+cell+` user"}]}`)
		case strings.HasPrefix(path, "/api/v1/projects/"):
			io.WriteString(w, `{"status":"active"}`)
		case r.URL.Path == "/task/list":
			io.WriteString(w, `{"tasks":[{"id":"task_`+cell+`","spec":{"project":"p-`+cell+`"},"state":"running"}]}`)
		default:
			io.WriteString(w, `{}`)
		}
	})}
	go srv.Serve(lst)
	t.Cleanup(func() { srv.Close() })
	return sock
}

func w291ListFixture(t *testing.T) map[string]string {
	t.Helper()
	_, env, _ := w291Fixture(t)
	shared, _ := os.Getwd()
	elsewhere := ""
	raw, _ := os.ReadFile(filepath.Join(env["XDG_CONFIG_HOME"], "polyforge", "cli-alpha.toml"))
	for _, line := range strings.Split(string(raw), "\n") {
		if strings.HasPrefix(line, "[workspace.") && !strings.Contains(line, shared) {
			elsewhere = strings.TrimSuffix(strings.TrimPrefix(line, "[workspace.\""), "\"]")
		}
	}
	env["PF_DAEMON_SOCKET"] = w291ListHost(t, []cellcfg.IndexEntry{
		{Profile: "alpha", Workspace: shared, Projects: []string{"a1", "a2"}},
		{Profile: "alpha", Workspace: elsewhere, Projects: []string{"a3"}},
		{Profile: "beta", Workspace: shared, Projects: []string{"b1"}},
	})
	return env
}

func TestW291QueueListsEveryCellOfTheDirectory(t *testing.T) {
	env := w291ListFixture(t)
	code, stdout, stderr := runPf(t, env, "queue")
	if code != 0 {
		t.Fatalf("pf queue in a shared directory: exit %d (%q)", code, stderr)
	}
	for _, want := range []string{"4 work item(s) across Cells alpha, beta", "CELL", "alpha  a1#1", "alpha  a3#1", "beta   b1#1"} {
		if !strings.Contains(stdout, want) {
			t.Fatalf("pf queue lacks %q:\n%s", want, stdout)
		}
	}
	code, stdout, stderr = runPf(t, env, "--json", "queue")
	var doc struct {
		Items []struct {
			Slug, Cell string
		} `json:"items"`
		Total int `json:"total"`
	}
	if code != 0 || json.Unmarshal([]byte(stdout), &doc) != nil || doc.Total != 4 {
		t.Fatalf("pf --json queue: exit %d %q %q", code, stdout, stderr)
	}
	cells := map[string]string{}
	for _, it := range doc.Items {
		cells[it.Slug] = it.Cell
	}
	if cells["a1#1"] != "alpha" || cells["a3#1"] != "alpha" || cells["b1#1"] != "beta" {
		t.Fatalf("every --json item must name its Cell: %v", cells)
	}
	// --project still names one Cell, one project, no CELL column
	if _, stdout, _ := runPf(t, env, "queue", "--project", "b1"); strings.Contains(stdout, "CELL") || !strings.Contains(stdout, "b1#1") {
		t.Fatalf("pf queue --project b1: %q", stdout)
	}
}

func TestW291ContactsAndTasksListEveryCell(t *testing.T) {
	env := w291ListFixture(t)
	code, stdout, stderr := runPf(t, env, "msg", "contacts")
	if code != 0 || !strings.Contains(stdout, "CELL") || !strings.Contains(stdout, "alpha  u1  alpha user") || !strings.Contains(stdout, "beta   u1  beta user") {
		t.Fatalf("pf msg contacts in a shared directory: exit %d %q %q", code, stdout, stderr)
	}
	code, stdout, stderr = runPf(t, env, "--json", "msg", "contacts")
	if code != 0 || !strings.Contains(stdout, `"cell":"alpha"`) || !strings.Contains(stdout, `"cell":"beta"`) {
		t.Fatalf("pf --json msg contacts: exit %d %q %q", code, stdout, stderr)
	}
	code, stdout, stderr = runPf(t, env, "task", "list")
	if code != 0 || !strings.Contains(stdout, "CELL") || !strings.Contains(stdout, "alpha  task_alpha") || !strings.Contains(stdout, "beta   task_beta") {
		t.Fatalf("pf task list in a shared directory: exit %d %q %q", code, stdout, stderr)
	}
	code, stdout, stderr = runPf(t, env, "--json", "task", "list")
	if code != 0 || !strings.Contains(stdout, `"cell":"beta"`) || !strings.Contains(stdout, `"id":"task_alpha"`) {
		t.Fatalf("pf --json task list: exit %d %q %q", code, stdout, stderr)
	}
}

// TestW291InitWritesEveryCellsFile: pf init on a shared directory writes
// the default memory_policy block into each mapping Cell's own file, once.
func TestW291InitWritesEveryCellsFile(t *testing.T) {
	shared, env, _ := w291Fixture(t)
	env["PF_DAEMON_SOCKET"] = filepath.Join(t.TempDir(), "dead.sock")
	code, stdout, stderr := runPf(t, env, "--json", "init", shared)
	var doc struct {
		MemoryPolicy string `json:"memory_policy"`
		Cells        []initTarget
	}
	if code != 0 || json.Unmarshal([]byte(stdout), &doc) != nil || doc.MemoryPolicy != "inserted" || len(doc.Cells) != 2 ||
		doc.Cells[0].Profile != "alpha" || doc.Cells[1].Profile != "beta" || doc.Cells[0].MemoryPolicy != "inserted" {
		t.Fatalf("pf init on a shared directory: exit %d %q %q", code, stdout, stderr)
	}
	for _, f := range []string{"cli-alpha.toml", "cli-beta.toml"} {
		raw, _ := os.ReadFile(filepath.Join(env["XDG_CONFIG_HOME"], "polyforge", f))
		if strings.Count(string(raw), `[memory_policy."`+shared+`".default]`) != 1 {
			t.Fatalf("%s carries no (or a duplicate) default block:\n%s", f, raw)
		}
	}
	code, stdout, _ = runPf(t, env, "init", shared)
	if code != 0 || strings.Count(stdout, ".default] unchanged") != 2 {
		t.Fatalf("a second pf init must leave both blocks unchanged: %q", stdout)
	}
	// --profile names one file
	if _, err := os.Stat(filepath.Join(env["XDG_CONFIG_HOME"], "polyforge", "cli.toml")); err == nil {
		t.Fatal("pf init on a shared directory wrote the Host file no Cell of it reads")
	}
}

// TestW291CwdReadsAnswerTheUnion: pf workflows --cwd and pf config
// workspace --cwd over a shared directory answer every Cell's projects,
// each named with its Cell; workflows validate judges the directory's one
// lane set naming its Cells.
func TestW291CwdReadsAnswerTheUnion(t *testing.T) {
	shared, env, _ := w291Fixture(t)
	code, stdout, stderr := runPf(t, env, "--json", "workflows", "--cwd", shared)
	var doc workflowsDoc
	if code != 0 || json.Unmarshal([]byte(stdout), &doc) != nil {
		t.Fatalf("pf workflows --cwd: exit %d %q %q", code, stdout, stderr)
	}
	if doc.Workspace == nil || *doc.Workspace != shared || strings.Join(doc.Projects, ",") != "a1,a2,b1" ||
		doc.ProjectCells["a2"] != "alpha" || doc.ProjectCells["b1"] != "beta" {
		t.Fatalf("pf workflows --cwd over a shared directory: %+v", doc)
	}
	code, stdout, stderr = runPf(t, env, "config", "workspace", "--cwd", shared)
	var ws struct {
		Mapped       bool              `json:"mapped"`
		ProjectCells map[string]string `json:"project_cells"`
		Steps        map[string]any    `json:"steps"`
	}
	if code != 0 || json.Unmarshal([]byte(stdout), &ws) != nil || !ws.Mapped || len(ws.ProjectCells) != 3 ||
		ws.ProjectCells["a1"] != "alpha" || ws.ProjectCells["b1"] != "beta" || ws.Steps["b1"] == nil || ws.Steps["a2"] == nil {
		t.Fatalf("pf config workspace --cwd over a shared directory: exit %d %q %q", code, stdout, stderr)
	}
	// --profile still answers one Cell
	code, stdout, _ = runPf(t, env, "--json", "--profile", "beta", "workflows", "--cwd", shared)
	var one workflowsDoc
	if code != 0 || json.Unmarshal([]byte(stdout), &one) != nil || one.ProjectCells != nil || strings.Join(one.Projects, ",") != "b1" {
		t.Fatalf("pf --profile beta workflows --cwd: %q", stdout)
	}
	// the daemon names its workflows dir: one lane (a broken one is still
	// reported, naming the directory's Cells)
	wf := t.TempDir()
	if err := os.MkdirAll(filepath.Join(wf, "lane"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(wf, "lane", "workflow.yaml"), []byte("steps: []\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	idx := []cellcfg.IndexEntry{{Profile: "alpha", Workspace: shared, Projects: []string{"a1"}}, {Profile: "beta", Workspace: shared, Projects: []string{"b1"}}}
	sock := filepath.Join(shortTempDir(t), "v.sock")
	lst, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/profiles" {
			_ = json.NewEncoder(w).Encode(ProfilesResponse{Index: idx})
			return
		}
		io.WriteString(w, `{"workflows_dir":`+jsonBody(wf)+`}`)
	})}
	go srv.Serve(lst)
	t.Cleanup(func() { srv.Close() })
	env["PF_DAEMON_SOCKET"] = sock
	code, stdout, stderr = runPf(t, env, "--json", "workflows", "validate")
	var rep validateReport
	if strings.Contains(stdout+stderr, "DAEMON-400") || json.Unmarshal([]byte(stdout), &rep) != nil || strings.Join(rep.Cells, ",") != "alpha,beta" || rep.Workspace != shared {
		t.Fatalf("pf workflows validate in a shared directory: exit %d %q %q", code, stdout, stderr)
	}
}

// TestW291DoctorJudgesASharedDirectoryOnce: a directory-level row runs in
// the first Cell mapping the directory; a later Cell's row names it. The
// capsule rows count the capsules of this Cell's projects (capsule.json,
// else the <project>-<seq> name), and an unattributed one in the first
// Cell only.
func TestW291DoctorJudgesASharedDirectoryOnce(t *testing.T) {
	shared, only := t.TempDir(), t.TempDir()
	plan := func(entries ...mapping.Entry) *mapping.Plan {
		p, err := mapping.Build(entries)
		if err != nil {
			t.Fatal(err)
		}
		return p
	}
	dirs := map[string][]string{cellcfg.ResolvePath(shared): {"d1", "a1"}, cellcfg.ResolvePath(only): {"a2"}}
	first := map[string]string{cellcfg.ResolvePath(shared): "default", cellcfg.ResolvePath(only): "alpha"}
	def := &doctorRun{cell: "default", cfg: Config{Mapping: plan(mapping.Entry{Workspace: shared, Projects: []string{"d1"}})}, present: []string{shared}, dirs: dirs, firstCell: first}
	alpha := &doctorRun{cell: "alpha", cfg: Config{Mapping: plan(mapping.Entry{Workspace: shared, Projects: []string{"a1"}}, mapping.Entry{Workspace: only, Projects: []string{"a2"}})}, present: []string{shared, only}, dirs: dirs, firstCell: first}

	var seen [][]string
	row := onceRow(func(r *doctorRun) (string, string) {
		seen = append(seen, r.present)
		return "pass", "judged " + strings.Join(r.present, ",")
	})
	if st, detail := row(def); st != "pass" || detail != "judged "+shared {
		t.Fatalf("the first Cell judges the shared directory: %s %q", st, detail)
	}
	st, detail := row(alpha)
	if st != "pass" || !strings.HasPrefix(detail, "judged "+only+";") || !strings.Contains(detail, shared+" (Cell default)") {
		t.Fatalf("a later Cell judges only its own directory and names the first Cell: %s %q", st, detail)
	}
	alpha.present = []string{shared}
	if st, detail := row(alpha); st != "skip" || !strings.Contains(detail, "judged once") {
		t.Fatalf("nothing left to judge is a skip: %s %q", st, detail)
	}

	caps := filepath.Join(shared, "capsules")
	mk := func(name, project string) {
		d := filepath.Join(caps, name)
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
		if project != "" {
			b, _ := json.Marshal(capsule.Identity{WorkItemID: "wi_" + name, Project: project})
			if err := os.WriteFile(filepath.Join(d, capsule.CapsuleJSON), b, 0o644); err != nil {
				t.Fatal(err)
			}
		}
	}
	mk("d1-1", "d1")
	mk("a1-1", "a1")
	mk("a1-2.quarantined.20261130T000000Z", "") // the name names a1
	mk("wi_0123456789ab", "")                   // unattributed
	mk("gone-3", "gone")                        // a project no Cell maps there
	names := func(r *doctorRun) string {
		got, _ := scanRetainedDirs(t.TempDir(), []string{shared}, r.ownsCapsule)
		var out []string
		for _, d := range got {
			out = append(out, filepath.Base(d.Path))
		}
		return strings.Join(out, ",")
	}
	if got := names(def); got != "d1-1,gone-3,wi_0123456789ab" {
		t.Fatalf("the default Cell's capsules (and the unattributed ones, as the first Cell): %s", got)
	}
	if got := names(alpha); got != "a1-1,a1-2.quarantined.20261130T000000Z" {
		t.Fatalf("alpha's capsules: %s", got)
	}
}

// TestW291ConfigSetNotesAnUnmappedStepProject (D2): a steps.<project> key
// whose project no Cell maps in the workspace is written — the loader no
// longer refuses it — with a stderr note that it governs nothing; a mapped
// project's write carries no note.
func TestW291ConfigSetNotesAnUnmappedStepProject(t *testing.T) {
	const before = "steps:\n  alpha:\n    ship: { models: [\"pi:s\"] }\n"
	f := newWfFixture(t, before)
	writeLane(t, f.workflowsDir, "shipit", "steps:\n  - id: build\n  - id: ship\n")
	path := filepath.Join(f.ws, ".polyforge.yaml")
	sha, _ := fileHash(t, path)
	code, _, stderr := runPf(t, f.env, "config", "set", "steps.ghost.ship.models", "pi:g", "--cwd", f.ws, "--expect-hash", sha)
	if code != 0 || !strings.Contains(stderr, `project "ghost" is mapped in `+f.ws+` by no Cell`) {
		t.Fatalf("an unmapped project's step key must be written with a note: exit %d (%q)", code, stderr)
	}
	if _, now := fileHash(t, path); !strings.Contains(string(now), "ghost:") {
		t.Fatalf("the key was not written:\n%s", now)
	}
	sha, _ = fileHash(t, path)
	if code, _, stderr := runPf(t, f.env, "config", "set", "steps.alpha.ship.models", "pi:t", "--cwd", f.ws, "--expect-hash", sha); code != 0 || strings.Contains(stderr, "by no Cell") {
		t.Fatalf("a mapped project's write carries no note: exit %d (%q)", code, stderr)
	}
}

// w291MappingFixture is a Host set on disk with no daemon: the default
// Cell maps d1 in shared, Cell alpha maps a1 in shared, Cell beta has a
// connection and no mapping. It answers the config directory and shared.
func w291MappingFixture(t *testing.T) (dir, shared string) {
	t.Helper()
	xdg := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", xdg)
	t.Setenv("PF_DAEMON_SOCKET", filepath.Join(t.TempDir(), "none.sock"))
	t.Setenv("PF_PROFILE", "")
	t.Chdir(t.TempDir())
	shared = t.TempDir()
	if err := os.MkdirAll(filepath.Join(shared, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	dir = filepath.Join(xdg, "polyforge")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	for name, body := range map[string]string{
		"cli.toml":       "server = \"http://hub-d:1\"\napi_key = \"kd\"\n\n[workspace.\"" + shared + "\"]\nprojects = [\"d1\"]\n",
		"cli-alpha.toml": "server = \"http://hub-a:1\"\napi_key = \"ka\"\n\n[workspace.\"" + shared + "\"]\nprojects = [\"a1\"]\n",
		"cli-beta.toml":  "server = \"http://hub-b:1\"\napi_key = \"kb\"\n",
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return dir, shared
}

// refusedUnchanged runs a mapping write that must be refused DAEMON-409
// naming every want, and leave the file's bytes as they were.
func refusedUnchanged(t *testing.T, file string, want []string, argv ...string) {
	t.Helper()
	before, _ := os.ReadFile(file)
	code, stdout, stderr := runPfCode(argv...)
	if code != 1 || !strings.Contains(stderr, "pf: DAEMON-409: ") || !strings.Contains(stderr, "nothing was written") {
		t.Fatalf("pf %v must be refused DAEMON-409: exit %d %q %q", argv, code, stdout, stderr)
	}
	for _, w := range want {
		if !strings.Contains(stderr, w) {
			t.Fatalf("pf %v: the refusal lacks %q: %q", argv, w, stderr)
		}
	}
	if after, _ := os.ReadFile(file); string(after) != string(before) {
		t.Fatalf("pf %v: a refused write changed %s:\n%s", argv, file, after)
	}
}

// TestW291MappingWriteRefusesACrossCellConflict: a [workspace] write that
// would give its Cell a conflict with another Cell on disk — one
// directory where both map a project, or a workspace strictly inside the
// other's — is refused DAEMON-409 before the file is written, naming the
// directory, the project and the other Cell, whichever Cell writes; a
// project of its own in the shared directory is written.
func TestW291MappingWriteRefusesACrossCellConflict(t *testing.T) {
	dir, shared := w291MappingFixture(t)
	host, beta := filepath.Join(dir, "cli.toml"), filepath.Join(dir, "cli-beta.toml")
	section := `[workspace."` + shared + `"]`
	// the default Cell (the baseline) never takes a named Cell's project
	refusedUnchanged(t, host, []string{"workspace " + shared + " maps project(s) a1 in both Cells", "Cell alpha", host},
		"config", "set", section, "projects=d1,a1")
	// a named Cell never takes another named Cell's or the default's
	refusedUnchanged(t, beta, []string{"Cell alpha: workspace " + shared + " maps project(s) a1", "Cell default: workspace " + shared + " maps project(s) d1", "(Cell beta)"},
		"--profile", "beta", "config", "set", section, "projects=a1,d1,b1")
	// a workspace strictly inside another Cell's, whatever its projects
	sub := filepath.Join(shared, "sub")
	refusedUnchanged(t, beta, []string{"workspace " + sub + " overlaps " + shared, "Cell default", "Cell alpha"},
		"--profile", "beta", "config", "set", `[workspace."`+sub+`"]`, "projects=b2")
	// --json: the typed envelope carries the same code
	code, _, stderr := runPfCode("--json", "--profile", "beta", "config", "set", section, "projects=a1")
	if code != 1 || !strings.Contains(stderr, `"code":"DAEMON-409"`) {
		t.Fatalf("--json refusal: exit %d %q", code, stderr)
	}
	// disjoint projects in the shared directory are written
	if code, stdout, stderr := runPfCode("--profile", "beta", "config", "set", section, "projects=b1"); code != 0 {
		t.Fatalf("a disjoint project in a shared directory must be written: exit %d %q %q", code, stdout, stderr)
	}
	if raw, _ := os.ReadFile(beta); !strings.Contains(string(raw), section) || !strings.Contains(string(raw), `"b1"`) {
		t.Fatalf("cli-beta.toml lacks the shared directory:\n%s", raw)
	}
	if code, stdout, stderr := runPfCode("config", "set", section, "projects=d1,d2"); code != 0 {
		t.Fatalf("the default Cell's own project in a shared directory must be written: exit %d %q %q", code, stdout, stderr)
	}
	set, err := LoadHostSet("")
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range set.Cells {
		if c.Invalid != "" {
			t.Fatalf("an accepted write left Cell %s invalid: %s", c.Profile, c.Invalid)
		}
	}
}

// TestW291MappingWriteJudgesOnlyWhatItAdds: a conflict already on disk
// does not block a write that leaves it or removes part of it — only a
// clash the write adds is refused — and pf cell add's --workspace is
// judged like any other mapping write (no file on a refusal).
func TestW291MappingWriteJudgesOnlyWhatItAdds(t *testing.T) {
	dir, shared := w291MappingFixture(t)
	alpha := filepath.Join(dir, "cli-alpha.toml")
	// put a conflict on disk by hand: alpha also maps d1 and d2 in shared
	// (and a3 elsewhere, so its shared section can be unset)
	own := t.TempDir()
	if err := os.WriteFile(alpha, []byte("server = \"http://hub-a:1\"\napi_key = \"ka\"\n\n[workspace.\""+shared+"\"]\nprojects = [\"a1\", \"d1\", \"d2\"]\n\n[workspace.\""+own+"\"]\nprojects = [\"a3\"]\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if code, _, stderr := runPfCode("config", "set", `[workspace."`+shared+`"]`, "projects=d1,d2"); code != 1 || !strings.Contains(stderr, "maps project(s) d2 in both Cells") || strings.Contains(stderr, "d1, d2") {
		t.Fatalf("the default Cell's added clash (d2) must be refused, naming only it: exit %d %q", code, stderr)
	}
	other := t.TempDir()
	if code, stdout, stderr := runPfCode("config", "set", `[workspace."`+other+`"]`, "projects=x1"); code != 0 {
		t.Fatalf("a write that leaves an existing conflict as it is must pass: exit %d %q %q", code, stdout, stderr)
	}
	if code, stdout, stderr := runPfCode("--profile", "alpha", "config", "set", `[workspace."`+shared+`"]`, "projects=a1,d1"); code != 0 {
		t.Fatalf("a write removing part of an existing conflict must pass: exit %d %q %q", code, stdout, stderr)
	}
	if code, stdout, stderr := runPfCode("--profile", "alpha", "config", "unset", `[workspace."`+shared+`"]`); code != 0 {
		t.Fatalf("unsetting a conflicting section must pass: exit %d %q %q", code, stdout, stderr)
	}
	// pf cell add --workspace: refused before the file exists
	var stdout, stderr strings.Builder
	code := Run([]string{"cell", "add", "gamma", "--server", "http://hub-g:1", "--workspace", shared, "--projects", "g1,d1"}, strings.NewReader("kg\n"), &stdout, &stderr)
	if code != 1 || !strings.Contains(stderr.String(), "DAEMON-409") || !strings.Contains(stderr.String(), "Cell default: workspace "+shared+" maps project(s) d1") {
		t.Fatalf("pf cell add onto the default Cell's project: exit %d %q", code, stderr.String())
	}
	if _, err := os.Stat(filepath.Join(dir, "cli-gamma.toml")); !os.IsNotExist(err) {
		t.Fatalf("a refused cell add wrote its file: %v", err)
	}
	stdout.Reset()
	stderr.Reset()
	if code := Run([]string{"cell", "add", "gamma", "--server", "http://hub-g:1", "--workspace", shared, "--projects", "g1"}, strings.NewReader("kg\n"), &stdout, &stderr); code != 0 {
		t.Fatalf("pf cell add with a disjoint project in the shared directory: exit %d %q", code, stderr.String())
	}
}

// TestW291FirstBootMappingJudgedLikeAnyWrite: the workstation's first boot
// writes the default Cell's [workspace] mapping through the same cross-Cell
// judgement — a named Cell already mapping the boot's project in the
// workspace refuses the config stage with no cli.toml written; a named
// Cell with another project there leaves it free.
func TestW291FirstBootMappingJudgedLikeAnyWrite(t *testing.T) {
	o, _ := fbOpts(t)
	dir := filepath.Dir(o.ConfigPath)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	named := func(project string) {
		body := "server = \"http://hub-a:1\"\napi_key = \"ka\"\n\n[workspace.\"" + o.WorkspaceDir + "\"]\nprojects = [\"" + project + "\"]\n"
		if err := os.WriteFile(filepath.Join(dir, "cli-alpha.toml"), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	named(aihub.InitProjectName)
	err := firstBootWriteConfig(o, "local", "kd", "usr_1", "", o.WorkspaceDir)
	var ae *api.Error
	if !errors.As(err, &ae) || ae.Code != api.ErrDaemonConflict || !strings.Contains(ae.Detail, "Cell alpha: workspace "+o.WorkspaceDir+" maps project(s) "+aihub.InitProjectName) {
		t.Fatalf("a first boot onto a named Cell's project must be refused DAEMON-409: %v", err)
	}
	if _, serr := os.Stat(o.ConfigPath); !os.IsNotExist(serr) {
		t.Fatalf("a refused first boot wrote cli.toml: %v", serr)
	}
	named("other")
	if err := firstBootWriteConfig(o, "local", "kd", "usr_1", "", o.WorkspaceDir); err != nil {
		t.Fatalf("a disjoint project in the shared workspace: %v", err)
	}
}
