package test

// carries: test/suites/*, test/suites_lists_test.go

// test/suites/<suite>.d/ name the tests a suite runs by hand (the kill -9
// suite, the production-entry suite), one empty file per test so lanes that
// add tests side by side never touch the same file; a gate runs them by exact
// name, so a renamed or deleted test would silently drop out. Every name must
// be exactly one top-level test of this package.

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

// suiteTests answers the top-level `func TestX(t *testing.T)` names of the
// package in dir, with how many files declare each.
func suiteTests(t *testing.T, dir string) map[string]int {
	t.Helper()
	files, err := filepath.Glob(filepath.Join(dir, "*_test.go"))
	if err != nil || len(files) == 0 {
		t.Fatalf("no test files in %s (%v)", dir, err)
	}
	fset := token.NewFileSet()
	out := map[string]int{}
	for _, f := range files {
		file, err := parser.ParseFile(fset, f, nil, parser.SkipObjectResolution)
		if err != nil {
			t.Fatal(err)
		}
		for _, d := range file.Decls {
			fn, ok := d.(*ast.FuncDecl)
			if !ok || fn.Recv != nil || !strings.HasPrefix(fn.Name.Name, "Test") || fn.Type.Params.NumFields() != 1 {
				continue
			}
			out[fn.Name.Name]++
		}
	}
	return out
}

// suiteListProblems answers what is wrong with one suite directory against
// the package's tests: every entry an empty regular file named after one
// top-level test.
func suiteListProblems(dir, rel string, tests map[string]int) []string {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return []string{fmt.Sprintf("%s: %v", rel, err)}
	}
	var bad []string
	n := 0
	for _, e := range entries {
		at := rel + "/" + e.Name()
		info, err := e.Info()
		if err != nil {
			bad = append(bad, fmt.Sprintf("%s: %v", at, err))
			continue
		}
		if !info.Mode().IsRegular() || info.Size() != 0 {
			bad = append(bad, fmt.Sprintf("%s: want an empty regular file named after the test", at))
			continue
		}
		n++
		switch tests[e.Name()] {
		case 0:
			bad = append(bad, fmt.Sprintf("%s: no top-level test %s in ./test — renamed or deleted? the gate would run one test fewer", at, e.Name()))
		case 1:
		default:
			bad = append(bad, fmt.Sprintf("%s: %s is declared in %d files", at, e.Name(), tests[e.Name()]))
		}
	}
	if n == 0 {
		bad = append(bad, rel+": names no test")
	}
	return bad
}

func TestSuiteListsNameExistingTests(t *testing.T) {
	root := e2e344Root(t)
	tests := suiteTests(t, filepath.Join(root, "test"))
	entries, err := os.ReadDir(filepath.Join(root, "test", "suites"))
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, e := range entries {
		names = append(names, e.Name())
	}
	sort.Strings(names)
	if strings.Join(names, " ") != "entry.d kill9.d" {
		t.Fatalf("test/suites holds %v, want entry.d and kill9.d (a new suite is added here and to AGENTS.md's enforcement table)", names)
	}
	for _, n := range names {
		for _, p := range suiteListProblems(filepath.Join(root, "test", "suites", n), "test/suites/"+n, tests) {
			t.Error(p)
		}
	}
}

// TestSuiteListsCatchADroppedTest: the check is red on a stale name, a
// name declared twice, an entry that is not an empty file and an empty suite.
func TestSuiteListsCatchADroppedTest(t *testing.T) {
	tests := map[string]int{"TestA": 1, "TestB": 2}
	type entry struct {
		name, body string
		dir        bool
	}
	for _, c := range []struct {
		entries []entry
		want    string
	}{
		{[]entry{{name: "TestA"}, {name: "TestGone"}}, "no top-level test TestGone"},
		{[]entry{{name: "TestB"}}, "declared in 2 files"},
		{[]entry{{name: "TestA", body: "x\n"}}, "want an empty regular file"},
		{[]entry{{name: "TestA", dir: true}}, "want an empty regular file"},
		{nil, "names no test"},
	} {
		dir := t.TempDir()
		for _, e := range c.entries {
			p := filepath.Join(dir, e.name)
			if e.dir {
				if err := os.Mkdir(p, 0o755); err != nil {
					t.Fatal(err)
				}
			} else if err := os.WriteFile(p, []byte(e.body), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		got := strings.Join(suiteListProblems(dir, "l.d", tests), "\n")
		if !strings.Contains(got, c.want) {
			t.Errorf("%v: want a problem containing %q, got %q", c.entries, c.want, got)
		}
	}
	good := t.TempDir()
	if err := os.WriteFile(filepath.Join(good, "TestA"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if got := suiteListProblems(good, "l.d", tests); len(got) != 0 {
		t.Errorf("a good suite has no problem, got %v", got)
	}
}
