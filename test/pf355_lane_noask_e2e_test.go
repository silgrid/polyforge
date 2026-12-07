// carries: packages/pf-station/src/step/stepcall.ts, packages/pf-station/src/step/stephandoff.ts, packages/pf-station/src/step/stepnote.ts
// carries: packages/pf-engine/src/stepcall/park.ts, packages/pf-engine/src/runtime/core/runtime.ts, packages/pf-station/src/jobs/answer.ts
// carries: workflows/micro/workflow.yaml, workflows/develop/workflow.yaml, workflows/epic/workflow.yaml

package test

// pf355_lane_noask_e2e_test.go: the shipped lanes ask no one at run time,
// end to end through a real aihub, the real station and fakepi.
//
//   - TestPF355FourCasesOnTheShippedMicroLane: on the shipped micro lane
//     (no `owner_asks`), fix records the first three of the step header's
//     four cases as run notes — a choice (decision), a doubt taken the safe
//     way (question), a finding (notice, out of scope) — and its
//     `pf step ask` is refused naming the way out; the lane lands, and the
//     wrap marks what a person should look at pending and the rest a
//     follow-up. The fourth case, a park, is every converted lane test's
//     (w374, v2_micro, v2_12, w36).
//   - TestPF355ParkResumeAndCancel: a park's exits. A park of kind env is
//     resumed by `pf resume` once fixed — the hub's blocked note carries
//     the kind — and the lane runs on; a park of kind question is
//     cancelled by the owner and ends canceled.
//   - TestPF355ParkReplanBackToDraft: the third exit, a new direction. A
//     park of kind question is sent back to draft by `pf resume --replan`
//     — nothing claimed, nothing dispatched — and, submitted again, the
//     work item runs its lane from the start and ends done.
//
// Run (targeted): GOWORK=off go test ./test/ -run '^TestPF355' -count=1 -v

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/stepcall"
)

// pf355AskRefusal is the station's refusal of `pf step ask` on a lane
// that does not declare owner_asks.
const pf355AskRefusal = "this lane takes no questions at run time"

func TestPF355FourCasesOnTheShippedMicroLane(t *testing.T) {
	x, wi, branch := newV2MicroWorld(t)
	fix := x.fixAction("The new first line.")
	fix["run"] = append([]string{
		"pf step note --kind decision --title 'kept the heading level' 'the guide uses one level throughout'",
		"pf step note --kind question --title 'first line or summary?' 'took the first line, the safer reading of the ticket'",
		"pf step note --kind notice --title 'the guide has no table of contents'",
		"pf step note --kind out-of-scope --title 'docs/index.md links a missing page'",
		"pf step ask 'which wording do you prefer?'",
	}, fix["run"].([]string)...)
	x.inst.setPlanFull(t, wi, []map[string]any{
		fix, x.reviewAction(), x.syncAction(), x.evidenceAction(nil), x.publishAction(branch), x.mergeAction(),
	}, nil)
	d := x.start(t, wi)
	waitWorkflowStatus(t, d, wi, "completed", 300*time.Second)
	x.inst.waitWIStatus(t, wi, "done", 60*time.Second)
	capDir := d.capsuleDir(wi)

	// the ask: refused, naming the note and the park; nothing on the ask
	// record
	var askOut string
	for _, e := range fakeJournal(t, capDir) {
		if e["type"] == "run" && strings.HasPrefix(fmt.Sprint(e["cmd"]), "pf step ask") {
			if code, _ := e["exit_code"].(float64); code == 0 {
				t.Fatalf("SYMPTOM: pf step ask was taken on the shipped micro lane: %v", e)
			}
			askOut = fmt.Sprint(e["output"])
		}
	}
	if !strings.Contains(askOut, pf355AskRefusal) || !strings.Contains(askOut, "pf step note") || !strings.Contains(askOut, "--status blocked") {
		t.Fatalf("SYMPTOM: the refusal must name the note and the park: %q", askOut)
	}
	for _, l := range v26dAsks(t, capDir) {
		if l.Kind == "ask" {
			t.Fatalf("SYMPTOM: an ask reached the record: %+v", l)
		}
	}
	fmt.Println("PASS F1 pf step ask is refused on the shipped micro lane, naming the note and the park")

	// the notes: the wrap marks a choice and a doubt pending, a finding a
	// follow-up
	want := map[string]string{"decision": "pending", "question": "pending", "notice": "follow_up", "out_of_scope": "follow_up"}
	notes := runNotesOf(t, x.inst, wi)
	if len(notes) != len(want) {
		t.Fatalf("notes = %+v, want the four fix recorded", notes)
	}
	for _, n := range notes {
		if want[n.Kind] != n.State || n.Step != "fix" || n.MarkedAt == "" {
			t.Fatalf("the wrap's mark of the %s note = %+v, want %s", n.Kind, n, want[n.Kind])
		}
	}
	if got, _ := x.inst.client.GetWorkItem(wi); got == nil || got.Attrs["integration"] == nil {
		t.Fatalf("the lane must land: %+v", got)
	}
	fmt.Println("PASS F2 the four kinds marked by the wrap: decision and question pending, notice and out-of-scope follow-up")
}

