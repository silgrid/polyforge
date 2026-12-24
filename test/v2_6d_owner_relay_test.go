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
	d, _ := boundaryStation(t, inst, w159Project)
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
	ID, Ack, From, To, By, Text, At, Project, Hub, Status, State string
	Ref                                                          struct{ WI, Step string }
}

type relayStatus struct{ Status, State, At, Reason string }
type relayAck struct{ Ack string }
type relayNotice struct{ FailureNotice string }
type relayRows struct {
	mail   []relayMail
	status []relayStatus
	ack    []relayAck
	notice []relayNotice
}

type relayEcho struct {
	RequestID string
	Message   struct {
		Role    string
		Content []struct{ Type, Text string }
	}
}

func relayMailbox(d *v1Daemon, session string) string {
	return filepath.Join(d.dataDir, "station", "mailbox", "session%3A"+session+".jsonl")
}

func relayMailboxRows(t *testing.T, path string) relayRows {
	t.Helper()
	var rows relayRows
	for _, raw := range committedRows[json.RawMessage](t, path) {
		var keys map[string]json.RawMessage
		if err := json.Unmarshal(raw, &keys); err != nil {
			t.Fatal(err)
		}
		switch {
		case keys["ack"] != nil:
			appendRelayRow(t, raw, &rows.ack)
		case keys["failureNotice"] != nil:
			appendRelayRow(t, raw, &rows.notice)
		case keys["to"] != nil && keys["from"] != nil && keys["text"] != nil:
			appendRelayRow(t, raw, &rows.mail)
		case keys["status"] != nil && keys["state"] != nil:
			appendRelayRow(t, raw, &rows.status)
		default:
			t.Fatalf("unrecognized mailbox row: %s", raw)
		}
	}
	return rows
}

func appendRelayRow[T any](t *testing.T, raw json.RawMessage, dst *[]T) {
	var row T
	if err := json.Unmarshal(raw, &row); err != nil {
		t.Fatal(err)
	}
	*dst = append(*dst, row)
}

func relayHistoryEchoes(t *testing.T, history string) []relayEcho {
	t.Helper()
	var echoes []relayEcho
	for _, row := range committedRows[relayEcho](t, history) {
		if row.RequestID != "" {
			echoes = append(echoes, row)
		}
	}
	return echoes
}

func relayEchoMatches(row relayEcho, id string) bool {
	return row.RequestID == id && row.Message.Role == "user" && len(row.Message.Content) == 1 &&
		row.Message.Content[0].Type == "text" && row.Message.Content[0].Text == v26dReply
}

func validateOwnerMailbox(rows relayRows, echoes []relayEcho, wi, fixed string) (relayMail, error) {
	if len(rows.ack) != 0 || len(rows.notice) != 0 {
		return relayMail{}, fmt.Errorf("unexpected ack or failure notice rows: %+v %+v", rows.ack, rows.notice)
	}
	if len(rows.mail) != 1 {
		return relayMail{}, fmt.Errorf("expected one owner message, got %+v", rows.mail)
	}
	msg := rows.mail[0]
	if msg.ID == "" || msg.Status != "pending" || msg.From != "owner" || msg.By != "usr_root" || msg.To != "session:"+fixed || msg.Text != v26dReply || msg.Ref.WI != wi || msg.Ref.Step != "fix" || msg.Project != v1Project || msg.Hub != "default" || msg.At == "" {
		return msg, fmt.Errorf("owner message identity or body: %+v", msg)
	}
	hasPending, hasDelivered := false, false
	for _, row := range rows.status {
		if row.Status != msg.ID || row.At == "" || row.Reason != "" {
			return msg, fmt.Errorf("status row for another message or with a reason: %+v", row)
		}
		switch {
		case row.State == "pending" && !hasPending && !hasDelivered:
			hasPending = true
		case row.State == "delivered" && !hasDelivered:
			hasDelivered = true
		default:
			return msg, fmt.Errorf("invalid status transition: %+v", rows.status)
		}
	}
	if !hasDelivered {
		return msg, fmt.Errorf("expected one delivered status for %s, got %+v", msg.ID, rows.status)
	}
	if len(echoes) != 1 || !relayEchoMatches(echoes[0], msg.ID) {
		return msg, fmt.Errorf("expected one completed user message for %s, got %+v", msg.ID, echoes)
	}
	return msg, nil
}

