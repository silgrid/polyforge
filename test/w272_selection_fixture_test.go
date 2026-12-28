// carries: packages/execution/src/tools/plan.ts, packages/execution/src/tools/scope.ts

package test

// What the light tier selects for a change to the files the claim-owner suite carries, judged against the
// repository's real carries declarations and conf.

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path"
	"path/filepath"
	"strings"
	"testing"
)

// Spelled as repository-relative paths so the engine's literal-reference rule selects this file's test when one
// of them changes.
const (
	w111ConfFile = ".polyforge/verify-scope.conf"
	w111Harness  = "test/e2e-parallel.sh"
)

func w111RealSource(t *testing.T, rel string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(w25e2eRoot(t), filepath.FromSlash(rel)))
	if err != nil {
		t.Fatalf("read %s: %v", rel, err)
	}
	return string(b)
}

// Every line before the first line of code, verbatim.
func w111RealHead(t *testing.T, rel string) string {
	t.Helper()
	var head strings.Builder
	for _, ln := range strings.SplitAfter(w111RealSource(t, rel), "\n") {
		trimmed := strings.TrimSpace(ln)
		if trimmed != "" && !strings.HasPrefix(trimmed, "//") {
			break
		}
		head.WriteString(ln)
	}
	return head.String()
}

// Read with go/parser, not with the engine's regular expression.
func w111RealTestNames(t *testing.T, rel string) []string {
	t.Helper()
	f, err := parser.ParseFile(token.NewFileSet(), rel, w111RealSource(t, rel), parser.SkipObjectResolution)
	if err != nil {
		t.Fatalf("parse %s: %v", rel, err)
	}
	var names []string
	for _, d := range f.Decls {
		fn, ok := d.(*ast.FuncDecl)
		if !ok || fn.Recv != nil || !strings.HasPrefix(fn.Name.Name, "Test") {
			continue
		}
		names = append(names, fn.Name.Name)
	}
	return names
}

func w111FixtureSuite(head string, names []string) string {
	var b strings.Builder
	b.WriteString(head)
	b.WriteString("package e2e\n\nimport \"testing\"\n")
	for _, n := range names {
		b.WriteString("\nfunc " + n + "(t *testing.T) {}\n")
	}
	return b.String()
}

// The real conf's go_harness= and forced_full= lines, plus the harness command as the fixture's full command.
func w111RealConf(t *testing.T) string {
	t.Helper()
	var keep []string
	harness := false
	for _, ln := range strings.Split(w111RealSource(t, w111ConfFile), "\n") {
		switch {
		case strings.HasPrefix(ln, "go_harness="):
			harness = harness || ln == "go_harness="+w111Harness
			keep = append(keep, ln)
		case strings.HasPrefix(ln, "forced_full="):
			keep = append(keep, ln)
		}
	}
	if !harness {
		t.Fatalf("%s must declare go_harness=%s (got %q)", w111ConfFile, w111Harness, keep)
	}
	keep = append(keep, "full_command=GOWORK=off sh "+w111Harness)
	return strings.Join(keep, "\n") + "\n"
}

func w111Placeholder(rel string) string {
	return "package " + path.Base(path.Dir(rel)) + "\n"
}

func w111HarnessSelection(t *testing.T, r stepPlan) map[string]bool {
	t.Helper()
	prefix, suffix := "E2E_RUN='^(", ")$' sh "+w111Harness
	var sel map[string]bool
	for _, c := range r.phase("scoped") {
		if !strings.HasPrefix(c, prefix) || !strings.HasSuffix(c, suffix) {
			continue
		}
		if sel != nil {
			t.Fatalf("the report must carry one harness command, got another: %q", c)
		}
		sel = map[string]bool{}
		for _, n := range strings.Split(strings.TrimSuffix(strings.TrimPrefix(c, prefix), suffix), "|") {
			sel[n] = true
		}
	}
	return sel
}

func w111ChangeOne(t *testing.T, files map[string]string, rel string, light bool) stepPlan {
	t.Helper()
	dir, base := w25e2eFixture(t, files)
	body, ok := files[rel]
	if !ok {
		body = w111Placeholder(rel)
	}
	w25e2eWrite(t, dir, rel, body+"\n// changed by the scenario\n")
	w25e2eCommit(t, dir, "change "+rel)
	args := []string{"--base", base}
	if light {
		args = append([]string{"--light"}, args...)
	}
	return projectPlan(t, dir, base, planTier(args))
}

func TestAdminChangesSelectPrimaryHostClaims(t *testing.T) {
	const suite = "test/pf468_claim_owner_test.go"
	names := w111RealTestNames(t, suite)
	if len(names) != 1 || names[0] != "TestWorkItemsRunOnTheirExecutorsPrimaryHost" {
		t.Fatalf("claim owner suite: %v", names)
	}
	files := map[string]string{"go.mod": "module example.invalid/host\n\ngo 1.21\n", w111ConfFile: w111RealConf(t), w111Harness: "#!/bin/sh\n", suite: w111FixtureSuite(w111RealHead(t, suite), names)}
	for path, want := range map[string]bool{"packages/hub/src/verbs/admin/ops.ts": true, "internal/aihub/core/claimhold.go": true, "apps/pf/src/verbs/file/cli.ts": true, "packages/hub/src/engine/cell.ts": true, "internal/aihub/core/admin.go": true, "apps/pf/src/unrelated.ts": false} {
		r := w111ChangeOne(t, files, path, true)
		if r.full() || w111HarnessSelection(t, r)[names[0]] != want {
			t.Errorf("%s: want claim selection %t, got %+v", path, want, r)
		}
	}
}
