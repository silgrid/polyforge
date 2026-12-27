package test

import (
	"os"
	"path/filepath"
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
