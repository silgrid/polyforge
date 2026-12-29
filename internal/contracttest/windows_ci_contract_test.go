// carries: .github/workflows/*

package test

import (
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

func TestOnlyTheWindowsWorkflowRunsTests(t *testing.T) {
	dir := filepath.Join(v1Root(t), ".github", "workflows")
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	var files []string
	for _, e := range entries {
		files = append(files, e.Name())
	}
	if want := []string{"pf-ci.yml", "pf-ticket-ref.yml", "pf-windows.yml"}; !slices.Equal(files, want) {
		t.Errorf("the workflows are %v; want only %v", files, want)
	}

	raw, err := os.ReadFile(filepath.Join(dir, "pf-windows.yml"))
	if err != nil {
		t.Fatal(err)
	}
	for _, banned := range []string{"secrets.", "github.token", "pull_request_target", "self-hosted"} {
		if strings.Contains(string(raw), banned) {
			t.Errorf("pf-windows.yml carries %q: it runs a pull request's code, so it gets no secret and no machine of ours", banned)
		}
	}
	var wf struct {
		On map[string]struct {
			Branches []string `yaml:"branches"`
		} `yaml:"on"`
		Permissions map[string]string `yaml:"permissions"`
		Jobs        map[string]struct {
			RunsOn      string `yaml:"runs-on"`
			Permissions any    `yaml:"permissions"`
			Steps       []struct {
				Run  string            `yaml:"run"`
				Uses string            `yaml:"uses"`
				With map[string]string `yaml:"with"`
			} `yaml:"steps"`
		} `yaml:"jobs"`
	}
	if err := yaml.Unmarshal(raw, &wf); err != nil {
		t.Fatalf("parse pf-windows.yml: %v", err)
	}
	if got := slices.Sorted(maps.Keys(wf.On)); !slices.Equal(got, []string{"pull_request", "push", "workflow_dispatch"}) {
		t.Errorf("pf-windows.yml's triggers are %v; want pull_request, push and workflow_dispatch", got)
	}
	if got := wf.On["push"].Branches; !slices.Equal(got, []string{"main"}) {
		t.Errorf("pf-windows.yml's push branches are %v; want only main", got)
	}
	if !maps.Equal(wf.Permissions, map[string]string{"contents": "read"}) {
		t.Errorf("pf-windows.yml's permissions are %v; want only contents: read", wf.Permissions)
	}

	const install = "npm ci --ignore-scripts --no-audit --no-fund"
	want := map[string][]string{
		"ubuntu-latest": {install, "npm run package:windows -w polyforge-client"},
		"windows-2025": {install, "node --conditions=source --test apps/desktop/test/windows-files.test.ts",
			"node apps/desktop/test/windows-smoke.mjs installer"},
	}
	if len(wf.Jobs) != len(want) {
		t.Errorf("pf-windows.yml has %d jobs; want one that packages on Linux and one that checks on Windows", len(wf.Jobs))
	}
	for name, job := range wf.Jobs {
		var runs []string
		for _, s := range job.Steps {
			if s.Run != "" {
				runs = append(runs, s.Run)
			}
			if strings.HasPrefix(s.Uses, "actions/checkout@") && s.With["persist-credentials"] != "false" {
				t.Errorf("%s's checkout leaves the workflow's token to the code it checks out", name)
			}
		}
		if !slices.Equal(runs, want[job.RunsOn]) {
			t.Errorf("%s on %q runs %q; want %q: a check that Linux can run belongs to the local gate", name, job.RunsOn, runs, want[job.RunsOn])
		}
		if job.Permissions != nil {
			t.Errorf("%s sets its own permissions: %v", name, job.Permissions)
		}
	}
}
