// carries: packages/execution/src/guard/capsule.ts, packages/execution/src/guard/index.ts, packages/execution/src/gitops/*, test/gate_turns.mjs
package test

import (
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

func TestGateFailStraightToTerminalLandsFinalStateOnChain(t *testing.T) {
	inst := newV1Install(t)
	const reason = "Release precondition failed: default branch has no release procedure."
	checkTerminalChain(t, inst, reason, []map[string]any{
		{"do": "envelope", "id": "release", "outcome": "gate_failed", "output": map[string]string{"fail_reason": reason}},
	}, "release:fail")
}

func TestFinalGateFailAfterStepDoneLandsFinalStateOnChain(t *testing.T) {
	inst, _ := newV1InstallTaskRepo(t)
	const reason = "Release artifact check failed: the tag is absent from origin."
	checkTerminalChain(t, inst, reason, []map[string]any{
		{"do": "envelope", "id": "release", "outcome": "completed", "run": []string{`echo '{}' > artifacts/release-record.json`}, "output": map[string]string{"summary": "Released fixture v2.211.0"}},
		{"do": "envelope", "id": "verify", "outcome": "gate_failed", "ms": 3000, "output": map[string]string{"fail_reason": reason}},
	}, "release:done", "verify:fail")
}

func checkTerminalChain(t *testing.T, inst *v1Install, reason string, plan []map[string]any, want ...string) {
	t.Helper()
	wi := newConfirmedRelease(t, inst, "Audit a terminal gate failure", plan)
	d := gateProject(t, inst)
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
	// A previous successful step may already have published a valid but stale snapshot.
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
