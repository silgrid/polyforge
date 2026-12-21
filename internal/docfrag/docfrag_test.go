package docfrag

import (
	"cmp"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"sort"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/testenv"
)

func TestMain(m *testing.M) { testenv.Main(m) }

const fixtureConf = "doc=docs/notes.md docs/notes.d\nsection=^## v[0-9]+\\.[0-9]+\\.[0-9]+, \nkey=\\(proj#([0-9]+)\n"

func fixture(t *testing.T, files map[string]string) string {
	t.Helper()
	root := t.TempDir()
	for rel, body := range files {
		p := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

func read(t *testing.T, root, rel string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(rel)))
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestLessIsNaturalByLeadingNumber(t *testing.T) {
	names := []string{"354.md", "10.md", "9.md", "354-b.md", "x.md", "100.md", "09.md", "354-a.md"}
	sort.SliceStable(names, func(i, j int) bool { return Less(names[i], names[j]) })
	want := []string{"09.md", "9.md", "10.md", "100.md", "354-a.md", "354-b.md", "354.md", "x.md"}
	if !reflect.DeepEqual(names, want) {
		t.Fatalf("order %v, want %v", names, want)
	}
}

func TestLoadConf(t *testing.T) {
	root := fixture(t, map[string]string{ConfPath: "# comment\n\n" + fixtureConf})
	c, err := LoadConf(root)
	if err != nil {
		t.Fatal(err)
	}
	if len(c.Docs) != 1 || c.Docs[0].Path != "docs/notes.md" || c.Docs[0].Dir != "docs/notes.d" {
		t.Fatalf("docs %+v", c.Docs)
	}
	if c.Section == nil || c.Key == nil {
		t.Fatal("section and key must load")
	}
	// No conf declares nothing.
	c, err = LoadConf(t.TempDir())
	if err != nil || len(c.Docs) != 0 {
		t.Fatalf("missing conf: %+v %v", c, err)
	}
	for _, bad := range []string{
		"doc=docs/notes.md\n",                     // no fragment dir
		"doc=/abs.md d\nsection=x\n",              // absolute path
		"nope=1\n",                                // unknown key
		"doc=a.md a.d\n",                          // no section
		"doc=a.md a.d\nsection=(\n",               // bad regexp
		"doc=a.md a.d\nsection=x\nkey=no-group\n", // key without a group
		"doc=a.md a.d\nsection=x\nsection=y\n",    // twice
		"doc=a.md ../a.d\nsection=x\n",            // escapes the root
	} {
		root := fixture(t, map[string]string{ConfPath: bad})
		if _, err := LoadConf(root); err == nil {
			t.Errorf("conf %q must be refused", bad)
		}
	}
}

func TestComposeIsTheHeadThenEveryFragmentByteForByte(t *testing.T) {
	head := "# Notes\n\nintro\n"
	root := fixture(t, map[string]string{
		ConfPath:               fixtureConf,
		"docs/notes.md":        head,
		"docs/notes.d/12.md":   "\n## v1.0.1, twelve (proj#12)\n\ntext\n",
		"docs/notes.d/3.md":    "## v1.0.1, three (proj#3)\nno blank line before me\n",
		"docs/notes.d/12-b.md": "\n## v1.0.1, twelve again (proj#12)\n",
	})
	got, err := Compose(root, "docs/notes.md")
	if err != nil {
		t.Fatal(err)
	}
	want := head + "## v1.0.1, three (proj#3)\nno blank line before me\n" +
		"\n## v1.0.1, twelve again (proj#12)\n" + "\n## v1.0.1, twelve (proj#12)\n\ntext\n"
	if string(got) != want {
		t.Fatalf("compose:\n%q\nwant\n%q", got, want)
	}
	// A file no conf line declares composes as itself.
	root2 := fixture(t, map[string]string{"docs/other.md": "x\n"})
	if got, err := Compose(root2, "docs/other.md"); err != nil || string(got) != "x\n" {
		t.Fatalf("undeclared doc: %q %v", got, err)
	}
	// No fragment directory: the head alone.
	root3 := fixture(t, map[string]string{ConfPath: fixtureConf, "docs/notes.md": head})
	if got, err := Compose(root3, "docs/notes.md"); err != nil || string(got) != head {
		t.Fatalf("no fragments: %q %v", got, err)
	}
}

func TestFragmentShapeIsRefused(t *testing.T) {
	for name, body := range map[string]string{
		"1.md": "",
		"2.md": "intro first\n## v1.0.1, x (proj#2)\n",
		"3.md": "## v1.0.1, no newline (proj#3)",
		"4.md": "\n\n# v1.0.1, wrong level\n",
	} {
		root := fixture(t, map[string]string{ConfPath: fixtureConf, "docs/notes.md": "h\n", "docs/notes.d/" + name: body})
		if _, err := Compose(root, "docs/notes.md"); err == nil {
			t.Errorf("fragment %s %q must be refused", name, body)
		}
	}
	// Anything in the directory that is not a fragment is refused, never skipped.
	for _, rel := range []string{"docs/notes.d/README", "docs/notes.d/sub/1.md"} {
		root := fixture(t, map[string]string{ConfPath: fixtureConf, "docs/notes.md": "h\n", rel: "## v1.0.1, x\n"})
		if _, err := Compose(root, "docs/notes.md"); err == nil || !strings.Contains(err.Error(), "not a fragment") {
			t.Errorf("%s must be refused as not a fragment, got %v", rel, err)
		}
	}
}

func TestAssembleAppendsThenDeletesTheFragments(t *testing.T) {
	root := fixture(t, map[string]string{
		ConfPath:            fixtureConf,
		"docs/notes.md":     "h\n",
		"docs/notes.d/2.md": "\n## v1.0.1, two (proj#2)\n",
		"docs/notes.d/1.md": "\n## v1.0.1, one (proj#1)\n",
	})
	want, err := Compose(root, "docs/notes.md")
	if err != nil {
		t.Fatal(err)
	}
	c, _ := LoadConf(root)
	done, err := Assemble(root, c)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(done, []string{"docs/notes.md"}) {
		t.Fatalf("assembled %v", done)
	}
	if got := read(t, root, "docs/notes.md"); got != string(want) {
		t.Fatalf("assembled file %q, want %q", got, want)
	}
	if _, err := os.Stat(filepath.Join(root, "docs/notes.d")); !os.IsNotExist(err) {
		t.Fatalf("the emptied fragment directory must be gone: %v", err)
	}
	// Again: nothing to do, nothing changes.
	done, err = Assemble(root, c)
	if err != nil || len(done) != 0 || read(t, root, "docs/notes.md") != string(want) {
		t.Fatalf("second assemble: %v %v", done, err)
	}
}

func TestAdoptMovesTheSectionsPastTheReleaseIntoFragments(t *testing.T) {
	released := "h\n\n## v1.0.0, old (proj#1)\n"
	appended := "\n## v1.0.1, a (proj#20)\n\nbody a\n" +
		"\n## v1.0.1, b (proj#7)\nbody b\n" +
		"\n\n## v1.0.1, a again (proj#20)\n"
	root := fixture(t, map[string]string{
		ConfPath:            fixtureConf,
		"docs/notes.md":     released + appended,
		"docs/notes.d/7.md": "\n## v1.0.1, b first (proj#7)\n",
	})
	c, _ := LoadConf(root)
	moved, err := Adopt(root, c, c.Docs[0], []byte(released))
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(moved, []string{"docs/notes.d/7.md", "docs/notes.d/20.md"}) {
		t.Fatalf("moved %v", moved)
	}
	if got := read(t, root, "docs/notes.md"); got != released {
		t.Fatalf("the doc must be cut back to the released bytes, got %q", got)
	}
	if got := read(t, root, "docs/notes.d/20.md"); got != "\n## v1.0.1, a (proj#20)\n\nbody a\n\n\n## v1.0.1, a again (proj#20)\n" {
		t.Fatalf("20.md %q", got)
	}
	if got := read(t, root, "docs/notes.d/7.md"); got != "\n## v1.0.1, b first (proj#7)\n\n## v1.0.1, b (proj#7)\nbody b\n" {
		t.Fatalf("7.md %q", got)
	}
	// Nothing past the release: nothing moves.
	if moved, err := Adopt(root, c, c.Docs[0], []byte(released)); err != nil || len(moved) != 0 {
		t.Fatalf("second adopt: %v %v", moved, err)
	}
}

func TestAdoptRefusesWhatItCannotPlace(t *testing.T) {
	released := "h\n"
	for name, doc := range map[string]string{
		"rewritten released byte": "H\n\n## v1.0.1, a (proj#2)\n",
		"no key in the heading":   released + "\n## v1.0.1, a\n",
		"text before a heading":   released + "loose\n## v1.0.1, a (proj#2)\n",
	} {
		root := fixture(t, map[string]string{ConfPath: fixtureConf, "docs/notes.md": doc})
		c, _ := LoadConf(root)
		if _, err := Adopt(root, c, c.Docs[0], []byte(released)); err == nil {
			t.Errorf("%s: adopt must refuse", name)
		}
		if got := read(t, root, "docs/notes.md"); got != doc {
			t.Errorf("%s: a refused adopt must leave the doc alone", name)
		}
	}
}

func TestReleasedHeadHoldsWhileFragmentsWait(t *testing.T) {
	if err := ReleasedHead([]byte("h\n"), []byte("h\n"), []string{"1.md"}); err != nil {
		t.Fatal(err)
	}
	if err := ReleasedHead([]byte("h\nmore\n"), []byte("h\n"), nil); err != nil {
		t.Fatalf("no fragments: an assembled doc passes: %v", err)
	}
	if err := ReleasedHead([]byte("h\nmore\n"), []byte("h\n"), []string{"1.md"}); err == nil || !strings.Contains(err.Error(), "adopt") {
		t.Fatalf("a direct append beside waiting fragments must be refused with the adopt hint, got %v", err)
	}
}

func TestLatestTag(t *testing.T) {
	tags := []string{"v0.2.4", "v0.3.0-dev.31", "v0.3.0-dev.9", "v0.3.0-rc.1", "junk", "v0.2.10", "v1.0.0-rc.1"}
	if got := LatestTag(tags); got != "v1.0.0-rc.1" {
		t.Fatalf("latest %q", got)
	}
	if got := LatestTag(tags[:4]); got != "v0.3.0-rc.1" {
		t.Fatalf("rc ranks above dev: %q", got)
	}
	if got := LatestTag([]string{"v0.3.0-rc.1", "v0.3.0"}); got != "v0.3.0" {
		t.Fatalf("a release ranks above its prereleases: %q", got)
	}
	if got := LatestTag([]string{"v0.3.0-dev.9", "v0.3.0-dev.31"}); got != "v0.3.0-dev.31" {
		t.Fatalf("numeric identifiers compare as numbers: %q", got)
	}
	if got := LatestTag([]string{"v0.3.0-rc.4", "v0.3.0-rc.4.dev.5", "v0.3.0-rc.3.1"}); got != "v0.3.0-rc.4" {
		t.Fatalf("an RC ranks above its development builds: %q", got)
	}
	if got := LatestTag([]string{"v0.3.0-dev.31", "v0.3.0-rc.1", "v0.3.0-dev.20261217.1", "v0.3.0-dev.20261217.10"}); got != "v0.3.0-dev.20261217.10" {
		t.Fatalf("a date-form development build ranks above rc, by date then serial: %q", got)
	}
	if got := LatestTag([]string{"v0.3.0-dev.20261217.1", "v0.3.0.dev.1", "v0.3.0"}); got != "v0.3.0" {
		t.Fatalf("X.dev.M and the stable version rank above date-form development builds: %q", got)
	}
	if got := LatestTag([]string{"v0.3.0-beta.1", "v0.3.0-rc.04", "v0.2.4"}); got != "v0.2.4" {
		t.Fatalf("only release spellings count: %q", got)
	}
	if got := LatestTag(nil); got != "" {
		t.Fatalf("no tag: %q", got)
	}
}

// TestReleaseOrderFollowsTheSharedVectors: the release order LatestTag uses
// is the one conformance/tables/release-versions.json pins for every runtime.
func TestReleaseOrderFollowsTheSharedVectors(t *testing.T) {
	b, err := os.ReadFile(filepath.Join("..", "..", "conformance", "tables", "release-versions.json"))
	if err != nil {
		t.Fatal(err)
	}
	var table struct {
		Ordered         [][2]string
		InvalidPayloads []any
		InvalidTags     []any
		LengthBound     struct {
			Prefix, Digit    string
			MaxPayloadLength int
		}
	}
	if err := json.Unmarshal(b, &table); err != nil {
		t.Fatal(err)
	}
	tags := make([]string, len(table.Ordered))
	for i, pair := range table.Ordered {
		tags[i] = pair[1]
	}
	for i, a := range tags {
		x, ok := parseReleaseTag(a)
		if !ok {
			t.Fatalf("%s is a release tag", a)
		}
		for j, b := range tags {
			y, _ := parseReleaseTag(b)
			if got, want := x.compare(y), cmp.Compare(i, j); got != want {
				t.Fatalf("%s vs %s: %d, want %d", a, b, got, want)
			}
		}
	}
	reversed := slices.Clone(tags)
	slices.Reverse(reversed)
	if got := LatestTag(reversed); got != tags[len(tags)-1] {
		t.Fatalf("latest of the vectors: %q", got)
	}
	for _, v := range table.InvalidPayloads {
		if s, ok := v.(string); ok {
			if _, ok := parseReleaseTag("v" + s); ok {
				t.Fatalf("v%q is no release tag", s)
			}
		}
	}
	for _, v := range table.InvalidTags {
		if s, ok := v.(string); ok {
			if _, ok := parseReleaseTag(s); ok {
				t.Fatalf("%q is no release tag", s)
			}
		}
	}
	edge := table.LengthBound.Prefix + strings.Repeat(table.LengthBound.Digit, table.LengthBound.MaxPayloadLength-len(table.LengthBound.Prefix))
	if _, ok := parseReleaseTag("v" + edge); !ok {
		t.Fatalf("v%s is at the length limit", edge)
	}
	if _, ok := parseReleaseTag("v" + edge + table.LengthBound.Digit); ok {
		t.Fatalf("one digit past the length limit")
	}
}
