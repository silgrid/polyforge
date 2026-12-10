// carries: .polyforge/Dockerfile.verify, tools/gate/groups.tsv, tools/gate/lib/pin.sh

package test

// pi_pin_test.go: the real pi the acceptance harness's production subagent
// lifecycle proof drives is pinned at one exact release, in one place —
// .polyforge/Dockerfile.verify's `npm install -g
// @earendil-works/pi-coding-agent@<x.y.z>` — and the local gate checks the
// gate host's pi against that pin (tools/gate/lib/pin.sh pi, the G2.pi-pin
// item) before its acceptance harness runs (G2.e2e).
//
// Run (targeted): GOWORK=off go test ./test/ -run '^TestPiPins' -count=1

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

var (
	piPinInstall = regexp.MustCompile(`npm install -g @earendil-works/pi-coding-agent@(\S+)`)
	piPinExact   = regexp.MustCompile(`^\d+\.\d+\.\d+$`)
)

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
	if want := string(pins[0][1]); !piPinExact.MatchString(want) {
		t.Fatalf(".polyforge/Dockerfile.verify installs pi@%s: the pin is an exact release, never a range or a tag", want)
	}
	pin, err := os.ReadFile(filepath.Join(root, "tools", "gate", "lib", "pin.sh"))
	if err != nil {
		t.Fatalf("tools/gate/lib/pin.sh: %v", err)
	}
	if !strings.Contains(string(pin), ".polyforge/Dockerfile.verify") || !strings.Contains(string(pin), "pi-coding-agent@") {
		t.Fatalf("tools/gate/lib/pin.sh must read pi's pin from .polyforge/Dockerfile.verify")
	}
	groups, err := os.ReadFile(filepath.Join(root, "tools", "gate", "groups.tsv"))
	if err != nil {
		t.Fatalf("tools/gate/groups.tsv: %v", err)
	}
	g := string(groups)
	pinAt, e2eAt := strings.Index(g, "item\tG2\tpi-pin\t"), strings.Index(g, "item\tG2\te2e\t")
	switch {
	case pinAt < 0 || !strings.Contains(g, "bash tools/gate/lib/pin.sh pi\n"):
		t.Fatalf("the gate's G2 does not check pi's pin (bash tools/gate/lib/pin.sh pi)")
	case e2eAt < 0 || pinAt > e2eAt:
		t.Fatalf("the gate's G2 must check pi's pin before its acceptance harness (G2.e2e) runs")
	}
}
