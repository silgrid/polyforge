package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func repoRoot(t *testing.T) string {
	t.Helper()
	root, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	return root
}

func TestGeneratedDocListsAreFresh(t *testing.T) {
	stale, err := apply(repoRoot(t), false)
	if err != nil {
		t.Fatal(err)
	}
	if len(stale) > 0 {
		t.Fatalf("stale generated lists %v: run go run ./tools/doclists", stale)
	}
}

// copyTree copies the files the blocks read and write into a temp root.
func copyTree(t *testing.T) string {
	t.Helper()
	src, dst := repoRoot(t), t.TempDir()
	files := []string{"docs/reference/commands.md", "packages/pf-cli/src/kernel/command.ts"}
	for _, rel := range files {
		raw, err := os.ReadFile(filepath.Join(src, rel))
		if err != nil {
			t.Fatal(err)
		}
		p := filepath.Join(dst, rel)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, raw, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return dst
}

func TestAHandEditedBlockFailsTheCheckAndIsRewritten(t *testing.T) {
	root := copyTree(t)
	p := filepath.Join(root, "docs", "reference", "commands.md")
	raw, _ := os.ReadFile(p)
	edited := strings.Replace(string(raw), "`file`, `queue`, `cancel`", "`file`, `cancel`", 1)
	if edited == string(raw) {
		t.Fatal("the verb block names no `queue`")
	}
	if err := os.WriteFile(p, []byte(edited), 0o644); err != nil {
		t.Fatal(err)
	}
	var out, errb bytes.Buffer
	if code := run([]string{"-C", root, "-check"}, &out, &errb); code != 1 {
		t.Fatalf("check exit %d, want 1", code)
	}
	if !strings.Contains(errb.String(), "commands.md (verbs)") {
		t.Fatalf("check named %q", errb.String())
	}
	if code := run([]string{"-C", root}, &out, &errb); code != 0 {
		t.Fatalf("write exit %d: %s", code, errb.String())
	}
	if doc, _ := os.ReadFile(p); string(doc) != string(raw) {
		t.Fatal("the rewrite did not restore the block")
	}
	if code := run([]string{"-C", root, "-check"}, &out, &errb); code != 0 {
		t.Fatalf("check after the rewrite exit %d", code)
	}
}

func TestAMissingBlockIsAnError(t *testing.T) {
	if _, err := replace([]byte("# doc\n"), "verbs", "x\n"); err == nil {
		t.Fatal("a document without the block was accepted")
	}
}
