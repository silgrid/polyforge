package test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const w152Fragment = "skills/polyforge/verbs/followup.md"

func w152Read(t *testing.T, rel string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(v1Root(t), rel))
	if err != nil {
		t.Fatalf("read %s: %v", rel, err)
	}
	// whitespace-normalized so a re-wrap does not break the pins
	return strings.Join(strings.Fields(string(b)), " ")
}

// TestFollowUpSkillStaysProjectionClean: the new fragment routes no
// repo path without the registry rule. The identifier-family scan lives in
// the EXCLUDE'd fork_projection_markers_contract_test.go (the projection
// marker check): a
// projected file cannot carry the markers the projection now refuses.
func TestFollowUpSkillStaysProjectionClean(t *testing.T) {
	frag := w152Read(t, w152Fragment)
	if strings.Contains(frag, "repos/") && !strings.Contains(frag, "registry") {
		t.Errorf("%s routes repo paths without naming the aihub registry", w152Fragment)
	}
	// non-vacuous: the scan read the real fragment
	if !strings.Contains(frag, "# followup") {
		t.Fatalf("%s is not the follow-up fragment", w152Fragment)
	}
}
