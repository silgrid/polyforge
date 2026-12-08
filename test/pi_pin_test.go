// carries: .github/workflows/pf-ci.yml, .polyforge/Dockerfile.verify

package test

// pi_pin_test.go: the real pi the acceptance harness's production subagent
// lifecycle proof drives is installed at one exact release in two places,
// and they agree:
//
//   - .polyforge/Dockerfile.verify: the verify image's
//     `npm install -g @earendil-works/pi-coding-agent@<x.y.z>`;
//   - .github/workflows/pf-ci.yml: the full-bar job's install of the same
//     release, before the acceptance harness runs.
//
// Run (targeted): GOWORK=off go test ./test/ -run '^TestPiPins' -count=1

import (
	"os"
	"path/filepath"
	"regexp"
	"testing"
)

var (
	piPinInstall = regexp.MustCompile(`npm install -g @earendil-works/pi-coding-agent@(\S+)`)
	piPinExact   = regexp.MustCompile(`^\d+\.\d+\.\d+$`)
)

const piPinHarness = "GOWORK=off sh test/e2e-parallel.sh"

func TestPiPinsAgree(t *testing.T) {
	root := e2e344Root(t)
	dockerfile, err := os.ReadFile(filepath.Join(root, ".polyforge", "Dockerfile.verify"))
	if err != nil {
		t.Fatalf("the verify image's Dockerfile: %v", err)
	}
	pins := piPinInstall.FindAllSubmatch(dockerfile, -1)
	if len(pins) != 1 {
		t.Fatalf(".polyforge/Dockerfile.verify must install pi exactly once (`npm install -g @earendil-works/pi-coding-agent@<x.y.z>`), found %d", len(pins))
	}
	want := string(pins[0][1])
	if !piPinExact.MatchString(want) {
		t.Fatalf(".polyforge/Dockerfile.verify installs pi@%s: the pin is an exact release, never a range or a tag", want)
	}

	workflow, err := os.ReadFile(filepath.Join(root, ".github", "workflows", w375Workflow))
	if err != nil {
		t.Fatalf(".github/workflows/%s: %v", w375Workflow, err)
	}
	for _, m := range piPinInstall.FindAllSubmatch(workflow, -1) {
		if string(m[1]) != want {
			t.Errorf(".github/workflows/%s installs pi@%s, the verify image pi@%s", w375Workflow, m[1], want)
		}
	}

	job, ok := w375ReadWorkflow(t, root, w375Workflow).Jobs["full-bar"]
	if !ok {
		t.Fatalf("job full-bar is missing from .github/workflows/%s", w375Workflow)
	}
	install, harness := -1, -1
	for i, line := range w375Lines(job) {
		if piPinInstall.MatchString(line) {
			if install >= 0 {
				t.Fatalf("full-bar installs pi twice")
			}
			install = i
		}
		if line == piPinHarness {
			harness = i
		}
	}
	switch {
	case harness < 0:
		t.Fatalf("full-bar no longer runs %q; this test pins the pi that harness needs", piPinHarness)
	case install < 0:
		t.Fatalf("full-bar installs no pi@%s: the acceptance harness's production subagent lifecycle proof needs the real pi on PATH", want)
	case install > harness:
		t.Fatalf("full-bar installs pi after %q runs", piPinHarness)
	}
}
