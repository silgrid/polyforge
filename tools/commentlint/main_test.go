// carries: tools/commentlint/*

package main

import (
	"bytes"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/testenv"
)

func TestMain(m *testing.M) { testenv.Main(m) }

func TestCommentsPerLanguage(t *testing.T) {
	for _, c := range []struct {
		name, src string
		want      map[int]string
	}{
		{"a.go", "package a\n// one\nvar s = \"// not\" // two\n/* three\nfour */\nvar r = `/* raw */`\n",
			map[int]string{2: "// one", 3: "// two", 4: "/* three", 5: "four */"}},
		{"a.ts", "const u = 'http://x'; // one\nconst t = `a ${'//'} b // in template`;\n/* two */ const r = \"/* no */\";\nconst n = `${`//`}`; // three\n",
			map[int]string{1: "// one", 3: "/* two */", 4: "// three"}},
		{"r.ts", "s.replace(/\\/*$/, ''); // one\nconst m = /^([^/*'`]+)\\/$/; // two\nconst n = a / b; // three\n",
			map[int]string{1: "// one", 2: "// two", 3: "// three"}},
		{"a.mjs", "const x = 1; /* a\n * b\n */ const y = 2;\n",
			map[int]string{1: "/* a", 2: " * b", 3: " */"}},
		{"a.sh", "#!/bin/sh\necho \"# not\" '# not' # one\nn=${#x} # two\n",
			map[int]string{1: "#!/bin/sh", 2: "# one", 3: "# two"}},
		{"b.sh", "echo a \\\n  b # one\nx='q' \\\n # two\n", map[int]string{2: "# one", 4: "# two"}},
		{"b.js", "const s = 'a\\\nb'; // one\n", map[int]string{2: "// one"}},
		{"a.py", "x = 1  # one\ns = \"\"\"\n# not a comment\n\"\"\"\n",
			map[int]string{1: "# one"}},
		{"Makefile", "all: # one\n\techo '#x'\n", map[int]string{1: "# one"}},
		{"a.sql", "select '--' -- one\n/* two */\n", map[int]string{1: "-- one", 2: "/* two */"}},
		{"a.css", "a { background: url(http://x/y); } /* one */\n", map[int]string{1: "/* one */"}},
		{"a.md", "# heading\n", nil},
	} {
		got := comments(c.name, []byte(c.src))
		if len(got) == 0 && len(c.want) == 0 {
			continue
		}
		if !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s: comments %#v, want %#v", c.name, got, c.want)
		}
	}
}

func TestGlob(t *testing.T) {
	for _, c := range []struct {
		glob, path string
		want       bool
	}{
		{"docs/**", "docs/a/b.md", true},
		{"docs/**", "docsx/a", false},
		{"**/testdata/**", "internal/x/testdata/a.go", true},
		{"**/testdata/**", "testdata/a.go", true},
		{"**/*.md", "README.md", true},
		{"*.go", "a/b.go", false},
	} {
		if got := globRe(c.glob).MatchString(c.path); got != c.want {
			t.Errorf("%s ~ %s: %v, want %v", c.glob, c.path, got, c.want)
		}
	}
}

const testConf = `# rules
fail=ticket|proj#[0-9]+
fail=ruling|\bowner [0-9]{1,2}-[0-9]{1,2}\b
fail=history|\b(previously|legacy)\b|\bno longer\b|\bused to\b|以前|原来|曾经|不再|改为
fail=handover|\bhandoff\b|\blanes/[A-Za-z0-9_-]
warn=version|\bv[0-9]+\.[0-9]+\.[0-9]+\b
allow=https?://\S+
exclude=docs/**
exclude=.polyforge/comment-lint.conf
`

func repo(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	git(t, dir, "init", "-q", "-b", "main")
	return dir
}

func git(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir, "-c", "user.name=f", "-c", "user.email=f@example.invalid", "-c", "commit.gpgsign=false"}, args...)...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

