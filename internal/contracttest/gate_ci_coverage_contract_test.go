// carries: tools/gate/groups.tsv, tools/gate/ci-coverage.tsv, tools/gate/lib/*, .github/workflows/pf-ci.yml, .polyforge/verify-scope.conf

package test

// gate_ci_coverage_contract_test.go: the local gate (tools/gate/) holds
// every check; the GitHub CI runs none of them.
//
//   - tools/gate/ci-coverage.tsv: each former CI check names the gate item
//     that runs it now (in groups.tsv, its command or the tools/gate/lib
//     script it runs holding the row's needle) or states why it is gone;
//   - .github/workflows/pf-ci.yml: one job, gate-verify, which runs the
//     signed-result check and no test, only on pushes to main;
//   - .polyforge/verify-scope.conf: the full tier's commands
//     and its fragments-composed check are what the gate runs.
//
// Run (targeted): GOWORK=off go test ./internal/contracttest/ -run '^TestGate' -count=1

import (
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

// gateItems: groups.tsv's items, "G.name" → command.
func gateItems(t *testing.T, root string) map[string]string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(root, "tools", "gate", "groups.tsv"))
	if err != nil {
		t.Fatalf("tools/gate/groups.tsv: %v", err)
	}
	items := map[string]string{}
	for _, ln := range strings.Split(string(raw), "\n") {
		f := strings.Split(ln, "\t")
		if f[0] == "item" {
			if len(f) != 6 {
				t.Fatalf("groups.tsv: an item row has 6 fields: %q", ln)
			}
			items[f[1]+"."+f[2]] = f[5]
		}
	}
	return items
}

var gateLibScript = regexp.MustCompile(`tools/gate/lib/[A-Za-z0-9_.-]+\.sh`)

// gateRuns: the item's command and the text of the tools/gate/lib scripts it runs.
func gateRuns(t *testing.T, root, cmd string) string {
	t.Helper()
	text := cmd
	for _, s := range gateLibScript.FindAllString(cmd, -1) {
		b, err := os.ReadFile(filepath.Join(root, s))
		if err != nil {
			t.Fatalf("a gate item runs %s: %v", s, err)
		}
		text += "\n" + string(b)
	}
	return text
}

func TestGateCICoverageTable(t *testing.T) {
	root := v1Root(t)
	items := gateItems(t, root)
	raw, err := os.ReadFile(filepath.Join(root, "tools", "gate", "ci-coverage.tsv"))
	if err != nil {
		t.Fatalf("tools/gate/ci-coverage.tsv: %v", err)
	}
	jobs := map[string]bool{}
	for _, ln := range strings.Split(string(raw), "\n") {
		if ln == "" || strings.HasPrefix(ln, "#") {
			continue
		}
		f := strings.Split(ln, "\t")
		if len(f) != 5 {
			t.Fatalf("ci-coverage.tsv: a row has 5 fields: %q", ln)
		}
		jobs[f[0]] = true
		if f[2] == "-" {
			if f[4] == "" || f[4] == "—" {
				t.Errorf("ci-coverage.tsv: %s %q has no gate item and no reason", f[0], f[1])
			}
			continue
		}
		cmd, ok := items[f[2]]
		if !ok {
			t.Errorf("ci-coverage.tsv: %s %q names %s, which groups.tsv does not have", f[0], f[1], f[2])
			continue
		}
		if !strings.Contains(gateRuns(t, root, cmd), f[3]) {
			t.Errorf("ci-coverage.tsv: %s runs no %q (its command: %s)", f[2], f[3], cmd)
		}
	}
	for _, j := range []string{"fast-gates", "ts-gates", "python-unit", "python-types", "loc-report", "comment-lint", "full-bar", "full-audit"} {
		if !jobs[j] {
			t.Errorf("ci-coverage.tsv has no row for the former CI job %s", j)
		}
	}
}

