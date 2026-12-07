// carries: tools/review-firstpass, test/pf361_review_firstpass_metrics_test.go

package test

// The --metrics block of tools/review-firstpass end to end: a session run's
// ledgers (agents.tsv, a gate log, a sub-agent transcript) and a capsule's
// stamped hand-off read in one process, each source in its own block. The
// expected values are hand-derived from the fixture below.

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func pf361Write(t *testing.T, path, text string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
		t.Fatal(err)
	}
}

func pf361Run(t *testing.T, args ...string) (string, int) {
	t.Helper()
	cmd := exec.Command("python3", append([]string{"-I", filepath.Join(v1Root(t), "tools", "review-firstpass")}, args...)...)
	out, err := cmd.CombinedOutput()
	code := 0
	if ee, ok := err.(*exec.ExitError); ok {
		code = ee.ExitCode()
	} else if err != nil {
		t.Fatalf("review-firstpass: %v", err)
	}
	return string(out), code
}

func TestPF361ReviewFirstpassMetricsBlock(t *testing.T) {
	root := t.TempDir()
	run := filepath.Join(root, "run")
	pf361Write(t, filepath.Join(run, "agents.tsv"),
		"agent\tlane\tticket\tkind\tdispatched_utc\tbase\tstatus\n"+
			"a1\tALPHA\t#10\tdev\t2026-12-06T09:00Z\tb\tmerged x\n"+
			"a2\tREVIEW-ALPHA\t#10\treview\t2026-12-06T10:00Z\tb\tdone(可合入,0)\n")
	pf361Write(t, filepath.Join(run, "gates", "logs", "20261206T180000Z-G2-batch", "summary.txt"), "G2 rc=1 | g2-dev 1\n")
	pf361Write(t, filepath.Join(root, "tr", "agent-a1.jsonl"),
		`{"type":"assistant","timestamp":"2026-12-06T09:00:00Z","message":{"id":"m1","usage":{"input_tokens":3,"cache_read_input_tokens":40,"cache_creation_input_tokens":5,"output_tokens":2}}}`+"\n"+
			`{"type":"assistant","timestamp":"2026-12-06T09:20:00Z","message":{"id":"m1","usage":{"input_tokens":3,"cache_read_input_tokens":40,"cache_creation_input_tokens":5,"output_tokens":2}}}`+"\n")
	caps := filepath.Join(root, "caps")
	pf361Write(t, filepath.Join(caps, "c1", "capsule.json"), `{"work_item_id":"wi_1","created_at":"2026-12-10T00:00:00Z"}`)
	pf361Write(t, filepath.Join(caps, "c1", "artifacts", "handoff.md"), "# 交接\n\n---\n\n## review · 第 1 轮\n\n"+
		"| 项 | 值 |\n|---|---|\n| 步骤 | review |\n| 轮次 | 1 |\n| 耗时 | 3m0s |\n| 模型 | m |\n| 状态 | done |\n"+
		"| Token 用量 | 输入 1，缓存读 2，缓存写 3，输出 4，上下文峰值 6 |\n")

	plain, code := pf361Run(t, caps)
	if code != 0 || strings.Contains(plain, "process metrics") {
		t.Fatalf("without --metrics: exit %d\n%s", code, plain)
	}
	out, code := pf361Run(t, caps, "--metrics", "--session-run", run, "--transcripts", filepath.Join(root, "tr"),
		"--freeze-at", "2026-12-06T17:00Z")
	if code != 0 {
		t.Fatalf("exit %d\n%s", code, out)
	}
	if !strings.HasPrefix(out, plain) {
		t.Fatalf("the capsule report changed under --metrics:\n%s", out)
	}
	for _, want := range []string{
		"== process metrics: capsules (caps), 1 runs",
		"| 1 | first-pass merge rate | 1/1 (100%) | 1 |  | yes |",
		"| wi_1 | 1 | 2 | 3 | 4 | 10 | - |  |",
		"== process metrics: session run (run)",
		"| 1 | first-pass merge rate | 1/1 (100%) | 1 |  | yes |",
		"| 10 | L2 red rate | 1/1 (100%) | 1 |  | no (per gate run, not per batch) |",
		"| 13 | reds found after the freeze | 1 (G2 1) | 1 |  | no |",
		"| #10 | 3 | 40 | 5 | 2 | 50 | partial: 1 of 2 agents without a transcript (a2) |",
		"| dev | 1 | 20 | 20 | 20 |",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("output lacks %q", want)
		}
	}
	if t.Failed() {
		t.Logf("output:\n%s", out)
	}
	// the run summary shape's own example, read as a summaries directory
	example, err := os.ReadFile(filepath.Join(v1Root(t), "conformance", "tables", "run-summary.example.json"))
	if err != nil {
		t.Fatal(err)
	}
	pf361Write(t, filepath.Join(root, "sums", "example.json"), string(example))
	sums, code := pf361Run(t, "--metrics", "--summaries", filepath.Join(root, "sums"))
	if code != 0 || !strings.Contains(sums, "| 1 | first-pass merge rate | 0/1 (0%) | 1 |  | yes |") ||
		!strings.Contains(sums, "| 3 | fix-up rate | 0/1 (0%); fixup runs 1, done 1 | 1 |  | no |") {
		t.Errorf("--summaries over the conformance example: exit %d\n%s", code, sums)
	}
	if _, code := pf361Run(t, "--metrics"); code != 2 {
		t.Errorf("--metrics with no source: exit %d, want 2", code)
	}
}
