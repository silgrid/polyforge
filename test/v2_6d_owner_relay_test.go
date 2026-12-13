// carries: test/v2_6d_owner_relay_test.go, internal/polyforge/driver/relay.go
// carries: packages/messaging/src/mailbox/*, packages/session/src/host.ts, apps/station/src/engine/routes.ts, test/fakepi/project.go, test/session_dispatch_test.go
// carries: internal/common/capsule/asks*.go, internal/polyforge/driver/relay*.go, internal/polyforge/daemon/stepcall.go, internal/polyforge/daemon/answer.go, internal/polyforge/driver/ownermsg.go
package test

// v2_6d_owner_relay_test.go: the owner-message relay (workflow contract
// v2 §2.2 / §5.2, PR 6d) against the REAL `pf daemon` and both fakepi
// personas. `pf answer <wi> --text "<words>"` works at any time: the
// daemon appends a message line to the capsule's asks.jsonl, emits
// owner_message, then delivers — an interjection queued into a running
// turn and handed to the model at its next boundary, or, when no live
// process takes it, by the step's next dispatch's first prompt. A
// message is marked delivered (the delivered line and event) only once
// its marker shows in the harness's stream; a daemon killed between the
// message line and the delivery replays the line exactly once after the
// restart. The capsule record keeps one chain: the owner line and the
// delivered line naming it — never a delivery the daemon did not make.

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/capsule"
	"github.com/silgrid/polyforge/conformance/go/oracle/crashpoint"
	"github.com/silgrid/polyforge/conformance/go/oracle/protocol"
	"github.com/silgrid/polyforge/conformance/go/oracle/spawn"
	"github.com/silgrid/polyforge/conformance/go/oracle/stepcall"
)

const v26dReply = "/lean — and keep the existing tests"

// v26dCrashPlan scripts a step whose first turn runs a long tool call
// (the daemon dies while it runs); the resumed dispatch (spawn 2) hands
// fix off done and review is spawn 3.
func v26dCrashPlan() []map[string]any {
	return []map[string]any{
		{"do": "envelope", "id": "fix", "tool_ms": 60000, "ms": 1000, "outcome": "completed"},
		{"do": "envelope", "id": "fix", "outcome": "completed"},
		{"do": "envelope", "id": "review", "outcome": "completed"},
	}
}

// v26dToolPlan scripts a step whose first turn runs one long tool call
// (toolMS) and then hands off after a pause: the interjection
// shape.
func v26dToolPlan(toolMS, ms int) []map[string]any {
	return []map[string]any{
		{"do": "envelope", "id": "fix", "tool_ms": toolMS, "ms": ms, "outcome": "completed"},
		{"do": "envelope", "id": "review", "outcome": "completed"},
	}
}

// v26dResumedHandoff asserts the resumed dispatch (spawn 2) handed fix
// off done — the call ledger's record the driver acted on — and the
// interrupted dispatch (spawn 1) handed off nothing.
func v26dResumedHandoff(t *testing.T, capDir string) {
	t.Helper()
	if ho := acceptedHandoff(t, capDir, "fix", 2); ho.Handoff.Status != stepcall.StatusDone {
		t.Fatalf("the hand-off of dispatch 2: %+v", *ho.Handoff)
	}
	if l := stepcall.HandoffOf(ledgerLines(t, capDir), "fix", 1); l != nil {
		t.Fatalf("the interrupted dispatch 1 handed off: %+v", *l)
	}
}

