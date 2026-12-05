// carries: packages/pf-engine/src/driver/interact/handoff.ts, packages/pf-engine/src/driver/interact/autoanswer.ts, packages/pf-engine/src/pendingwrites/*.ts, packages/pf-station/src/step/stephub.ts

package test

// v5 kill -9 at the driver's two interaction crash points (R6), on the
// real station: SIGKILLed at the exact point (PF_CRASH_AT), restarted on
// the same data dir and workspace against the same aihub, the work item
// converges — the write the dead station made is not made again and
// nothing it owed is lost.
//
//   driver.writes:<step>             after the round's pending hub writes are
//                                    made, before the step_result transition
//   driver.autoanswer.reply:<step>   after the automatic reply's append,
//                                    before its auto_answered event

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/capsule"
	"github.com/silgrid/polyforge/conformance/go/oracle/spawn"
	"github.com/silgrid/polyforge/conformance/go/oracle/stepcall"
)

// v5HubFileWorkflowsDir is the stripped workflows copy whose micro fix
// may record a hub file (`hub: { verbs: [file] }`): no shipped two-step
// lane lets its first step file a ticket.
func v5HubFileWorkflowsDir(t *testing.T) string {
	t.Helper()
	dir := strippedWorkflowsDir(t, filepath.Join(v1Root(t), "workflows"))
	p := filepath.Join(dir, vehicleLane, "workflow.yaml")
	raw, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	const at = "  - id: fix\n"
	out := strings.Replace(string(raw), at, at+"    hub: { verbs: [file] }\n", 1)
	if out == string(raw) {
		t.Fatal("micro fix block not found for the hub-file copy")
	}
	if err := os.WriteFile(p, []byte(out), 0o644); err != nil {
		t.Fatal(err)
	}
	return dir
}

// v5Filed answers the slugs of the hub's work items of the e2e project
// whose goal is goal (the ticket a step filed; an exec line's ref is the
// filed ticket's slug).
func v5Filed(t *testing.T, inst *v1Install, goal string) []string {
	t.Helper()
	items, err := listWorkItems(inst, v1Project, "")
	if err != nil {
		t.Fatalf("list work items: %v", err)
	}
	var ids []string
	for _, it := range items {
		if it.Goal == goal {
			ids = append(ids, it.Slug)
		}
	}
	return ids
}

// v5Events answers the station's durable events of one kind for wi
// (step narrows to that step's when set).
func v5Events(t *testing.T, d *v1Daemon, wi, kind, step string) int {
	t.Helper()
	n := 0
	for _, e := range v26dKind(d.eventsOf(t, wi), kind) {
		if step == "" || v26cBody(e)["step"] == step {
			n++
		}
	}
	return n
}

// TestV5Kill9DriverWritesConverges: fix records one hub file and hands off
// done; the station makes the write and dies before the step_result
// transition. The restart settles the same hand-off from the ledger: the
// write is not made again (one exec line, one ticket on the hub), the
// transition and its step_done land once, fix is not dispatched again and
// the work item wraps.
func TestV5Kill9DriverWritesConverges(t *testing.T) {
	inst := newV1Install(t)
	inst.strippedWF = v5HubFileWorkflowsDir(t)
	const goal = "R6 driver.writes: the ticket the fix step files"
	wi := inst.newWI(t, "v5 chaos: driver.writes", []map[string]any{
		{"do": "envelope", "id": "fix", "outcome": "completed", "run": []string{
			"pf step hub file --key r6-writes --lane " + vehicleLane + " --goal " + shellQuote(goal) + " --content 'filed by the fix step'",
		}},
		{"do": "envelope", "id": "review", "outcome": "completed"},
	}, nil)
	t.Cleanup(func() { killOrphans(wi) })
	d := armed(newV1Daemon(t, inst), "driver.writes:fix")
	d.start()
	d.pfAnyExit("submit", wi)
	d.waitCrashed(90 * time.Second)

	capDir := d.capsuleDir(wi)
	made := w404Made(t, capDir, "fix", stepcall.HubFile)
	if len(made) != 1 || made[0].Ref == "" {
		t.Fatalf("the write was not made and recorded before the kill: %+v (ledger %+v)", made, w404Ledger(t, capDir, stepcall.KindExec, "fix"))
	}
	if filed := v5Filed(t, inst, goal); len(filed) != 1 || filed[0] != made[0].Ref {
		t.Fatalf("the hub before the restart holds %v, want the one ticket %s", filed, made[0].Ref)
	}
	if n := v5Events(t, d, wi, "step_done", "fix"); n != 0 {
		t.Fatalf("fix settled (%d step_done) before the kill: the station did not die between the writes and the transition", n)
	}

	d2 := d.restarted()
	d2.start()
	assertConverged(t, inst, d2, wi, 2)
	again := w404Made(t, capDir, "fix", stepcall.HubFile)
	if len(again) != 1 || again[0].Op != made[0].Op || again[0].Ref != made[0].Ref {
		t.Fatalf("the restart made the write again: exec lines %+v, was %+v", again, made)
	}
	if execs := w404Ledger(t, capDir, stepcall.KindExec, "fix"); len(execs) != 1 {
		t.Fatalf("fix's ledger carries %d exec lines, want the one write: %+v", len(execs), execs)
	}
	if filed := v5Filed(t, inst, goal); len(filed) != 1 || filed[0] != made[0].Ref {
		t.Fatalf("the hub after the restart holds %v, want the one ticket %s", filed, made[0].Ref)
	}
	if n := v5Events(t, d2, wi, "step_done", "fix"); n != 1 {
		t.Fatalf("fix settled %d times across the kill, want once", n)
	}
}

