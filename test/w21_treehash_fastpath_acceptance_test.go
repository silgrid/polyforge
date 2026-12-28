// carries: packages/execution/src/guard/*, packages/execution/src/tools/commands.ts, packages/session/src/service/turns.ts, test/fakepi/project.go
package test

import (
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

func TestDaemonRestartRecoveryArchivesTreeHash(t *testing.T) { // suite: kill9
	inst, _ := newV1InstallTaskRepo(t)
	d := newSessionDaemon(t, inst)
	const model = "pi:fixture-gateway/model-a"
	w33StepModels(t, d, model)
	hold := t.TempDir()
	wi := inst.newWI(t, "Resume the interrupted task tree", []map[string]any{treeAttempt(map[string]any{"park": true}), treeAttempt(nil), holdAction("review", hold)}, nil)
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
	waitHeld(t, hold, 240*time.Second)
	starts := dispatchSequence(t, dir, []string{model, model, model}, []string{"station_restart"})
	if starts[0].Session != before.Session || starts[1].Session != before.Session {
		t.Fatalf("interrupted session was not resumed: %+v", starts)
	}
	treeArchive(t, dir, starts[:2])
	releaseHold(t, hold)
	waitDispatchRun(t, dir, 60*time.Second)
	inst.waitWIStatus(t, wi, "done", 90*time.Second)
}
