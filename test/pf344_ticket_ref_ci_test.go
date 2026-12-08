// carries: .github/workflows/pf-ticket-ref.yml, tools/commentlint/*, docs/contributing.md

package test

// pf344_ticket_ref_ci_test.go: the default branch's rules require a check
// named ticket-ref, and GitHub matches a required check by its check-run
// name only. These tests pin the job that produces it: its id, that every
// title edit and push of a pull request reaches it, that it judges the
// title against the base branch's conf, and that the title travels as data.
// A renamed or filtered job would leave the required check pending, or
// silently green on a pull request that loosened its own conf.

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

const (
	pf344Workflow = "pf-ticket-ref.yml"
	pf344Job      = "ticket-ref"
	pf344Command  = `GOWORK=off go run ./tools/commentlint -ticket-ref HEAD "$PR_TITLE"`
)

func TestPF344TicketRefCIJob(t *testing.T) {
	b, err := os.ReadFile(filepath.Join(e2e344Root(t), ".github", "workflows", pf344Workflow))
	if err != nil {
		t.Fatalf("read workflow: %v", err)
	}
	var wf struct {
		On struct {
			PullRequest *struct {
				Types          []string `yaml:"types"`
				Branches       []string `yaml:"branches"`
				BranchesIgnore []string `yaml:"branches-ignore"`
				Paths          []string `yaml:"paths"`
				PathsIgnore    []string `yaml:"paths-ignore"`
			} `yaml:"pull_request"`
		} `yaml:"on"`
		Permissions map[string]string `yaml:"permissions"`
		Jobs        map[string]struct {
			Name            string `yaml:"name"`
			If              string `yaml:"if"`
			ContinueOnError *bool  `yaml:"continue-on-error"`
			Steps           []struct {
				Uses            string            `yaml:"uses"`
				With            map[string]string `yaml:"with"`
				Env             map[string]string `yaml:"env"`
				Run             string            `yaml:"run"`
				ContinueOnError *bool             `yaml:"continue-on-error"`
			} `yaml:"steps"`
		} `yaml:"jobs"`
	}
	if err := yaml.Unmarshal(b, &wf); err != nil {
		t.Fatalf("parse .github/workflows/%s: %v", pf344Workflow, err)
	}
	pr := wf.On.PullRequest
	if pr == nil {
		t.Fatalf("%s must run on pull_request", pf344Workflow)
	}
	for _, typ := range []string{"opened", "edited", "synchronize", "reopened"} {
		if !slices.Contains(pr.Types, typ) {
			t.Errorf("pull_request types %v lack %q: a title edit or a push would keep a stale verdict", pr.Types, typ)
		}
	}
	if len(pr.Branches)+len(pr.BranchesIgnore)+len(pr.Paths)+len(pr.PathsIgnore) > 0 {
		t.Errorf("pull_request must take no branch or path filter: a filtered-out pull request never reports the required check")
	}
	if len(wf.Permissions) != 1 || wf.Permissions["contents"] != "read" {
		t.Errorf("the workflow's token must stay contents: read only; got %v", wf.Permissions)
	}
	if len(wf.Jobs) != 1 {
		t.Errorf("the workflow carries the one job %s; got %d jobs", pf344Job, len(wf.Jobs))
	}
	job, ok := wf.Jobs[pf344Job]
	if !ok {
		t.Fatalf(".github/workflows/%s has no %s job", pf344Workflow, pf344Job)
	}
	if job.Name != "" && job.Name != pf344Job {
		t.Errorf("the job's name sets the check-run name the branch rules require: %q, want %q or none", job.Name, pf344Job)
	}
	if job.If != "" || job.ContinueOnError != nil {
		t.Errorf("the job must run unconditionally and fail red: if=%q continue-on-error=%v", job.If, job.ContinueOnError)
	}
	var baseCheckout, command bool
	for _, s := range job.Steps {
		if s.ContinueOnError != nil {
			t.Errorf("a %s step sets continue-on-error: %+v", pf344Job, s)
		}
		if strings.Contains(s.Run, "${{") {
			t.Errorf("a run: line expands an expression; the title must reach the shell through env: %q", s.Run)
		}
		if s.Uses == "actions/checkout@v4" && s.With["ref"] == "${{ github.event.pull_request.base.sha }}" {
			baseCheckout = true
		}
		if strings.TrimSpace(s.Run) == pf344Command && s.Env["PR_TITLE"] == "${{ github.event.pull_request.title }}" {
			command = true
		}
	}
	if !baseCheckout {
		t.Errorf("%s must check out the base branch's commit (the conf the pull request cannot loosen)", pf344Job)
	}
	if !command {
		t.Errorf("%s must run %q with PR_TITLE from the event's title", pf344Job, pf344Command)
	}
}
