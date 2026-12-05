// carries: workflows/develop/*, workflows/epic/*, workflows/integrate/*, workflows/micro/*, workflows/release/*, internal/common/workflow/testdata/bad/*

package test

// conformance_workflows_test.go (polyforge#286 dev.28, PFTS plan-test R3 ①
// and the G2 workflow goldens): the workflow faces of the pf under test,
// held to the Go dev.28 output recorded under conformance/golden/workflows/:
//
//   - simulate/<lane>.json — `pf --json workflows simulate workflows/<lane>
//     --auto` for the five shipped lanes (the generated scenarios run
//     through the real driver over stub steps: 40 scenarios, every
//     timeline event);
//   - show/<lane>.json — `pf --json workflows show workflows/<lane>`;
//   - validate/<fixture>.json — `pf --json workflows validate <fixture>`
//     for every contract-defect fixture of
//     internal/common/workflow/testdata/bad (wfc-*).
//
// Each golden is {argv, exit, stdout, stderr} with the repository root
// written <repo>; the comparison is byte-exact. PF_WRITE_CONFORMANCE=1
// rewrites the goldens from the pf under test (the dev.28 recording; see
// conformance/scripts/record-conformance.sh).

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

// conformanceGolden is one recorded pf invocation.
type conformanceGolden struct {
	Argv   []string `json:"argv"`
	Exit   int      `json:"exit"`
	Stdout string   `json:"stdout"`
	Stderr string   `json:"stderr"`
}

// shippedLanes are the lanes the release ships (workflows/<lane>).
var shippedLanes = []string{"develop", "epic", "integrate", "micro", "release"}

// runConformance runs the pf under test with args from the repository
// root (hermetic config, no daemon) and answers its normalized record.
func runConformance(t *testing.T, args ...string) conformanceGolden {
	t.Helper()
	root := v1Root(t)
	pf := filepath.Join(v1Bins(t), "pf")
	cmd := exec.Command(pf, append([]string{"--config", hermeticConfigPath(t)}, args...)...)
	cmd.Dir = root
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	code := 0
	if err := cmd.Run(); err != nil {
		ee, ok := err.(*exec.ExitError)
		if !ok {
			t.Fatalf("pf %v: %v", args, err)
		}
		code = ee.ExitCode()
	}
	norm := func(s string) string { return strings.ReplaceAll(s, root, "<repo>") }
	return conformanceGolden{Argv: args, Exit: code, Stdout: norm(stdout.String()), Stderr: norm(stderr.String())}
}

// checkConformance compares got with golden rel (under
// conformance/golden/), or writes it under PF_WRITE_CONFORMANCE=1.
func checkConformance(t *testing.T, rel string, got conformanceGolden) {
	t.Helper()
	path := filepath.Join(v1Root(t), "conformance", "golden", filepath.FromSlash(rel))
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(got); err != nil {
		t.Fatal(err)
	}
	if os.Getenv("PF_WRITE_CONFORMANCE") == "1" {
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, buf.Bytes(), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("golden %s: %v (PF_WRITE_CONFORMANCE=1 records it from the pf under test)", rel, err)
	}
	var want conformanceGolden
	if err := json.Unmarshal(raw, &want); err != nil {
		t.Fatalf("golden %s: %v", rel, err)
	}
	if got.Exit != want.Exit {
		t.Errorf("pf %v: exit %d, golden %s says %d", got.Argv, got.Exit, rel, want.Exit)
	}
	if got.Stdout != want.Stdout {
		t.Errorf("pf %v: stdout differs from golden %s at byte %d:\n got %s\nwant %s", got.Argv, rel, firstDiff(got.Stdout, want.Stdout),
			excerpt(got.Stdout, firstDiff(got.Stdout, want.Stdout)), excerpt(want.Stdout, firstDiff(got.Stdout, want.Stdout)))
	}
	if got.Stderr != want.Stderr {
		t.Errorf("pf %v: stderr %q, golden %s says %q", got.Argv, got.Stderr, rel, want.Stderr)
	}
}

func firstDiff(a, b string) int {
	n := len(a)
	if len(b) < n {
		n = len(b)
	}
	for i := 0; i < n; i++ {
		if a[i] != b[i] {
			return i
		}
	}
	return n
}

func excerpt(s string, at int) string {
	lo, hi := at-120, at+120
	if lo < 0 {
		lo = 0
	}
	if hi > len(s) {
		hi = len(s)
	}
	return s[lo:hi]
}

func TestConformanceWorkflowSimulateAuto(t *testing.T) {
	for _, lane := range shippedLanes {
		t.Run(lane, func(t *testing.T) {
			checkConformance(t, "workflows/simulate/"+lane+".json",
				runConformance(t, "--json", "workflows", "simulate", "workflows/"+lane, "--auto"))
		})
	}
}

func TestConformanceWorkflowShow(t *testing.T) {
	for _, lane := range shippedLanes {
		t.Run(lane, func(t *testing.T) {
			checkConformance(t, "workflows/show/"+lane+".json",
				runConformance(t, "--json", "workflows", "show", "workflows/"+lane))
		})
	}
}

func TestConformanceWorkflowValidateDefects(t *testing.T) {
	bad := filepath.Join("internal", "common", "workflow", "testdata", "bad")
	ents, err := os.ReadDir(filepath.Join(v1Root(t), bad))
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, e := range ents {
		if e.IsDir() && strings.HasPrefix(e.Name(), "wfc-") {
			names = append(names, e.Name())
		}
	}
	sort.Strings(names)
	if len(names) < 29 {
		t.Fatalf("only %d wfc-* fixtures under %s", len(names), bad)
	}
	for _, name := range names {
		t.Run(name, func(t *testing.T) {
			checkConformance(t, "workflows/validate/"+name+".json",
				runConformance(t, "--json", "workflows", "validate", filepath.ToSlash(filepath.Join(bad, name))))
		})
	}
}
