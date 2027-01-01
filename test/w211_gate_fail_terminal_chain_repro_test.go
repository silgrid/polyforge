// carries: packages/execution/src/guard/capsule.ts, packages/execution/src/guard/index.ts, packages/workflow/src/engine/guard.ts, packages/execution/src/gitops/*, test/gate_turns.mjs
package test

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const terminalGateLaneMD = `---
format: 1
lane: gate-check
summary: test terminal gate failure
acceptance: none
steps:
  - id: fix
    run: session
    brief: steps/fix.md
---
# gate-check

Run fix and fail on gate error.
`

func writeTerminalGateLane(t *testing.T, d *v1Daemon) {
	t.Helper()
	dir := filepath.Join(customWorkflows(d), "gate-check")
	if err := os.MkdirAll(filepath.Join(dir, "steps"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "LANE.md"), []byte(terminalGateLaneMD), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "steps", "fix.md"), []byte("Run fix.\n"), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestGateFailStraightToTerminalLandsFinalStateOnChain(t *testing.T) {
	inst := newV1Install(t)
	const reason = "Gate precondition failed: required script missing."
	checkTerminalChain(t, inst, reason, []map[string]any{
		{"do": "envelope", "id": "fix", "outcome": "gate_failed", "output": map[string]string{"fail_reason": reason}},
	}, "fix:fail")
}

func checkTerminalChain(t *testing.T, inst *v1Install, reason string, plan []map[string]any, want ...string) {
	t.Helper()
	d := gateProject(t, inst)
	writeTerminalGateLane(t, d)
	wi := newWIWithBundle(t, inst, "Audit a terminal gate failure", "gate-check", plan)
	dir := submitGatePlan(t, d, wi)
	inst.waitWIStatus(t, wi, "failed", 90*time.Second)
	d.settleClose(wi)
	hs := checkGateRun(t, dir, "fail", 0, want...)
	last := hs[len(hs)-1]
	r := gateRun(t, dir)
	if r.Step != last.Step || last.Body != reason || !strings.Contains(gateRead(t, dir, "handoff.md"), reason) {
		t.Fatalf("wrong final step or verdict: %s %+v", r.Step, last)
	}
	bare := inst.bareRepo(wi)
	for _, file := range []string{"run.json", "ledger.jsonl", "handoffs.jsonl", "handoff.md"} {
		local := gateRead(t, dir, file)
		remote, err := gitShow(t, bare, "refs/heads/main:"+file)
		if err != nil || remote != local {
			t.Errorf("final %s differs on the chain (want seq %d): %v", file, r.Seq, err)
		}
	}
	for _, h := range hs {
		remote, err := gitShow(t, bare, "refs/heads/main:session/"+h.Session+".jsonl")
		if err != nil || strings.TrimSpace(remote) == "" {
			t.Errorf("missing transcript of %s (%s): %v", h.Step, h.Session, err)
		}
	}
}

func gitShow(t *testing.T, bare, revPath string) (string, error) {
	t.Helper()
	cmd := exec.Command("git", "--git-dir", bare, "show", revPath)
	cmd.Env = append(os.Environ(),
		"GIT_AUTHOR_NAME=pf-e2e", "GIT_AUTHOR_EMAIL=pf-e2e@invalid",
		"GIT_COMMITTER_NAME=pf-e2e", "GIT_COMMITTER_EMAIL=pf-e2e@invalid",
	)
	out, err := cmd.CombinedOutput()
	return string(out), err
}
