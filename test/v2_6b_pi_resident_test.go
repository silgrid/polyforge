// carries: packages/pf-engine/src/driver/prompt/spawn.ts, packages/pf-engine/src/driver/loop/*.ts, packages/pf-engine/src/runtime/spawn/*.ts

package test

// v2 PR 6b on the station: a pi rpc step stays resident across turns
// (design §5.2), so two of its lifecycle ends are the station's to make —
// (iv) the step process is torn down once its hand-off is accepted, and
// (ii) a process killed mid-turn is the C2 death the driver classifies.
// The two scenarios judge them only on faces outside the engine: the
// process table (kill 0 and the PF_WI_ID marker), the fake agent's own
// records (logs/fakepi.jsonl: its pid per dispatch, the parked turn),
// the station's durable event stream and the hub's work-item status.
// (The gobox originals read the same conclusions through the Go
// runtime's spawn handle; they went with the Go pf, polyforge#286 GS.)

import (
	"fmt"
	"os"
	"strings"
	"syscall"
	"testing"
	"time"
)

// v26bAgentPID answers the pid the fake agent of dispatch n recorded for
// itself (its "spawn" record) — the step process the station launched,
// read off the agent's side, not the engine's.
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

// v26bAlive answers whether pid is a live process (not gone, not a
// zombie left unreaped).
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

// Lifecycle (iv): fix's process is gone once its accepted hand-off moved
// the workflow on — while review's process is still running (review holds
// its hand-off for a few seconds), so the teardown is the hand-off's own,
// not the wrap's — and no step process of the work item outlives the wrap.
func TestV26bPiStepProcessTornDownAtResult(t *testing.T) {
	inst := newV1Install(t)
	wi := inst.newWI(t, "6b: process torn down at the envelope",
		[]map[string]any{
			{"do": "envelope", "id": "fix", "outcome": "completed"},
			{"do": "envelope", "id": "review", "outcome": "completed", "ms": 8000},
		}, nil)
	d := newV1Daemon(t, inst)
	d.start()
	d.pf(t, "submit", wi)
	capDir := d.capsuleDir(wi)
	fix := v26bAgentPID(t, capDir, 1)
	review := v26bAgentPID(t, capDir, 2)
	// fix gone is read before review alive: once review's process has
	// ended (its own hand-off, then the wrap's teardown of whatever is
	// left), a fix process gone now proves nothing about its hand-off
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
	inst.waitWIStatus(t, wi, "wrapped", 120*time.Second)
	waitUntil(t, 10*time.Second, "a step process outlived the wrap", func() bool { return len(orphanPIDs(wi)) == 0 })
}

// Lifecycle (ii): a step process killed with SIGKILL while its turn is OPEN
// (the park shape: agent_start, turn_start, message_start, then nothing)
// is the C2 death — exit_other, a same-model retry in place as a resume
// under the next dispatch — and the workflow completes.
func TestV26bPiKill9MidTurnIsExitOther(t *testing.T) {
	inst := newV1Install(t)
	wi := inst.newWI(t, "6b: killed mid-turn",
		[]map[string]any{
			{"do": "envelope", "id": "fix", "park": true},
			{"do": "envelope", "id": "fix", "outcome": "completed"},
			{"do": "envelope", "id": "review", "outcome": "completed"},
		}, nil)
	t.Cleanup(func() { killOrphans(wi) })
	d := newV1Daemon(t, inst)
	d.start()
	d.pf(t, "submit", wi)
	capDir := d.capsuleDir(wi)
	// the driver resumes only from a transcript that exists: a kill before
	// the agent wrote it would turn the retry into a fresh dispatch
	waitSpawnTranscript(t, d, wi, 1, 30*time.Second)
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
	if err := syscall.Kill(pid, syscall.SIGKILL); err != nil {
		t.Fatalf("kill -9 %d: %v", pid, err)
	}
	rec := waitForEvent(t, d, wi, "step_failed", 60*time.Second)
	var body struct {
		Step        string `json:"step"`
		Cause       string `json:"cause"`
		Disposition string `json:"disposition"`
		Count       int    `json:"failure_count"`
	}
	eventBody(t, rec, &body)
	if body.Step != "fix" || body.Cause != "exit_other" || body.Disposition != "retry_same_model" || body.Count != 1 {
		t.Fatalf("step_failed = %+v, want fix exit_other/retry_same_model/1 for the process killed mid-turn", body)
	}
	inst.waitWIStatus(t, wi, "wrapped", 120*time.Second)
	if n := len(v26dKind(d.eventsOf(t, wi), "step_failed")); n != 1 {
		t.Fatalf("%d step_failed events, want the one kill", n)
	}
	var spawns []map[string]any
	for _, r := range fakeJournal(t, capDir) {
		if r["type"] == "spawn" {
			spawns = append(spawns, r)
		}
	}
	if len(spawns) != 3 {
		t.Fatalf("the fake agent saw %d dispatches, want fix, its retry and review: %v", len(spawns), spawns)
	}
	if spawns[1]["spawn_n"] != float64(2) || spawns[1]["resume"] != true {
		t.Fatalf("the mid-turn kill's retry was not a resume under dispatch 2: %v", spawns[1])
	}
}
