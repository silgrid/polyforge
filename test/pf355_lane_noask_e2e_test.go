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

// A park that puts a question to the owner keeps the ticket claimed here, and the answer goes on in place. One that asks
// nothing gives the claim up, and the answer starts the ticket again in a new capsule.
func TestParkResumeAndCancel(t *testing.T) {
	for _, asks := range []bool{true, false} {
		t.Run(map[bool]string{true: "asking", false: "asking nothing"}[asks], func(t *testing.T) { parkResumeAndCancel(t, asks) })
	}
}

func parkResumeAndCancel(t *testing.T, asks bool) {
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
	if !asks {
		parkAsksNothing(t, inst, resumed)
		parkAsksNothing(t, inst, cancelled)
	}
	t.Cleanup(func() { killOrphans(resumed); killOrphans(cancelled) })
	d := newSessionDaemon(t, inst)
	d.start()

	park := func(t *testing.T, wi, kind, why string) {
		t.Helper()
		d.pf(t, "submit", wi)
		dir := runNotesDir(d, wi)
		t.Run("hub", func(t *testing.T) {
			if asks {
				inst.waitWIStatus(t, wi, "paused", 120*time.Second)
				refuseClaim(t, inst, wi, "ALREADY_HELD")
				waitUntil(t, 30*time.Second, "the park's reason on the ticket", func() bool {
					return strings.Contains(wiRawWithEvents(t, inst, wi), kind+": "+why)
				})
				return
			}
			inst.waitWIStatus(t, wi, "parked", 120*time.Second)
			wantClaimGivenUp(t, inst, wi)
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
		waitUntil(t, 30*time.Second, "the parked job of "+wi+" to leave the engine", func() bool {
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
		if aside := asideScenes(t, d.capsuleDir(resumed)); (len(aside) == 0) != asks {
			t.Fatalf("former capsules set aside: %v", aside)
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
