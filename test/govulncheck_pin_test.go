package test

// govulncheck_pin_test.go: the repository pins the dependency-audit gate's
// scanner, govulncheck (golang.org/x/vuln/cmd/govulncheck), to one release,
// and every place that names a release agrees with the verify image's pin.
//
//   - .polyforge/Dockerfile.verify `go install …/govulncheck@v<x.y.z>`: the
//     scanner the full gate runs in its container (the local gate's
//     AU.govulncheck-pin reads it there); a host's image carries none;
//   - every `govulncheck@v<x.y.z>` / `golang.org/x/vuln@v<x.y.z>` in a tracked
//     file: the install command pf doctor's `audit tools` row prints
//     (packages/pf-cli/src/verbs/doctor/host.ts), the gate's tool-missing hint
//     (workflows/_shared/scripts/audit-deps), docs/install.md, the skill's
//     doctor page and the tests asserting them.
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
	govulnVerifyPin = regexp.MustCompile(`(?m)^\s*go install golang\.org/x/vuln/cmd/govulncheck@(v\d+\.\d+\.\d+) `)
	govulnNamed     = regexp.MustCompile(`(?:govulncheck|golang\.org/x/vuln)@(v\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)`)
	govulnMustName  = []string{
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
	dockerfile, err := os.ReadFile(filepath.Join(root, ".polyforge", "Dockerfile.verify"))
	if err != nil {
		t.Fatalf("the verify image's Dockerfile: %v", err)
	}
	pins := govulnVerifyPin.FindAllSubmatch(dockerfile, -1)
	if len(pins) != 1 {
		t.Fatalf(".polyforge/Dockerfile.verify must carry exactly one `go install golang.org/x/vuln/cmd/govulncheck@v<x.y.z>` (the gate's scanner), found %d", len(pins))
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
		t.Fatalf("the verify image pins govulncheck %s; every other mention must name the same release\nnaming another one (%d):\n  %s\nnaming none, though they carry the pin (%d):\n  %s",
			want, len(stale), strings.Join(stale, "\n  "), len(missing), strings.Join(missing, "\n  "))
	}
}
