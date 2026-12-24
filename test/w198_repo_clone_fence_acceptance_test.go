package test

// w198_repo_clone_fence_acceptance_test.go: the acceptance
// suite — authored against the SPEC (the capsule's
// artifacts/e2e-scenarios.md mirrors spec.md's Acceptance criteria),
// BEFORE the implementation lands. It drives only real surfaces: the
// pf/aihub binaries, `pf --json doctor`, config.toml, real git clones under
// <workspace>/.repo/, and the shipped skill markdown.
//
// The doctor row's NAME is a plan-level choice the spec does not pin, so
// every assertion locates rows by content: the unique clone directory
// name ("cl-…") inside a row's detail, plus the row's status. Absence
// assertions ("never warns") are always paired with a positive anchor
// clone in the same workspace that MUST warn, so they cannot pass
// vacuously on a tree without the check.

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// w198Clone makes <ws>/.repo/<name> a real git clone of a fresh bare
// remote, on branch, with that branch pushed (remote-tracking ref set):
// clean, and with no unpushed commit, until the caller dirties it.
func w198Clone(t *testing.T, ws, name, branch string) string {
	t.Helper()
	bare := t.TempDir()
	gitRun(t, bare, "init", "-q", "--bare", "-b", "main")
	dir := filepath.Join(ws, ".repo", name)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	gitRun(t, dir, "init", "-q", "-b", "main")
	w198Write(t, dir, "deploy-piweb.sh", "#!/bin/sh\necho deploy\n")
	gitRun(t, dir, "add", ".")
	gitRun(t, dir, "commit", "-q", "-m", "init")
	gitRun(t, dir, "remote", "add", "origin", bare)
	gitRun(t, dir, "push", "-q", "-u", "origin", "main")
	if branch != "main" {
		gitRun(t, dir, "checkout", "-q", "-b", branch)
		gitRun(t, dir, "push", "-q", "-u", "origin", branch)
	}
	return dir
}

func w198Write(t *testing.T, dir, file, body string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, file), []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

// S10 — criteria 1–3, 14, 15 (doc contract): the shipped skill carries
// the chat-agent session rule, and doctor.md documents the new check.
func TestDoctorCloneSkillAndDoctorDocsTeachFence(t *testing.T) {
	root := v1Root(t)
	read := func(rel string) string {
		b, err := os.ReadFile(filepath.Join(root, rel))
		if err != nil {
			t.Fatal(err)
		}
		return strings.ToLower(string(b))
	}
	skill := read("skills/polyforge/SKILL.md")
	for _, tok := range []string{"no ticket", ".repo/", "pf file create", "chat"} {
		if !strings.Contains(skill, tok) {
			t.Fatalf("SKILL.md lacks the chat-agent .repo write rule token %q", tok)
		}
	}
	doctor := read("skills/polyforge/verbs/doctor.md")
	for _, tok := range []string{"polyforge/<project>-<seq>", "unpushed", "worktree"} {
		if !strings.Contains(doctor, tok) {
			t.Fatalf("verbs/doctor.md does not document the clone check (token %q missing)", tok)
		}
	}
}
