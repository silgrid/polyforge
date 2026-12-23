package test

import (
	"encoding/json"
	"os"
	"path/filepath"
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

type parkHandoff struct {
	Step, Status, Body string
}

func fixHandoffs(t *testing.T, dir string) []parkHandoff {
	t.Helper()
	f, err := os.Open(filepath.Join(dir, "handoffs.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	var out []parkHandoff
	for dec := json.NewDecoder(f); dec.More(); {
		var h parkHandoff
		if err := dec.Decode(&h); err != nil {
			t.Fatal(err)
		}
		if h.Step == "fix" {
			out = append(out, h)
		}
	}
	return out
}

func TestParkResumeAndCancel(t *testing.T) {
	inst := newV1Install(t)
	const envWhy = "the build cache volume is full; free it, then pf answer"
	resumed := unsubmittedWI(t, inst, "an environment park resumed", []map[string]any{
		{"do": "envelope", "id": "fix", "outcome": "ask", "blocker": map[string]any{"reason": "env: " + envWhy}},
		{"do": "envelope", "id": "fix", "outcome": "completed"},
		{"do": "envelope", "id": "review", "outcome": "completed"},
	})
	const question = "the ticket names two log formats; which one is the record?"
	cancelled := unsubmittedWI(t, inst, "a question park cancelled", []map[string]any{
		{"do": "envelope", "id": "fix", "outcome": "ask", "blocker": map[string]any{"reason": "question: " + question}},
	})
	t.Cleanup(func() { killOrphans(resumed); killOrphans(cancelled) })
	d := newSessionDaemon(t, inst)
	d.start()

	park := func(t *testing.T, wi, kind, why string) {
		t.Helper()
		d.pf(t, "submit", wi)
		dir := runNotesDir(d, wi)
		t.Run("hub", func(t *testing.T) {
			inst.waitWIStatus(t, wi, "parked", 120*time.Second)
			waitUntil(t, 30*time.Second, "the hub's blocked note carrying the park's kind", func() bool {
				raw := wiRawWithEvents(t, inst, wi)
				return strings.Contains(raw, "parked:"+kind+": ") && strings.Contains(raw, why)
			})
		})
		var run struct{ Step, Status, Awaiting string }
		raw, err := os.ReadFile(filepath.Join(dir, "run.json"))
		if err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(raw, &run); err != nil || run.Step != "fix" || run.Status != "needs_owner" || run.Awaiting != "owner" {
			t.Fatalf("expected fix parked for the owner: %+v (%v)", run, err)
		}
		if hs := fixHandoffs(t, dir); len(hs) != 1 || hs[0].Status != "ask" || strings.TrimSpace(hs[0].Body) != kind+": "+why {
			t.Fatalf("fix's hand-off is its %s park: %+v", kind, hs)
		}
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
	}
	t.Run("resume", func(t *testing.T) {
		park(t, resumed, "env", envWhy)
		d.pf(t, "answer", resumed, "--text", "continue")
		inst.waitWIStatus(t, resumed, "done", 120*time.Second)
		if got := fixHandoffs(t, runNotesDir(d, resumed)); len(got) != 2 || got[0].Status != "ask" || got[1].Status != "done" {
			t.Fatalf("fix's hand-offs = %+v, want ask,done", got)
		}
	})
	t.Run("cancel", func(t *testing.T) {
		park(t, cancelled, "question", question)
		if out := d.pf(t, "cancel", cancelled); !strings.Contains(out, "cancel") {
			t.Fatalf("pf cancel: %q", out)
		}
		inst.waitWIStatus(t, cancelled, "canceled", 60*time.Second)
	})
}
