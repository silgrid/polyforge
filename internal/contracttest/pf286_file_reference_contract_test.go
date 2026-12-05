// carries: skills/output-format/SKILL.md
//
// polyforge#286 dev.29 UIFIX (owner 2026-12-04): a session's reply names a
// file of the local workspace as inline code holding its workspace-relative
// path, optionally with `:line` — the session page opens such a path in its
// files panel — never as a web link to a code host. The rule lives in the
// output-format skill (the session face's shape of words), stays out of the
// routing skill (the two load independently, TestW32OutputFormatSkillContract),
// and is pinned here by its key phrases.

package test

import (
	"path/filepath"
	"strings"
	"testing"
)

func TestPF286OutputFormatFileReferenceRule(t *testing.T) {
	skill := w294Read(t, filepath.Join("skills", "output-format", "SKILL.md"))
	flat := strings.Join(strings.Fields(skill), " ")
	for _, want := range []string{
		"**Name a local file by its workspace-relative path in inline code.**",
		"optionally with `:line`",
		"`src/server/routes.ts:42`",
		"never as a web link",
		"opens such a path in its files panel",
	} {
		if !strings.Contains(flat, want) {
			t.Errorf("skills/output-format/SKILL.md lacks %q", want)
		}
	}
	routing := w294Read(t, filepath.Join("skills", "polyforge", "SKILL.md"))
	if strings.Contains(routing, "Name a local file by its workspace-relative path") {
		t.Errorf("the file-reference rule leaked into skills/polyforge/SKILL.md — it is the output-format skill's")
	}
}
