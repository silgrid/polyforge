// carries: packages/execution/src/tools/start.ts, packages/session/src/adapters/pi.ts, packages/session/src/runtime/spawn/*.ts, packages/session/src/service/turns.ts

package test

import (
	"fmt"
	"os"
	"strings"
	"syscall"
	"testing"
	"time"
)

// v26bAgentPID reads the step process's pid off the agent's own journal, not the engine's.
func v26bAgentPID(t *testing.T, capDir string, n int) int {
	t.Helper()
	pid := 0
	waitUntil(t, 60*time.Second, fmt.Sprintf("the fake agent of dispatch %d never recorded its spawn", n), func() bool {
		for _, r := range fakeJournal(t, capDir) {
			if r["type"] == "spawn" && r["spawn_n"] == float64(n) {
				p, _ := r["pid"].(float64)
				pid = int(p)
				return pid > 0
			}
		}
		return false
	})
	return pid
}

// v26bAlive counts a zombie as gone.
func v26bAlive(pid int) bool {
	if syscall.Kill(pid, 0) != nil {
		return false
	}
	raw, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		return false
	}
	// pid (comm) state …: the state is the first field after the last ')'
	s := string(raw)
	i := strings.LastIndexByte(s, ')')
	if i < 0 || i+2 >= len(s) {
		return false
	}
	state := s[i+2]
	return state != 'Z' && state != 'X'
}

// fix's process must be gone while review still runs, so that the teardown is the hand-off's own and not the wrap's.
func TestPiStepProcessTornDownAtResult(t *testing.T) { // suite: kill9
	inst := newV1Install(t)
	wi := inst.newWI(t, "6b: process torn down at the envelope",
		[]map[string]any{
			{"do": "envelope", "id": "fix", "outcome": "completed"},
			{"do": "envelope", "id": "review", "outcome": "completed", "ms": 8000},
		}, nil)
	d := newSessionDaemon(t, inst)
	capDir := submitSessionPlan(t, d, wi)
	fix := v26bAgentPID(t, capDir, 1)
	// The decision to advance also consumes a round.
	review := v26bAgentPID(t, capDir, 3)
	if fix == review {
		t.Fatalf("review reused fix pid %d", fix)
	}
	// Read fix before review: once review has ended, a fix process that is gone proves nothing about its own hand-off.
	deadline := time.Now().Add(30 * time.Second)
	for {
		fixGone := !v26bAlive(fix)
		reviewAlive := v26bAlive(review)
		if fixGone && reviewAlive {
			break
		}
		if !reviewAlive {
			t.Fatalf("fix's process (pid %d) outlived its accepted hand-off: still alive while review ran, until review's process (pid %d) ended (fix gone now: %v)", fix, review, fixGone)
		}
		if time.Now().After(deadline) {
			t.Fatalf("fix's process (pid %d) outlived its accepted hand-off by 30s", fix)
		}
		time.Sleep(100 * time.Millisecond)
	}
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	waitUntil(t, 10*time.Second, "a step process outlived the wrap", func() bool { return len(orphanPIDs(wi)) == 0 })
}

// A step process killed while its turn is open is retried on the same model as a resume, and the workflow completes.
func TestPiKill9MidTurnIsExitOther(t *testing.T) { // suite: kill9
	inst := newV1Install(t)
	wi := inst.newWI(t, "6b: killed mid-turn",
		[]map[string]any{
			{"do": "envelope", "id": "fix", "park": true},
			{"do": "envelope", "id": "fix", "outcome": "completed"},
			{"do": "envelope", "id": "review", "outcome": "completed"},
		}, nil)
	t.Cleanup(func() { killOrphans(wi) })
	d := newSessionDaemon(t, inst)
	capDir := submitSessionPlan(t, d, wi)
	var transcript string
	waitUntil(t, 30*time.Second, "first Pi transcript", func() bool {
		spawns := w159Spawns(t, capDir, "fakepi.jsonl")
		if len(spawns) == 0 {
			return false
		}
		transcript, _ = spawns[0]["session"].(string)
		return transcript != "" && len(committedRows[map[string]any](t, transcript)) > 0
	})
	pid := 0
	waitUntil(t, 30*time.Second, "the turn never opened", func() bool {
		for _, r := range fakeJournal(t, capDir) {
			if r["type"] == "park" && r["step"] == "fix" {
				p, _ := r["pid"].(float64)
				pid = int(p)
				return pid > 0
			}
		}
		return false
	})
	if pid != v26bAgentPID(t, capDir, 1) {
		t.Fatalf("the parked turn's process %d is not dispatch 1's", pid)
	}
	claim := inst.sessionOf(t, wi).Fingerprint
	if claim == "" {
		t.Fatal("running work item carries no session")
	}
	if err := syscall.Kill(pid, syscall.SIGKILL); err != nil {
		t.Fatalf("kill -9 %d: %v", pid, err)
	}
	waitUntil(t, 60*time.Second, "guard did not record the mid-turn death", func() bool { return len(boundaryFailures(t, capDir)) > 0 })
	if after := inst.sessionOf(t, wi).Fingerprint; after != claim {
		t.Fatalf("same-machine recovery changed the claim's session: %q -> %q", claim, after)
	}
	if got := boundaryFailures(t, capDir); len(got) != 1 || got[0] != "exit_other" {
		t.Errorf("fix failure causes %v, want one exit_other", got)
	}
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	if after := inst.sessionOf(t, wi).Fingerprint; after != "" {
		t.Fatalf("wrapped work item still names session %q", after)
	}
	if !inst.bareHasPath(t, wi, "ledger.jsonl") {
		t.Fatal("sealed chain misses the dispatch ledger")
	}
	starts := boundaryStarts(t, capDir, "fix")
	if len(boundaryFailures(t, capDir)) != 1 || len(starts) != 2 || starts[0].Session == "" || starts[0].Session != starts[1].Session || starts[0].Model != starts[1].Model {
		t.Fatalf("want one death and a same-model resume: %+v", boundaryLedger(t, capDir))
	}
	spawns := w159Spawns(t, capDir, "fakepi.jsonl")
	if len(spawns) != 3 {
		t.Fatalf("the fake agent saw %d dispatches, want fix, its retry and review: %v", len(spawns), spawns)
	}
	if spawns[1]["spawn_n"] != float64(2) || spawns[1]["pid"] == spawns[0]["pid"] || spawns[1]["session"] != transcript || spawns[1]["handle"] != starts[0].Session || spawns[2]["handle"] == starts[0].Session {
		t.Fatalf("the mid-turn kill's retry was not a resume under dispatch 2: %v", spawns)
	}
	// Pi reopens the same native file by session id, not by a --resume flag.
	var rounds []int
	for _, r := range committedRows[struct {
		T     string
		Round int `json:"spawn_n"`
	}](t, transcript) {
		if r.T == "spawn" {
			rounds = append(rounds, r.Round)
		}
	}
	if len(rounds) != 2 || rounds[0] != 1 || rounds[1] != 2 {
		t.Fatalf("native transcript spawn rounds: %v", rounds)
	}
}
