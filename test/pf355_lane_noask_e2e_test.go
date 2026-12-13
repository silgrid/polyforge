package test

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/stepcall"
)

// pf355AskRefusal is the CLI's refusal of `pf step ask`: the subcommand is gone.
const pf355AskRefusal = `step: unknown subcommand "ask"`

func TestStepAskIsNotACommand(t *testing.T) {
	inst := newV1Install(t)
	d := newSessionDaemon(t, inst)
	const ask = `pf step ask 'which wording?'`
	wi := inst.newWI(t, "try the retired question command from a live step", []map[string]any{
		{"do": "envelope", "id": "fix", "run": []string{ask}},
		{"do": "envelope", "id": "review"},
	}, nil)
	dir := submitSessionPlan(t, d, wi)
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	for _, row := range fakeJournal(t, dir) {
		if row["type"] == "run" && row["cmd"] == ask {
			code, ok := row["exit_code"].(float64)
			out, _ := row["output"].(string)
			if !ok || code == 0 || !strings.Contains(out, pf355AskRefusal) {
				t.Fatalf("step ask: %v %s", row["exit_code"], out)
			}
			return
		}
	}
	t.Fatal("fix never ran step ask")
}

func w374Ledger(t *testing.T, capDir string) []stepcall.Line {
	t.Helper()
	lines, err := stepcall.Read(capDir)
	if err != nil {
		t.Fatalf("the call ledger: %v", err)
	}
	return lines
}

func v2mHandoffs(t *testing.T, capDir, step string) []stepcall.Line {
	t.Helper()
	lines, err := stepcall.Read(capDir)
	if err != nil {
		t.Fatalf("the call ledger: %v", err)
	}
	var out []stepcall.Line
	for _, l := range lines {
		if l.Kind == stepcall.KindResult && l.Verb == stepcall.VerbHandoff && l.Step == step {
			out = append(out, l)
		}
	}
	return out
}

// v2mStatuses answers the step's hand-off statuses in order, a refused
// call as "refused: <error>".
func v2mStatuses(t *testing.T, capDir, step string) []string {
	t.Helper()
	var out []string
	for _, l := range v2mHandoffs(t, capDir, step) {
		if l.Outcome != stepcall.OutcomeOK || l.Handoff == nil {
			out = append(out, "refused: "+l.Error)
			continue
		}
		out = append(out, l.Handoff.Status)
	}
	return out
}

// v2mOwnerAt answers the `at` of the owner's last reply or message to
// step on the capsule's ask record ("" when none).
func TestParkResumeAndCancel(t *testing.T) {
	inst := newV1Install(t)
	const envWhy = "the build cache volume is full; free it, then pf answer"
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
	d.pf(t, "answer", resumed, "--text", "continue")
	inst.waitWIStatus(t, resumed, "done", 120*time.Second)
	if got := strings.Join(v2mStatuses(t, d.capsuleDir(resumed), "fix"), ","); got != "blocked,done" {
		t.Fatalf("fix's hand-offs = %q, want blocked,done", got)
	}
	fmt.Println("PASS P1 an env park continued by pf answer: the hub note names the kind, the lane runs on")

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
