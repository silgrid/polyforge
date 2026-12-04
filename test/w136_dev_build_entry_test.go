package test

// w136_dev_build_entry_test.go (polyforge#136, polyforge#286 dev.29): the
// Makefile's `dev-build` target, the one build entry of a host Bundle's
// built-in AIHub — the release kit's pf step (tools/release/lib/steps/
// pf.sh) calls it once per architecture so the kit never rewrites build
// commands: it takes everything explicit (VERSION, COMMIT, OUT), refuses an
// empty or non-release VERSION (the version is compared as SemVer, so it
// must be release-shaped and never carry +build metadata), injects both
// internal/version stamps at link time, builds cmd/aihub and builds the
// webui frontend first like every binary-producing target. That the built
// binary answers `--version` is pinned by internal/aihub's
// TestAihubVersionFlag and the kit's own pf step.
//
// carries: Makefile, test/w136_dev_build_entry_test.go

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// w136Root answers the repository root (this package's cwd is test/).
func w136Root(t *testing.T) string {
	t.Helper()
	root, err := filepath.Abs("..")
	if err != nil {
		t.Fatalf("repo root: %v", err)
	}
	return root
}

// TestW136DevBuildEntry: the Makefile carries the Bundle AIHub's build
// entry with its guards, both link-time stamps and cmd/aihub.
func TestW136DevBuildEntry(t *testing.T) {
	b, err := os.ReadFile(filepath.Join(w136Root(t), "Makefile"))
	if err != nil {
		t.Fatal(err)
	}
	mf := string(b)
	// the target exists and builds the locked frontend first (go:embed)
	if !regexp.MustCompile(`(?m)^dev-build: webui-build$`).MatchString(mf) {
		t.Fatal("the Makefile has no `dev-build: webui-build` target: the release kit's pf step must not rewrite build commands, and every binary-producing target builds the webui first")
	}
	// everything explicit: an empty VERSION/COMMIT/OUT refuses
	if !strings.Contains(mf, "-z \"$(VERSION)\"") || !strings.Contains(mf, "-z \"$(COMMIT)\"") || !strings.Contains(mf, "-z \"$(OUT)\"") {
		t.Fatal("make dev-build must refuse an empty VERSION, COMMIT or OUT (the build's facts are the caller's; the target never guesses from git)")
	}
	// the VERSION guard: release-shaped, and the guard's own pattern
	// rejects +build metadata (AC3 — a version a SemVer comparison would
	// not order)
	gr := regexp.MustCompile("grep -Eq '([^']+)'").FindStringSubmatch(mf)
	if gr == nil {
		t.Fatal("make dev-build carries no grep -Eq version guard")
	}
	pat := strings.ReplaceAll(gr[1], "$$", "$")
	guard := regexp.MustCompile(pat)
	for _, ok := range []string{"v0.2.4-dev.1", "v0.3.0-dev.29", "v0.2.4", "v1.2.3-rc.4"} {
		if !guard.MatchString(ok) {
			t.Fatalf("the dev-build version guard rejects the release-shaped %q (pattern %q)", ok, gr[1])
		}
	}
	for _, bad := range []string{"dev", "v0.2.4-dev.3+g05819e2", "0.2.4", "green/20261118-1"} {
		if guard.MatchString(bad) {
			t.Fatalf("the dev-build version guard accepts %q (pattern %q): a non-release string must be refused — +build metadata does not order as SemVer (AC3)", bad, gr[1])
		}
	}
	// both link-time stamps: the dev-build recipe stamps the version through
	// GO_LDFLAGS (as make release does) and the source commit beside it,
	// in one -ldflags invocation
	if !strings.Contains(mf, `ldflags "$(GO_LDFLAGS) -X github.com/silgrid/polyforge/internal/version.Commit=$(COMMIT)"`) {
		t.Fatal("make dev-build must stamp both internal/version fields at link time: the version through GO_LDFLAGS and the commit through its own -X")
	}
	if !strings.Contains(mf, "internal/version.Commit=$(COMMIT)") {
		t.Fatal("make dev-build must stamp the source commit into internal/version.Commit beside the version")
	}
	// the binary it builds is the AIHub's own entry
	if !regexp.MustCompile(`(?m)^\tGOWORK=off go build -trimpath -ldflags .* -o "\$\(OUT\)" \./cmd/aihub$`).MatchString(mf) {
		t.Fatal("make dev-build must build ./cmd/aihub into $(OUT): the Bundle's station/aihub/aihub is the AIHub's own entry")
	}
}