func shellQuote(s string) string { return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'" }

// v26cPfStderr runs the real CLI against sock and answers its exit code
// and stderr (the harness's pfExit answers stdout only).
func v26cPfStderr(t *testing.T, inst *v1Install, sock string, args ...string) (int, string) {
	t.Helper()
	cmd := exec.Command(inst.pfPath, append([]string{"--config", hermeticConfigPath(t)}, args...)...)
	cmd.Env = append(os.Environ(), "PF_SERVER="+inst.url, "PF_API_KEY="+inst.adminKey, "PF_USER_ID=usr_root", "PF_DAEMON_SOCKET="+sock)
	v1BusinessCmd(t, cmd)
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

// v26cEvents answers the daemon's durable events of wi (any rig: the
// Cell's events dir under dataDir).
func v26cEvents(t *testing.T, dataDir, wi string) []protocol.EventEntry {
	t.Helper()
	var out []protocol.EventEntry
	for _, line := range strings.Split(eventsRaw(t, dataDir), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		var e protocol.EventEntry
		if json.Unmarshal([]byte(line), &e) == nil && e.WI == wi {
			out = append(out, e)
		}
	}
	return out
}

func v26cBody(e protocol.EventEntry) map[string]any {
	var b map[string]any
	_ = json.Unmarshal(e.Body, &b)
	return b
}

// v26dKind answers the events of one kind.
func v26dKind(evs []protocol.EventEntry, kind string) []protocol.EventEntry {
	var out []protocol.EventEntry
	for _, e := range evs {
		if e.Kind == kind {
			out = append(out, e)
		}
	}
	return out
}

// askRec is one line of the capsule's asks.jsonl as the test reads it
// (raw JSON: the record's wire shape, not the capsule package's type).
type askRec struct {
	At    string `json:"at"`
	Step  string `json:"step"`
	Spawn int64  `json:"spawn"`
	Kind  string `json:"kind"`
	Text  string `json:"text"`
	MsgAt string `json:"msg_at"`
	By    string `json:"by"`
}

// v26dAsks reads the capsule's asks.jsonl (raw lines, in order).
func v26dAsks(t *testing.T, capDir string) []askRec {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(capDir, "runtime-state", "asks.jsonl"))
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		t.Fatal(err)
	}
	var out []askRec
	for _, line := range strings.Split(string(raw), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		var r askRec
		if err := json.Unmarshal([]byte(line), &r); err != nil {
			t.Fatalf("asks.jsonl line %q: %v", line, err)
		}
		out = append(out, r)
	}
	return out
}

// v26dLines answers the capsule's asks.jsonl lines of one kind.
func v26dLines(t *testing.T, capDir, kind string) []askRec {
	t.Helper()
	var out []askRec
	for _, l := range v26dAsks(t, capDir) {
		if l.Kind == kind {
			out = append(out, l)
		}
	}
	return out
}

// v26dWaitDelivered waits for the delivered event: a resumed session's
// delivery is confirmed by its turn_started, which the daemon reads after
// the dispatch's spawn record is written — reading the record at the
// spawn count alone races that confirmation.
func v26dWaitDelivered(t *testing.T, dataDir, wi string) {
	t.Helper()
	waitUntil(t, 30*time.Second, "the delivered event", func() bool {
		return len(v26dKind(v26cEvents(t, dataDir, wi), "delivered")) >= 1
	})
}

// v26dKindsOf answers the record's kind sequence, in file order.
func v26dKindsOf(t *testing.T, capDir string) []string {
	t.Helper()
	var out []string
	for _, l := range v26dAsks(t, capDir) {
		out = append(out, l.Kind)
	}
	return out
}

// v26dCheckRecord asserts the record of one relayed message: the chain
// (the owner line and its one delivered line), the owner line's own fields
// (step, spawn, words, writer), the delivered line naming it under spawn,
// and the owner_message event before the delivered event with the bodies
// the faces read.
func v26dCheckRecord(t *testing.T, dataDir, wi, capDir string, spawn int64, delivered int64, disposition, confirmedBy string) askRec {
	t.Helper()
	kind := capsule.AskKindMessage
	owner := v26dLines(t, capDir, kind)
	if len(owner) != 1 || owner[0].Step != "fix" || owner[0].Spawn != spawn || owner[0].Text != v26dReply || owner[0].By != "usr_root" {
		t.Fatalf("the %s line: %+v", kind, owner)
	}
	line := owner[0]
	want := []string{kind, capsule.AskKindDelivered}
	if got := v26dKindsOf(t, capDir); !reflect.DeepEqual(got, want) {
		t.Fatalf("asks.jsonl chain: %v, want %v", got, want)
	}
	dl := v26dLines(t, capDir, "delivered")
	if len(dl) != 1 || dl[0].MsgAt != line.At || dl[0].Spawn != delivered || dl[0].Step != "fix" {
		t.Fatalf("the delivered line: %+v", dl)
	}
	evs := v26cEvents(t, dataDir, wi)
	om := v26dKind(evs, "owner_message")
	if len(om) != 1 {
		t.Fatalf("owner_message events: %+v", om)
	}
	b := v26cBody(om[0])
	if b["at"] != line.At || b["kind"] != kind || b["text"] != v26dReply || b["by"] != "usr_root" || b["step"] != "fix" || b["spawn_n"] != float64(spawn) {
		t.Fatalf("owner_message body: %v", b)
	}
	dv := v26dKind(evs, "delivered")
	if len(dv) != 1 {
		t.Fatalf("delivered events: %+v", dv)
	}
	b = v26cBody(dv[0])
	if b["msg_at"] != line.At || b["spawn_n"] != float64(delivered) || b["disposition"] != disposition || b["confirmed_by"] != confirmedBy || b["kind"] != kind {
		t.Fatalf("delivered body: %v", b)
	}
	if om[0].Seq >= dv[0].Seq {
		t.Fatalf("owner_message #%d must precede delivered #%d", om[0].Seq, dv[0].Seq)
	}
	return line
}

