package test

// v2_step_commands_test.go: the retired step commands as a machine may
// still have them — symlinks to pf an earlier tools/install.sh laid beside
// it (pf-verify, pf-run, pf-sync, pf-merge, pf-revert, pf-facts,
// pf-integrate and pf-gate, now the workflow's scripts). The pf under test
// has no argv[0] dispatch: a link of any name is pf itself.
//
// Run (targeted): GOWORK=off go test ./test/ -run '^TestV2StepCommands' -count=1

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// v2PfBinDir puts the pf under test (v1Bins: this tree's TS pf unless
// PF_UNDER_TEST names one) into a fresh bin dir and links the retired step
// commands (and a stranger) beside it, as an earlier tools/install.sh laid
// them out.
func v2PfBinDir(t *testing.T) string {
	t.Helper()
	bin := t.TempDir()
	if err := linkOrCopy(filepath.Join(v1Bins(t), "pf"), filepath.Join(bin, "pf")); err != nil {
		t.Fatalf("place the pf under test: %v", err)
	}
	// pf-verify, pf-run, pf-facts, pf-integrate and pf-gate: links a
	// machine installed before the changes that made them
	// workflow scripts — no step commands any more, so pf itself
	for _, name := range []string{"pf-run", "pf-verify", "pf-facts", "pf-integrate", "pf-gate", "pf-stranger"} {
		if err := os.Symlink("pf", filepath.Join(bin, name)); err != nil {
			t.Fatal(err)
		}
	}
	return bin
}

// v2RunLink runs the named link in dir with args and answers its stdout,
// stderr and exit code.
func v2RunLink(t *testing.T, bin, name, dir string, env []string, args ...string) (string, string, int) {
	t.Helper()
	c := exec.Command(filepath.Join(bin, name), args...)
	c.Dir = dir
	c.Env = append([]string{"PATH=" + os.Getenv("PATH"), "HOME=" + os.Getenv("HOME")}, env...)
	var out, errb strings.Builder
	c.Stdout, c.Stderr = &out, &errb
	err := c.Run()
	code := 0
	if ee, ok := err.(*exec.ExitError); ok {
		code = ee.ExitCode()
	} else if err != nil {
		t.Fatalf("%s: %v", name, err)
	}
	return out.String(), errb.String(), code
}

func TestV2StepCommandsDispatchByArgv0(t *testing.T) {
	bin := v2PfBinDir(t)
	capsule := t.TempDir()
	pins := filepath.Join(capsule, "pins.json")
	if err := os.MkdirAll(filepath.Join(capsule, "repos"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(pins, []byte(`{"heads": {}, "gated": []}`), 0o644); err != nil {
		t.Fatal(err)
	}
	// a stranger's link, and every retired command's (pf-verify, pf-run,
	// pf-facts, pf-integrate and pf-gate left for the workflow scripts
	// verify.py, run.py, facts.py, integrate.py and gate.py), is pf itself
	// (no argv[0] dispatch): the usage, exit 2, no result file
	for _, name := range []string{"pf-stranger", "pf-verify", "pf-run", "pf-facts", "pf-integrate", "pf-gate"} {
		out := filepath.Join("artifacts", name, "result.json")
		if _, errb, code := v2RunLink(t, bin, name, capsule, []string{"PF_ROUND=round-e2e"}, "--capsule", ".", "--pins", pins, "--out", out); code != 2 || !strings.Contains(errb, "pf") || strings.Contains(errb, "step command") {
			t.Fatalf("%s: exit %d, stderr %q", name, code, errb)
		}
		if _, err := os.Stat(filepath.Join(capsule, out)); !os.IsNotExist(err) {
			t.Fatalf("%s wrote a result file: %v", name, err)
		}
	}
	// and pf itself is untouched
	if out, _, code := v2RunLink(t, bin, "pf", capsule, nil, "--version"); code != 0 || strings.TrimSpace(out) == "" {
		t.Fatalf("pf --version: exit %d, %q", code, out)
	}
}
