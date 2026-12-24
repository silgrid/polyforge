package test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// A failed review is sent back through run decide, and the next held fix
// starts for every round while the hub is unavailable.
func TestPushOutageKeepsDriverAndCatchesUp(t *testing.T) {
	inst := newV1Install(t)
	const outageRounds = 4
	holds := make([]string, outageRounds+2)
	inst.vehicleMaxRework = len(holds) + 1
	var actions []map[string]any
	for i := range holds {
		holds[i] = t.TempDir()
		fix := holdAction("fix", holds[i])
		if i >= 2 {
			fix["run"] = append([]string{`git rev-parse --verify HEAD && test -s lane/LANE.md`}, fix["run"].([]string)...)
		}
		actions = append(actions, fix, map[string]any{"id": "review", "run": []string{`printf 'another round required' | pf step handoff --status fail --body -`}})
	}
	actions = append(actions, map[string]any{"id": "fix", "run": []string{`git rev-parse --verify HEAD && test -s lane/LANE.md`}}, map[string]any{"id": "review"})
	wi := inst.newWI(t, "push failures during an aihub outage", actions, nil)
	d := newSessionDaemon(t, inst)
	t.Cleanup(func() { killOrphans(wi) })
	dir := submitSessionPlan(t, d, wi)
	round := 0
	advance := func(bound time.Duration) {
		deadline := time.Now().Add(bound)
		releaseHold(t, holds[round])
		waitUntil(t, time.Until(deadline), "failed review handoff", func() bool {
			data, err := os.ReadFile(filepath.Join(dir, "handoffs.jsonl"))
			if err != nil {
				return false
			}
			rows := strings.Split(strings.TrimSpace(string(data)), "\n")
			if len(rows) != 2*(round+1) {
				return false
			}
			var h struct {
				Step, Status string
				Round        int
			}
			return json.Unmarshal([]byte(rows[len(rows)-1]), &h) == nil && h.Step == "review" && h.Status == "fail" && h.Round == 4*round+3
		})
		data, err := os.ReadFile(filepath.Join(dir, "handoffs.jsonl"))
		rows := strings.Split(strings.TrimSpace(string(data)), "\n")
		var h struct {
			Step, Status string
			Round        int
		}
		if err != nil || len(rows) != 2*(round+1) || json.Unmarshal([]byte(rows[len(rows)-1]), &h) != nil || h.Step != "review" || h.Status != "fail" || h.Round != 4*round+3 {
			t.Fatalf("missing failed review for round %d: %+v (%v)", round, h, err)
		}
		// The ticket butler sends the failed review back and starts fix.
		round++
		if round < len(holds) {
			waitHeld(t, holds[round], time.Until(deadline))
		}
	}
	waitHeld(t, holds[0], 30*time.Second)
	count := func(kind string) int { return recoveryEventCount(t, d, wi, kind) }
	waitUntil(t, 30*time.Second, "first publication", func() bool { return count("published") > 0 && inst.bareCommitCount(t, wi) > 0 })
	before := capsuleCommitCount(t, d.dataDir, wi)
	holder := inst.sessionOf(t, wi)
	inst.stopAihub()
	advance(30 * time.Second)
	waitUntil(t, 60*time.Second, "first push failure", func() bool { return count("push_failed") > 0 })
	for round < outageRounds {
		advance(30 * time.Second)
	}
	waitUntil(t, 60*time.Second, "three push failures", func() bool { return count("push_failed") >= 3 })
	r := recoveryRunAt(dir)
	if count("run.opened") != 1 || count("run.recovered") != 0 || count("step.ended") != 0 || r.Status != "active" || r.Rework != round || len(recoveryBirths(t, dir)) != round*2+1 {
		t.Fatalf("run disturbed by outage: %+v", r)
	}
	local := capsuleCommitCount(t, d.dataDir, wi)
	if local <= before {
		t.Fatalf("no new commits during outage: %d -> %d", before, local)
	}
	tip := strings.TrimSpace(gitRun(t, dir, "rev-parse", "HEAD"))
	published := count("published")
	inst.restartAihub()
	if holder.Fingerprint == "" || inst.sessionOf(t, wi).Fingerprint != holder.Fingerprint {
		t.Fatal("claim changed during outage")
	}
	advance(30 * time.Second)
	inst.waitBareCommits(t, wi, local, 60*time.Second)
	waitUntil(t, 60*time.Second, "no fresh publication", func() bool { return count("published") > published })
	gitRun(t, inst.bareRepo(wi), "merge-base", "--is-ancestor", tip, "main")
	advance(30 * time.Second)
	waitUntil(t, 120*time.Second, "run not done", func() bool { return recoveryRunAt(dir).Status == "done" })
	inst.waitWIStatus(t, wi, "done", 60*time.Second)
	checked := 0
	for _, e := range fakeJournal(t, dir) {
		if cmd, _ := e["cmd"].(string); e["type"] == "run" && strings.HasPrefix(cmd, "git rev-parse") && e["exit_code"] == float64(0) {
			checked++
		}
	}
	if checked != len(holds)-1 {
		t.Fatalf("only %d successful rework premise checks, want %d", checked, len(holds)-1)
	}
	snap := d.watch(t, wi)
	if snap.Execution.Steps["fix"].Status != "next" || snap.Execution.Steps["review"].Status != "done" || count("run.opened") != 1 || count("run.recovered") != 0 || count("step.ended") != 0 {
		t.Fatal("expected one uninterrupted fix/review run")
	}
}
