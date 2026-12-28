// carries: packages/execution/src/tools/plan.ts, packages/execution/src/tools/scope.ts

package test

// A package that embeds a build output makes `go list` fail while that directory is absent, as on a fresh clone.
// That changes no package's dependencies, so the engine tolerates it (`go list -e`); any other package error still
// means the full tier.

import (
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func w465EmbedFiles() map[string]string {
	return map[string]string{
		"go.mod":          "module fixture.test/w465\n\ngo 1.21\n",
		"web/web.go":      "package web\n\nimport \"embed\"\n\n//go:embed all:dist\nvar Dist embed.FS\n",
		"web/web_test.go": "package web\n\nimport \"testing\"\n\nfunc TestWeb(t *testing.T) { _ = Dist }\n",
		"leaf/leaf.go":    "package leaf\n\nfunc Leaf() int { return 1 }\n",
		"app/app.go": "package app\n\nimport (\n\t\"fixture.test/w465/leaf\"\n\t\"fixture.test/w465/web\"\n)\n\n" +
			"func App() int { _ = web.Dist; return leaf.Leaf() }\n",
		"app/app_test.go": "package app\n\nimport \"testing\"\n\nfunc TestApp(t *testing.T) { _ = App() }\n",
	}
}

func w465NeedGo(t *testing.T) {
	t.Helper()
	if _, err := exec.LookPath("go"); err != nil {
		t.Skipf("go is not on PATH: %v", err)
	}
}

func w465AssertAbsent(t *testing.T, dir, rel string) {
	t.Helper()
	if _, err := os.Stat(filepath.Join(dir, rel)); !os.IsNotExist(err) {
		t.Fatalf("%s must be absent in %s for this scenario (stat err %v)", rel, dir, err)
	}
}

func TestScopeEngineLightToleratesAMissingEmbedDir(t *testing.T) {
	w465NeedGo(t)
	dir, base := w25e2eFixture(t, w465EmbedFiles())
	w465AssertAbsent(t, dir, "web/dist")
	w25e2eWrite(t, dir, "leaf/leaf.go", "package leaf\n\nfunc Leaf() int { return 2 }\n")
	w25e2eCommit(t, dir, "change leaf")

	for _, tier := range [][]string{{"--light"}, nil} {
		args := append(append([]string{}, tier...), "--base", base)
		r := projectPlan(t, dir, base, planTier(args))
		if r.full() {
			t.Fatalf("%v: a missing embed dir must not force the full tier: mode %q, diagnostics %q", args, r.phase(""), r.Diagnostics)
		}
		if r.diag("go list failed") {
			t.Fatalf("%v: a tolerated embed error must add no go list diagnostic: %q", args, r.Diagnostics)
		}
		want := "GOWORK=off go test -count=1 ./app ./leaf"
		if got := r.phase("scoped"); !slices.Contains(got, want) {
			t.Fatalf("%v: the scoped commands must include %q (leaf and its importer app), got %q", args, want, got)
		}
	}
}

func TestScopeEngineOtherPackageErrorsStillFallBack(t *testing.T) {
	w465NeedGo(t)
	files := w465EmbedFiles()
	files["c/c.go"] = "package c\n\nimport _ \"fixture.test/w465/missing\"\n\nfunc C() int { return 1 }\n"
	dir, base := w25e2eFixture(t, files)
	w25e2eWrite(t, dir, "c/c.go", "package c\n\nimport _ \"fixture.test/w465/missing\"\n\nfunc C() int { return 2 }\n")
	w25e2eCommit(t, dir, "change c")

	r := projectPlan(t, dir, base, "light")
	if !r.full() {
		t.Fatalf("an unresolvable import must still force the full tier: mode %q, diagnostics %q", r.phase(""), r.Diagnostics)
	}
	if !r.diag("go list failed", "no required module provides package", "falling back to the full tier") {
		t.Fatalf("the fallback must name the go list failure and its package error: %q", r.Diagnostics)
	}
}

func TestScopeEngineLightThisRepoFreshClone(t *testing.T) {
	w465NeedGo(t)
	src := w25e2eRoot(t)
	dir := filepath.Join(t.TempDir(), "clone")
	w25e2eGit(t, filepath.Dir(dir), "clone", "-q", src, dir)
	w465AssertAbsent(t, dir, "webui/dist")
	// Without the verification image the plan names its commands as they are: a clone in a temporary directory has no
	// path the Docker outside a containerised test host could mount.
	w25e2eGit(t, dir, "rm", "-q", ".polyforge/Dockerfile.verify")
	w25e2eGit(t, dir, "commit", "-q", "-m", "plan on the host")
	base := w25e2eGit(t, dir, "rev-parse", "HEAD")
	rel := "internal/common/atomicfile/atomicfile.go"
	body, err := os.ReadFile(filepath.Join(dir, rel))
	if err != nil {
		t.Fatal(err)
	}
	w25e2eWrite(t, dir, rel, string(body)+"\n// a fresh-clone change\n")
	w25e2eGit(t, dir, "commit", "-q", "-am", "change one package")

	r := projectPlan(t, dir, base, "light")
	if r.full() {
		t.Fatalf("a fresh clone without webui/dist must get a scoped light plan: mode %q, diagnostics %q", r.phase(""), r.Diagnostics)
	}
	if r.diag("go list failed") {
		t.Fatalf("no go list failure may be diagnosed on a fresh clone: %q", r.Diagnostics)
	}
	named := false
	for _, c := range r.phase("scoped") {
		if strings.HasPrefix(c, "GOWORK=off go test ") && slices.Contains(strings.Fields(c), "./internal/common/atomicfile") {
			named = true
		}
	}
	if !named {
		t.Fatalf("a scoped go test command must name ./internal/common/atomicfile, got %q", r.phase("scoped"))
	}
}
