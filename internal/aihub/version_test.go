package aihub

import (
	"os/exec"
	"path/filepath"
	"testing"
)

// TestAihubVersionFlag pins the --version flag on the server's only real
// entry surface: the built cmd/aihub executable (cmd/aihub/main.go → Main;
// on a host `pf aihub --version` hands the flag to it). The output is the
// build-injected version string (ldflags -X, the git tag at build) and one
// newline, byte for byte: deploy.sh, the rollback checks and the release
// kit's pf step (tools/release/lib/steps/pf.sh) read it.
func TestAihubVersionFlag(t *testing.T) {
	if testing.Short() {
		t.Skip("build+exec integration test")
	}
	bin := filepath.Join(t.TempDir(), "aihub-test")
	build := exec.Command("go", "build", "-o", bin,
		"-ldflags", "-X github.com/silgrid/polyforge/internal/version.Version=v9.9.9", "./cmd/aihub")
	build.Dir = filepath.Join("..", "..")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("go build ./cmd/aihub failed: %v\n%s", err, out)
	}
	for _, spelling := range []string{"--version", "-version"} {
		t.Run(spelling, func(t *testing.T) {
			cmd := exec.Command(bin, spelling)
			out, err := cmd.Output()
			if err != nil {
				t.Fatalf("aihub %s failed: %v; it must exit 0 and print the version", spelling, err)
			}
			if string(out) != "v9.9.9\n" {
				t.Fatalf("aihub %s stdout = %q, want exactly %q", spelling, out, "v9.9.9\n")
			}
		})
	}
}
