package test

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
		"packages/host/src/verbs/doctor/host.ts",
		"packages/host/test/verbs-doctor/host.test.ts",
		"skills/polyforge/verbs/doctor.md",
		"tools/audit-deps",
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
				continue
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
