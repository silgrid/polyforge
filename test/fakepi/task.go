package main

// task.go: the task-lane persona (polyforge#286 dev.29 T0FIX, R6) — the
// one-shot harness an engine's task lane runs for a task, here the
// pre-submit analysis task (polyforge#72): `pi -p --mode json --no-session
// --tools … --model <m>` with the prompt on stdin and PF_TASK_ID in the
// environment (Go internal/polyforge/task/dispatch.go innerArgv/taskEnv, TS
// packages/pf-engine/src/task/dispatch.ts — the TS station adds the task
// token PF_TASK_TOKEN beside it).
//
// The persona is opt-in: it engages only when the install's plan dir holds
// task.json (FAKEPI_PLANS/task.json, taskPlanFile). Without it a task
// dispatch keeps the one-shot persona it always had (runOneShotSummarize:
// one plain line, no usage record — the engine fails the task as
// unmeasured), so no existing scenario changes. With it the process plays
// a task agent: each draft of analysis_write is written, in order, through
// the pf under test (`pf task analysis-write --content -`, the draft on
// stdin — the one write a running analysis task may make; the engine binds
// the ticket from the task's record), each run framed as one bash tool
// execution in the record stream; then ONE assistant turn answers the
// report, carrying the usage the task lane measures (message_update /
// message_end usage, as pi's json mode reports it), and the process exits
// 0. Every step is journaled to FAKEPI_PLANS/task-journal.jsonl (a task has
// no capsule; the plan dir is the scenario's own).

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

// taskPlanFile is the task persona's plan under FAKEPI_PLANS; its
// presence is the opt-in.
const taskPlanFile = "task.json"

// taskJournalFile is the task persona's journal under FAKEPI_PLANS.
const taskJournalFile = "task-journal.jsonl"

// taskPlan is what every task dispatch of the install does.
type taskPlan struct {
	// AnalysisWrite are the drafts written in order through `pf task
	// analysis-write` (each one replaces the ticket's `## 分析` section).
	AnalysisWrite []string `json:"analysis_write"`
	// Report is the task's final assistant text (its report); empty
	// answers a fixed line.
	Report string `json:"report"`
	// HoldUntil, when set, is a path the task waits for (polled, at most
	// taskHoldMax) before draft number HoldBefore (0-based; 0 = before the
	// first): a scenario keeps the analysis running while it acts on the
	// ticket from elsewhere.
	HoldUntil  string `json:"hold_until"`
	HoldBefore int    `json:"hold_before"`
}

// taskHoldMax bounds a hold_until wait: a scenario that never releases the
// hold still sees the task end.
const taskHoldMax = 180 * time.Second

// taskPf is the pf the persona runs: the binary under test beside this
// one (the package's tests swap it for a recorder).
var taskPf = harnessPf

// taskDispatchPlan answers the task plan when this process is an opted-in
// task dispatch: `-p` with pi's json mode, PF_TASK_ID set, and a readable
// FAKEPI_PLANS/task.json. nil = not one (the caller keeps the one-shot
// persona); a plan that does not parse is nil too, journaled.
func taskDispatchPlan() *taskPlan {
	if len(os.Args) < 2 || os.Args[1] != "-p" || os.Getenv("PF_TASK_ID") == "" || claudeArg("--mode") != "json" {
		return nil
	}
	dir := os.Getenv("FAKEPI_PLANS")
	if dir == "" {
		return nil
	}
	raw, err := os.ReadFile(filepath.Join(dir, taskPlanFile))
	if err != nil {
		return nil
	}
	var pl taskPlan
	if err := json.Unmarshal(raw, &pl); err != nil {
		taskJournal("task_plan_error", map[string]any{"err": err.Error()})
		return nil
	}
	return &pl
}

// runTask is the task persona's process: the prompt is the whole stdin.
func runTask(pl *taskPlan) {
	watchTestBinary()
	prompt, _ := io.ReadAll(os.Stdin)
	taskRun(pl, string(prompt))
	os.Exit(0)
}

// taskRun plays one task dispatch over prompt (see the file comment).
func taskRun(pl *taskPlan, prompt string) {
	cwd, _ := os.Getwd()
	taskJournal("task_spawn", map[string]any{
		"pid":             os.Getpid(),
		"task_id":         os.Getenv("PF_TASK_ID"),
		"model":           claudeArg("--model"),
		"argv":            os.Args,
		"cwd":             cwd,
		"prompt_bytes":    len(prompt),
		"prompt_sha256":   promptDigest(prompt),
		"prompt_headings": promptHeadings(prompt),
		"task_token_set":  os.Getenv("PF_TASK_TOKEN") != "",
	})
	for i, draft := range pl.AnalysisWrite {
		if pl.HoldUntil != "" && i == pl.HoldBefore {
			taskHold(pl.HoldUntil)
		}
		callID := fmt.Sprintf("call_analysis_write_%d", i+1)
		command := "pf task analysis-write --content -"
		emitRecord(map[string]any{"type": "agent_start"})
		emitRecord(map[string]any{"type": "turn_start"})
		emitRecord(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant", "stopReason": "pending", "content": []any{}}})
		emitRecord(map[string]any{"type": "message_end", "message": map[string]any{"role": "assistant", "stopReason": "toolUse", "content": []any{}}})
		emitRecord(map[string]any{"type": "tool_execution_start", "toolCallId": callID, "toolName": "bash",
			"args": map[string]any{"command": command}})
		cmd := exec.Command(taskPf(), "task", "analysis-write", "--content", "-")
		cmd.Stdin = strings.NewReader(draft)
		cmd.Env = harnessEnv() // the station's environment as handed to the task, the bin dir first
		out, err := cmd.CombinedOutput()
		emitRecord(map[string]any{"type": "tool_execution_end", "toolCallId": callID, "toolName": "bash", "result": map[string]any{}})
		emitRecord(map[string]any{"type": "turn_end", "message": map[string]any{"role": "assistant", "stopReason": "toolUse", "content": []any{}}, "toolResults": []any{}})
		taskJournal("analysis_write", map[string]any{"n": i + 1, "exit_code": exitOf(err), "output": string(out)})
	}
	report := pl.Report
	if strings.TrimSpace(report) == "" {
		report = "fakepi task: done"
	}
	emitAssistantTurn(nil, report, "")
	taskJournal("task_end", map[string]any{"report": report})
}

// taskHold waits for path to exist (at most taskHoldMax).
func taskHold(path string) {
	deadline := time.Now().Add(taskHoldMax)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(path); err == nil {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	taskJournal("task_hold_released", map[string]any{"task_id": os.Getenv("PF_TASK_ID")})
}

// taskJournal appends one record to FAKEPI_PLANS/task-journal.jsonl (best
// effort: a journal failure never changes the run).
func taskJournal(kind string, body map[string]any) {
	dir := os.Getenv("FAKEPI_PLANS")
	if dir == "" {
		return
	}
	body = withKind(body, kind)
	raw, err := json.Marshal(body)
	if err != nil {
		return
	}
	f, err := os.OpenFile(filepath.Join(dir, taskJournalFile), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		return
	}
	defer f.Close()
	_, _ = f.Write(append(raw, '\n'))
}