// v5AutoAnswerCard is a question card the station answers by itself: one
// strict four-column table, every row ★ or ★★.
const v5AutoAnswerCard = "需要确认一处取舍：\n\n" +
	"| 问题 | 推荐选项 | 理由 | 重点关注程度 |\n" +
	"|---|---|---|---|\n" +
	"| 修复走哪条路 | 精简方案 | 改动最小 | ★ |\n"

// TestV5Kill9AutoAnswerReplyConverges: fix asks with a low-star card and
// idles; past the Cell's ask_auto_reply_timeout the station appends its
// automatic reply and dies before the auto_answered event. The restart
// appends no second reply and rewrites nothing, rebuilds the lost event
// once, delivers the reply once (a resume of fix's session carrying it in
// its prompt) and the work item wraps.
func TestV5Kill9AutoAnswerReplyConverges(t *testing.T) {
	inst := newV1Install(t)
	wi := inst.newWI(t, "v5 chaos: driver.autoanswer.reply", v26dResumePlan(v5AutoAnswerCard), nil)
	t.Cleanup(func() { killOrphans(wi) })
	d := armed(newV1Daemon(t, inst, optDaemonKeys(`ask_auto_reply_timeout = "2s"`), func(d *v1Daemon) {
		d.extraArgs = append(d.extraArgs, "--ask-warm-window", "2m")
	}), "driver.autoanswer.reply:fix")
	d.start()
	d.pf(t, "submit", wi)
	d.waitCrashed(90 * time.Second)

	capDir := d.capsuleDir(wi)
	before := v26dAsks(t, capDir)
	if kinds := v26dKindsOf(t, capDir); !reflect.DeepEqual(kinds, []string{capsule.AskKindAsk, capsule.AskKindAwaiting, capsule.AskKindReply}) {
		t.Fatalf("asks.jsonl before the restart: %v, want the ask, its wait and the automatic reply (%+v)", kinds, before)
	}
	ask, reply := before[0], before[2]
	if ask.Text != strings.TrimSpace(v5AutoAnswerCard) || reply.By != capsule.AutoAnswerBy || reply.AskAt != ask.At || reply.Step != "fix" || !strings.Contains(reply.Text, "精简方案") {
		t.Fatalf("the automatic reply to the card: %+v (ask %+v)", reply, ask)
	}
	if n := v5Events(t, d, wi, "auto_answered", ""); n != 0 {
		t.Fatalf("%d auto_answered events before the restart: the station did not die between the append and the event", n)
	}

	d2 := restartSameDaemon(t, d, "daemon2.log") // the crash point is not armed again (env is not carried)
	spawns := waitSpawnCount(t, d2, wi, 2, 90*time.Second)
	if s := spawns[1]; s["resume"] != true || s["spawn_n"] != float64(2) {
		t.Fatalf("the restart's dispatch: %v", s)
	}
	v26dWaitDelivered(t, d2.dataDir, wi)
	var prompt string
	waitUntil(t, 30*time.Second, "the resumed dispatch's prompt carrying the automatic reply", func() bool {
		raw, err := os.ReadFile(filepath.Join(capDir, "logs", "fakepi-prompt-2.txt"))
		prompt = string(raw)
		return err == nil && strings.Contains(prompt, spawn.MessageMarker(reply.At))
	})
	if n := strings.Count(prompt, spawn.MessageMarker(reply.At)); n != 1 || !strings.Contains(prompt, "精简方案") {
		t.Fatalf("the resumed prompt carries the automatic reply %d times: %q", n, prompt)
	}
	inst.waitWIStatus(t, wi, "wrapped", 120*time.Second)
	v26dResumedHandoff(t, capDir)
	time.Sleep(time.Second)
	after := v26dAsks(t, capDir)
	if len(after) != 4 || !reflect.DeepEqual(after[:3], before) || after[3].Kind != capsule.AskKindDelivered || after[3].MsgAt != reply.At {
		t.Fatalf("the restart rewrote the record (a second reply, a moved T0 or no one delivery): %+v, was %+v", after, before)
	}
	answered := v26dKind(v26cEvents(t, d2.dataDir, wi), "auto_answered")
	if len(answered) != 1 || v26cBody(answered[0])["ask_at"] != ask.At || v26cBody(answered[0])["by"] != capsule.AutoAnswerBy {
		t.Fatalf("auto_answered events after the restart: %+v, want the one the kill lost, rebuilt once", answered)
	}
	if n := v5Events(t, d2, wi, "delivered", ""); n != 1 {
		t.Fatalf("%d delivered events, want one", n)
	}
	if got := waitSpawnCount(t, d2, wi, 3, 30*time.Second); len(got) != 3 {
		t.Fatalf("spawn journal: %v, want fix, its resume and review", got)
	}
}
