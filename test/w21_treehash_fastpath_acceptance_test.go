// carries: packages/execution/src/guard/*, packages/execution/src/tools/commands.ts, packages/session/index.ts, test/fakepi/project.go
package test

import (
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Stamp the real task tree through the evidence tool before each interruption.
// The run ledger identifies the interrupted session, not a reconstructed attempt.
func treeAttempt(extra map[string]any) map[string]any {
	a := w222Env("fix")
	a["run"] = []string{"pf step run --label tree --repo demo-src -- git rev-parse 'HEAD^{tree}'"}
	for k, v := range extra {
		a[k] = v
	}
	return a
}

func treeArchive(t *testing.T, dir string, starts []gateChange) {
	t.Helper()
	type proof struct {
		Session, Label, Log, Step string
		Exit                      int
		Heads                     map[string]struct {
			Head  string
			Clean bool
		}
	}
	rows := gateRows[proof](t, gateRead(t, dir, "evidence.jsonl"))
	if len(rows) != len(starts) {
		t.Fatalf("tree evidence: %+v, want one per fix (%d)", rows, len(starts))
	}
	repo := filepath.Join(dir, "repos", "demo-src")
	tree := strings.TrimSpace(gitRun(t, repo, "rev-parse", "HEAD^{tree}"))
	for i, row := range rows {
		h := row.Heads["demo-src"]
		if row.Session != starts[i].Session || row.Step != "fix" || row.Label != "tree" || row.Exit != 0 || !h.Clean || h.Head == "" {
			t.Fatalf("attempt %d lacks a clean head stamp: %+v", i, row)
		}
		if got := strings.TrimSpace(gateRead(t, dir, row.Log)); got != tree || strings.TrimSpace(gitRun(t, repo, "rev-parse", h.Head+"^{tree}")) != tree {
			t.Errorf("attempt %d: tree %q, want unchanged %s", i, got, tree)
		}
	}
}

func TestSecondFailureUnchangedTreeContinuesInPlace(t *testing.T)   { candidateSwitch(t, 2) }
func TestCandidateSwitchUnchangedTreeContinuesInPlace(t *testing.T) { candidateSwitch(t, 1) }

func candidateSwitch(t *testing.T, n int) {
	t.Helper()
	inst, _ := newV1InstallTaskRepo(t)
	d := newSessionDaemon(t, inst)
	chain := fixtureHostChain[:n+1]
	w33Yaml(t, d.workspace, w33StepYaml(strings.Join(chain, ", ")))
	var actions []map[string]any
	for range n {
		actions = append(actions, treeAttempt(map[string]any{"crash": "before", "crash_stderr": w079ProviderErr}))
	}
	actions = append(actions, treeAttempt(nil), w222Env("review"))
	wi := inst.newWI(t, "Switch candidates without changing the task tree", actions, nil)
	dir := submitGatePlan(t, d, wi)
	waitGateStart(t, dir)
	waitDispatchRun(t, dir, 240*time.Second)
	inst.waitWIStatus(t, wi, "done", 90*time.Second)
	starts := dispatchSequence(t, dir, append(append([]string{}, chain...), chain[0]), repeatCause(n, "exit_model_class"))
	treeArchive(t, dir, starts[:n+1])
	for i := 1; i <= n; i++ {
		prev := starts[i-1].Session
		if starts[i].Session == prev {
			t.Errorf("candidate %d inherited prior conversation %s", i, prev)
		}
		prompt := gateRead(t, dir, fmt.Sprintf("logs/fakepi-prompt-%d.txt", i+1))
		if !strings.Contains(prompt, "Previous attempt (read-only reference): "+prev) {
			t.Errorf("dispatch %d lost previous reference %s", i+1, prev)
		}
		if strings.TrimSpace(gateRead(t, dir, "session/"+prev+".jsonl")) == "" {
			t.Errorf("previous transcript %s empty", prev)
		}
	}
}

func repeatCause(n int, cause string) []string {
	var result []string
	for range n {
		result = append(result, cause)
	}
	return result
}

func TestDaemonRestartRecoveryArchivesTreeHash(t *testing.T) {
	inst, _ := newV1InstallTaskRepo(t)
	d := newSessionDaemon(t, inst)
	const model = "pi:fixture-gateway/model-a"
	w33Yaml(t, d.workspace, w33StepYaml(model))
	wi := inst.newWI(t, "Resume the interrupted task tree", []map[string]any{treeAttempt(map[string]any{"park": true}), treeAttempt(nil), w222Env("review")}, nil)
	dir := submitGatePlan(t, d, wi)
	waitGateStart(t, dir)
	waitUntil(t, 60*time.Second, "fix never reached the in-flight checkpoint", func() bool {
		for _, e := range fakeJournal(t, dir) {
			if e["type"] == "park" && e["step"] == "fix" {
				return true
			}
		}
		return false
	})
	before := gateRun(t, dir)
	if before.Step != "fix" || before.Session == "" {
		t.Fatalf("no live fix: %+v", before)
	}
	d.crash()
	restartSameDaemon(t, d, "restart.log")
	waitDispatchRun(t, dir, 240*time.Second)
	inst.waitWIStatus(t, wi, "done", 90*time.Second)
	starts := dispatchSequence(t, dir, []string{model, model, model}, []string{"station_restart"})
	if starts[0].Session != before.Session || starts[1].Session != before.Session {
		t.Fatalf("interrupted session was not resumed: %+v", starts)
	}
	treeArchive(t, dir, starts[:2])
}
