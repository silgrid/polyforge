package version

import (
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// TestVersionDefault pins the un-injected default: a plain `go build` (no
// ldflags) must still yield a non-empty version string, so `aihub
// --version` never prints nothing.
func TestVersionDefault(t *testing.T) {
	if Version == "" {
		t.Fatal("Version must never be the empty string; un-injected builds default to \"dev\"")
	}
}

// TestLdflagsInjection pins the release plumbing itself: building cmd/aihub
// with -ldflags "-X .../internal/version.Version=<tag>" must stamp the
// tag into the binary, and `aihub --version` must print exactly it. This
// is the ldflags -X injection `make release` and `make dev-build` perform.
func TestLdflagsInjection(t *testing.T) {
	if testing.Short() {
		t.Skip("build+exec integration test")
	}
	const injected = "v9.9.9-inject-test"
	bin := filepath.Join(t.TempDir(), "aihub-inject-test")
	out, err := exec.Command("go", "build",
		"-ldflags", "-X github.com/silgrid/polyforge/internal/version.Version="+injected,
		"-o", bin, "github.com/silgrid/polyforge/cmd/aihub").CombinedOutput()
	if err != nil {
		t.Fatalf("go build with -ldflags -X failed: %v\n%s", err, out)
	}
	got, err := exec.Command(bin, "--version").CombinedOutput()
	if err != nil {
		t.Fatalf("injected aihub --version exited non-zero: %v\n%s", err, got)
	}
	if strings.TrimSpace(string(got)) != injected {
		t.Fatalf("aihub --version after ldflags injection printed %q, want %q", got, injected)
	}
}
