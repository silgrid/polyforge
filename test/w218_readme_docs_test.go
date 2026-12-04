package test

// polyforge#218 e2e, as polyforge#286 (dev.29) left it: the platform
// support matrix of docs/install.md. dev.29 removed the host-installed pf —
// the darwin builds, the native macOS run and the macOS Quickstart's
// machine registration (B6) with it (plan-arch §4.2) — so the matrix now
// states the Mac app on Apple silicon (arm64), a Linux amd64 remote host
// with Docker Compose v2, that no host-installed `pf` remains, and that
// native Windows is not supported; docs/quickstart-macos.md only records
// the removed path (its markers are TestW254QuickstartsMovedIntact's).
//
// The assertions are on the statements, not the wording: any line pairing
// the platform with its verdict matches.

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

var (
	w218ReMacAppleSilicon = regexp.MustCompile(`(?i)\bapple\s+silicon\s+\(arm64\)`)
	w218ReLinuxHost       = regexp.MustCompile(`(?i)\blinux\s+amd64\b.{0,80}?\bcompose\s+v2\b`)
	w218ReNoHostInstalled = regexp.MustCompile("(?i)\\bno\\s+host-installed\\s+`pf`")
	w218ReWindowsScope    = regexp.MustCompile(`(?i)\bwindows\b[^\n]*(\bout of scope\b|\bnot in scope\b|\bbeyond scope\b|\bnot supported\b|\bunsupported\b)`)
)

// w218Page answers one doc-set page's body and its
// whitespace-normalized form (polyforge#254 moved the platform matrix
// into docs/install.md and the macOS Quickstart into
// docs/quickstart-macos.md; the assertions follow the content).
func w218Page(t *testing.T, rel string) (string, string) {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", rel))
	if err != nil {
		t.Fatalf("read %s: %v", rel, err)
	}
	body := string(raw)
	norm := regexp.MustCompile(`\s+`).ReplaceAllString(body, " ")
	return body, norm
}

// TestW218ReadmePlatformMatrix: docs/install.md MUST state the platform
// support matrix — the Mac app on Apple silicon (arm64), a Linux amd64
// remote host with Docker Compose v2, no host-installed pf (dev.29), and
// native Windows not supported.
func TestW218ReadmePlatformMatrix(t *testing.T) {
	body, norm := w218Page(t, filepath.Join("docs", "install.md"))
	var missing []string
	for _, c := range []struct {
		name string
		ok   bool
	}{
		{"the Mac app on Apple silicon (arm64)", w218ReMacAppleSilicon.MatchString(norm)},
		{"a Linux amd64 remote host with Docker Compose v2", w218ReLinuxHost.MatchString(norm)},
		{"no host-installed pf any more", w218ReNoHostInstalled.MatchString(norm)},
		{"native Windows is not supported", w218ReWindowsScope.MatchString(body)},
	} {
		if !c.ok {
			missing = append(missing, c.name)
		}
	}
	if len(missing) > 0 {
		t.Fatalf("docs/install.md must state the platform support matrix (the Mac app on Apple silicon, a Linux amd64 host with Compose v2, no host-installed pf, native Windows not supported); missing statements: %s", strings.Join(missing, "; "))
	}
}