func TestGateCIRunsOnlyTheResultCheck(t *testing.T) {
	root := v1Root(t)
	raw, err := os.ReadFile(filepath.Join(root, ".github", "workflows", "pf-ci.yml"))
	if err != nil {
		t.Fatalf("pf-ci.yml: %v", err)
	}
	var jobs []string
	inJobs := false
	for _, ln := range strings.Split(string(raw), "\n") {
		if ln == "jobs:" {
			inJobs = true
			continue
		}
		if inJobs && regexp.MustCompile(`^  [A-Za-z0-9_-]+:\s*$`).MatchString(ln) {
			jobs = append(jobs, strings.TrimSuffix(strings.TrimSpace(ln), ":"))
		}
		if strings.HasPrefix(strings.TrimSpace(ln), "#") {
			continue
		}
		for _, banned := range []string{"go test", "go build", "go vet", "npm ci", "npm run", "npm test", "unittest", "mypy", "e2e-parallel", "make "} {
			if strings.Contains(ln, banned) {
				t.Errorf("pf-ci.yml runs %q: the CI runs no test, the local gate does (line %q)", banned, ln)
			}
		}
	}
	if strings.Join(jobs, ",") != "gate-verify" {
		t.Errorf("pf-ci.yml's jobs are %q; want only gate-verify", jobs)
	}
	if !strings.Contains(string(raw), "node tools/gate/ci-verify.mjs") {
		t.Errorf("gate-verify must run tools/gate/ci-verify.mjs")
	}
}

func TestGateCIRunsOnlyOnPushToMain(t *testing.T) {
	root := v1Root(t)
	raw, err := os.ReadFile(filepath.Join(root, ".github", "workflows", "pf-ci.yml"))
	if err != nil {
		t.Fatalf("pf-ci.yml: %v", err)
	}
	var wf struct {
		On map[string]struct {
			Branches       []string `yaml:"branches"`
			BranchesIgnore []string `yaml:"branches-ignore"`
			Paths          []string `yaml:"paths"`
			PathsIgnore    []string `yaml:"paths-ignore"`
		} `yaml:"on"`
	}
	if err := yaml.Unmarshal(raw, &wf); err != nil {
		t.Fatalf("parse pf-ci.yml: %v", err)
	}
	var triggers []string
	for name := range wf.On {
		triggers = append(triggers, name)
	}
	slices.Sort(triggers)
	if !slices.Equal(triggers, []string{"push"}) {
		t.Errorf("pf-ci.yml's triggers are %v; want only push to main", triggers)
	}
	push, ok := wf.On["push"]
	if !ok {
		t.Fatalf("pf-ci.yml has no push trigger")
	}
	if !slices.Equal(push.Branches, []string{"main"}) {
		t.Errorf("pf-ci.yml's push branches are %v; want only main", push.Branches)
	}
	if len(push.BranchesIgnore)+len(push.Paths)+len(push.PathsIgnore) > 0 {
		t.Errorf("pf-ci.yml's push trigger filters branches or paths: branches-ignore=%v paths=%v paths-ignore=%v", push.BranchesIgnore, push.Paths, push.PathsIgnore)
	}
	if strings.Contains(string(raw), "pull_request") {
		t.Errorf("pf-ci.yml carries pull_request-only configuration")
	}
}

func TestGateRunsTheConfsCommands(t *testing.T) {
	root := v1Root(t)
	items := gateItems(t, root)
	raw, err := os.ReadFile(filepath.Join(root, ".polyforge", "verify-scope.conf"))
	if err != nil {
		t.Fatalf("verify-scope.conf: %v", err)
	}
	all := ""
	for _, cmd := range items {
		all += "\n" + gateRuns(t, root, cmd)
	}
	for _, ln := range strings.Split(string(raw), "\n") {
		switch {
		case strings.HasPrefix(ln, "full_command="):
			// the gate sets GOWORK=off in the command's environment rather than in front of it
			want := strings.TrimPrefix(strings.TrimPrefix(ln, "full_command="), "GOWORK=off sh ")
			if !strings.Contains(all, want) {
				t.Errorf("the gate does not run the full tier's %q", ln)
			}
		case strings.HasPrefix(ln, "check=fragments-composed|full|"):
			if items["G0.fragments-composed"] != strings.TrimPrefix(ln, "check=fragments-composed|full|") {
				t.Errorf("G0.fragments-composed is not the conf's check %q", ln)
			}
		}
	}
}
