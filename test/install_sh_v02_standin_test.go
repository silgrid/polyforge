// carries: tools/install.sh
package test

// tools/install.sh on main is a stand-in: v0.2 machines and Pi Web still
// fetch it from main, so it downloads the v0.2 installer from release/v0.2
// and runs it with the caller's arguments, environment and stdin, passing
// its exit status back. A stub curl on PATH serves a recording installer;
// nothing reaches the network.

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

const standinURL = "https://raw.githubusercontent.com/silgrid/polyforge/refs/heads/release/v0.2/tools/install.sh"

type standinWorld struct {
	dir, shim, bin string
}

func newStandinWorld(t *testing.T, curlExit int) *standinWorld {
	t.Helper()
	w := &standinWorld{dir: t.TempDir(), shim: filepath.Join(v1Root(t), "tools", "install.sh")}
	w.bin = filepath.Join(w.dir, "bin")
	if err := os.MkdirAll(w.bin, 0o755); err != nil {
		t.Fatal(err)
	}
	// the served installer records its argv, one env entry and its stdin,
	// then exits 3 (the v0.2 installer's "refused" status) so the pass-back
	// of a non-zero status is visible
	installer := "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$W/argv\"\nprintf '%s' \"$PF_INSTALL_REPO\" > \"$W/env\"\ncat > \"$W/stdin\"\necho v02-installer-ran\nexit 3\n"
	if err := os.WriteFile(filepath.Join(w.dir, "served.sh"), []byte(installer), 0o644); err != nil {
		t.Fatal(err)
	}
	curl := "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$W/curl-argv\"\n"
	if curlExit != 0 {
		curl += "exit " + strconv.Itoa(curlExit) + "\n"
	} else {
		curl += "out=''\nwhile [ $# -gt 0 ]; do if [ \"$1\" = -o ]; then out=$2; shift; fi; shift; done\ncp \"$W/served.sh\" \"$out\"\n"
	}
	if err := os.WriteFile(filepath.Join(w.bin, "curl"), []byte(curl), 0o755); err != nil {
		t.Fatal(err)
	}
	return w
}

// run starts bash with args (the stand-in as a file, or `-s` reading it
// from stdin) in an environment of its own, never the test's.
func (w *standinWorld) run(t *testing.T, stdin string, args ...string) (string, string, int) {
	t.Helper()
	bash, err := exec.LookPath("bash")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, bash, args...)
	cmd.Dir = w.dir
	cmd.Env = []string{"PATH=" + w.bin + ":/usr/bin:/bin", "HOME=" + w.dir, "TMPDIR=" + w.dir, "W=" + w.dir, "PF_INSTALL_REPO=example/channel", "LANG=C.UTF-8"}
	cmd.Stdin = strings.NewReader(stdin)
	var out, errb strings.Builder
	cmd.Stdout, cmd.Stderr = &out, &errb
	err = cmd.Run()
	return out.String(), errb.String(), exitCode(err)
}

func (w *standinWorld) read(t *testing.T, name string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(w.dir, name))
	if err != nil {
		t.Fatalf("%s: %v", name, err)
	}
	return string(b)
}

func (w *standinWorld) checkFetch(t *testing.T) {
	t.Helper()
	if got := w.read(t, "curl-argv"); !strings.Contains(got, "\n"+standinURL+"\n") {
		t.Fatalf("the stand-in must fetch %s; curl argv:\n%s", standinURL, got)
	}
}

func readStandin(t *testing.T, w *standinWorld) string {
	t.Helper()
	b, err := os.ReadFile(w.shim)
	if err != nil {
		t.Fatalf("tools/install.sh must exist on main as the v0.2 stand-in: %v", err)
	}
	return string(b)
}