func commit(t *testing.T, dir string, files map[string]string) string {
	t.Helper()
	for rel, body := range files {
		p := filepath.Join(dir, rel)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	git(t, dir, "add", "-A")
	git(t, dir, "commit", "-q", "-m", "c")
	return git(t, dir, "rev-parse", "HEAD")
}

func lint(t *testing.T, dir string, args ...string) (int, string) {
	t.Helper()
	t.Chdir(dir)
	t.Setenv("GITHUB_ACTIONS", "")
	var out bytes.Buffer
	rc := run(args, &out, &out)
	return rc, out.String()
}

func TestNoConfDeclaresNothing(t *testing.T) {
	dir := repo(t)
	head := commit(t, dir, map[string]string{"a.go": "package a\n// proj#1\n"})
	rc, out := lint(t, dir, "-all-check", head)
	if rc != 0 || !strings.Contains(out, "declares no rule") {
		t.Fatalf("no conf: rc %d\n%s", rc, out)
	}
}

func TestAllCountsTheWholeTree(t *testing.T) {
	dir := repo(t)
	head := commit(t, dir, map[string]string{
		".polyforge/comment-lint.conf": testConf,
		"a.go":                         "package a\n// proj#1 proj#2\n// v1.0.0\n",
		"b.sh":                         "# proj#3\n",
	})
	rc, out := lint(t, dir, "-all", head)
	if rc != 0 {
		t.Fatalf("-all only reports: rc %d\n%s", rc, out)
	}
	for _, want := range []string{"ticket\t2", "version\t1", "dir\tfailing\twarning", ".\t2\t1", "a.go\t1\t1", "b.sh\t1\t0"} {
		if !strings.Contains(out, want) {
			t.Fatalf("-all counts comment lines per rule and per area, failing split from warning:\n%s", out)
		}
	}
}

// A suppression with a reason, an allowed URL and a string count nowhere, a
// warning lands in the backlog only, and -all-check fails on every line a
// fail rule hits.
func TestFullTreeCountsAndChecks(t *testing.T) {
	dir := repo(t)
	head := commit(t, dir, map[string]string{
		".polyforge/comment-lint.conf": testConf,
		"apps/desktop/a.ts": "// the tree is walked whole, so guard its size\n" +
			"// previously each render read the whole tree\n" +
			"// the mapping comes from lanes/D29/THEME/handoff.md\n" +
			"// the pin stays: v1.0.0\n" +
			"// proj#5 names the upstream id provenance-ok: the id is the protocol's\n" +
			"// see https://github.com/up/stream/issues/proj#4\n" +
			"const id = \"proj#3 in a string\";\n",
		"b.go":      "package b\n// 原来这里直接读文件，改为经适配层\n// proj#9 provenance-ok:\n",
		"docs/c.md": "previously proj#1\n",
	})
	rc, out := lint(t, dir, "-all", head)
	if rc != 0 {
		t.Fatalf("-all only reports: rc %d\n%s", rc, out)
	}
	for _, want := range []string{
		"5 comment line(s) in 2 file(s) carry provenance",
		"history\t2", "handover\t1", "version\t1", "suppression without a reason\t1",
		"dir\tfailing\twarning", "apps/desktop\t2\t1", ".\t2\t0",
		"apps/desktop/a.ts\t2\t1", "b.go\t2\t0",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("want %q in the count:\n%s", want, out)
		}
	}
	rc, out = lint(t, dir, "-all-check", head)
	if rc != 1 {
		t.Fatalf("-all-check fails on a fail rule's hit: rc %d\n%s", rc, out)
	}
	for _, want := range []string{
		"4 failing and 1 warning comment line(s) among 5 line(s) in 2 file(s)",
		"apps/desktop/a.ts:2: comment provenance (history)",
		"apps/desktop/a.ts:3: comment provenance (handover)",
		"b.go:2: comment provenance (history)",
		"b.go:3: comment provenance (suppression without a reason)",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("want %q in the check:\n%s", want, out)
		}
	}
	for _, not := range []string{"a.ts:4:", "a.ts:5:", "a.ts:6:", "a.ts:7:", "docs/c.md"} {
		if strings.Contains(out, not) {
			t.Errorf("%q must not be reported (a warning, a suppressed line, an allowed URL, a string, an excluded path):\n%s", not, out)
		}
	}
	clean := commit(t, dir, map[string]string{
		"apps/desktop/a.ts": "// the pin stays: v1.0.0\n",
		"b.go":              "package b\n",
	})
	rc, out = lint(t, dir, "-all-check", clean)
	if rc != 0 || !strings.Contains(out, "0 failing and 1 warning comment line(s)") {
		t.Fatalf("a warning alone does not fail the whole-tree check: rc %d\n%s", rc, out)
	}
}

func TestUsageErrors(t *testing.T) {
	var out bytes.Buffer
	if rc := run(nil, &out, &out); rc != 2 {
		t.Fatalf("no revisions: rc %d", rc)
	}
	dir := repo(t)
	commit(t, dir, map[string]string{".polyforge/comment-lint.conf": "fail=broken\n", "a.go": "package a\n"})
	if rc, out := lint(t, dir, "-all", "HEAD"); rc != 2 || !strings.Contains(out, "<name>|<regexp>") {
		t.Fatalf("a malformed rule is a usage error: rc %d\n%s", rc, out)
	}
	if rc, out := lint(t, dir, "-all-check", "HEAD"); rc != 2 || !strings.Contains(out, "<name>|<regexp>") {
		t.Fatalf("a malformed rule is a usage error for the whole-tree check too: rc %d\n%s", rc, out)
	}
	if rc, out := lint(t, dir, "-all-check"); rc != 2 {
		t.Fatalf("the whole-tree check without a revision: rc %d\n%s", rc, out)
	}
	if rc, out := lint(t, dir, "-all", "-all-check", "HEAD"); rc != 2 {
		t.Fatalf("two modes at once: rc %d\n%s", rc, out)
	}
	if rc, out := lint(t, dir, "-all-check", "no-such-rev"); rc != 2 {
		t.Fatalf("an unreadable revision: rc %d\n%s", rc, out)
	}
}

