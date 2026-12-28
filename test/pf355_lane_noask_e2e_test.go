package test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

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

// A park keeps the ticket claimed here, and the answer goes on in place. Once the claim is given up, the answer starts the
// ticket again in a new capsule.
func TestParkResumeAndCancel(t *testing.T) {
	for _, claimed := range []bool{true, false} {
		t.Run(map[bool]string{true: "claimed", false: "given up"}[claimed], func(t *testing.T) { parkResumeAndCancel(t, claimed) })
	}
}

func parkResumeAndCancel(t *testing.T, claimed bool) {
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
			inst.waitWIStatus(t, wi, "paused", 120*time.Second)
			refuseClaim(t, inst, wi, "ALREADY_HELD")
			waitUntil(t, 30*time.Second, "the park's reason on the ticket", func() bool {
				return strings.Contains(wiRawWithEvents(t, inst, wi), kind+": "+why)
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
		if !claimed {
			letClaimGo(t, d, wi)
		}
	}
	t.Run("resume", func(t *testing.T) {
		park(t, resumed, "env", envWhy)
		d.pf(t, "answer", resumed, "--text", "continue")
		inst.waitWIStatus(t, resumed, "done", 120*time.Second)
		if got := fixHandoffs(t, runNotesDir(d, resumed)); len(got) != 2 || got[0].Status != "ask" || got[1].Status != "done" {
			t.Fatalf("fix's hand-offs = %+v, want ask,done", got)
		}
		if aside := asideScenes(t, d.capsuleDir(resumed)); (len(aside) == 0) != claimed {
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