// A delivered status alone cannot prove the queued message reached the model.
func checkOwnerDelivery(t *testing.T, d *v1Daemon, wi, session string) {
	t.Helper()
	fixed := readWokenMembers(t, d, wi).Agents["fix"]
	path := relayMailbox(d, fixed)
	history := filepath.Join(d.dataDir, "station", "sessions", session, "history.jsonl")
	var rows relayRows
	var echoes []relayEcho
	premature := false
	waitDeadline(t, 30*time.Second, func() string {
		return fmt.Sprintf("the delivered status and completed owner message: mailbox rows=%+v, request echoes=%d", rows, len(echoes))
	}, func() bool {
		rows = relayMailboxRows(t, path)
		echoes = relayHistoryEchoes(t, history)
		delivered := ""
		for _, row := range rows.status {
			if row.State == "delivered" {
				delivered = row.Status
				break
			}
		}
		matched := len(echoes) == 1 && relayEchoMatches(echoes[0], delivered)
		if delivered != "" && !matched && !premature {
			premature = true
			t.Errorf("mailbox delivered %s before the matching user frame completed", delivered)
		}
		return len(rows.mail) > 0 && delivered != "" && matched
	})
	if _, err := validateOwnerMailbox(rows, echoes, wi, fixed); err != nil {
		t.Fatal(err)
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

func TestPiInterjectionMidTurn(t *testing.T) { // suite: entry
	inst := newV1Install(t)
	wi := inst.newWI(t, "v2 6d pi interjection", v26dToolPlan(8000, 3000), nil)
	t.Cleanup(func() { killOrphans(wi) })
	d := newSessionDaemon(t, inst)
	capDir := submitSessionPlan(t, d, wi)
	waitUntil(t, 30*time.Second, "the fix session to start", func() bool { return len(w159Spawns(t, capDir, "fakepi.jsonl")) >= 1 })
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
	children := w159Spawns(t, capDir, "fakepi.jsonl")
	if len(children) != 2 || children[0]["pid"] == children[1]["pid"] {
		t.Fatalf("expected two dispatched processes, journal=%v", children)
	}
}

func TestPiCrashBetweenMessageAndDeliveryReplaysOnce(t *testing.T) { // suite: kill9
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
	fixed := readWokenMembers(t, d, wi).Agents["fix"]
	path := relayMailbox(d, fixed)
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
		return len(relayMailboxRows(t, path).mail) > 0
	})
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
	history := filepath.Join(d.dataDir, "station", "sessions", session, "history.jsonl")
	before := relayMailboxRows(t, path)
	if len(before.mail) != 1 || before.mail[0].Text != v26dReply || before.mail[0].ID == "" || before.mail[0].Status != "pending" ||
		len(before.ack) != 0 || len(before.notice) != 0 {
		t.Fatalf("expected one unacknowledged owner message before restart: %+v", before)
	}
	for _, st := range before.status {
		if len(before.status) != 1 || st.Status != before.mail[0].ID || st.State != "pending" || st.At == "" || st.Reason != "" {
			t.Fatalf("expected only one pending status before restart: %+v", before.status)
		}
	}
	if len(relayHistoryEchoes(t, history)) != 0 {
		t.Fatal("confirmed delivery before the interrupted process read the message")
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
	after := relayMailboxRows(t, path)
	if len(after.mail) != 1 || !reflect.DeepEqual(after.mail, before.mail) {
		t.Fatalf("the restart rewrote the record: %+v, was %+v", after, before)
	}
	if _, err := validateOwnerMailbox(after, relayHistoryEchoes(t, history), wi, fixed); err != nil {
		t.Fatalf("after restart: %v", err)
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
