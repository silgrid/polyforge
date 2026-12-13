// carries: test/v2_6d_owner_relay_test.go, internal/polyforge/driver/relay.go
// carries: packages/messaging/src/mailbox/*, packages/session/src/host.ts, apps/station/src/engine/routes.ts, test/fakepi/project.go, test/session_dispatch_test.go
// carries: internal/common/capsule/asks*.go, internal/polyforge/driver/relay*.go, internal/polyforge/daemon/stepcall.go, internal/polyforge/daemon/answer.go, internal/polyforge/driver/ownermsg.go
package test

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"syscall"
	"testing"
	"time"
)

const v26dReply = "/lean — and keep the existing tests"

func v26dCrashPlan() []map[string]any {
	return []map[string]any{
		{"do": "envelope", "id": "fix", "tool_ms": 60000, "ms": 1000, "outcome": "completed"},
		{"do": "envelope", "id": "fix", "outcome": "completed"},
		{"do": "envelope", "id": "review", "outcome": "completed"},
	}
}

func v26dToolPlan(toolMS, ms int) []map[string]any {
	return []map[string]any{
		{"do": "envelope", "id": "fix", "tool_ms": toolMS, "ms": ms, "outcome": "completed"},
		{"do": "envelope", "id": "review", "outcome": "completed"},
	}
}

