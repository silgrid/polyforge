package test

// carries: packages/workspace/src/layout/workspace.ts, packages/workspace/src/layout/scratch.ts

import (
	"regexp"
	"strings"
	"testing"
)

func w121Read(t *testing.T, rel string) string {
	t.Helper()
	return w68Flat(t, rel)
}

// w121LayoutSource is the one source of the layout block, its category
// retentions and env names: the shared TS library's layout module.
const w121LayoutSource = "packages/workspace/src/layout/workspace.ts"

// w121LayoutBlock answers the layout block as w121LayoutSource writes it:
// the single-quoted lines of its LAYOUT_BLOCK array, joined by newlines
// (the two marker constants are not part of the words pinned here).
func w121LayoutBlock(t *testing.T) string {
	t.Helper()
	src := w121Read(t, w121LayoutSource)
	start := strings.Index(src, "const LAYOUT_BLOCK = [")
	end := -1
	if start >= 0 {
		if n := strings.Index(src[start:], "].join('\\n');"); n >= 0 {
			end = start + n
		}
	}
	if start < 0 || end < 0 {
		t.Fatalf("%s carries no `const LAYOUT_BLOCK = [ … ].join('\\n');` literal", w121LayoutSource)
	}
	var lines []string
	for _, m := range regexp.MustCompile(`'((?:[^'\\]|\\.)*)'`).FindAllStringSubmatch(src[start:end], -1) {
		lines = append(lines, strings.ReplaceAll(m[1], `\'`, "'"))
	}
	return strings.Join(lines, "\n")
}

// TestScratchLayoutSourceDrift: the layout block a workspace's notes carry
// says what the constants beside it enforce, and the env names a task gets.
func TestScratchLayoutSourceDrift(t *testing.T) {
	block := strings.Join(strings.Fields(w121LayoutBlock(t)), " ")
	for _, w := range []string{
		"`scratch/raw/` — raw data",
		"scratch/tasks/",
		"scratch/sessions/",
		"scratch/keep/",
		"kept 3 days",
		"kept 14 days",
		"no loose file at its top level",
		"agents/<id>/",
		"removes only stale batches inside the categories",
		"<yyyy-mm-dd-hhmmss>-<source id>-<unique suffix>` (UTC)",
		"(`<yyyy-mm-dd-hhmmss>-<id>`, UTC)",
	} {
		if !strings.Contains(block, strings.Join(strings.Fields(w), " ")) {
			t.Errorf("the layout block of %s must carry %q (the texts spell its words):\n%s", w121LayoutSource, w, block)
		}
	}
	src := w121Read(t, w121LayoutSource)
	for _, w := range []string{
		"RawMaxAge = 3n * 24n * HOUR_NS",
		"TasksMaxAge = 14n * 24n * HOUR_NS",
		"SessionsMaxAge = 14n * 24n * HOUR_NS",
	} {
		if !strings.Contains(src, w) {
			t.Errorf("%s must declare %q (raw 3 days, tasks and sessions 14 days each)", w121LayoutSource, w)
		}
	}
	scratch := w121Read(t, "packages/workspace/src/layout/scratch.ts")
	for _, w := range []string{"EnvScratchDir = 'PF_SCRATCH_DIR'", "EnvScratchRawDir = 'PF_SCRATCH_RAW_DIR'"} {
		if !strings.Contains(scratch, w) {
			t.Errorf("the scratch env names moved: packages/workspace/src/layout/scratch.ts lacks %q", w)
		}
	}
}
