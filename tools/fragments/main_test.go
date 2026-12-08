// carries: tools/fragments/*, internal/docfrag/*

package main

import (
	"bytes"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/testenv"
)

func TestMain(m *testing.M) { testenv.Main(m) }

func git(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir, "-c", "user.name=f", "-c", "user.email=f@example.invalid", "-c", "commit.gpgsign=false"}, args...)...)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
}

func write(t *testing.T, dir, rel, body string, appendTo bool) {
	t.Helper()
	p := filepath.Join(dir, rel)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	flag := os.O_CREATE | os.O_WRONLY | os.O_TRUNC
	if appendTo {
		flag = os.O_CREATE | os.O_WRONLY | os.O_APPEND
	}
	f, err := os.OpenFile(p, flag, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if _, err := f.WriteString(body); err != nil {
		t.Fatal(err)
	}
}

func cli(t *testing.T, args ...string) (int, string) {
	t.Helper()
	var out bytes.Buffer
	rc := run(args, &out, &out)
	return rc, out.String()
}

// TestAdoptCheckAssembleOnACheckout: the commands work on the checkout -C
// names (another branch's worktree): adopt moves a direct append into a
// fragment, check refuses a direct append beside a waiting fragment, and
// assemble gives back the appended file.
func TestAdoptCheckAssembleOnACheckout(t *testing.T) {
	dir := t.TempDir()
	git(t, dir, "init", "-q", "-b", "main")
	write(t, dir, ".polyforge/fragments.conf", "doc=docs/notes.md docs/notes.d\nsection=^## v[0-9]+\\.[0-9]+\\.[0-9]+,\nkey=\\(p#([0-9]+)[,)]\n", false)
	released := "# Notes\n\n## v1.0.0, first (p#1)\n"
	write(t, dir, "docs/notes.md", released, false)
	git(t, dir, "add", "-A")
	git(t, dir, "commit", "-q", "-m", "one")
	git(t, dir, "tag", "v1.0.0")

	appended := "\n## v1.0.1, second (p#12, rc.2)\n\ntext\n"
	write(t, dir, "docs/notes.md", appended, true)
	if rc, out := cli(t, "-C", dir, "adopt"); rc != 0 || !strings.Contains(out, "docs/notes.d/12.md") {
		t.Fatalf("adopt: rc %d\n%s", rc, out)
	}
	if b, _ := os.ReadFile(filepath.Join(dir, "docs/notes.md")); string(b) != released {
		t.Fatalf("adopt must cut the file back to v1.0.0's bytes, got %q", b)
	}
	if b, _ := os.ReadFile(filepath.Join(dir, "docs/notes.d/12.md")); string(b) != appended {
		t.Fatalf("12.md %q", b)
	}
	if rc, out := cli(t, "-C", dir, "check"); rc != 0 {
		t.Fatalf("check after adopt: rc %d\n%s", rc, out)
	}
	if rc, out := cli(t, "-C", dir, "compose", "docs/notes.md"); rc != 0 || out != released+appended {
		t.Fatalf("compose: rc %d %q", rc, out)
	}

	write(t, dir, "docs/notes.md", "\n## v1.0.1, direct (p#13)\n", true)
	if rc, out := cli(t, "-C", dir, "check"); rc != 1 || !strings.Contains(out, "adopt") {
		t.Fatalf("check must refuse a direct append beside a fragment: rc %d\n%s", rc, out)
	}
	if rc, out := cli(t, "-C", dir, "adopt", "-tag", "v1.0.0"); rc != 0 || !strings.Contains(out, "13.md") {
		t.Fatalf("adopt -tag: rc %d\n%s", rc, out)
	}

	if rc, out := cli(t, "-C", dir, "assemble"); rc != 0 || !strings.Contains(out, "assembled docs/notes.md") {
		t.Fatalf("assemble: rc %d\n%s", rc, out)
	}
	want := released + appended + "\n## v1.0.1, direct (p#13)\n"
	if b, _ := os.ReadFile(filepath.Join(dir, "docs/notes.md")); string(b) != want {
		t.Fatalf("assembled %q, want %q", b, want)
	}
	if _, err := os.Stat(filepath.Join(dir, "docs/notes.d")); !os.IsNotExist(err) {
		t.Fatal("assemble must delete the fragments")
	}
	if rc, _ := cli(t, "-C", dir, "nope"); rc != 2 {
		t.Fatalf("an unknown command is a usage error")
	}
}

// TestComposedRunsTheCommandOnTheAssembledTree: composed clones HEAD into a
// throwaway tree, assembles the fragments there and runs the command in it,
// so a red only the assembled file shows (a reader of a fragment's path, an
// order the fragments break) is caught before a release; the checkout
// itself is left as it was and the tree is removed.
func TestComposedRunsTheCommandOnTheAssembledTree(t *testing.T) {
	dir := t.TempDir()
	tmp := t.TempDir()
	t.Setenv("TMPDIR", tmp)
	git(t, dir, "init", "-q", "-b", "main")
	write(t, dir, ".polyforge/fragments.conf", "doc=docs/notes.md docs/notes.d\nsection=^## v[0-9]+\\.[0-9]+\\.[0-9]+,\nkey=\\(p#([0-9]+)[,)]\n", false)
	released := "# Notes\n\n## v1.0.0, first (p#1)\n"
	write(t, dir, "docs/notes.md", released, false)
	git(t, dir, "add", "-A")
	git(t, dir, "commit", "-q", "-m", "one")
	git(t, dir, "tag", "v1.0.0")
	write(t, dir, "docs/notes.d/12.md", "\n## v1.0.1, second (p#12, rc.2)\n\ntext\n", false)
	write(t, dir, "build/out.txt", "built\n", false)
	git(t, dir, "add", "docs")
	git(t, dir, "commit", "-q", "-m", "two")

	// Green on the checkout, red once assembled: the fragment's path is gone.
	readsFragment := "test -f docs/notes.d/12.md"
	if rc, out := cli(t, "-C", dir, "composed", readsFragment); rc != 1 || !strings.Contains(out, "exit status 1") {
		t.Fatalf("a reader of a fragment's path must be red in the composed tree: rc %d\n%s", rc, out)
	}
	// The assembled file holds the section, committed, the tag still known.
	if rc, out := cli(t, "-C", dir, "composed", "grep -q 'second (p#12' docs/notes.md && test -z \"$(git status --porcelain)\" && git describe --tags --abbrev=0 | grep -qx v1.0.0"); rc != 0 {
		t.Fatalf("the composed tree must hold the assembled, committed file: rc %d\n%s", rc, out)
	}
	// -with carries an untracked path over; a missing one is refused.
	if rc, out := cli(t, "-C", dir, "composed", "-with", "build/out.txt", "grep -qx built build/out.txt"); rc != 0 {
		t.Fatalf("-with: rc %d\n%s", rc, out)
	}
	if rc, out := cli(t, "-C", dir, "composed", "-with", "build/none", "true"); rc != 1 || !strings.Contains(out, "build/none") {
		t.Fatalf("-with a missing path: rc %d\n%s", rc, out)
	}
	if rc, _ := cli(t, "-C", dir, "composed"); rc != 2 {
		t.Fatal("composed without a command is a usage error")
	}
	if b, _ := os.ReadFile(filepath.Join(dir, "docs/notes.md")); string(b) != released {
		t.Fatal("composed must leave the checkout's file alone")
	}
	if _, err := os.Stat(filepath.Join(dir, "docs/notes.d/12.md")); err != nil {
		t.Fatal("composed must leave the checkout's fragments alone")
	}
	if left, _ := os.ReadDir(tmp); len(left) != 0 {
		t.Fatalf("composed must remove its tree, found %s", left[0].Name())
	}
}
