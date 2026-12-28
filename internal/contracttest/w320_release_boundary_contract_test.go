package test

// The release's dependency audit is the scope engine's own gate, run after the binaries
// build and never skipped: the release runs no test gate. RELEASE_AUDIT_CMD replaces the
// whole audit.

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func w320rbScript(t *testing.T) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(v1Root(t), ".polyforge", "release.sh"))
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func TestReleaseBoundaryRunsTheEngineAudit(t *testing.T) {
	script := w320rbScript(t)
	if strings.Contains(script, "cd webui && npm audit") {
		t.Fatalf("release.sh must not hardcode a component audit: `cd webui && npm audit` is gone")
	}
	for i, ln := range strings.Split(script, "\n") {
		if tl := strings.TrimSpace(ln); strings.HasPrefix(tl, "#") {
			continue
		} else if strings.Contains(ln, "npm audit") {
			t.Fatalf("release.sh line %d runs npm audit itself - the audit command comes from the engine: %q", i+1, ln)
		}
	}
	const head = `echo "release: running dependency-audit gate"`
	idxAudit := strings.Index(script, head)
	idxBuild := strings.Index(script, "# build the binary: cmd/aihub for linux-amd64")
	idxImage := strings.Index(script, "# build image (context:")
	if idxAudit < 0 || idxBuild < 0 || idxImage < 0 || !(idxBuild < idxAudit && idxAudit < idxImage) {
		t.Fatalf("the audit gate must sit between the binary build and the image build (audit %d, build %d, image %d)", idxAudit, idxBuild, idxImage)
	}
	block := script[idxAudit:idxImage]
	for _, want := range []string{
		`AUDIT_CMD=$(node tools/gate/lib/audit.mjs)`,
		`[ -n "$AUDIT_CMD" ]`,
		`sh -c "$AUDIT_CMD"`,
		`[ -n "${RELEASE_AUDIT_CMD:-}" ]`,
	} {
		if !strings.Contains(block, want) {
			t.Fatalf("the audit gate must contain %s:\n%s", want, block)
		}
	}
	for _, banned := range []string{"GREEN", "RELEASE_TEST_CMD"} {
		if strings.Contains(block, banned) {
			t.Fatalf("the audit gate must be unconditional - %s must not reach it (a reused green tag skips the test gate, never the audit)", banned)
		}
	}
}
