package test

// govulncheck_pin_test.go: the repository pins the dependency-audit gate's
// scanner, govulncheck (golang.org/x/vuln/cmd/govulncheck), to one release,
// and every place that names a release agrees with base image B's pin.
//
//   - apps/workstation/kiri/base/Containerfile `ARG PF_GOVULNCHECK_VERSION=v<x.y.z>`:
//     the scanner B carries in /usr/local/bin (its selfcheck.sh asserts
//     `govulncheck -version`);
//   - every `govulncheck@v<x.y.z>` / `golang.org/x/vuln@v<x.y.z>` in a tracked
//     file: the install command pf doctor's `audit tools` row prints
//     (packages/pf-cli/src/verbs/doctor/host.ts), the gate's tool-missing hint
//     (workflows/_shared/scripts/audit-deps), docs/install.md, the skill's
//     doctor page, the verify image (.polyforge/Dockerfile.verify), CI
//     (.github/workflows/pf-ci.yml) and the tests asserting them.
//
// The places in mustName carry the pin today and must keep carrying it, so
// dropping one is caught as well as a stale one. conformance/golden/ is the Go
// pf's recorded output (history, not a pin) and is not read.
//
// Run (targeted): GOWORK=off go test ./test/ -run '^TestGovulncheckPin' -count=1

import (
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"testing"
)

var (
	govulnBasePin  = regexp.MustCompile(`(?m)^ARG PF_GOVULNCHECK_VERSION=(v\d+\.\d+\.\d+)$`)
	govulnNamed    = regexp.MustCompile(`(?:govulncheck|golang\.org/x/vuln)@(v\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)`)
	govulnMustName = []string{
		".github/workflows/pf-ci.yml",
		".polyforge/Dockerfile.verify",
		"docs/install.md",
		"packages/pf-cli/src/verbs/doctor/host.ts",
		"packages/pf-cli/test/verbs-doctor/host.test.ts",
		"skills/polyforge/verbs/doctor.md",
		"workflows/_shared/scripts/audit-deps",
	}
)

func TestGovulncheckPinsAgree(t *testing.T) {
	root, err := filepath.Abs("..")
	if err != nil {
		t.Fatal(err)
	}
	containerfile, err := os.ReadFile(filepath.Join(root, "apps", "workstation", "kiri", "base", "Containerfile"))
	if err != nil {
		t.Fatalf("base image B's Containerfile: %v", err)
	}
	pins := govulnBasePin.FindAllSubmatch(containerfile, -1)
	if len(pins) != 1 {
		t.Fatalf("apps/workstation/kiri/base/Containerfile must carry exactly one `ARG PF_GOVULNCHECK_VERSION=v<x.y.z>` (the scanner B carries), found %d", len(pins))
	}
	want := string(pins[0][1])

	ls := exec.Command("git", "-c", "core.quotePath=off", "ls-files", "-z")
	ls.Dir = root
	out, err := ls.Output()
	if err != nil {
		t.Fatalf("git ls-files: %v", err)
	}
	named := map[string]bool{}
	var stale []string
	for _, rel := range strings.Split(strings.TrimSuffix(string(out), "\x00"), "\x00") {
		if rel == "" || strings.HasPrefix(rel, "conformance/golden/") {
			continue
		}
		body, err := os.ReadFile(filepath.Join(root, rel))
		if err != nil {
			if os.IsNotExist(err) {
				continue // deleted in the work tree, not yet staged
			}
			t.Fatalf("%s: %v", rel, err)
		}
		lines := strings.Split(string(body), "\n")
		for i, line := range lines {
			for _, m := range govulnNamed.FindAllStringSubmatch(line, -1) {
				named[rel] = true
				if m[1] != want {
					stale = append(stale, rel+":"+strconv.Itoa(i+1)+": "+m[0])
				}
			}
		}
	}
	var missing []string
	for _, rel := range govulnMustName {
		if !named[rel] {
			missing = append(missing, rel)
		}
	}
	sort.Strings(stale)
	if len(stale) > 0 || len(missing) > 0 {
		t.Fatalf("base image B pins govulncheck %s; every other mention must name the same release\nnaming another one (%d):\n  %s\nnaming none, though they carry the pin (%d):\n  %s",
			want, len(stale), strings.Join(stale, "\n  "), len(missing), strings.Join(missing, "\n  "))
	}
}
