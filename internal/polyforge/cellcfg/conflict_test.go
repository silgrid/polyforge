package cellcfg

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestNormalizeServer(t *testing.T) {
	for in, want := range map[string]string{
		"http://Hub.example:8420/":   "http://hub.example:8420",
		"http://hub.example":         "http://hub.example:80",
		"https://hub.example/api/v1": "https://hub.example:443",
	} {
		got, err := NormalizeServer(in)
		if err != nil || got != want {
			t.Errorf("NormalizeServer(%q) = %q,%v want %q", in, got, err, want)
		}
	}
	for _, bad := range []string{"", "hub.example", "ftp://x"} {
		if _, err := NormalizeServer(bad); err == nil {
			t.Errorf("NormalizeServer(%q) accepted", bad)
		}
	}
}

func TestConflictsAreLoadOrderIndependent(t *testing.T) {
	def := &Party{Profile: "default", Server: "http://a:1"}
	alpha := Party{Profile: "alpha", Server: "http://shared:2/"}
	beta := Party{Profile: "beta", Server: "http://SHARED:2"}
	gamma := Party{Profile: "gamma", Server: "http://c:3"}
	for _, order := range [][]Party{{alpha, beta, gamma}, {gamma, beta, alpha}} {
		got := Conflicts(def, order)
		if got["alpha"] == "" || got["beta"] == "" {
			t.Fatalf("both conflicting Cells must be invalid: %v", got)
		}
		if _, bad := got["gamma"]; bad {
			t.Fatalf("an unrelated Cell was invalidated: %v", got)
		}
	}
	got := Conflicts(def, []Party{{Profile: "x", Server: "http://A:1/"}})
	if got["x"] == "" {
		t.Fatalf("a named Cell sharing the default's server must be invalid: %v", got)
	}
}

func ws(path string, projects ...string) []WorkspaceProjects {
	return []WorkspaceProjects{{Path: path, Projects: projects}}
}

// TestWorkspaceOverlapResolvesSymlinks (polyforge#291): a directory may be
// a workspace of several Cells when their projects there are disjoint —
// whatever spelling (a symlink alias) names it; one project mapped in one
// directory by two Cells, and a strict ancestor across Cells, conflict.
func TestWorkspaceOverlapResolvesSymlinks(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "ws")
	if err := os.MkdirAll(filepath.Join(dir, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(root, "link")
	if err := os.Symlink(dir, link); err != nil {
		t.Fatal(err)
	}
	def := &Party{Profile: "default", Server: "http://a:1", Workspaces: ws(dir, "e2e")}
	got := Conflicts(def, []Party{
		{Profile: "alias", Server: "http://b:1", Workspaces: ws(link, "e2e")},
		{Profile: "shared", Server: "http://e:1", Workspaces: ws(link, "other")},
		{Profile: "free", Server: "http://d:1", Workspaces: ws(t.TempDir(), "e2e")},
	})
	if !strings.Contains(got["alias"], "maps project(s) e2e in both Cells") || !strings.Contains(got["alias"], dir) {
		t.Fatalf("one project in one directory (a symlink alias) must conflict naming the directory and the project: %v", got)
	}
	if got["shared"] != "" || got["free"] != "" {
		t.Fatalf("a shared directory with disjoint projects, or a disjoint workspace, was invalidated: %v", got)
	}
	got = Conflicts(def, []Party{{Profile: "child", Server: "http://c:1", Workspaces: ws(filepath.Join(link, "sub"), "deep")}})
	if !strings.Contains(got["child"], "overlaps") {
		t.Fatalf("a strict descendant across Cells must conflict, whatever its projects: %v", got)
	}
}

// TestSharedDirectorySameProjectIsOrderIndependent: two named Cells mapping
// one project in one directory are both invalid, whatever their order; a
// third Cell sharing the directory with another project stays valid.
func TestSharedDirectorySameProjectIsOrderIndependent(t *testing.T) {
	dir := t.TempDir()
	alpha := Party{Profile: "alpha", Server: "http://a:1", Workspaces: ws(dir, "p", "q")}
	beta := Party{Profile: "beta", Server: "http://b:1", Workspaces: ws(dir, "q")}
	gamma := Party{Profile: "gamma", Server: "http://c:1", Workspaces: ws(dir, "r")}
	def := &Party{Profile: "default", Server: "http://d:1", Workspaces: ws(dir, "s")}
	for _, order := range [][]Party{{alpha, beta, gamma}, {gamma, beta, alpha}} {
		got := Conflicts(def, order)
		for _, p := range []string{"alpha", "beta"} {
			if !strings.Contains(got[p], "maps project(s) q in both Cells") {
				t.Fatalf("%s must be invalid naming project q: %v", p, got)
			}
		}
		if got["gamma"] != "" {
			t.Fatalf("a Cell sharing the directory with a disjoint project was invalidated: %v", got)
		}
	}
	if got := Conflicts(&Party{Profile: "default", Workspaces: ws(dir, "r")}, []Party{gamma}); !strings.Contains(got["gamma"], "conflicts with the default Cell") {
		t.Fatalf("the default Cell is the baseline of a same-project conflict: %v", got)
	}
	if Nested(dir, dir) {
		t.Fatal("equal paths are not nested")
	}
}
