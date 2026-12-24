package test

// helpers_test.go: the contract package's own copies of the three
// readers its suites share with the acceptance package's staying files
// (a directory of _test.go files exports nothing, so each package keeps
// its own copy; the names and behaviour mirror test/v1_harness_test.go,
// the former test/w68_build_step_rules_contract_test.go — whose only
// content was this reader and which dissolved into this file — and
// test/w246_skill_execution_intent_guard_test.go, whose users moved).

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// v1Root is the module root (the tests run with cwd = the contract
// package, two levels below it).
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

// w68Flat reads a repo file and collapses every whitespace run to one
// space, so line wrapping cannot make the text assertions brittle.
func w68Flat(t *testing.T, rel string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(v1Root(t), filepath.FromSlash(rel)))
	if err != nil {
		t.Fatal(err)
	}
	return strings.Join(strings.Fields(string(b)), " ")
}

// w68Raw reads one repo-relative file whole (no flattening).
func w68Raw(t *testing.T, rel string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(v1Root(t), filepath.FromSlash(rel)))
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}
