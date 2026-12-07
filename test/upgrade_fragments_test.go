package test

// carries: docs/upgrade.md, docs/upgrade.d/*, .polyforge/fragments.conf, internal/docfrag/*, tools/fragments/*, test/upgrade_fragments_test.go

// docs/upgrade.md is fragmented (.polyforge/fragments.conf): a change writes
// its sections into docs/upgrade.d/<work item>.md, a release assembles them.
// The tests read the assembled text through docfrag.Compose.

import (
	"bytes"
	"crypto/sha256"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/docfrag"
)

// TestUpgradeFragmentsAreDeclared: the repository declares docs/upgrade.md
// fragmented into docs/upgrade.d, with a work-item key adopt can name
// fragments by.
func TestUpgradeFragmentsAreDeclared(t *testing.T) {
	root := e2e344Root(t)
	c, err := docfrag.LoadConf(root)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, d := range c.Docs {
		found = found || (d.Path == "docs/upgrade.md" && d.Dir == "docs/upgrade.d")
	}
	if !found || c.Key == nil {
		t.Fatalf("%s must declare doc=docs/upgrade.md docs/upgrade.d and a key=, got %+v", docfrag.ConfPath, c)
	}
	if !c.Section.MatchString("## v0.3.0, a title (polyforge#1, rc.2)") || c.Section.MatchString("### v0.3.0, x") {
		t.Fatalf("section= must match a `## v<version>, …` heading only: %s", c.Section)
	}
}

// TestUpgradeFragmentsWaitBesideTheReleasedFile: every fragment has a
// fragment's shape, and while any wait docs/upgrade.md is byte for byte the
// latest tag's — a section appended to the file directly is refused with
// the adopt hint.
func TestUpgradeFragmentsWaitBesideTheReleasedFile(t *testing.T) {
	root := e2e344Root(t)
	c, err := docfrag.LoadConf(root)
	if err != nil {
		t.Fatal(err)
	}
	for _, d := range c.Docs {
		frags, err := docfrag.Fragments(root, c, d)
		if err != nil {
			t.Fatal(err)
		}
		tag, released, err := docfrag.LatestRelease(root, d.Path)
		if err != nil {
			t.Fatal(err)
		}
		head := []byte(e2e344Read(t, root, d.Path))
		if err := docfrag.ReleasedHead(head, released, frags); err != nil {
			t.Errorf("%s (latest tag %s): %v", d.Path, tag, err)
		}
	}
}

// TestUpgradeFragmentsAssembleToTheAppendedFile: the assembly is the
// append, byte for byte. With no fragment it is the file itself; and the
// real file's sections past v0.2.4, cut into fragments in their order and
// assembled again, give back the very same bytes.
func TestUpgradeFragmentsAssembleToTheAppendedFile(t *testing.T) {
	root := e2e344Root(t)
	cur := []byte(e2e344Read(t, root, "docs/upgrade.md"))
	released := []byte(pf123Git(t, root, "show", "v0.2.4:docs/upgrade.md"))
	if !bytes.HasPrefix(cur, released) {
		t.Fatal("docs/upgrade.md no longer starts with its v0.2.4 bytes")
	}
	conf, err := os.ReadFile(filepath.Join(root, docfrag.ConfPath))
	if err != nil {
		t.Fatal(err)
	}
	c, err := docfrag.LoadConf(root)
	if err != nil {
		t.Fatal(err)
	}

	tmp := t.TempDir()
	write := func(rel string, b []byte) {
		t.Helper()
		p := filepath.Join(tmp, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, b, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write(docfrag.ConfPath, conf)
	write("docs/upgrade.md", cur)
	if got, err := docfrag.Compose(tmp, "docs/upgrade.md"); err != nil || !bytes.Equal(got, cur) {
		t.Fatalf("with no fragment the assembly must be the file itself (err %v)", err)
	}

	// Cut every section past v0.2.4 into its own fragment, numbered in order.
	write("docs/upgrade.md", released)
	tail := string(cur[len(released):])
	lines := strings.SplitAfter(tail, "\n")
	var cuts []int
	off := 0
	for _, l := range lines {
		if c.Section.MatchString(strings.TrimRight(l, "\n")) {
			cuts = append(cuts, off)
		}
		off += len(l)
	}
	if len(cuts) < 2 || cuts[0] != strings.Index(tail, "## ") {
		t.Fatalf("the sections past v0.2.4 could not be found (%d headings)", len(cuts))
	}
	cuts[0] = 0
	cuts = append(cuts, len(tail))
	for i := 0; i+1 < len(cuts); i++ {
		write(fmt.Sprintf("docs/upgrade.d/%04d.md", i+1), []byte(tail[cuts[i]:cuts[i+1]]))
	}
	got, err := docfrag.Compose(tmp, "docs/upgrade.md")
	if err != nil {
		t.Fatal(err)
	}
	if sha256.Sum256(got) != sha256.Sum256(cur) {
		t.Fatalf("the %d sections past v0.2.4 cut into fragments assemble to %d bytes, not the file's %d", len(cuts)-1, len(got), len(cur))
	}
	if _, err := docfrag.Assemble(tmp, c); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(filepath.Join(tmp, "docs/upgrade.md")); !bytes.Equal(b, cur) {
		t.Fatal("assemble must write the same bytes compose answers")
	}
}