func shellQuote(s string) string { return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'" }

func relayCommand(t *testing.T, inst *v1Install, sock string, args ...string) *exec.Cmd {
	t.Helper()
	cmd := exec.Command(inst.pfPath, append([]string{"--config", hermeticConfigPath(t)}, args...)...)
	cmd.Env = append(os.Environ(), "PF_SERVER="+inst.url, "PF_API_KEY="+inst.adminKey, "PF_USER_ID=usr_root", "PF_DAEMON_SOCKET="+sock)
	v1BusinessCmd(t, cmd)
	return cmd
}

func v26cPfStderr(t *testing.T, inst *v1Install, sock string, args ...string) (int, string) {
	t.Helper()
	cmd := relayCommand(t, inst, sock, args...)
	var stdout, stderr strings.Builder
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	code := 0
	if err := cmd.Run(); err != nil {
		ee, ok := err.(*exec.ExitError)
		if !ok {
			t.Fatalf("pf %v: %v", args, err)
		}
		code = ee.ExitCode()
	}
	return code, stderr.String()
}

func TestClaudeInterjectionMidTurn(t *testing.T) {
	inst := newV1Install(t)
	d, _ := boundaryStation(t, inst, w159Yaml)
	wi := inst.newWI(t, "Claude interjection", v26dToolPlan(8000, 3000), nil)
	t.Cleanup(func() { killOrphans(wi) })
	capDir := boundarySubmit(t, d, wi)
	waitUntil(t, 90*time.Second, "the tool call to start", func() bool {
		for _, e := range w159Journal(t, capDir, "fakeclaude.jsonl") {
			if e["type"] == "tool_start" {
				return true
			}
		}
		return false
	})
	out := d.pf(t, "answer", wi, "--text", v26dReply, "--by", "usr_root")
	if !strings.Contains(out, "message recorded for step fix (dispatch 1,") || !strings.Contains(out, "queued by the step process") {
		t.Fatalf("pf answer: %s", out)
	}
	session := relaySession(t, capDir, wi)
	checkOwnerDelivery(t, d, wi, session)
	waitUntil(t, 30*time.Second, "the persona to absorb the queued message", func() bool {
		for _, e := range w159Journal(t, capDir, "fakeclaude.jsonl") {
			if e["type"] == "message_absorbed" {
				id, _ := e["uuid"].(string)
				return e["text"] == v26dReply && e["spawn_n"] == float64(1) && id != ""
			}
		}
		return false
	})
	waitUntil(t, 120*time.Second, "workflow never completed", func() bool { return boundaryStatus(t, capDir) == "done" })
	inst.waitWIStatus(t, wi, "done", 90*time.Second)
	handoffs := recoveryRows(t, capDir, "handoffs.jsonl")
	if len(handoffs) != 2 || handoffs[0].Session != session || handoffs[0].Step != "fix" || handoffs[0].Round != 1 || handoffs[0].Status != "done" {
		t.Fatalf("expected the original fix turn to hand off: %+v", handoffs)
	}
	if cl := w159Spawns(t, capDir, "fakeclaude.jsonl"); len(cl) != 1 {
		t.Fatalf("claude spawns %v", cl)
	}
}

func committedRows[T any](t *testing.T, path string) []T {
	t.Helper()
	raw, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(string(raw), "\n")
	var rows []T
	for _, line := range lines[:len(lines)-1] {
		var row T
		if err := json.Unmarshal([]byte(line), &row); err != nil {
			t.Fatal(err)
		}
		rows = append(rows, row)
	}
	return rows
}

func relaySession(t *testing.T, dir, wi string) string {
	t.Helper()
	var run struct {
		WI, Step, Session string
		Round             int
	}
	data, err := os.ReadFile(filepath.Join(dir, "run.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &run); err != nil {
		t.Fatal(err)
	}
	if run.WI != wi || run.Step != "fix" || run.Round != 1 || run.Session == "" {
		t.Fatalf("active step: %+v", run)
	}
	return run.Session
}

type relayMail struct {
	ID, Ack, From, To, By, Text, At, Project, Hub string
	Ref                                           struct{ WI, Step string }
}

func relayMailbox(d *v1Daemon, session string) string {
	return filepath.Join(d.dataDir, "station", "mailbox", "session%3A"+session+".jsonl")
}

// A mailbox ack alone cannot prove the queued message reached the model.
func checkOwnerDelivery(t *testing.T, d *v1Daemon, wi, session string) {
	t.Helper()
	path := relayMailbox(d, session)
	type entry struct {
		RequestID string
		Message   struct {
			Role    string
			Content []struct{ Type, Text string }
		}
	}
	history := filepath.Join(d.dataDir, "station", "sessions", session, "history.jsonl")
	var messages []relayMail
	var echoes []entry
	premature := false
	waitDeadline(t, 30*time.Second, func() string {
		return fmt.Sprintf("the delivery ack and completed owner message: mailbox rows=%d, request echoes=%d", len(messages), len(echoes))
	}, func() bool {
		messages = committedRows[relayMail](t, path)
		echoes = nil
		for _, row := range committedRows[entry](t, history) {
			if row.RequestID != "" {
				echoes = append(echoes, row)
			}
		}
		if len(messages) >= 2 && len(echoes) == 0 && !premature {
			premature = true
			t.Errorf("mailbox acknowledged %s before the user frame completed", messages[0].ID)
		}
		return len(messages) >= 2 && len(echoes) > 0
	})
	if len(messages) != 2 || messages[0].ID == "" || messages[0].Ack != "" || messages[1].Ack != messages[0].ID {
		t.Fatalf("mailbox: expected one owner message then its ack, got %+v", messages)
	}
	msg := messages[0]
	if msg.From != "owner" || msg.By != "usr_root" || msg.To != "session:"+session || msg.Text != v26dReply || msg.Ref.WI != wi || msg.Ref.Step != "fix" || msg.Project != v1Project || msg.Hub != "default" || msg.At == "" {
		t.Errorf("owner message identity or body: %+v", msg)
	}
	if len(echoes) != 1 || echoes[0].RequestID != msg.ID || echoes[0].Message.Role != "user" || len(echoes[0].Message.Content) != 1 || echoes[0].Message.Content[0].Type != "text" || echoes[0].Message.Content[0].Text != v26dReply {
		t.Fatalf("expected one completed user message for %s, got %+v", msg.ID, echoes)
	}
}

func checkPiDelivery(t *testing.T, d *v1Daemon, wi, dir string) {
	t.Helper()
	checkOwnerDelivery(t, d, wi, relaySession(t, dir, wi))
	waitUntil(t, 30*time.Second, "the persona's queued and delivered records", func() bool {
		var order []string
		var id string
		for _, row := range fakeJournal(t, dir) {
			kind := row["type"].(string)
			switch kind {
			case "message_queued", "message_delivered":
				if kind == "message_queued" {
					id, _ = row["id"].(string)
				}
				if id == "" || row["id"] != id || row["message"] != v26dReply || row["spawn_n"] != float64(1) {
					t.Fatalf("unexpected %s identity or words", kind)
				}
			case "tool_start", "tool_end":
			default:
				continue
			}
			order = append(order, kind)
		}
		return reflect.DeepEqual(order, []string{"tool_start", "message_queued", "tool_end", "message_delivered"})
	})
}

func TestPiInterjectionMidTurn(t *testing.T) {
	inst := newV1Install(t)
	wi := inst.newWI(t, "v2 6d pi interjection", v26dToolPlan(8000, 3000), nil)
	t.Cleanup(func() { killOrphans(wi) })
	d := newSessionDaemon(t, inst)
	capDir := submitSessionPlan(t, d, wi)
	waitUntil(t, 30*time.Second, "the fix session to start", func() bool { return len(spawnJournal(t, capDir)) >= 1 })
	waitUntil(t, 60*time.Second, "the tool call to start", func() bool {
		for _, e := range fakeJournal(t, capDir) {
			if e["type"] == "tool_start" {
				return true
			}
		}
		return false
	})
	out := d.pf(t, "answer", wi, "--text", v26dReply, "--by", "usr_root")
	if !strings.Contains(out, "message recorded for step fix (dispatch 1,") || !strings.Contains(out, "queued by the step process") {
		t.Errorf("pf answer: %s", out)
	}
	checkPiDelivery(t, d, wi, capDir)
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	spawns := spawnJournal(t, capDir)
	children := w159Spawns(t, capDir, "fakepi.jsonl")
	if len(spawns) != 2 || len(children) != 2 || spawns[0]["pid"] == spawns[1]["pid"] {
		t.Fatalf("expected two dispatched processes, journal=%v, agents=%d", spawns, len(children))
	}
	for i, s := range spawns {
		if s["pid"] != children[i]["pid"] {
			t.Errorf("dispatch %d: journal and agent pid differ", i+1)
		}
	}
}

func TestPiCrashBetweenMessageAndDeliveryReplaysOnce(t *testing.T) {
	inst := newV1Install(t)
	wi := inst.newWI(t, "v2 6d pi crash replay", v26dCrashPlan(), nil)
	t.Cleanup(func() { killOrphans(wi) })
	d := newSessionDaemon(t, inst)
	capDir := submitSessionPlan(t, d, wi)
	first := recoverySpawns(t, capDir, 1, 30*time.Second)[0]
	waitUntil(t, 60*time.Second, "the tool call to start", func() bool {
		for _, e := range fakeJournal(t, capDir) {
			if e["type"] == "tool_start" {
				return true
			}
		}
		return false
	})
	session := relaySession(t, capDir, wi)
	path := relayMailbox(d, session)
	// Stop the reader so the CLI is still awaiting admission when the station dies.
	pid := int(first["pid"].(float64))
	if pid <= 1 || first["wi"] != wi || first["spawn_n"] != float64(1) {
		t.Fatal("missing first Pi dispatch identity")
	}
	if err := syscall.Kill(pid, syscall.SIGSTOP); err != nil {
		t.Fatal(err)
	}
	cmd := relayCommand(t, inst, d.sock, "answer", wi, "--text", v26dReply, "--by", "usr_root")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	deadline := time.After(20 * time.Second)
	waitUntil(t, 20*time.Second, "the owner message to commit", func() bool {
		return len(committedRows[relayMail](t, path)) > 0
	})
	d.stopPulls()
	if err := d.cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	select {
	case <-d.waitedExit:
	case <-deadline:
		t.Fatal("the daemon did not die at the crash point")
	}
	d.cmd = nil
	killOrphans(wi)
	if err := cmd.Wait(); err == nil {
		t.Fatal("pf answer succeeded although the daemon died at the crash point")
	}
	before := committedRows[relayMail](t, path)
	if len(before) != 1 || before[0].Text != v26dReply || before[0].ID == "" || before[0].Ack != "" {
		t.Fatalf("expected one unacknowledged owner message before restart: %+v", before)
	}
	for _, row := range committedRows[struct{ RequestID string }](t, filepath.Join(d.dataDir, "station", "sessions", session, "history.jsonl")) {
		if row.RequestID != "" {
			t.Fatal("confirmed delivery before the interrupted process read the message")
		}
	}

	d2 := restartSameDaemon(t, d, "daemon2.log")
	spawns := recoverySpawns(t, capDir, 2, 90*time.Second)
	if s := spawns[1]; s["resume"] != true || s["spawn_n"] != float64(2) || s["session"] != first["session"] {
		t.Fatalf("the restart's dispatch: %v", s)
	}
	prompt := filepath.Join(capDir, "logs", "fakepi-prompt-2.txt")
	t.Cleanup(func() {
		if t.Failed() {
			raw, err := os.ReadFile(prompt)
			t.Logf("resume prompt: read=%v, owner text count=%d, exact=%t; guard: %+v", err, strings.Count(string(raw), v26dReply), string(raw) == v26dReply, boundaryLedger(t, capDir))
		}
	})
	checkOwnerDelivery(t, d2, wi, session)
	waitUntil(t, 30*time.Second, "the restart's prompt file", func() bool {
		raw, err := os.ReadFile(prompt)
		return err == nil && string(raw) == v26dReply
	})
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	checkRecoveryRounds(t, capDir, "fix", "station_restart")
	time.Sleep(time.Second)
	if after := committedRows[relayMail](t, path); len(after) != 2 || !reflect.DeepEqual(after[:1], before) || after[1].Ack != before[0].ID {
		t.Fatalf("the restart rewrote the record: %+v, was %+v", after, before)
	}
	count := 0
	for _, row := range committedRows[struct{ T, Text string }](t, first["session"].(string)) {
		if row.T == "user" {
			count += strings.Count(row.Text, v26dReply)
		}
	}
	if count != 1 {
		t.Fatalf("owner message appears %d times in the Pi transcript", count)
	}
}
