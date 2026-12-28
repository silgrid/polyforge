package test

// A directory of _test.go files exports nothing, so this package keeps its own copies of
// readers test/ also has.

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func v1Root(t *testing.T) string {
	t.Helper()
	root, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(root, "go.mod")); err != nil {
		t.Fatalf("the module root is not two levels above the contract package: %v", err)
	}
	return root
}

// w68Flat collapses every whitespace run, so line wrapping cannot break the text
// assertions.
func w68Flat(t *testing.T, rel string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(v1Root(t), filepath.FromSlash(rel)))
	if err != nil {
		t.Fatal(err)
	}
	return strings.Join(strings.Fields(string(b)), " ")
}

func w68Raw(t *testing.T, rel string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(v1Root(t), filepath.FromSlash(rel)))
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}
