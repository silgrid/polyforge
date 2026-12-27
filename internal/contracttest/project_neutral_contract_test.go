package test

// carries: workflows/*, tools/audit-deps, packages/execution/src/tools/plan.ts, packages/host/src/verbs/doctor/capsulegc.ts, packages/host/src/verbs/doctor/rebuildables.ts, packages/workspace/src/layout/workspace.ts, skills/polyforge/SKILL.md, skills/project-onboarding/SKILL.md, docs/reference/commands.md

import (
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// projectNeutral is what ships to any project, and the names that may not appear in it: this repository's own
// components and workspace, a private deployment's details, and the rules AGENTS.md keeps for this repository alone.
var projectNeutral = []struct {
	paths  []string
	banned string
}{
	{[]string{"workflows", "skills/project-onboarding"}, `(?i)silgrid|osp-ws|/root/|pi-web|webui|backward[- ]compatibility|compat shim|daemon or aihub|daemon/aihub`},
	// the scripts the integrate lane calls, and doctor's rebuildables cleanup: a repository's own declaration names its directories
	{[]string{"tools/audit-deps", "packages/execution/src/tools/plan.ts"}, `pi-web|webui`},
	{[]string{"packages/host/src/verbs/doctor/capsulegc.ts", "packages/host/src/verbs/doctor/rebuildables.ts"}, `pi-web|webui|\.next|node_modules`},
	// polyforge#<n> cites a work item
	{[]string{"workflows/epic"}, `polyforge([^#]|#[^0-9]|$)`},
	{[]string{"workflows/release"}, `(?i)docker|ghcr\.io|intranet|checksum|\b[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+\b`},
	{[]string{"skills/polyforge/SKILL.md", "docs/reference/commands.md", "packages/workspace/src/layout/workspace.ts"}, `osp-ws|/root/|task-105|wi87-`},
}

func TestShippedTextsNameNoProject(t *testing.T) {
	root := v1Root(t)
	for _, c := range projectNeutral {
		banned, files := regexp.MustCompile(c.banned), 0
		for _, p := range c.paths {
			err := filepath.WalkDir(filepath.Join(root, filepath.FromSlash(p)), func(path string, d fs.DirEntry, err error) error {
				if err != nil || d.IsDir() {
					return err
				}
				raw, err := os.ReadFile(path)
				if err != nil {
					return err
				}
				files++
				// a phrase may wrap over two lines
				if hit := banned.FindString(strings.Join(strings.Fields(string(raw)), " ")); hit != "" {
					t.Errorf("%s names %q", path, hit)
				}
				return nil
			})
			if err != nil {
				t.Fatal(err)
			}
		}
		if files < len(c.paths) {
			t.Errorf("%v: only %d files read", c.paths, files)
		}
	}
}

func TestClaudeReadsAgentsMD(t *testing.T) {
	if got := w68Raw(t, "CLAUDE.md"); got != "@AGENTS.md\n" {
		t.Errorf("CLAUDE.md must be the one-line import of AGENTS.md: %q", got)
	}
}
