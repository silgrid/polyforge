// carries: packages/execution/src/guard/*, packages/execution/src/tools/start.ts, apps/station/src/engine/connect.ts

package test

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

type recoveryRecord struct {
	Kind, Step, Status, Session, Cause, Model, Action, Awaiting, Body string
	Round                                                             int
	Change                                                            *recoveryRecord
}

func recoveryRows(t *testing.T, dir, file string) []recoveryRecord {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(dir, file))
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		t.Fatal(err)
	}
	var rows []recoveryRecord
	for _, line := range bytes.Split(bytes.TrimSpace(raw), []byte{'\n'}) {
		var row recoveryRecord
		if err := json.Unmarshal(line, &row); err != nil {
			t.Fatalf("%s: %v", file, err)
		}
		if row.Change != nil {
			row = *row.Change
		}
		rows = append(rows, row)
	}
	return rows
}

func recoverySpawns(t *testing.T, dir string, n int, bound time.Duration) []map[string]any {
	t.Helper()
	var spawns []map[string]any
	waitUntil(t, bound, "step process and transcript", func() bool {
		spawns = w159Spawns(t, dir, "fakepi.jsonl")
		if len(spawns) < n {
			return false
		}
		path := spawns[n-1]["session"].(string)
		st, err := os.Stat(path)
		if err == nil && st.Mode().IsRegular() && st.Size() > 0 {
			for _, event := range fakeJournal(t, dir) {
				if event["type"] == "prompt" && event["spawn_n"] == spawns[n-1]["spawn_n"] {
					return true
				}
			}
		}
		return false
	})
	return spawns
}

func checkLiveRound(t *testing.T, dir, step string, round int) {
	t.Helper()
	rows := recoveryRows(t, dir, "run.json")
	if len(rows) != 1 || rows[0].Status != "active" || rows[0].Awaiting != "session" || rows[0].Session == "" || rows[0].Step != step || rows[0].Round != round {
		t.Fatalf("expected live %s@%d: %+v", step, round, rows)
	}
}

func waitRecoveryExit(t *testing.T, dir string) {
	t.Helper()
	waitUntil(t, 60*time.Second, "fix never exited without handoff", func() bool {
		for _, c := range recoveryRows(t, dir, "ledger.jsonl") {
			if c.Kind == "step.ended" {
				if c.Cause != "exit_other" {
					t.Fatalf("exit cause: %q", c.Cause)
				}
				return true
			}
		}
		return false
	})
}

// Pi reopens a transcript by session id. A retry advances the round, not the session.
func checkRecoveryRounds(t *testing.T, dir, interrupted, cause string) {
	t.Helper()
	spawns := recoverySpawns(t, dir, 3, 60*time.Second)
	ledger := recoveryRows(t, dir, "ledger.jsonl")
	handoffs := recoveryRows(t, dir, "handoffs.jsonl")
	if len(spawns) != 3 || len(handoffs) != 2 || len(ledger) != 10 || ledger[0].Kind != "run.opened" {
		t.Fatalf("spawns=%d, handoffs=%v, ledger=%v", len(spawns), handoffs, ledger)
	}
	run := recoveryRows(t, dir, "run.json")
	if len(run) != 1 || run[0].Status != "done" || run[0].Session != "" || handoffs[0].Session == handoffs[1].Session {
		t.Fatalf("expected completed run and distinct fix/review sessions: %+v %+v", run, handoffs)
	}
	// Each decision also consumes one CAS round.
	round := 0
	for i, step := range []string{"fix", interrupted, "review"} {
		round++
		s := spawns[i]
		start, end := ledger[1], ledger[2]
		if start.Kind != "step.started" || start.Step != step || start.Session == "" || end.Session != start.Session || s["spawn_n"] != float64(round) {
			t.Fatalf("round %d: %+v -> %+v", i+1, start, end)
		}
		if (i == 0 && interrupted == "fix") || (i == 1 && interrupted == "review") {
			next := ledger[3]
			retry := spawns[i+1]
			if end.Kind != "step.ended" || end.Cause != cause || next.Session != start.Session || next.Model != start.Model ||
				s["session"] != retry["session"] || s["pid"] == retry["pid"] || s["model"] != retry["model"] {
				t.Fatalf("expected one same-model resume after %s: %+v %+v %+v", cause, start, end, next)
			}
			ledger = ledger[2:]
			continue
		}
		h := handoffs[0]
		if end.Kind != "step.handed_off" || h.Step != step || h.Round != round || h.Session != start.Session || h.Status != "done" || ledger[3].Kind != "decision" || ledger[3].Action != map[string]string{"fix": "next", "review": "accept"}[step] {
			t.Fatalf("unexpected %s settlement: %+v, %+v", step, ledger, h)
		}
		round++
		ledger, handoffs = ledger[3:], handoffs[1:]
	}
}
