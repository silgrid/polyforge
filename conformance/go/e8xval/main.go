// Command e8xval is the Go side of the E8 cross-implementation test (polyforge#286 dev.29 E8):
// packages/pf-engine's test/task/xval.test.ts builds it (GOWORK=off) and drives it with one subcommand per call:
//
//	e8xval write <dataDir>          Go writes the fixture records below into <dataDir>/task-reports (task.Store.Save)
//	                                and prints them, as Go marshals them, one JSON array on stdout
//	e8xval read <dataDir>           Go reads every record there (task.Store.List) and prints the array
//	e8xval prune <dataDir> <now>    Go prunes there at <now> (RFC 3339) and prints the count
//	e8xval run <dataDir> <ws> <claudeBin> <wi>
//	                                one analysis task on the real Go manager and ExecRunner with the fake claude
//	                                <claudeBin>; prints the stored record's bytes
//
// It calls only the exported API of internal/polyforge/task. It is deleted with the Go engine it exercises (or turned
// into frozen vectors first).
package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"github.com/silgrid/polyforge/internal/common/protocol"
	"github.com/silgrid/polyforge/internal/polyforge/task"
)

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "e8xval:", err)
		os.Exit(1)
	}
}

func run(args []string) error {
	if len(args) < 2 {
		return fmt.Errorf("usage: e8xval write|read|prune|run <dataDir> …")
	}
	s := task.NewStore(args[1])
	switch args[0] {
	case "write":
		recs := fixtures()
		for _, t := range recs {
			if err := s.Save(t); err != nil {
				return err
			}
		}
		return printJSON(recs)
	case "read":
		all, err := s.List()
		if err != nil {
			return err
		}
		return printJSON(all)
	case "prune":
		now, err := time.Parse(time.RFC3339Nano, args[2])
		if err != nil {
			return err
		}
		n, err := s.Prune(now)
		if err != nil {
			return err
		}
		return printJSON(n)
	case "run":
		return runTask(s, args[2], args[3], args[4])
	}
	return fmt.Errorf("unknown subcommand %q", args[0])
}

func printJSON(v any) error {
	raw, err := json.Marshal(v)
	if err != nil {
		return err
	}
	_, err = os.Stdout.Write(append(raw, '\n'))
	return err
}

// fixtures are the dev.28 shapes a TS station meets on disk: a running record (zero ended_at, a live context Go
// never persists in practice but Save writes when set), a finished analysis task with nanosecond times in a non-UTC
// zone, attempts and a long multi-byte report, and an old message-analyzer record carrying the read-only keys.
func fixtures() []task.Task {
	zone := time.FixedZone("", 8*3600)
	created := time.Date(2026, 12, 4, 10, 0, 0, 123456789, zone)
	tokens := int64(4300)
	return []task.Task{
		{
			ID:    "task_00000000000000a1",
			Spec:  task.Spec{Project: "demo", Prompt: "hi <&>", Candidates: []string{"pi:a/b"}, MaxDuration: 40 * time.Minute, MaxTokens: 1000000},
			State: task.StateRunning, CreatedAt: created, StartedAt: created, Candidate: "pi:a/b", TokensConsumed: 12,
			Context: &protocol.ContextUsage{Tokens: &tokens, Model: "openai/m1", AsOf: "2026-12-04T02:00:01Z"},
		},
		{
			ID: "task_00000000000000a2",
			Spec: task.Spec{Project: "demo", Prompt: "分析\n第二行", Candidates: []string{"claude:opus", "pi:a/b"},
				MaxDuration: 40 * time.Minute, MaxTokens: 1000000, AnalysisOf: "wi_x", AnalysisRetries: 1, CallerID: "usr_c", Reporter: "Carol"},
			State: task.StateCompleted, CreatedAt: created.Add(time.Second), StartedAt: created.Add(time.Second),
			EndedAt: created.Add(90*time.Second + 7), Candidate: "pi:a/b", WallConsumed: 89*time.Second + 7, TokensConsumed: 999,
			Report: "报告 line <b>&</b>\n" + "末行", Truncated: true,
			Attempts: []task.Attempt{{Candidate: "claude:opus", Cause: "harness_silent", Evidence: "no work-class signal within 10m0s of dispatch"}},
		},
		{
			ID:    "task_00000000000000a3",
			Spec:  task.Spec{Project: "demo", Prompt: "old", MaxDuration: 5 * time.Minute, MaxTokens: 100000, ReadOnlyTools: true, Synchronous: true},
			State: task.StateFailed, CreatedAt: created.Add(-time.Hour).UTC(), Error: "pi:a/b: boom",
		},
	}
}

// runTask runs one analysis task to its end on the Go manager and prints the stored record.
func runTask(s *task.Store, ws, claudeBin, wi string) error {
	m := task.NewManager(task.Config{
		Store:   s,
		Runner:  &task.ExecRunner{ClaudeBin: func() string { return claudeBin }, ClaudeConfigDir: filepath.Join(ws, ".no-claude-config"), DaemonID: "d-xval"},
		Resolve: func(string) ([]string, string, error) { return []string{"claude:m"}, "steps.demo.task.models", nil },
		WorkDir: func(string) (string, error) { return ws, nil },
	})
	defer m.Close()
	t, err := m.Spawn(task.Spec{Project: "demo", Prompt: "analyse " + wi, AnalysisOf: wi})
	if err != nil {
		return err
	}
	deadline := time.Now().Add(60 * time.Second)
	for time.Now().Before(deadline) {
		cur, err := m.Show(t.ID)
		if err == nil && cur.State.Terminal() {
			raw, err := os.ReadFile(filepath.Join(s.Dir(), t.ID+".json"))
			if err != nil {
				return err
			}
			_, err = os.Stdout.Write(append(raw, '\n'))
			return err
		}
		time.Sleep(20 * time.Millisecond)
	}
	return fmt.Errorf("task %s did not end", t.ID)
}
