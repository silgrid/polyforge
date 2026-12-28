package test

// carries: Makefile, test/w136_dev_build_entry_test.go

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

func w136Root(t *testing.T) string {
	t.Helper()
	root, err := filepath.Abs("..")
	if err != nil {
		t.Fatalf("repo root: %v", err)
	}
	return root
}

// The release kit builds every host Bundle's AIHub through this one target (tools/release/lib/steps/pf.sh).
func TestDevBuildEntry(t *testing.T) {
	b, err := os.ReadFile(filepath.Join(w136Root(t), "Makefile"))
	if err != nil {
		t.Fatal(err)
	}
	mf := string(b)
	if !regexp.MustCompile(`(?m)^dev-build:$`).MatchString(mf) {
		t.Fatal("dev-build must build the Bundle AIHub without frontend prerequisites")
	}
	if !strings.Contains(mf, "-z \"$(VERSION)\"") || !strings.Contains(mf, "-z \"$(COMMIT)\"") || !strings.Contains(mf, "-z \"$(OUT)\"") {
		t.Fatal("make dev-build must refuse an empty VERSION, COMMIT or OUT (the build's facts are the caller's; the target never guesses from git)")
	}
	// A version with +build metadata has no SemVer order, so the guard must reject it.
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
	if !strings.Contains(mf, `ldflags "$(GO_LDFLAGS) -X github.com/silgrid/polyforge/internal/version.Commit=$(COMMIT)"`) {
		t.Fatal("make dev-build must stamp both internal/version fields at link time: the version through GO_LDFLAGS and the commit through its own -X")
	}
	if !strings.Contains(mf, "internal/version.Commit=$(COMMIT)") {
		t.Fatal("make dev-build must stamp the source commit into internal/version.Commit beside the version")
	}
	if !regexp.MustCompile(`(?m)^\tGOWORK=off go build -trimpath -ldflags .* -o "\$\(OUT\)" \./cmd/aihub$`).MatchString(mf) {
		t.Fatal("make dev-build must build ./cmd/aihub into $(OUT): the Bundle's station/aihub/aihub is the AIHub's own entry")
	}
}
