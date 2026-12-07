package test

// carries: test/suites/*, test/suites_lists_test.go

// test/suites/*.txt name the tests a suite runs by hand (the kill -9 suite,
// the production-entry suite); a gate runs them by exact name, so a renamed
// or deleted test would silently drop out. Every name must be exactly one
// top-level test of this package.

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

// suiteListProblems answers what is wrong with one list's text against the
// package's tests.
func suiteListProblems(list string, text string, tests map[string]int) []string {
	var bad []string
	seen := map[string]int{}
	n := 0
	for i, line := range strings.Split(text, "\n") {
		name := strings.TrimSpace(line)
		if name == "" || strings.HasPrefix(name, "#") {
			continue
		}
		n++
		at := fmt.Sprintf("%s:%d", list, i+1)
		if prev, dup := seen[name]; dup {
			bad = append(bad, fmt.Sprintf("%s: %s is listed twice (line %d too)", at, name, prev))
			continue
		}
		seen[name] = i + 1
		switch tests[name] {
		case 0:
			bad = append(bad, fmt.Sprintf("%s: no top-level test %s in ./test — renamed or deleted? the gate would run one test fewer", at, name))
		case 1:
		default:
			bad = append(bad, fmt.Sprintf("%s: %s is declared in %d files", at, name, tests[name]))
		}
	}
	if n == 0 {
		bad = append(bad, list+": names no test")
	}
	return bad
}

func TestSuiteListsNameExistingTests(t *testing.T) {
	root := e2e344Root(t)
	tests := suiteTests(t, filepath.Join(root, "test"))
	lists, err := filepath.Glob(filepath.Join(root, "test", "suites", "*.txt"))
	if err != nil {
		t.Fatal(err)
	}
	sort.Strings(lists)
	var names []string
	for _, l := range lists {
		names = append(names, filepath.Base(l))
	}
	if strings.Join(names, " ") != "entry.txt kill9.txt" {
		t.Fatalf("test/suites holds %v, want entry.txt and kill9.txt (a new list is added here and to AGENTS.md's enforcement table)", names)
	}
	for _, l := range lists {
		b, err := os.ReadFile(l)
		if err != nil {
			t.Fatal(err)
		}
		rel, _ := filepath.Rel(root, l)
		for _, p := range suiteListProblems(filepath.ToSlash(rel), string(b), tests) {
			t.Error(p)
		}
	}
}

// TestSuiteListsCatchADroppedTest: the check is red on a stale name, a
// duplicate and an empty list.
func TestSuiteListsCatchADroppedTest(t *testing.T) {
	tests := map[string]int{"TestA": 1, "TestB": 2}
	for text, want := range map[string]string{
		"# c\nTestA\nTestGone\n": "no top-level test TestGone",
		"TestA\n\nTestA\n":       "listed twice",
		"TestB\n":                "declared in 2 files",
		"# only a comment\n":     "names no test",
	} {
		got := strings.Join(suiteListProblems("l.txt", text, tests), "\n")
		if !strings.Contains(got, want) {
			t.Errorf("%q: want a problem containing %q, got %q", text, want, got)
		}
	}
	if got := suiteListProblems("l.txt", "# c\nTestA\n", tests); len(got) != 0 {
		t.Errorf("a good list has no problem, got %v", got)
	}
}
