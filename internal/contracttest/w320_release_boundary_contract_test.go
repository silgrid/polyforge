package test

// w320_release_boundary_contract_test.go:
// one audit, one command — the release's dependency audit is the scope
// engine's own gate. release.sh takes its default audit command from the
// repository audit plan and runs it verbatim after the binaries
// build, unconditionally: the release runs no test gate (the green
// integrate batch's own full-gate run is the test evidence), so nothing
// can skip the audit. No hardcoded component audit
// (`cd webui && npm audit …`) remains, and RELEASE_AUDIT_CMD still
// replaces the whole gate. The old boundary wordings ("Two audits, two
// scopes", "a reused green tag skips the test gate") are red.
//
// Run (targeted): GOWORK=off go test ./internal/contracttest/ -run '^TestReleaseBoundary' -count=1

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

// TestReleaseBoundaryRunsTheEngineAudit pins the gate's behaviour: the
// default audit command is the engine's own `audit` command, taken from its
// full plan and run verbatim, placed after the binary build
// and before anything is published, and never skipped by the test gate's
// branches (RELEASE_TEST_CMD, a reused green tag).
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
