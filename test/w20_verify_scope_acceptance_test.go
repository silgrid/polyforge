// carries: packages/execution/src/tools/plan.ts, packages/execution/src/tools/scope.ts, .polyforge/verify-scope.conf

package test

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func w20GoModule() map[string]string {
	return map[string]string{
		"go.mod":                        "module fixture.test/w20\n\ngo 1.21\n",
		"internal/polyforge/foo/foo.go": "package foo\n\nfunc Foo() int { return 1 }\n",
		"internal/common/bar/bar.go":    "package bar\n\nimport \"fixture.test/w20/internal/polyforge/foo\"\n\nfunc Bar() int { return foo.Foo() }\n",
		"cmd/app/main.go":               "package main\n\nimport \"fixture.test/w20/internal/common/bar\"\n\nfunc main() { _ = bar.Bar() }\n",
		"test/e2e_test.go":              "package e2e\n\nimport (\n\t\"testing\"\n\n\t_ \"fixture.test/w20/internal/polyforge/foo\"\n)\n\n// text reference to internal/polyforge/foo/foo.go\nfunc TestTextRef(t *testing.T) {}\n",
	}
}
func TestPolyforgeScopedSelectionIncludesTransitiveTestImports(t *testing.T) {
	files := w20GoModule()
	files[".polyforge/verify-scope.conf"] = "stack=go\ngo_harness=test/e2e-parallel.sh\nfast_gate=echo FAST\n"
	files["internal/bar_test.go"] = "package internal\nimport _ \"fixture.test/w20/internal/common/bar\"\n"
	dir, base := w25e2eFixture(t, files)
	path := "internal/polyforge/foo/foo.go"
	w25e2eWrite(t, dir, path, files[path]+"\n")
	w25e2eCommit(t, dir, "change foo")
	first := projectPlan(t, dir, base, "light")
	second := projectPlan(t, dir, base, "light")
	if !reflect.DeepEqual(first, second) {
		t.Fatalf("unstable plan: %+v vs %+v", first, second)
	}
	if got := first.phase("scoped"); !reflect.DeepEqual(got, []string{"GOWORK=off go test -count=1 ./cmd/app ./internal ./internal/common/bar ./internal/polyforge/foo", "E2E_RUN='^(TestTextRef)$' sh test/e2e-parallel.sh"}) {
		t.Fatalf("reverse dependencies and harness: %v", got)
	}
	if r := projectPlan(t, dir, "HEAD", "light"); len(r.Commands) != 0 {
		t.Fatalf("empty diff: %+v", r)
	}
	if r := projectPlan(t, dir, "not-a-revision", "light"); !r.full() || !r.diag("cannot resolve diff base") {
		t.Fatalf("bad base: %+v", r)
	}
}
func TestPolyforgeDeletedRenamedAndForcedFull(t *testing.T) {
	for _, rename := range []bool{false, true} {
		files := w20GoModule()
		files[".polyforge/verify-scope.conf"] = "stack=go\nforced_full=old/*\nfull_command=echo ALL\n"
		files["old/x"] = "x"
		dir, base := w25e2eFixture(t, files)
		old := filepath.Join(dir, "old/x")
		var err error
		if rename {
			err = os.Rename(old, filepath.Join(dir, "moved"))
		} else {
			err = os.Remove(old)
		}
		if err != nil {
			t.Fatal(err)
		}
		w25e2eCommit(t, dir, "remove old path")
		r := projectPlan(t, dir, base, "full")
		if !strings.Contains(r.joined(), "echo ALL") {
			t.Fatalf("lost delete: %+v", r)
		}
	}
}
