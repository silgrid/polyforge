package test

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func w115Write(t *testing.T, dir string, files map[string]string) {
	t.Helper()
	for rel, body := range files {
		p := filepath.Join(dir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

func TestUnitLineRunsUnderAnOuterGoWork(t *testing.T) {
	if _, err := exec.LookPath("go"); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(filepath.Join(v1Root(t), "tools", "gate", "groups.tsv"))
	if err != nil {
		t.Fatal(err)
	}
	var line string
	for _, l := range strings.Split(string(raw), "\n") {
		f := strings.Split(l, "\t")
		if len(f) == 6 && f[0] == "item" && f[1] == "G0" && f[2] == "go-units" {
			line = f[5]
		}
	}
	if line == "" {
		t.Fatal("the gate table declares no go-units line")
	}
	root := t.TempDir()
	w115Write(t, root, map[string]string{
		"go.work":              "go 1.21\n\nuse ./other\n",
		"other/go.mod":         "module example.invalid/other\n\ngo 1.21\n",
		"app/go.mod":           "module example.invalid/w115ws\n\ngo 1.21\n",
		"app/a/a.go":           "package a\n\n// A answers.\nfunc A() int { return 1 }\n",
		"app/a/a_test.go":      "package a\n\nimport \"testing\"\n\nfunc TestA(t *testing.T) {\n\tif A() != 1 {\n\t\tt.Fatal(\"A\")\n\t}\n}\n",
		"app/test/e2e_test.go": "package test\n\nimport \"testing\"\n\nfunc TestHarnessOnly(t *testing.T) { t.Fatal(\"the unit line must not run the harness package\") }\n",
	})
	run := func(cmd string) (string, error) {
		c := exec.Command("bash", "-c", cmd)
		c.Dir = filepath.Join(root, "app")
		c.Env = append(os.Environ(), "GOWORK=")
		out, err := c.CombinedOutput()
		return string(out), err
	}
	out, err := run(line)
	if err != nil || !strings.Contains(out, "ok  \texample.invalid/w115ws/a") || strings.Contains(out, "setup failed") {
		t.Fatalf("the declared unit line fails under an outer go.work: %v\n%s", err, out)
	}
	// the control: without the inner GOWORK=off the same line breaks here
	if out, err := run(strings.Replace(line, "$(GOWORK=off go list", "$(go list", 1)); err == nil {
		t.Errorf("control: the line without the inner GOWORK=off unexpectedly passed:\n%s", out)
	}
}

// TestRealHarnessE2ESkip drives the REAL test/e2e-parallel.sh: an
// E2E_SKIP-excluded test does not run and the ok trailer counts it; an
// invalid extended regexp is refused before anything builds.
func TestRealHarnessE2ESkip(t *testing.T) {
	script := filepath.Join(v1Root(t), "test", "e2e-parallel.sh")
	run := func(env ...string) (string, error) {
		c := exec.Command("sh", script)
		c.Env = append(os.Environ(), env...)
		out, err := c.CombinedOutput()
		return string(out), err
	}
	out, err := run("E2E_SKIP=(")
	if err == nil || !strings.Contains(out, "E2E_SKIP is not a valid extended regexp") {
		t.Fatalf("an invalid E2E_SKIP must be refused: %v\n%s", err, out)
	}
	out, err = run("E2E_JOBS=1", "E2E_RUN=^Test(UnitLineRunsUnderAnOuterGoWork|EndToEndFixturesCarryDistinctBases)$",
		"E2E_SKIP=^(TestEndToEndFixturesCarryDistinctBases)$")
	if err != nil || !strings.Contains(out, "ok\te2e\t1 tests (0 skipped, 1 excluded by E2E_SKIP)") {
		t.Fatalf("E2E_SKIP run: %v\n%s", err, out)
	}
}
