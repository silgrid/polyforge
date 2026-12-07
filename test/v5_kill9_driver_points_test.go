// carries: packages/pf-engine/src/driver/interact/handoff.ts, packages/pf-engine/src/driver/state/transition.ts, packages/pf-engine/src/pendingwrites/*.ts, packages/pf-station/src/step/stephub.ts

package test

// v5 kill -9 at the driver's interaction crash point (R6) — the round's
// writes and the spent-budget park — on the
// real station: SIGKILLed at the exact point (PF_CRASH_AT), restarted on
// the same data dir and workspace against the same aihub, the work item
// converges — the write the dead station made is not made again and
// nothing it owed is lost.
//
//   driver.writes:<step>             after the round's pending hub writes are
//                                    made, before the step_result transition

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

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

// v5ZeroBudgetWorkflowsDir is the stripped workflows copy whose micro lane
// declares max_rewinds: 0, so review's first FAIL finds the budget spent.
func v5ZeroBudgetWorkflowsDir(t *testing.T) string {
	t.Helper()
	dir := strippedWorkflowsDir(t, filepath.Join(v1Root(t), "workflows"))
	p := filepath.Join(dir, vehicleLane, "workflow.yaml")
	raw, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	out := regexp.MustCompile(`(?m)^max_rewinds: \d+$`).ReplaceAllString(string(raw), "max_rewinds: 0")
	if out == string(raw) {
		t.Fatal("micro's max_rewinds line not found for the zero-budget copy")
	}
	if err := os.WriteFile(p, []byte(out), 0o644); err != nil {
		t.Fatal(err)
	}
	return dir
}

// TestV5Kill9SpentBudgetParkConverges: review FAILs on a spent budget and
// the station dies after accepting the hand-off, before the transition
// that rewinds and parks. The restart settles the same hand-off from the
// ledger: one rewind, one park on fix with the rework-exhausted reason,
// nothing dispatched again; the owner then cancels it.
func TestV5Kill9SpentBudgetParkConverges(t *testing.T) {
	inst := newV1Install(t)
	inst.strippedWF = v5ZeroBudgetWorkflowsDir(t)
	wi := inst.newWI(t, "v5 chaos: the spent-budget park", []map[string]any{
		{"do": "envelope", "id": "fix", "outcome": "completed"},
		{"do": "envelope", "id": "review", "outcome": "gate_failed", "output": map[string]any{"fail_reason": "the link is broken", "verdict": "fail"}},
	}, nil)
	t.Cleanup(func() { killOrphans(wi) })
	d := armed(newV1Daemon(t, inst), "driver.writes:review")
	d.start()
	d.pfAnyExit("submit", wi)
	d.waitCrashed(90 * time.Second)

	capDir := d.capsuleDir(wi)
	if x := readExecution(t, capDir); x.WorkflowStatus == "blocked" || x.RewindStats["count"] != nil && x.RewindStats["count"].(float64) != 0 {
		t.Fatalf("the transition landed before the kill: %+v", x)
	}
	if l := stepcall.HandoffOf(ledgerLines(t, capDir), "review", 2); l == nil || l.Handoff == nil || l.Handoff.Status != stepcall.StatusFail {
		t.Fatalf("review's fail was not accepted before the kill: %+v", l)
	}

	d2 := d.restarted()
	d2.start()
	waitWorkflowStatus(t, d2, wi, "blocked", 90*time.Second)
	x := readExecution(t, capDir)
	if !strings.HasPrefix(x.BlockedReason, "rework exhausted: ") || x.CurrentStep != "fix" {
		t.Fatalf("the park after the restart: reason %q, current step %q", x.BlockedReason, x.CurrentStep)
	}
	if n := int(x.RewindStats["count"].(float64)); n != 1 {
		t.Fatalf("rewind count %d across the kill, want one", n)
	}
	inst.waitWIStatus(t, wi, "blocked", 60*time.Second)
	if n := len(spawnJournal(t, capDir)); n != 2 {
		t.Fatalf("spawn journal has %d entries, want 2 (fix, review; nothing after the park)", n)
	}
	d2.pf(t, "cancel", wi)
	inst.waitWIStatus(t, wi, "canceled", 60*time.Second)
}