// The pull request title check counts as a work item number exactly what the
// comment lint's ticket rules count, read from the base revision's conf.
func TestTicketRefTitle(t *testing.T) {
	dir := repo(t)
	conf := testConf + "fail=ticket|(^|[^0-9A-Za-z&$/{#\\\\])#[0-9]{2,5}\\b\n"
	base := commit(t, dir, map[string]string{".polyforge/comment-lint.conf": conf})
	for _, c := range []struct {
		title string
		want  int
	}{
		{"proj#12: tighten the lock", 0},
		{"Fix the doctor check (#344 R3-MAINPROT)", 0},
		{"Fix the doctor check (#344)", 0},
		{"Tighten the lock", 1},
		{"", 1},
		{"Fix #5", 1},
		{"See https://example.invalid/x#123", 1},
		{"owner 12-07 said so", 1},
	} {
		rc, out := lint(t, dir, "-ticket-ref", base, c.title)
		if rc != c.want {
			t.Errorf("title %q: rc %d, want %d\n%s", c.title, rc, c.want, out)
		}
		if rc == 1 && !strings.Contains(out, "names no work item") {
			t.Errorf("title %q: the failure says what is missing:\n%s", c.title, out)
		}
	}
	t.Setenv("GITHUB_ACTIONS", "true")
	var buf bytes.Buffer
	if rc := run([]string{"-ticket-ref", base, "Tighten the lock"}, &buf, &buf); rc != 1 || !strings.Contains(buf.String(), "::error::") {
		t.Fatalf("under GitHub Actions the failure is an annotation: rc %d\n%s", rc, buf.String())
	}
}

// Without a ticket rule to match against, the title check fails closed: a
// required check that passes everything would protect nothing.
func TestTicketRefFailsClosed(t *testing.T) {
	dir := repo(t)
	noConf := commit(t, dir, map[string]string{"a.go": "package a\n"})
	if rc, out := lint(t, dir, "-ticket-ref", noConf, "proj#1: x"); rc != 2 {
		t.Errorf("no conf: rc %d, want 2\n%s", rc, out)
	}
	noTicket := commit(t, dir, map[string]string{".polyforge/comment-lint.conf": "warn=version|\\bv[0-9]+\\b\n"})
	if rc, out := lint(t, dir, "-ticket-ref", noTicket, "proj#1: x"); rc != 2 || !strings.Contains(out, "no ticket rule") {
		t.Errorf("no ticket rule: rc %d, want 2\n%s", rc, out)
	}
	if rc, out := lint(t, dir, "-ticket-ref", "no-such-rev", "proj#1: x"); rc != 2 {
		t.Errorf("unreadable revision: rc %d, want 2\n%s", rc, out)
	}
	if rc, out := lint(t, dir, "-ticket-ref", noTicket); rc != 2 {
		t.Errorf("missing title argument: rc %d, want 2\n%s", rc, out)
	}
}

// A long block fails at its first line; its reason, a program's lines, a shebang and code between two blocks do not
// count towards it, and text in a string is no comment.
func TestLongBlocks(t *testing.T) {
	dir := repo(t)
	head := commit(t, dir, map[string]string{
		".polyforge/comment-lint.conf": "fail=ticket|proj#[0-9]+\nlong=2\n",
		"long.go":                      "package a\n\n// one\n// two\n// three\nvar x = 1\n",
		"block.css":                    "/* one\n   two\n   three */\na {}\n",
		"ok.go":                        "package a\n\n// one\n// two long-ok: the format's table\n// three\nvar y = 1\n",
		"bare.go":                      "package a\n\n// one\n// two long-ok:\n// three\nvar z = 1\n",
		"short.ts":                     "// carries: a/*\n// one\n// two\nexport const s = `\n// one\n// two\n// three\n`;\n// one\nexport {};\n// two\n",
		"run.sh":                       "#!/bin/sh\n# one\n# two\necho $((1 << n))\n",
		"doc.sh":                       "#!/bin/sh\ncat <<EOF\n# it's one\n# two\n# three\nEOF\ncat <<-'A' - <<B\n# 1\n\tA\n# 2\n# 3\n# 4\nB\n",
		"after.sh":                     "#!/bin/sh\ncat <<EOF\n# one\nEOF\n# one\n# two\n# three\n",
	})
	rc, out := lint(t, dir, "-all-check", head)
	if rc != 1 {
		t.Fatalf("rc %d, want 1\n%s", rc, out)
	}
	for _, want := range []string{"long.go:3: comment provenance (long): 3 lines, at most 2", "block.css:1:", "bare.go:3:", "after.sh:5:"} {
		if !strings.Contains(out, want) {
			t.Errorf("missing %q:\n%s", want, out)
		}
	}
	for _, no := range []string{"ok.go", "short.ts", "run.sh", "doc.sh"} {
		if strings.Contains(out, no) {
			t.Errorf("%s is judged long:\n%s", no, out)
		}
	}
}
