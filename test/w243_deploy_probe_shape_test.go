package test

import (
	"strings"
	"testing"
)

// Layout "junk" is a container whose /aihub prints a usage error ending in "directory": the probe takes only a
// word shaped like a release tag.
func TestProbeReadFailureCarriesRawOutput(t *testing.T) {
	d := newDeployWorld(t, "v2.2.1")
	d.setRunningLayout("junk")
	d.release("v2.2.1", true, digOld, digOld)
	d.release("v2.3.0", true, digNew, digNew)
	out, err := d.run("", "v2.3.0", "--confirm", "v2.3.0")
	if err == nil {
		t.Fatalf("deploy must fail when the running version cannot be read\n%s", out)
	}
	for _, want := range []string{
		"FAILED at step 0",
		"could not read the running version",
		`dk exec aihub /aihub -version -> "Usage of aihub:   -data-dir directory"`,
	} {
		if !strings.Contains(out, want) {
			t.Errorf("output lacks %q\n%s", want, out)
		}
	}
	for _, bad := range []string{"version directory", `"directory" is not a release tag`} {
		if strings.Contains(out, bad) {
			t.Errorf("output presents the usage error's last word as a version (%q)\n%s", bad, out)
		}
	}
	d.assertNothingMutated("v2.2.1")
}

func TestOldAihubLayoutPreflight(t *testing.T) {
	d := newDeployWorld(t, "v2.2.1")
	d.setRunningLayout("aihub")
	d.release("v2.2.1", true, digOld, digOld)
	d.release("v2.3.0", true, digNew, digNew)
	out, err := d.run("", "v2.3.0", "--dry-run", "--confirm", "v2.3.0")
	if err != nil {
		t.Fatalf("dry-run failed: %v\n%s", err, out)
	}
	for _, want := range []string{
		"container: running, version v2.2.1 (/aihub -version) -> v2.3.0",
		"dry-run: steps 0-1 ran read-only",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("output lacks %q\n%s", want, out)
		}
	}
	d.assertNothingMutated("v2.2.1")
}