// Claude persona, an interjection mid-turn (no ask open): the message is
// recorded as `message`, claude queues it at once (`pf answer` reports it
// queued) and hands it to the model after the running tool call (the
// started lifecycle: the delivered line and event, confirmed_by
// lifecycle_started); the turn goes on and its hand-off is dispatch 1's.
func TestClaudeInterjectionMidTurn(t *testing.T) {
	inst := newV1Install(t)
	ws := t.TempDir()
	w079Yaml(t, ws, w159Yaml)
	d, _, _ := w159HarnessRoot(t, inst, ws, "")
	wi := w113NewWI(t, inst, "e2e", "v2 6d claude interjection", v26dToolPlan(8000, 3000))
	t.Cleanup(func() { killOrphans(wi) })
	d.pfWant(inst, -1, "submit", wi)
	capDir := w079Capsule(t, inst, ws, wi)
	w113WaitCapsule(t, capDir, 90*time.Second)
	waitUntil(t, 90*time.Second, "the tool call to start", func() bool {
		for _, e := range w159Journal(t, capDir, "fakeclaude.jsonl") {
			if e["type"] == "tool_start" {
				return true
			}
		}
		return false
	})
	out, code := d.pf(inst, "answer", wi, "--text", v26dReply, "--by", "usr_root")
	if code != 0 || !strings.Contains(out, "message recorded") || !strings.Contains(out, "queued by the step process") {
		t.Fatalf("pf answer (%d): %s", code, out)
	}
	waitUntil(t, 30*time.Second, "the delivered event", func() bool {
		return len(v26dKind(v26cEvents(t, d.dataDir, wi), "delivered")) == 1
	})
	v26dCheckRecord(t, d.dataDir, wi, capDir, 1, 1, "queued", "lifecycle_started")
	// the persona absorbed the queued message into its running turn: the
	// journal line follows the delivery acknowledgement, so poll for it
	waitUntil(t, 30*time.Second, "the persona to absorb the queued message", func() bool {
		for _, e := range w159Journal(t, capDir, "fakeclaude.jsonl") {
			if e["type"] == "message_absorbed" {
				return true
			}
		}
		return false
	})
	w113WaitCompleted(t, capDir, 120*time.Second)
	inst.waitWIStatus(t, wi, "done", 90*time.Second)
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

// A mailbox ack alone cannot prove the queued message reached the model.
func checkPiDelivery(t *testing.T, d *v1Daemon, wi, dir string) {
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
	state := filepath.Join(d.dataDir, "station")
	type mail struct {
		ID, Ack, From, To, By, Text, At, Project, Hub string
		Ref                                           struct{ WI, Step string }
	}
	path := filepath.Join(state, "mailbox", "session%3A"+run.Session+".jsonl")
	type entry struct {
		RequestID string
		Message   struct {
			Role    string
			Content []struct{ Type, Text string }
		}
	}
	history := filepath.Join(state, "sessions", run.Session, "history.jsonl")
	var messages []mail
	var echoes []entry
	premature := false
	waitUntil(t, 30*time.Second, "the delivery ack and completed owner message", func() bool {
		messages = committedRows[mail](t, path)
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
	if msg.From != "owner" || msg.By != "usr_root" || msg.To != "session:"+run.Session || msg.Text != v26dReply || msg.Ref.WI != wi || msg.Ref.Step != "fix" || msg.Project != v1Project || msg.Hub != "default" || msg.At == "" {
		t.Errorf("owner message identity or body: %+v", msg)
	}
	if len(echoes) != 1 || echoes[0].RequestID != msg.ID || echoes[0].Message.Role != "user" || len(echoes[0].Message.Content) != 1 || echoes[0].Message.Content[0].Type != "text" || echoes[0].Message.Content[0].Text != v26dReply {
		t.Fatalf("expected one completed user message for %s, got %+v", msg.ID, echoes)
	}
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

// Pi persona, a kill -9 of the daemon between the message line and the
// delivery (the crash point after the owner_message event, the step's
// tool call still running): the restart finds the undelivered message,
// re-dispatches the step as a resume of its session carrying the message
// in its prompt, marks it delivered exactly once (one delivered line, one
// delivered event, the marker once in the prompt), and the resumed
// dispatch's hand-off is accepted as spawn 2.
func TestPiCrashBetweenMessageAndDeliveryReplaysOnce(t *testing.T) {
	inst := newV1Install(t)
	wi := inst.newWI(t, "v2 6d pi crash replay", v26dCrashPlan(), nil)
	t.Cleanup(func() { killOrphans(wi) })
	d := newV1Daemon(t, inst, optEnv(crashpoint.EnvVar+"=driver.owner_message:fix"))
	d.start()
	d.pf(t, "submit", wi)
	waitSpawnCount(t, d, wi, 1, 30*time.Second)
	capDir := d.capsuleDir(wi)
	waitUntil(t, 60*time.Second, "the tool call to start", func() bool {
		for _, e := range fakeJournal(t, capDir) {
			if e["type"] == "tool_start" {
				return true
			}
		}
		return false
	})
	// the message: the daemon records it, emits the event and dies at the
	// crash point — the CLI sees the connection drop
	if code, _ := v26cPfStderr(t, inst, d.sock, "answer", wi, "--text", v26dReply, "--by", "usr_root"); code == 0 {
		t.Fatal("pf answer succeeded although the daemon died at the crash point")
	}
	select {
	case <-d.waitedExit:
	case <-time.After(20 * time.Second):
		t.Fatal("the daemon did not die at the crash point")
	}
	d.cmd = nil
	killOrphans(wi) // the dead daemon's step process
	msg := v26dLines(t, capDir, capsule.AskKindMessage)
	if len(msg) != 1 || msg[0].Text != v26dReply {
		t.Fatalf("the message line before the restart: %+v", msg)
	}
	if dl := v26dLines(t, capDir, "delivered"); len(dl) != 0 {
		t.Fatalf("delivered before any delivery: %+v", dl)
	}
	before := v26dAsks(t, capDir)
	if n := len(v26dKind(v26cEvents(t, d.dataDir, wi), "owner_message")); n != 1 {
		t.Fatalf("owner_message events before the restart: %d", n)
	}

	d2 := restartSameDaemon(t, d, "daemon2.log") // the crash point is not armed again (env is not carried)
	spawns := waitSpawnCount(t, d2, wi, 2, 90*time.Second)
	if s := spawns[1]; s["resume"] != true || s["spawn_n"] != float64(2) {
		t.Fatalf("the restart's dispatch: %v", s)
	}
	v26dWaitDelivered(t, d2.dataDir, wi)
	line := v26dCheckRecord(t, d2.dataDir, wi, capDir, 1, 2, "prompt", "turn_started")
	// the restart's prompt carries the message exactly once; the harness
	// writes the file after the dispatch's spawn record, so poll for the
	// complete content
	var prompt []byte
	waitUntil(t, 30*time.Second, "the restart's prompt file", func() bool {
		raw, err := os.ReadFile(filepath.Join(capDir, "logs", "fakepi-prompt-2.txt"))
		if err != nil {
			return false
		}
		prompt = raw
		p := string(raw)
		return strings.Count(p, spawn.MessageMarker(line.At)) == 1 && strings.Contains(p, v26dReply)
	})
	if p := string(prompt); strings.Count(p, spawn.MessageMarker(line.At)) != 1 || !strings.Contains(p, v26dReply) {
		t.Fatalf("the restart's prompt carries the message %d times: %q", strings.Count(p, spawn.MessageMarker(line.At)), p)
	}
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	v26dResumedHandoff(t, capDir)
	time.Sleep(time.Second)
	// the restart appended the one delivery and rewrote nothing
	if after := v26dAsks(t, capDir); len(after) != 2 || !reflect.DeepEqual(after[:1], before) {
		t.Fatalf("the restart rewrote the record (a second message or an extra line): %+v, was %+v", after, before)
	}
	if dl := v26dLines(t, capDir, "delivered"); len(dl) != 1 {
		t.Fatalf("delivered lines after the restart: %+v", dl)
	}
	if n := len(v26dKind(v26cEvents(t, d2.dataDir, wi), "delivered")); n != 1 {
		t.Fatalf("delivered events after the restart: %d", n)
	}
}
