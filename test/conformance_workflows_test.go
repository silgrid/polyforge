// carries: workflows/*, apps/pf/src/verbs/workflows/*, packages/workflow/src/*, packages/contract/src/lane.ts

package test

import (
	"bytes"
	"encoding/json"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func workflowsJSON(t *testing.T, verb, dir string, want int, target any) {
	t.Helper()
	cmd := exec.Command(filepath.Join(v1Bins(t), "pf"), "--config", hermeticConfigPath(t), "--json", "workflows", verb, dir)
	cmd.Dir = v1Root(t)
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	err := cmd.Run()
	if cmd.ProcessState == nil || cmd.ProcessState.ExitCode() != want {
		t.Fatalf("%s %s: %v, expected exit %d: %s %s", verb, dir, err, want, stdout.String(), stderr.String())
	}
	diagnostic := ""
	if want != 0 {
		diagnostic = "pf: workflows validate: lanes with contract errors — see the report above\n"
	}
	if stderr.String() != diagnostic {
		t.Fatalf("%s: stderr %q, want %q", verb, stderr.String(), diagnostic)
	}
	if err := json.Unmarshal(stdout.Bytes(), target); err != nil {
		t.Fatalf("%s: %v: %s", verb, err, stdout.String())
	}
}

func validateLane(t *testing.T, dir, defect string) {
	t.Helper()
	var got struct {
		Format int
		OK     bool
		Lanes  []struct {
			Name, Dir string
			Errors    []string
			OK        bool
		}
	}
	code := 0
	if defect != "" {
		code = 1
	}
	workflowsJSON(t, "validate", dir, code, &got)
	if got.Format != 1 || got.OK != (code == 0) || len(got.Lanes) != 1 {
		t.Fatalf("validate: %+v", got)
	}
	lane := got.Lanes[0]
	if lane.Dir != dir || lane.Name != filepath.Base(dir) || lane.OK != got.OK || len(lane.Errors) != code || !strings.Contains(strings.Join(lane.Errors, "\n"), defect) {
		t.Fatalf("expected %q for %s: %+v", defect, dir, lane)
	}
}