func TestPF355ParkResumeAndCancel(t *testing.T) {
	inst := newV1Install(t)
	const envWhy = "the build cache volume is full; free it, then pf resume"
	resumed := inst.newWI(t, "pf355: a park of kind env resumed", []map[string]any{
		{"do": "envelope", "id": "fix", "outcome": "incomplete", "blocker": map[string]any{"reason": envWhy, "park": "env"}},
		{"do": "envelope", "id": "fix", "outcome": "completed"},
		{"do": "envelope", "id": "review", "outcome": "completed"},
	}, nil)
	const question = "the ticket names two log formats; which one is the record?"
	cancelled := inst.newWI(t, "pf355: a park of kind question cancelled", []map[string]any{
		{"do": "envelope", "id": "fix", "outcome": "incomplete", "blocker": map[string]any{"reason": question, "park": "question"}},
	}, nil)
	t.Cleanup(func() { killOrphans(resumed); killOrphans(cancelled) })
	d := newV1Daemon(t, inst)
	d.start()

	// resume: the env park, its kind on the hub's note, pf resume once fixed
	d.pf(t, "submit", resumed)
	inst.waitWIStatus(t, resumed, "parked", 120*time.Second)
	if x0 := readExecution(t, d.capsuleDir(resumed)); x0.CurrentStep != "fix" || !strings.Contains(x0.BlockedReason, envWhy) {
		t.Fatalf("the park must be fix's, on its reason: %+v", x0)
	}
	if hs := stepcall.StepHandoffs(w374Ledger(t, d.capsuleDir(resumed)), "fix"); len(hs) != 1 || hs[0].Handoff.Status != stepcall.StatusBlocked || hs[0].Handoff.Park != "env" {
		t.Fatalf("fix's hand-off is its env park: %+v", hs)
	}
	waitUntil(t, 30*time.Second, "the hub's blocked note carrying the park's kind", func() bool {
		return strings.Contains(wiRawWithEvents(t, inst, resumed), "parked:env: ")
	})
	waitUntil(t, 30*time.Second, "the parked claim of "+resumed+" to leave the engine", func() bool {
		st, _, err := engineStatus(d.sock)
		if err != nil {
			return false
		}
		for _, j := range st.Jobs {
			if j.WorkItemID == resumed {
				return false
			}
		}
		return true
	})
	d.pf(t, "resume", resumed)
	inst.waitWIStatus(t, resumed, "done", 120*time.Second)
	if got := strings.Join(v2mStatuses(t, d.capsuleDir(resumed), "fix"), ","); got != "blocked,done" {
		t.Fatalf("fix's hand-offs = %q, want blocked,done", got)
	}
	fmt.Println("PASS P1 an env park resumed by pf resume: the hub note names the kind, the lane runs on")

	// cancel: the question park, called off by the owner
	d.pf(t, "submit", cancelled)
	inst.waitWIStatus(t, cancelled, "parked", 120*time.Second)
	waitUntil(t, 30*time.Second, "the hub's blocked note carrying the park's kind", func() bool {
		return strings.Contains(wiRawWithEvents(t, inst, cancelled), "parked:question: ")
	})
	if out := d.pf(t, "cancel", cancelled); !strings.Contains(out, "cancel") {
		t.Fatalf("pf cancel: %q", out)
	}
	inst.waitWIStatus(t, cancelled, "canceled", 60*time.Second)
	fmt.Println("PASS P2 a question park cancelled by the owner ends canceled")
}

func TestPF355ParkReplanBackToDraft(t *testing.T) {
	inst := newV1Install(t)
	const question = "the ticket asks for a cache the repository forbids; which direction?"
	wi := inst.newWI(t, "pf355: a park of kind question sent back to draft", []map[string]any{
		{"do": "envelope", "id": "fix", "outcome": "incomplete", "blocker": map[string]any{"reason": question, "park": "question"}},
		{"do": "envelope", "id": "fix", "outcome": "completed"},
		{"do": "envelope", "id": "review", "outcome": "completed"},
	}, nil)
	t.Cleanup(func() { killOrphans(wi) })
	d := newV1Daemon(t, inst)
	d.start()

	d.pf(t, "submit", wi)
	inst.waitWIStatus(t, wi, "parked", 120*time.Second)
	waitUntil(t, 30*time.Second, "the hub's parked note carrying the park's kind", func() bool {
		return strings.Contains(wiRawWithEvents(t, inst, wi), "parked:question: ")
	})
	waitUntil(t, 30*time.Second, "the parked claim of "+wi+" to leave the engine", func() bool {
		st, _, err := engineStatus(d.sock)
		if err != nil {
			return false
		}
		for _, j := range st.Jobs {
			if j.WorkItemID == wi {
				return false
			}
		}
		return true
	})
	spawned := len(spawnJournal(t, d.capsuleDir(wi)))

	// a new direction: back to draft, nothing claimed
	if out := d.pf(t, "resume", wi, "--replan"); !strings.Contains(out, "back to draft") {
		t.Fatalf("pf resume --replan: %q", out)
	}
	inst.waitWIStatus(t, wi, "draft", 30*time.Second)
	time.Sleep(2 * time.Second)
	if got, _ := inst.client.GetWorkItem(wi); got == nil || got.Status != "draft" {
		t.Fatalf("the replanned work item must stay in draft, nothing claiming it: %+v", got)
	}
	if n := len(spawnJournal(t, d.capsuleDir(wi))); n != spawned {
		t.Fatalf("a replan dispatches nothing: %d dispatches, was %d", n, spawned)
	}
	fmt.Println("PASS P3 a question park sent back to draft by pf resume --replan: nothing claimed")

	// submitted again, the rewritten plan runs the lane and ends done
	d.pf(t, "submit", wi)
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	fmt.Println("PASS P4 the replanned work item, submitted again, runs its lane to done")
}