// TestInstallShStandinRunsReleaseV02Installer: run as a file, the stand-in
// fetches release/v0.2's installer, hands it the arguments and the
// environment unchanged, and exits with its status; its first line says
// where the v0.2 installer went.
func TestInstallShStandinRunsReleaseV02Installer(t *testing.T) {
	w := newStandinWorld(t, 0)
	readStandin(t, w)
	out, errOut, code := w.run(t, "", w.shim, "--with-pi-web", "KEY-EXAMPLE", "aihub.example")
	if code != 3 {
		t.Fatalf("exit %d, want the installer's 3\nstdout:\n%s\nstderr:\n%s", code, out, errOut)
	}
	w.checkFetch(t)
	if got := w.read(t, "argv"); got != "--with-pi-web\nKEY-EXAMPLE\naihub.example\n" {
		t.Fatalf("installer argv %q", got)
	}
	if got := w.read(t, "env"); got != "example/channel" {
		t.Fatalf("installer saw PF_INSTALL_REPO=%q", got)
	}
	if first, _, _ := strings.Cut(errOut, "\n"); !strings.Contains(first, "v0.2 安装脚本已移到 release/v0.2") {
		t.Fatalf("the first line must say where the v0.2 installer went; stderr:\n%s", errOut)
	}
	if !strings.Contains(out, "v02-installer-ran") {
		t.Fatalf("installer output missing:\n%s", out)
	}
}

// TestInstallShStandinPipedLikeTheDocumentedCommand: `curl … | bash -s --
// <key> <host>` reads the stand-in from stdin; the installer gets the
// arguments and an empty stdin, never the rest of the script.
func TestInstallShStandinPipedLikeTheDocumentedCommand(t *testing.T) {
	w := newStandinWorld(t, 0)
	src := readStandin(t, w)
	out, errOut, code := w.run(t, src, "-s", "--", "KEY-EXAMPLE", "aihub.example")
	if code != 3 {
		t.Fatalf("exit %d\nstdout:\n%s\nstderr:\n%s", code, out, errOut)
	}
	w.checkFetch(t)
	if got := w.read(t, "argv"); got != "KEY-EXAMPLE\naihub.example\n" {
		t.Fatalf("installer argv %q", got)
	}
	if got := w.read(t, "stdin"); got != "" {
		t.Fatalf("the installer's stdin must be empty under bash -s, got %q", got)
	}
}

// TestInstallShStandinPassesTheStdinKey: Pi Web runs a downloaded copy as
// `bash install.sh - <host>` with the key on stdin; the key reaches the
// installer's stdin, not any argv.
func TestInstallShStandinPassesTheStdinKey(t *testing.T) {
	w := newStandinWorld(t, 0)
	readStandin(t, w)
	_, errOut, code := w.run(t, "STDIN-ONLY-EXAMPLE\n", w.shim, "-", "aihub.example")
	if code != 3 {
		t.Fatalf("exit %d\n%s", code, errOut)
	}
	if got := w.read(t, "stdin"); got != "STDIN-ONLY-EXAMPLE\n" {
		t.Fatalf("installer stdin %q", got)
	}
	if got := w.read(t, "argv"); got != "-\naihub.example\n" {
		t.Fatalf("installer argv %q", got)
	}
	if strings.Contains(w.read(t, "curl-argv"), "STDIN-ONLY-EXAMPLE") {
		t.Fatal("the stdin key reached curl's argv")
	}
}

// TestInstallShStandinDownloadFailureRunsNothing: a failed download exits
// non-zero, names the URL and runs no installer.
func TestInstallShStandinDownloadFailureRunsNothing(t *testing.T) {
	w := newStandinWorld(t, 7)
	readStandin(t, w)
	_, errOut, code := w.run(t, "", w.shim, "KEY-EXAMPLE")
	if code != 1 {
		t.Fatalf("exit %d, want 1\n%s", code, errOut)
	}
	if !strings.Contains(errOut, "cannot download "+standinURL) {
		t.Fatalf("stderr must name the URL:\n%s", errOut)
	}
	if _, err := os.Stat(filepath.Join(w.dir, "argv")); err == nil {
		t.Fatal("an installer ran after a failed download")
	}
}
