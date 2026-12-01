package cli

// w286_unbound_cell_test.go (polyforge#286, owner 2026-12-01: an AIHub may
// have no workspace): `pf config unset` may remove a Cell's last mapping —
// the Cell is unbound, noted on stderr — so moving a project from one
// workspace to another is two plain writes (unbind A, bind B); a set that
// maps a project the Cell already maps elsewhere is refused naming that
// workspace, and writes nothing; doctor's mapping row reads an unbound Cell
// as a warning, whatever the other Cells map (owner ruling 2026-12-01: a
// machine whose every Cell is unbound is legal too). On an unbound Cell
// the placement verbs send any named --project to aihub, which decides;
// without --project they — and queue — refuse saying the Cell is unbound.

import (
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// w286Fixture is a Host with no mapping and a named Cell alpha mapping
// project a1 under workspace a; b is a second, unmapped workspace.
func w286Fixture(t *testing.T) (alphaFile, a, b string) {
	t.Helper()
	xdg := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", xdg)
	t.Setenv("PF_DAEMON_SOCKET", filepath.Join(t.TempDir(), "none.sock"))
	t.Setenv("PF_PROFILE", "")
	t.Chdir(t.TempDir())
	a, b = t.TempDir(), t.TempDir()
	dir := filepath.Join(xdg, "polyforge")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "cli.toml"), []byte("server = \"http://hub-d:1\"\napi_key = \"kd\"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	alphaFile = filepath.Join(dir, "cli-alpha.toml")
	if err := os.WriteFile(alphaFile, []byte("server = \"http://hub-a:1\"\napi_key = \"ka\"\n\n[workspace.\""+a+"\"]\nprojects = [\"a1\"]\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return alphaFile, a, b
}

func TestW286UnbindThenBindMovesAProject(t *testing.T) {
	alphaFile, a, b := w286Fixture(t)
	code, stdout, stderr := runPfCode("--profile", "alpha", "config", "unset", `[workspace."`+a+`"]`)
	if code != 0 {
		t.Fatalf("unsetting the Cell's last mapping must be accepted: exit %d %q %q", code, stdout, stderr)
	}
	if !strings.Contains(stderr, "this Cell is unbound") || strings.Contains(stderr, "pf daemon ensure") {
		t.Fatalf("the unbinding write must note the unbound Cell, and no daemon start rule: %q", stderr)
	}
	raw, _ := os.ReadFile(alphaFile)
	if strings.Contains(string(raw), "[workspace.") {
		t.Fatalf("the unset left a [workspace] section:\n%s", raw)
	}
	if code, stdout, stderr := runPfCode("--profile", "alpha", "config", "set", `[workspace."`+b+`"]`, "projects=a1"); code != 0 {
		t.Fatalf("binding the project to the other workspace: exit %d %q %q", code, stdout, stderr)
	}
	raw, _ = os.ReadFile(alphaFile)
	if !strings.Contains(string(raw), `[workspace."`+b+`"]`) || strings.Contains(string(raw), `[workspace."`+a+`"]`) {
		t.Fatalf("the project did not move to %s:\n%s", b, raw)
	}
	// the single-file validate takes an unbound file too
	if code, stdout, stderr := runPfCode("--profile", "alpha", "config", "unset", `[workspace."`+b+`"]`); code != 0 {
		t.Fatalf("unbinding again: exit %d %q %q", code, stdout, stderr)
	}
	if code, stdout, stderr := runPfCode("--config", alphaFile, "config", "validate"); code != 0 || !strings.Contains(stdout, "daemon-acceptable") {
		t.Fatalf("an unbound Cell's file must validate: exit %d %q %q", code, stdout, stderr)
	}
}

func TestW286ProjectTakenNamesItsWorkspace(t *testing.T) {
	alphaFile, a, b := w286Fixture(t)
	want := `project "a1" is already mapped to workspace ` + a + ` in this Cell`
	refused := func(what string, argv ...string) {
		t.Helper()
		before, _ := os.ReadFile(alphaFile)
		code, _, stderr := runPfCode(argv...)
		if code != 1 || !strings.Contains(stderr, want) || !strings.Contains(stderr, "then map it to "+b) || !strings.Contains(stderr, "nothing was written") {
			t.Fatalf("%s: exit %d, want the refusal naming %s: %q", what, code, a, stderr)
		}
		after, _ := os.ReadFile(alphaFile)
		if string(after) != string(before) {
			t.Fatalf("%s: the refused write changed the file:\n%s", what, after)
		}
	}
	// the new section lands after the one that maps the project
	refused("a new section", "--profile", "alpha", "config", "set", `[workspace."`+b+`"]`, "projects=a1")
	// the target section precedes it in the file: the message still names
	// the workspace that maps the project, never the target
	if err := os.WriteFile(alphaFile, []byte("server = \"http://hub-a:1\"\napi_key = \"ka\"\n\n[workspace.\""+b+"\"]\nprojects = [\"b1\"]\n\n[workspace.\""+a+"\"]\nprojects = [\"a1\"]\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	refused("an earlier section", "--profile", "alpha", "config", "set", `[workspace."`+b+`"]`, "projects=b1,a1")
}

func TestW286DoctorReadsAnUnboundCellAsAWarning(t *testing.T) {
	status, detail := mappingCheck(&doctorRun{cfg: Config{}})
	if status != "warn" || !strings.Contains(detail, "unbound") || !strings.Contains(detail, "its reads are served, it executes no work item") || !strings.Contains(detail, "execution plane is closed") {
		t.Fatalf("an unbound Cell: %s %q", status, detail)
	}
	if strings.Contains(detail, "another Cell") || strings.Contains(detail, "pf daemon ensure") {
		t.Fatalf("the unbound verdict no longer depends on the other Cells: %q", detail)
	}
}

// TestW286DoctorEveryCellUnbound: a machine whose every Cell is unbound
// (the default Cell and alpha) warns on both mapping rows — the same
// unbound wording a single unbound Cell gets — and the report stays ok.
func TestW286DoctorEveryCellUnbound(t *testing.T) {
	env, _, _, _ := w20MappingFixture(t, "", "")
	code, stdout, stderr := runPf(t, env, "--json", "doctor")
	if code != 0 {
		t.Fatalf("a machine every Cell of is unbound: exit %d, want 0 (stdout %s stderr %s)", code, stdout, stderr)
	}
	var doc w20Doc
	if err := json.Unmarshal([]byte(stdout), &doc); err != nil {
		t.Fatalf("doctor --json: %v", err)
	}
	if !doc.OK {
		t.Fatalf("ok = false on a machine every Cell of is unbound: %+v", doc.Checks)
	}
	for _, cell := range []string{"default", "alpha"} {
		st, detail := w20Find(t, doc, cell, "workspace mapping")
		if st != "warn" || !strings.HasPrefix(detail, "unbound: no [workspace] mapping in this Cell") {
			t.Fatalf("%s mapping row = %s %q, want the unbound warn", cell, st, detail)
		}
	}
}

// w286UnboundHub is a fake aihub recording every request (the recorder
// reads the body before the answer runs), answering a memory search, a
// memory write and a work-item create; the project "denied" is refused
// the way aihub refuses a project the caller cannot use (a non-leaking
// CORE-404).
func w286UnboundHub(t *testing.T) (*reqRecorder, string) {
	t.Helper()
	rec := &reqRecorder{}
	srv := newFakeAihub(t, rec, func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.Contains(r.URL.RawQuery, "project=denied") || strings.Contains(rec.last().Body, `"project":"denied"`):
			w.WriteHeader(http.StatusNotFound)
			io.WriteString(w, `{"code":"CORE-404","detail":"project denied not found"}`)
		case strings.Contains(r.URL.Path, "/memories/search"):
			io.WriteString(w, `{"items":[],"total":0}`)
		case strings.Contains(r.URL.Path, "/memories"):
			io.WriteString(w, `{"id":"mem_w286","type":"fact.note","visibility":"project"}`)
		default:
			io.WriteString(w, cannedWI)
		}
	})
	return rec, srv.URL
}

// TestW286UnboundCellPlacesAnyNamedProject (owner ruling 2026-12-01):
// with no [workspace] mapping, recall, remember and file create send an
// explicit --project to aihub — mapped nowhere, it is aihub's to judge,
// and aihub's own refusal comes back as-is; without --project each of
// them, and queue, refuses locally saying the Cell is unbound, and sends
// nothing.
func TestW286UnboundCellPlacesAnyNamedProject(t *testing.T) {
	rec, hub := w286UnboundHub(t)
	env := map[string]string{"PF_SERVER": hub, "PF_API_KEY": "k_w286"} // no cli.toml: the default Cell is unbound
	for _, c := range []struct {
		name string
		argv []string
		wire string
	}{
		{"recall", []string{"recall", "--project", "anyproj", "probe"}, "project=anyproj"},
		{"remember", []string{"remember", "--project", "anyproj", "--type", "fact.note", "probe"}, `"project":"anyproj"`},
		{"file create", []string{"file", "create", "--project", "anyproj", "--goal", "w286 unbound create"}, `"project":"anyproj"`},
	} {
		before := len(rec.all())
		code, _, stderr := runPf(t, env, c.argv...)
		if code != 0 {
			t.Fatalf("%s --project on an unbound Cell: exit %d stderr %s", c.name, code, stderr)
		}
		got := rec.all()
		if len(got) != before+1 || !strings.Contains(got[len(got)-1].Path+got[len(got)-1].Body, c.wire) {
			t.Fatalf("%s: aihub saw %d new request(s) (%+v), want one carrying %s", c.name, len(got)-before, got[before:], c.wire)
		}
		// aihub's refusal of a project the caller cannot use is shown as-is
		denied := append([]string(nil), c.argv...)
		for i := range denied {
			if denied[i] == "anyproj" {
				denied[i] = "denied"
			}
		}
		code, _, stderr = runPf(t, env, denied...)
		if code != 1 || !strings.Contains(stderr, "CORE-404") || strings.Contains(stderr, "unbound") {
			t.Fatalf("%s of a project aihub refuses: exit %d stderr %q, want aihub's CORE-404 as-is", c.name, code, stderr)
		}
	}
	for _, argv := range [][]string{
		{"recall", "probe"},
		{"remember", "--type", "fact.note", "probe"},
		{"file", "create", "--goal", "w286 no project"},
		{"queue"},
	} {
		verb := argv[0]
		if verb == "file" {
			verb = "file create"
		}
		before := len(rec.all())
		code, _, stderr := runPf(t, env, argv...)
		want := verb + ": --project is required — this Cell is unbound (no [workspace] mapping is configured in cli.toml)"
		if code != 1 || !strings.Contains(stderr, want) {
			t.Fatalf("pf %v on an unbound Cell: exit %d stderr %q, want %q", argv, code, stderr, want)
		}
		if n := len(rec.all()) - before; n != 0 {
			t.Fatalf("pf %v: the local refusal still sent %d request(s)", argv, n)
		}
	}
}

// TestW286BoundCellKeepsTheMappingRule: a bound Cell is unchanged — a
// project its mapping does not list is refused locally naming the mapped
// ones, nothing sent (owner ruling 2026-10-16).
func TestW286BoundCellKeepsTheMappingRule(t *testing.T) {
	rec, hub := w286UnboundHub(t)
	env := withMappingConfig(t) // maps exactly "polyforge"
	env["PF_SERVER"], env["PF_API_KEY"] = hub, "k_w286"
	for _, argv := range [][]string{
		{"recall", "--project", "anyproj", "probe"},
		{"remember", "--project", "anyproj", "--type", "fact.note", "probe"},
		{"file", "create", "--project", "anyproj", "--goal", "w286 bound create"},
	} {
		before := len(rec.all())
		code, _, stderr := runPf(t, env, argv...)
		if code != 1 || !strings.Contains(stderr, `project "anyproj" is not mapped`) || !strings.Contains(stderr, "mapped here: polyforge") {
			t.Fatalf("pf %v on a bound Cell: exit %d stderr %q, want the local mapping refusal", argv, code, stderr)
		}
		if n := len(rec.all()) - before; n != 0 {
			t.Fatalf("pf %v: the local refusal still sent %d request(s)", argv, n)
		}
	}
}
