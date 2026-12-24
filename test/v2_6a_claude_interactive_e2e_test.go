// carries: packages/session/src/adapters/claude.ts, packages/session/index.ts, packages/execution/src/tools/start.ts, test/fakepi/claude.go

package test

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"testing"
	"time"
)

func w159Exits(t *testing.T, capDir string) []map[string]any {
	t.Helper()
	var out []map[string]any
	for _, e := range w159Journal(t, capDir, "fakeclaude.jsonl") {
		if e["type"] == "exit" {
			out = append(out, e)
		}
	}
	return out
}

func checkClaudeTeardown(t *testing.T, capDir string, spawns []map[string]any) {
	t.Helper()
	exits := w159Exits(t, capDir)
	if len(exits) != len(spawns) {
		t.Fatalf("exit lines %v, want one per dispatch: %v", exits, spawns)
	}
	for i, e := range exits {
		if e["pid"] != spawns[i]["pid"] {
			t.Fatalf("exit line %d is for pid %v, want dispatch %d's %v", i, e["pid"], i+1, spawns[i]["pid"])
		}
		if r := e["reason"]; r != "stdin_eof" && r != "sigterm" {
			t.Fatalf("dispatch %d exited for %q, want the daemon's teardown", i+1, r)
		}
	}
}

func TestClaudeInteractiveDispatchEndsByTheDaemon(t *testing.T) {
	inst := newV1Install(t)
	d, _ := boundaryStation(t, inst, w159Project)
	wi := inst.newWI(t, "interactive dispatch", envelopeVehicle(), nil)
	capDir := boundarySubmit(t, d, wi)
	boundaryDone(t, d, wi, capDir)
	cl := w159Spawns(t, capDir, "fakeclaude.jsonl")
	if len(cl) != 1 || cl[0]["step"] != "fix" {
		t.Fatalf("claude spawns %v, want exactly the fix step", cl)
	}
	id, _ := cl[0]["init_uuid"].(string)
	if cl[0]["stdin_stream_json"] != true || !regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`).MatchString(id) || id == cl[0]["session"] {
		t.Fatalf("the initial stream-json user message needs its own UUID: %v", cl[0])
	}
	if !strings.Contains(w159Argv(cl[0]), "--input-format stream-json") {
		t.Fatalf("claude argv lacks --input-format stream-json: %s", w159Argv(cl[0]))
	}
	checkClaudeTeardown(t, capDir, cl)
	// The hand-off reply waits for the runtime to close; Pi's close gives its
	// process tree a bounded grace to exit after the run has reached done.
	waitUntil(t, 15*time.Second, "processes still alive after the run", func() bool {
		return len(orphanPIDs(wi)) == 0
	})
}

func TestClaudeKill9MidTurnStaysExitOther(t *testing.T) { // suite: kill9
	inst := newV1Install(t)
	d, ccDir := boundaryStation(t, inst, w159Project)
	wi := inst.newWI(t, "kill -9 mid-turn", []map[string]any{
		{"do": "envelope", "id": "fix", "outcome": "completed", "ms": 4000},
		{"do": "envelope", "id": "fix", "outcome": "completed"},
		{"do": "envelope", "id": "review", "outcome": "completed"},
	}, nil)
	t.Cleanup(func() { killOrphans(wi) })
	capDir := boundarySubmit(t, d, wi)
	var first map[string]any
	// A kill before the first native write cannot exercise --resume.
	waitUntil(t, 60*time.Second, "first Claude turn", func() bool {
		cl := w159Spawns(t, capDir, "fakeclaude.jsonl")
		if len(cl) == 0 {
			return false
		}
		first = cl[0]
		id, _ := first["session"].(string)
		info, err := os.Stat(filepath.Join(ccDir, "projects", w159DashedName(t, capDir), id+".jsonl"))
		return id != "" && err == nil && info.Size() > 0
	})
	pid, _ := first["pid"].(float64)
	if pid <= 0 || first["step"] != "fix" || first["wi"] != wi || first["stdin_stream_json"] != true {
		t.Fatalf("not the active fix process: %v", first)
	}
	if err := syscall.Kill(int(pid), syscall.SIGKILL); err != nil {
		t.Fatalf("kill -9 %d: %v", int(pid), err)
	}
	waitUntil(t, 240*time.Second, "workflow never completed", func() bool { return boundaryStatus(t, capDir) == "done" })
	cl := w159Spawns(t, capDir, "fakeclaude.jsonl")
	if len(cl) != 2 || cl[1]["resume"] != true || cl[1]["session"] != first["session"] || cl[1]["model"] != cl[0]["model"] {
		t.Fatalf("claude spawns %v, want the killed dispatch and one resumed retry on the same model", cl)
	}
	if causes := boundaryFailures(t, capDir); strings.Join(causes, ",") != "exit_other" {
		t.Errorf("fix attempt causes %v, want exactly exit_other for the kill", causes)
	}
	// SIGKILL cannot leave an exit line; only the retry should have one.
	checkClaudeTeardown(t, capDir, cl[1:])
	waitUntil(t, 15*time.Second, "processes still alive after the run", func() bool {
		return len(orphanPIDs(wi)) == 0
	})
}

func TestClaudeRefusedEnvelopesTearEveryProcessDown(t *testing.T) {
	inst := newV1Install(t)
	d, _ := boundaryStation(t, inst, w159Project)
	malformed := map[string]any{"do": "envelope", "id": "fix", "outcome": "needs_input", "question_id": "",
		"question": "the malformed ask (must be refused)"}
	wi := inst.newWI(t, "refused hand-offs", []map[string]any{malformed, malformed, malformed,
		{"do": "envelope", "id": "fix", "outcome": "completed"}}, nil)
	t.Cleanup(func() { killOrphans(wi) })
	capDir := boundarySubmit(t, d, wi)
	waitUntil(t, 240*time.Second, "work item never blocked after three missing handoffs", func() bool {
		if len(boundaryStarts(t, capDir, "fix")) > 3 {
			t.Fatal("a fourth dispatch followed three refusals")
		}
		return boundaryStatus(t, capDir) == "needs_owner"
	})
	changes := boundaryLedger(t, capDir)
	last := changes[len(changes)-1]
	if causes := boundaryFailures(t, capDir); strings.Join(causes, ",") != "ended_without_result,ended_without_result,ended_without_result" {
		t.Errorf("refused handoff causes: %v", causes)
	}
	if last.Kind != "decision" || last.Action != "park" || !strings.Contains(last.Why, "fix") || !strings.Contains(last.Why, "handoff") || !strings.Contains(last.Why, "3") {
		t.Fatalf("missing block reason: %+v", last)
	}
	cl := w159Spawns(t, capDir, "fakeclaude.jsonl")
	if len(cl) != 3 {
		t.Fatalf("claude spawns %d (%v), want the three refused dispatches and no fourth", len(cl), cl)
	}
	if rows := committedRows[map[string]any](t, filepath.Join(capDir, "handoffs.jsonl")); len(rows) != 0 {
		t.Fatalf("accepted malformed handoffs: %v", rows)
	}
	var refused int
	for _, e := range fakeJournal(t, capDir) {
		if e["type"] != "step_handoff_failed" {
			continue
		}
		out, _ := e["output"].(string)
		if e["exit_code"] == float64(0) || !strings.Contains(out, "Invalid status") {
			t.Fatalf("wrong handoff refusal: %v", e)
		}
		refused++
	}
	if refused != 3 {
		t.Fatalf("%d refused calls, want three", refused)
	}
	var calls []float64
	for _, e := range w159Journal(t, capDir, "fakeclaude.jsonl") {
		if e["type"] == "envelope" && e["step"] == "fix" && e["outcome"] == "needs_input" {
			calls = append(calls, e["spawn_n"].(float64))
		}
	}
	if len(calls) != 3 || calls[0] != 1 || calls[1] != 2 || calls[2] != 3 {
		t.Fatalf("malformed handoffs by round: %v", calls)
	}
	for i := 1; i < len(cl); i++ {
		if cl[i]["resume"] != true || cl[i]["session"] != cl[0]["session"] {
			t.Fatalf("dispatch %d is not the same session resumed: %v (first %v)", i+1, cl[i], cl[0])
		}
	}
	waitUntil(t, 15*time.Second, "Claude process outlived the block", func() bool { return len(w159Exits(t, capDir)) >= 3 })
	checkClaudeTeardown(t, capDir, cl)
	if pids := orphanPIDs(wi); len(pids) != 0 {
		t.Fatalf("processes still alive after the block: %v", pids)
	}
}
