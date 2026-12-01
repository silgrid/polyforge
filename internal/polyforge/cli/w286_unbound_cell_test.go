package cli

// w286_unbound_cell_test.go (polyforge#286, owner 2026-12-01: an AIHub may
// have no workspace): `pf config unset` may remove a Cell's last mapping —
// the Cell is unbound, noted on stderr — so moving a project from one
// workspace to another is two plain writes (unbind A, bind B); a set that
// maps a project the Cell already maps elsewhere is refused naming that
// workspace, and writes nothing; doctor's mapping row reads an unbound Cell
// as a warning while another Cell is mapped.

import (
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
	if !strings.Contains(stderr, "this Cell is unbound") || !strings.Contains(stderr, "starts the daemon only once at least one Cell has one") {
		t.Fatalf("the unbinding write must note the unbound Cell: %q", stderr)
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
	mapped := &doctorRun{cfg: Config{}, anyMapped: true}
	status, detail := mappingCheck(mapped)
	if status != "warn" || !strings.Contains(detail, "unbound") || !strings.Contains(detail, "its reads are served, it executes no work item") || !strings.Contains(detail, "execution plane is closed") {
		t.Fatalf("an unbound Cell beside a mapped one: %s %q", status, detail)
	}
	status, detail = mappingCheck(&doctorRun{cfg: Config{}})
	if status != "fail" || !strings.Contains(detail, "no [workspace] mapping is configured") {
		t.Fatalf("a machine whose every Cell is unbound keeps the fresh-install failure: %s %q", status, detail)
	}
}
