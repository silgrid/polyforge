package daemon

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/polyforge/cli"
)

// TestConflictingNamedCellsAreAllInvalidInEitherOrder: two named Cells on
// one AIHub are both invalid whatever their file order; an unrelated Cell
// loads; the default Cell is the baseline.
func TestConflictingNamedCellsAreAllInvalidInEitherOrder(t *testing.T) {
	for _, names := range [][2]string{{"alpha", "beta"}, {"zeta", "eta"}} {
		dir := t.TempDir()
		write := func(name, body string) {
			if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		write("cli.toml", "server = \"http://hub-d:1\"\napi_key = \"k\"\n")
		write("cli-"+names[0]+".toml", "server = \"http://shared:2\"\napi_key = \"k1\"\n")
		write("cli-"+names[1]+".toml", "server = \"http://SHARED:2/\"\napi_key = \"k2\"\n")
		write("cli-free.toml", "server = \"http://free:3\"\napi_key = \"k3\"\n")
		set, err := cli.LoadHostSet(filepath.Join(dir, "cli.toml"))
		if err != nil {
			t.Fatal(err)
		}
		got := map[string]string{}
		for _, c := range set.Cells {
			got[c.Profile] = c.Invalid
		}
		for _, n := range names {
			if !strings.Contains(got[n], "same AIHub server") {
				t.Fatalf("%v: Cell %s must be invalid naming the conflict: %q", names, n, got[n])
			}
		}
		if got["free"] != "" {
			t.Fatalf("an unrelated Cell was invalidated: %q", got["free"])
		}
	}
}

// TestDefaultReloadRefusesACrossCellConflict (polyforge#291): the default
// Cell's reload is judged against every serving named Cell's live mapping
// — one directory with a project both map, or a workspace inside another
// Cell's, is DAEMON-409 and applies nothing; the same directory with
// disjoint projects is applied.
func TestDefaultReloadRefusesACrossCellConflict(t *testing.T) {
	th := newTestHost(t, hostCell{profile: "default", machineID: "m-def"}, hostCell{profile: "alpha", machineID: "m-alpha"})
	root := filepath.Dir(th.sock)
	wsDef, wsAlpha := filepath.Join(root, "ws-default"), filepath.Join(root, "ws-alpha")
	if err := os.MkdirAll(filepath.Join(wsAlpha, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	def, ae := th.routeTo("default")
	if ae != nil {
		t.Fatal(ae)
	}
	write := func(extra string) {
		t.Helper()
		body := "server = \"http://hub-default:1\"\napi_key = \"k-default\"\n\n[workspace.\"" + wsDef + "\"]\nprojects = [\"proj\"]\n" + extra
		if err := os.WriteFile(th.cfg.Set.HostPath, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	// a workspace inside alpha's: refused, nothing applied
	write("\n[workspace.\"" + filepath.Join(wsAlpha, "sub") + "\"]\nprojects = [\"deep\"]\n")
	before := def.plan()
	_, err := def.reloadConfig()
	if err == nil || !strings.Contains(err.Error(), "DAEMON-409") || !strings.Contains(err.Error(), "Cell alpha") || !strings.Contains(err.Error(), "overlaps") {
		t.Fatalf("a default workspace inside a named Cell's must be refused DAEMON-409 naming Cell alpha: %v", err)
	}
	if !def.plan().Equal(before) {
		t.Fatal("a refused reload applied the mapping")
	}
	// alpha's directory with disjoint projects: applied
	write("\n[workspace.\"" + wsAlpha + "\"]\nprojects = [\"other\", \"proj-x\"]\n")
	if _, err := def.reloadConfig(); err != nil {
		t.Fatalf("a shared directory with disjoint projects must reload: %v", err)
	}
	if got := def.plan().ProjectsOf(wsAlpha); len(got) != 2 {
		t.Fatalf("the shared-directory mapping was not applied: %v", got)
	}
	// GET /profiles: every index row carries the projects its Cell maps there
	resp, err := th.client("").Profiles()
	if err != nil {
		t.Fatal(err)
	}
	rows := map[string]string{}
	for _, e := range resp.Index {
		rows[e.Profile+" "+e.Workspace] = strings.Join(e.Projects, ",")
	}
	if rows["default "+wsAlpha] != "other,proj-x" || rows["alpha "+wsAlpha] != "proj" || rows["default "+wsDef] != "proj" {
		t.Fatalf("the effective index must carry each row's projects: %v", rows)
	}
	write("\n[workspace.\"" + wsAlpha + "\"]\nprojects = [\"other\"]\n\n[workspace.\"" + filepath.Join(root, "ws-extra") + "\"]\nprojects = [\"x\"]\n")
	if err := os.MkdirAll(filepath.Join(root, "ws-extra"), 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := def.reloadConfig(); err != nil {
		t.Fatalf("an unrelated mapping change must reload: %v", err)
	}
	// alpha maps "proj" in ws-alpha (the fixture); default moving its
	// "proj" there is the same-project conflict
	body := "server = \"http://hub-default:1\"\napi_key = \"k-default\"\n\n[workspace.\"" + wsAlpha + "\"]\nprojects = [\"proj\", \"other\"]\n"
	if err := os.WriteFile(th.cfg.Set.HostPath, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	before = def.plan()
	_, err = def.reloadConfig()
	if err == nil || !strings.Contains(err.Error(), "DAEMON-409") || !strings.Contains(err.Error(), "maps project(s) proj in both Cells") || !strings.Contains(err.Error(), wsAlpha) {
		t.Fatalf("one project in one directory of two Cells must be refused naming both: %v", err)
	}
	if !def.plan().Equal(before) {
		t.Fatal("a refused reload applied the mapping")
	}
}

// TestNamedCellIsJudgedAgainstTheLiveMappings (polyforge#291 review): a
// named Cell's reload and add are judged against what the other Cells
// run, not only their files — the default Cell serves (ws-beta, proj)
// while its file, edited by hand and not reloaded, no longer maps it, so a
// named Cell mapping inside ws-beta or the same (ws-beta, proj) is refused
// (the stricter of file and live), and a refused add leaves the new Cell
// invalid.
func TestNamedCellIsJudgedAgainstTheLiveMappings(t *testing.T) {
	th := newTestHost(t, hostCell{profile: "default", machineID: "m-def"}, hostCell{profile: "alpha", machineID: "m-alpha"})
	cfgDir := filepath.Dir(th.cfg.Set.HostPath)
	root := filepath.Dir(cfgDir)
	wsDef, wsAlpha, wsBeta := filepath.Join(root, "ws-default"), filepath.Join(root, "ws-alpha"), filepath.Join(root, "ws-beta")
	if err := os.MkdirAll(filepath.Join(wsBeta, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	write := func(name, body string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(cfgDir, name), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	def, ae := th.routeTo("default")
	if ae != nil {
		t.Fatal(ae)
	}
	// the default Cell moves proj to ws-beta and serves it there
	write("cli.toml", "server = \"http://hub-default:1\"\napi_key = \"k-default\"\n\n[workspace.\""+wsBeta+"\"]\nprojects = [\"proj\"]\n")
	if _, err := def.reloadConfig(); err != nil {
		t.Fatalf("premise: the default reload: %v", err)
	}
	// a hand edit of the default file, not reloaded: the file no longer maps ws-beta
	write("cli.toml", "server = \"http://hub-default:1\"\napi_key = \"k-default\"\n\n[workspace.\""+wsDef+"\"]\nprojects = [\"other\"]\n")

	// a named reload with a workspace inside ws-beta: the files agree, the live mapping does not
	alpha := th.cell("alpha").d
	before := alpha.plan()
	write("cli-alpha.toml", "server = \"http://hub-alpha:1\"\napi_key = \"k-alpha\"\n\n[workspace.\""+wsAlpha+"\"]\nprojects = [\"proj\"]\n\n[workspace.\""+filepath.Join(wsBeta, "sub")+"\"]\nprojects = [\"deep\"]\n")
	_, err := th.applyProfile("alpha")
	if err == nil || !strings.Contains(err.Error(), "DAEMON-409") || !strings.Contains(err.Error(), "Cell default") || !strings.Contains(err.Error(), "overlaps") {
		t.Fatalf("a named reload conflicting with the default Cell's live mapping must be refused DAEMON-409: %v", err)
	}
	if !alpha.plan().Equal(before) {
		t.Fatal("a refused named reload applied the mapping")
	}
	// ws-beta itself with a disjoint project reloads
	write("cli-alpha.toml", "server = \"http://hub-alpha:1\"\napi_key = \"k-alpha\"\n\n[workspace.\""+wsAlpha+"\"]\nprojects = [\"proj\"]\n\n[workspace.\""+wsBeta+"\"]\nprojects = [\"alpha-only\"]\n")
	if _, err := th.applyProfile("alpha"); err != nil {
		t.Fatalf("a disjoint project in a shared directory must reload: %v", err)
	}

	// an add of (ws-beta, proj), which the default Cell serves (its file no longer maps it)
	write("cli-beta.toml", "server = \"http://hub-beta:1\"\napi_key = \"k-beta\"\n\n[workspace.\""+wsBeta+"\"]\nprojects = [\"proj\"]\n")
	_, err = th.applyProfile("beta")
	if err == nil || !strings.Contains(err.Error(), "DAEMON-409") || !strings.Contains(err.Error(), "Cell default") || !strings.Contains(err.Error(), "maps project(s) proj in both Cells") {
		t.Fatalf("an add conflicting with the default Cell's live mapping must be refused DAEMON-409: %v", err)
	}
	if e := th.cell("beta"); e == nil || e.d != nil || !strings.Contains(e.invalid, "conflicts with a serving Cell") {
		t.Fatalf("a refused add must leave the Cell invalid, not serving: %+v", e)
	}
}
