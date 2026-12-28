// carries: packages/execution/src/guard/*, packages/execution/src/tools/*, packages/execution/src/station/connect.ts, packages/execution/src/station/recover.ts

package test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type recoveryEvent struct {
	Epoch, Kind string
	At          time.Time
	Reset       bool
	Data        struct {
		Seq                int64
		WI, Class, Project string
	}
}

// Replay from sequence zero in this station's epoch, so the first push is seen even when it precedes the first test poll.
func recoveryEvents(t *testing.T, d *v1Daemon, topic string) []recoveryEvent {
	t.Helper()
	read := func(path string) []recoveryEvent {
		code, body := w348UDS(t, d.sock, "GET", "/events?wait=0s&topics="+path, nil, "")
		var events []recoveryEvent
		if code != 200 || json.Unmarshal([]byte(body), &events) != nil {
			t.Fatalf("station event poll: HTTP %d", code)
		}
		return events
	}
	snap := read("host")
	if len(snap) == 0 || snap[0].Epoch == "" {
		t.Fatal("no station epoch")
	}
	events := read(topic + "&since=" + snap[0].Epoch + ":0")
	for _, e := range events {
		if e.Reset {
			t.Fatal("event history truncated")
		}
	}
	return events
}

func recoveryEventCount(t *testing.T, d *v1Daemon, wi, kind string) int {
	t.Helper()
	n := 0
	for _, e := range recoveryEvents(t, d, "run/default/"+wi) {
		if e.Kind == kind {
			n++
		}
	}
	return n
}

type recoveryRun struct {
	WI, Status, Step, Session, Awaiting string
	Round, Seq, Rework                  int
	Lane                                struct {
		Pin json.RawMessage `json:"lane_pin"`
	}
}

func recoveryRunAt(dir string) recoveryRun {
	var r recoveryRun
	b, err := os.ReadFile(filepath.Join(dir, "run.json"))
	if err != nil || json.Unmarshal(b, &r) != nil {
		return recoveryRun{}
	}
	return r
}

func recoveryBirths(t *testing.T, dir string) []map[string]any {
	t.Helper()
	var births []map[string]any
	for _, e := range fakeJournal(t, dir) {
		if e["type"] == "spawn" || e["type"] == "spawn_fail" {
			births = append(births, e)
		}
	}
	return births
}

func recoveryPID(t *testing.T, dir, wi string) int {
	t.Helper()
	births := recoveryBirths(t, dir)
	if len(births) != 1 || births[0]["wi"] != wi || births[0]["type"] != "spawn" {
		t.Fatalf("expected one live step process for %s", wi)
	}
	pid := int(births[0]["pid"].(float64))
	if pid <= 1 {
		t.Fatal("missing step PID")
	}
	return pid
}

func waitRecoveryStep(t *testing.T, dir, step string, bound time.Duration) {
	t.Helper()
	waitUntil(t, bound, step+" not running", func() bool {
		r := recoveryRunAt(dir)
		return r.Status == "active" && r.Step == step && r.Session != "" && r.Awaiting == "session"
	})
}

// The Git carrier and the dirty checkout must originate in the running step, not in a test-side copy of the worktree.
func recoveryFix(authored string) map[string]any {
	cmd := `cd repos/demo-src && echo "$PF_WI_ID" > work.txt && git add work.txt && git -c user.name=fixture -c user.email=fixture@invalid commit -m fix`
	if authored != "" {
		cmd += ` && echo 'edited after the commit' > work.txt && printf %s ` + shellQuote(authored) + ` > e2e_wip_test.go`
	}
	return map[string]any{"id": "fix", "run": []string{cmd}}
}

func reviewCheckpoint(t *testing.T, inst *v1Install, wi string) bool {
	t.Helper()
	if !inst.bareHasPath(t, wi, "run.json") || !inst.bareHasPath(t, wi, "handoffs.jsonl") {
		return false
	}
	var r recoveryRun
	var h struct {
		Step, Status string
		Round        int
	}
	if json.Unmarshal([]byte(inst.bareFileAtMain(t, wi, "run.json")), &r) != nil || json.Unmarshal([]byte(inst.bareFileAtMain(t, wi, "handoffs.jsonl")), &h) != nil {
		return false
	}
	return r.WI == wi && r.Status == "active" && r.Step == "review" && r.Round == 3 && r.Session != "" &&
		h.Step == "fix" && h.Status == "done" && h.Round == 1
}

func checkRecoveryRefs(t *testing.T, inst *v1Install, wi, head string) {
	t.Helper()
	for _, ref := range []string{"refs/pf-task/demo-src", "refs/pf-wip/demo-src^"} {
		if got := strings.TrimSpace(gitRun(t, inst.bareRepo(wi), "rev-parse", "--verify", ref)); got != head {
			t.Fatalf("%s = %s, want %s", ref, got, head)
		}
	}
}

func checkRecoveryHandoffs(t *testing.T, d *v1Daemon, wi, dir string) {
	t.Helper()
	snap := d.watch(t, wi)
	data, err := os.ReadFile(filepath.Join(dir, "handoffs.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(string(data)), "\n")
	if len(lines) != 2 || snap.Execution.WorkflowStatus != "done" || snap.Execution.Steps["fix"].Status != "next" || snap.Execution.Steps["review"].Status != "done" {
		t.Fatalf("expected two completed steps, got %d handoffs and %+v", len(lines), snap.Execution.Steps)
	}
	for i, step := range []string{"fix", "review"} {
		var h struct {
			Step, Status, Session string
			Round                 int
		}
		if json.Unmarshal([]byte(lines[i]), &h) != nil || h.Step != step || h.Status != "done" || h.Round != 1+2*i || h.Session == "" {
			t.Fatalf("invalid %s handoff: %s", step, lines[i])
		}
	}
	var kinds []string
	for _, e := range snap.Events {
		kinds = append(kinds, e.Kind)
	}
	if strings.Join(kinds, ",") != "run.opened,step.started,step.handed_off,decision,step.started,step.handed_off,decision" || recoveryEventCount(t, d, wi, "run.recovered") != 0 {
		t.Fatalf("expected one decision per step, no recovery: %v", kinds)
	}
}

func restartRecovery(t *testing.T, d *v1Daemon) *v1Daemon {
	t.Helper()
	next := d.restarted()
	next.entry, next.extraEnv = d.entry, d.extraEnv
	next.start()
	return next
}
