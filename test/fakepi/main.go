// Command fakepi is the v1 e2e stand-in for the real `pi --mode rpc`
// harness binary — envelope edition (polyforge#106: the WI-Agent RPC
// lane is deleted; the Go driver spawns one process per step). The
// daemon derives it as the step process (--pi-bin); it speaks the REAL
// v1 envelope pinned by internal/polyforge/runtime/spawn.go and the
// record shapes frozen in internal/polyforge/observe/stream.go:
//
//   - stdin: one JSON command object per line; prompt commands
//     {"id":..,"type":"prompt","message":..} are the only commands
//     honored;
//   - stdout: response records {"id","type":"response","command":"prompt",
//     "success":true} echo the command id; assistant text rides the
//     message_start/message_update/message_end event burst; tool
//     executions ride tool_execution_start/tool_execution_end;
//   - capsule-side execution state: runtime-state/execution.json is
//     written atomically (tmp+rename) with a MONOTONIC Version per
//     write — the v1 zero-blocking agent contract (v1 ruling C3 (archive/v1-architecture-spec.md)) the
//     observe lane polls;
//   - a harness transcript is appended at the session path the driver's
//     derivation declares (--session on a resume, the token-named
//     capsule copy session/session-<handle>[#N].jsonl otherwise), so
//     crash-recovery scenarios exercise the real resume path.
//
// Scripted behavior: the process reads a JSON plan file at startup
// (FAKEPI_PLANS/<PF_WI_ID>.json, falling back to
// FAKEPI_PLANS/default.json). The plan is re-read on every process
// start, so a scenario rewrites the file to change what a RE-DERIVED
// agent does. The Nth envelope action fires for spawn N (see drive.go).
//
// Besides the action list the plan carries per-derivation-kind modes.
// fail_spawn_resume / fail_spawn_fresh are the must-fail-AT-SPAWN mode:
// the selected derivation exits before reading one byte of stdin, so the
// daemon's initial-prompt injection breaks the pipe and Spawn returns an
// error — the spawn-failure ladder, as opposed to the observe lane's
// agent-death lane that every other death here produces. The original
// derivation is never selected (the flags key on `--session` and on
// the derivation counter PF_SPAWN_N: a fresh RE-derivation carries a
// counter > 1, the original carries 1). drive.go states the mode's
// pipe-capacity contract; it is not optional.
//
// Known deviation from the real harness (inherited from the v0 double):
// stdin EOF does not exit — the process parks alive, which the
// daemon-crash scenarios need (the WI agent must survive its parent's
// death). There is no model behind a turn: every "run" is a canned
// record burst. Because it never exits on its own, it watches the test
// binary instead: with FAKEPI_TEST_PID set (the acceptance TestMain sets
// it), the process exits once that pid is gone — an agent orphaned by a
// killed or timed-out test run (no test cleanup runs then) does not
// linger for hours.
//
// Test-only helper; nothing in production imports or references it.
package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// journalPath is the fake agent's own assertion ledger inside the
// capsule (logs/ is a committed sync surface, so the journal rides the
// capsule git chain and is assertable from the sealed scene too).
const journalPath = "logs/fakepi.jsonl"

// outMu serializes stdout record emission between the stdin command loop and
// the drive goroutine.
var outMu sync.Mutex

// drv is the drive-mode state (nil never happens here: the v1 fake is
// always a scripted executor).
var drv *driveEnv

func main() {
	if len(os.Args) == 3 && os.Args[1] == "--offline" && os.Args[2] == "--version" {
		fmt.Println("1.4.0")
		return
	}
	// polyforge#159: the same binary is the fake `claude` (claude.go)
	if len(os.Args) > 1 && os.Args[1] == "--version" {
		fmt.Println(fakeClaudeVersion + " (Claude Code)")
		return
	}
	if len(os.Args) > 1 && os.Args[1] == "-p" {
		// polyforge#286 R6: an opted-in task dispatch (FAKEPI_PLANS/task.json,
		// PF_TASK_ID, pi's json mode) is the task persona (task.go)
		if pl := taskDispatchPlan(); pl != nil {
			runTask(pl)
			return
		}
		// polyforge#224: a -p process with NO step identity (no PF_WI_ID;
		// a claude step spawn always carries --session-id/--resume) is the
		// daemon's one-shot summarize dispatch — pi -p --model <m> /
		// claude -p <ctx> --model <m>, the prompt on stdin.
		if os.Getenv("PF_WI_ID") == "" && claudeArg("--session-id") == "" && claudeArg("--resume") == "" {
			runOneShotSummarize()
			return
		}
		runClaude()
		return
	}
	watchTestBinary()
	if os.Getenv("PF_ACTOR") == "butler" || claudeHasFlag("--no-session") {
		drv = &driveEnv{}
		serveRPC()
		return
	}
	if step := os.Getenv("FAKEPI_STEP"); step != "" {
		var err error
		drv, err = scenarioDrive(step)
		if err != nil {
			fmt.Fprintln(os.Stderr, "fakepi:", err)
			os.Exit(2)
		}
		serveRPC()
		return
	}
	drv = newDriveEnv()
	if drv == nil {
		parkForever()
	}
	if drv.mustFail {
		// The must-fail-at-spawn mode (plan.FailSpawnResume /
		// plan.FailSpawnFresh): die at birth. Nothing of this derivation
		// may be observable as a LIVE agent — no agent_settled record, no
		// transcript line, no stdin read — because the daemon's Spawn must
		// fail at prompt injection rather than hand back a working handle.
		// The journal line is the one exception and it is safe: the parent
		// already wrote this derivation's spawn-journal entry BEFORE the
		// prompt, so the failed derivation is on the record either way,
		// and a scenario needs to see that the mode really engaged.
		drv.journal("spawn_fail", map[string]any{
			"pid":     os.Getpid(),
			"handle":  drv.handle,
			"spawn_n": drv.spawnN,
			"resume":  drv.resumed,
			"wi":      drv.wi,
			"mode":    "must_fail_at_spawn",
		})
		os.Exit(9)
	}
	if bad := drv.badModel(); bad != "" {
		// the model-pin failure (F4): the harness cannot resolve the
		// pinned model and exits non-zero at startup with the error on
		// stderr — an exit WITHOUT a result envelope, model-class.
		drv.journal("model_fail", map[string]any{"model": bad, "spawn_n": drv.spawnN, "pid": os.Getpid()})
		fmt.Fprintf(os.Stderr, "error: model %q not found (unknown model); available models: none\n", bad)
		os.Exit(1)
	}
	drv.journal("spawn", map[string]any{
		"pid":     os.Getpid(),
		"handle":  drv.handle,
		"spawn_n": drv.spawnN,
		"resume":  drv.resumed,
		"session": drv.sessionArg,
		"model":   pinnedModelOf(),
		"wi":      drv.wi,
		// v4 acceptance ledger: the derivation's
		// full argv and the agent-directory override the launcher passed, so
		// the e2e suite can pin the step agent's launch configuration
		// (PI_CODING_AGENT_DIR present, --no-extensions absent) through the
		// capsule's committed logs surface, without engine internals.
		"argv":      os.Args,
		"agent_dir": os.Getenv("PI_CODING_AGENT_DIR"),
	})
	if !drv.plan.SessionTurn {
		go runDriveLoop(drv)
	}
	serveRPC()
	// The crash drills need the WI agent to survive its parent's death.
	parkForever()
}

func serveRPC() {
	sessionID := claudeArg("--session-id")
	if dir := claudeArg("--session-dir"); dir != "" && sessionID != "" {
		drv.transcript = filepath.Join(dir, sessionID+".jsonl")
	}
	state := map[string]any{"sessionId": sessionID, "sessionFile": drv.transcript}
	// RPC startup: the real harness emits agent_settled for the fresh
	// session before any prompt arrives.
	emitRecord(map[string]any{"type": "agent_settled"})
	drv.appendTranscript(map[string]any{"t": "spawn", "at": nowStamp(), "handle": drv.handle, "spawn_n": drv.spawnN, "resume": drv.resumed})

	sc := bufio.NewScanner(os.Stdin)
	sc.Buffer(make([]byte, 1<<20), 8<<20)
	for sc.Scan() {
		var cmd struct {
			ID                       string `json:"id"`
			Type                     string `json:"type"`
			Message                  string `json:"message"`
			StreamingBehavior        string `json:"streamingBehavior"`
			Provider, ModelID, Level string
		}
		if json.Unmarshal(sc.Bytes(), &cmd) != nil {
			continue
		}
		switch cmd.Type {
		case "get_available_thinking_levels":
			levels := []string{"off", "minimal", "low", "medium", "high", "xhigh"}
			emitRecord(map[string]any{"type": "response", "command": cmd.Type, "success": true, "id": cmd.ID, "data": map[string]any{"levels": levels}})
		case "get_session_stats":
			emitRecord(map[string]any{"type": "response", "command": cmd.Type, "success": true, "id": cmd.ID, "data": map[string]any{}})
		case "get_state", "set_model", "set_thinking_level":
			switch cmd.Type {
			case "set_model":
				state["model"] = map[string]string{"provider": cmd.Provider, "id": cmd.ModelID}
				drv.journal(cmd.Type, map[string]any{"spawn_n": drv.spawnN, "provider": cmd.Provider, "modelId": cmd.ModelID})
			case "set_thinking_level":
				state["thinkingLevel"] = cmd.Level
				drv.journal(cmd.Type, map[string]any{"spawn_n": drv.spawnN, "level": cmd.Level})
			}
			emitRecord(map[string]any{"type": "response", "command": cmd.Type, "success": true, "id": cmd.ID, "data": state})
		case "prompt":
			drv.handlePrompt(cmd.ID, cmd.Message, cmd.StreamingBehavior)
		case "steer", "follow_up":
			// queued like the real harness; an open turn here never
			// closes, so a queued message is never delivered (see
			// handlePrompt)
			drv.queueMessage(cmd.ID, cmd.Type, cmd.Message)
		}
	}
}

// handlePrompt routes one prompt command as pi 1.4.0 does (verified live,
// see runtime/spawn.go SendMessage): idle, it starts a run (answerPrompt);
// while a run is active — between the agent_start and agent_settled this
// process emitted — a prompt without streamingBehavior is REFUSED with
// pi's own error text, and one with it is queued. This fake has no model
// behind a turn: the only runs that stay active are the open-turn shapes
// (park, open_turn), which never close, so a queued message is
// acknowledged, journaled and never delivered — exactly the gap the
// delivery marker exists for.
func (drv *driveEnv) handlePrompt(id, message, streamingBehavior string) {
	if !isStreaming() {
		drv.answerPrompt(id, message)
		return
	}
	if streamingBehavior == "" {
		emitRecord(map[string]any{
			"id": id, "type": "response", "command": "prompt", "success": false,
			"error": "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
		})
		drv.journal("prompt_refused", map[string]any{"spawn_n": drv.spawnN, "id": id, "message": message})
		return
	}
	drv.queueMessage(id, "prompt", message)
}

// queueMessage acknowledges a message that arrived while a run is active
// (a prompt with streamingBehavior, a steer, a follow_up): the response
// with disposition "queued" and a queue_update record, as the real
// harness emits them. The message is delivered at the run's next turn
// boundary (drainSteers, as pi hands a steering message to the model
// after the current assistant turn's tool calls): the open-turn shapes
// (park, open_turn) never reach one, so there a queued message is
// acknowledged, journaled and never delivered — exactly the gap the
// delivery marker exists for.
func (drv *driveEnv) queueMessage(id, command, message string) {
	emitRecord(map[string]any{
		"id": id, "type": "response", "command": command, "success": true,
		"data": map[string]any{"disposition": "queued"},
	})
	emitRecord(map[string]any{"type": "queue_update", "steering": []any{message}, "followUp": []any{}})
	drv.journal("message_queued", map[string]any{"spawn_n": drv.spawnN, "id": id, "command": command, "message": message})
	drv.mu.Lock()
	drv.steers = append(drv.steers, queuedMessage{id: id, message: message})
	drv.mu.Unlock()
}

// queuedMessage is one steering message waiting for a turn boundary.
type queuedMessage struct{ id, message string }

// drainSteers delivers the queued steering messages at a turn boundary
// the way pi does: each one is handed to the model as a user message —
// the stream's `message_start` with role user and the text verbatim (what
// the daemon's delivery watch reads the marker from) — and recorded in
// the session file first, as pi records a user message before the model
// call. Journaled as message_delivered.
func (drv *driveEnv) drainSteers() {
	drv.mu.Lock()
	queued := drv.steers
	drv.steers = nil
	drv.mu.Unlock()
	for _, q := range queued {
		drv.appendTranscript(map[string]any{"t": "user", "at": nowStamp(), "steer": true, "text": q.message})
		emitUserMessage(q.message)
		drv.journal("message_delivered", map[string]any{"spawn_n": drv.spawnN, "id": q.id, "message": q.message})
	}
}

// Session history records only completed messages.
func emitUserMessage(text string) {
	message := map[string]any{
		"role": "user", "content": []any{map[string]any{"type": "text", "text": text}},
	}
	emitRecord(map[string]any{"type": "message_start", "message": message})
	emitRecord(map[string]any{"type": "message_end", "message": message})
}

// answerPrompt answers one prompt command the way pi does: the command
// echo, then exactly ONE assistant turn. A spawn whose scripted action is
// an error_turn or end_turn answers with that action's own turn (real pi
// answers a prompt with one turn; a separate greeting turn before it would
// open an ok-ended turn whose grace the scripted turn then races — under
// load the supervisor judged that greeting ended_without_result); any
// other spawn answers with the plain greeting turn, a zero-signal spawn
// with no turn at all. A second prompt to the same process gets the
// greeting: the scripted turn fires once. Every prompt is written to the
// transcript as a user line first (the real harness records the user
// message in the session file before the turn), which is what a delivery
// check reads the message marker from.
func (drv *driveEnv) answerPrompt(id, message string) {
	emitRecord(map[string]any{
		"id": id, "type": "response", "command": "prompt", "success": true,
		"data": map[string]any{"disposition": "started"},
	})
	if os.Getenv("PF_ACTOR") == "butler" {
		drv.projectPrompt(message)
		return
	}
	drv.promptsSeen++
	drv.journal("prompt", map[string]any{
		"spawn_n": drv.spawnN,
		// the prompt's ordinal within THIS process: 1 is the dispatch's
		// initial prompt, a later one is a message into the resident
		// session
		"n_in_session": drv.promptsSeen,
		// the EWR feedback is the phrase shared by the
		// full-prompt notice and the first same-session retry's short
		// reminder (spawn.go, workflow contract 4: "ended without `pf
		// step handoff`"); keep this in step with spawn.go.
		"ended_without_result_hint": strings.Contains(message, "ended without `pf step handoff`"),
		// polyforge#175: a fresh dispatch after a candidate switch
		// (possibly from another harness) carries the previous
		// transcript as read-only reference
		"prompt_has_reference": strings.Contains(message, "Previous attempt (read-only reference)"),
		// the trace of what the agent was handed (polyforge#286 R11):
		// size, digest and the level-1 headings (the prompt's parts) —
		// the full text of the dispatch's initial prompt is beside the
		// journal (fakepi-prompt-<N>.txt), every prompt in the transcript
		"prompt_bytes":    len(message),
		"prompt_sha256":   promptDigest(message),
		"prompt_headings": promptHeadings(message),
	})
	drv.appendTranscript(map[string]any{"t": "user", "at": nowStamp(), "n_in_session": drv.promptsSeen, "text": message})
	// the prompt handed to the model is a user message in the stream
	// (the daemon's delivery watch reads an owner message's marker from
	// it, PR 6d) — except on the zero-signal shape (Silent: rule 0's
	// harness emits no work record at all)
	if !drv.silentThisSpawn() {
		emitUserMessage(message)
	}
	// the full prompt lands beside the journal (polyforge#21: the
	// retry-shape scenarios assert the dispatched prompt; the claude
	// persona already persists fakeclaude-prompt-<N>.txt, this is the
	// pi twin). Best effort: a write failure never affects the run. Only
	// the dispatch's initial prompt: a later message never overwrites it.
	if drv.promptsSeen == 1 {
		_ = os.WriteFile(filepath.Join("logs", "fakepi-prompt-"+strconv.Itoa(drv.spawnN)+".txt"), []byte(message), 0o644)
	}
	if drv.plan != nil && drv.plan.SessionTurn && drv.promptsSeen == 1 {
		go drv.stepPrompt(*drv.currentAction())
		return
	}
	if act := drv.promptTurnAction(); act != nil && !drv.promptTurnDone {
		drv.promptTurnDone = true
		if act.OpenTurn && os.Getenv("FAKEPI_STEP") != "" {
			drv.runCommands(act.Run)
			drv.beginOpenTurn("open_turn")
			return
		}
		drv.emitScriptedTurn(*act)
		return
	}
	if act := drv.currentAction(); drv.promptsSeen > 1 && act != nil && act.OnMessage != nil {
		// a later message into the resident session (the owner-message
		// relay, PR 6d): the scripted on_message turn, in this dispatch
		drv.journal("on_message", map[string]any{"spawn_n": drv.spawnN, "n_in_session": drv.promptsSeen, "message": message})
		drv.runEnvelopeAction(*act.OnMessage)
		return
	}
	// the initial instruction: a plain assistant turn — unless this
	// dispatch's action is the zero-signal harness (Silent: not even
	// the greeting turn; rule 0's shape)
	if !drv.silentThisSpawn() {
		emitAssistantTurn(drv, "fakepi: instruction received; standing by.", "")
	}
}

// emitAssistantTurn streams one complete assistant message as the real
// event sequence. stopReason != "" marks a provider-error turn: the
// failure rides the ordinary records (message_start, message_end AND
// turn_end all carry stopReason=error + errorMessage — there is no
// type:"error" record).
func emitAssistantTurn(d *driveEnv, text, errMsg string) {
	message := map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "text", "text": text}}}
	if errMsg != "" {
		message["stopReason"] = "error"
		message["errorMessage"] = errMsg
	}
	usage := map[string]any{
		"input": 0, "output": len(text), "cacheRead": 0, "cacheWrite": 0,
		"totalTokens": len(text),
		"cost":        map[string]any{"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "total": 0},
	}
	firstDelta := text
	if len(firstDelta) > 16 { // two deltas: the ack line may straddle chunks
		firstDelta = text[:16]
	}
	emitRecord(map[string]any{"type": "agent_start"})
	emitRecord(map[string]any{"type": "turn_start"})
	emitRecord(map[string]any{"type": "message_start", "message": message})
	emitRecord(map[string]any{"type": "message_update", "usage": usage,
		"assistantMessageEvent": map[string]any{"type": "text_start", "contentIndex": 0}})
	emitRecord(map[string]any{"type": "message_update", "usage": usage,
		"assistantMessageEvent": map[string]any{"type": "text_delta", "contentIndex": 0, "delta": firstDelta}})
	if firstDelta != text {
		emitRecord(map[string]any{"type": "message_update", "usage": usage,
			"assistantMessageEvent": map[string]any{"type": "text_delta", "contentIndex": 0, "delta": text[len(firstDelta):]}})
	}
	emitRecord(map[string]any{"type": "message_update", "usage": usage,
		"assistantMessageEvent": map[string]any{"type": "text_end", "contentIndex": 0, "content": text}})
	emitRecord(map[string]any{"type": "message_end", "message": message})
	emitRecord(map[string]any{"type": "turn_end", "message": message, "toolResults": []any{}})
	emitRecord(map[string]any{"type": "agent_end", "messages": []any{message}, "willRetry": false})
	emitRecord(map[string]any{"type": "agent_settled"})
	if d != nil {
		d.appendTranscript(map[string]any{"t": "turn", "at": nowStamp(), "text": text, "stop_reason": stopOf(errMsg)})
	}
}

// emitErrorRound streams one error-ended assistant turn the way pi does
// when the provider call fails before any content (no deltas), closing
// with agent_end carrying willRetry (true while pi's own auto-retry
// still has attempts left).
func emitErrorRound(errMsg string, willRetry bool) {
	message := map[string]any{"role": "assistant", "content": []any{}, "stopReason": "error", "errorMessage": errMsg}
	emitRecord(map[string]any{"type": "agent_start"})
	emitRecord(map[string]any{"type": "turn_start"})
	emitRecord(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant", "content": []any{}}})
	emitRecord(map[string]any{"type": "message_end", "message": message})
	emitRecord(map[string]any{"type": "turn_end", "message": message, "toolResults": []any{}})
	emitRecord(map[string]any{"type": "agent_end", "messages": []any{message}, "willRetry": willRetry})
}

// emitOpenTurn opens a turn and never closes it: the in-flight silence
// the hang watchdog discriminates on.
func emitOpenTurn() {
	emitRecord(map[string]any{"type": "agent_start"})
	emitRecord(map[string]any{"type": "turn_start"})
	emitRecord(map[string]any{"type": "message_start", "message": map[string]any{
		"role": "assistant", "stopReason": "pending", "content": []any{},
	}})
}

func stopOf(errMsg string) string {
	if errMsg != "" {
		return "error"
	}
	return "stop"
}

// emitRecord writes ONE protocol record to stdout (JSON + LF) and keeps
// the run-active flag the real harness's isStreaming stands for: set by
// agent_start, cleared by agent_settled (the records this process emits
// are the only runs it has).
func emitRecord(rec map[string]any) {
	raw, err := json.Marshal(rec)
	if err != nil {
		return
	}
	outMu.Lock()
	defer outMu.Unlock()
	switch rec["type"] {
	case "agent_start":
		streaming = true
	case "agent_settled":
		streaming = false
	}
	fmt.Fprintln(stdout, string(raw))
}

// streaming: a run is active (guarded by outMu, see emitRecord).
var streaming bool

// isStreaming reports whether a run is active — pi's isStreaming, the
// state that decides how a prompt command is taken (handlePrompt).
func isStreaming() bool {
	outMu.Lock()
	defer outMu.Unlock()
	return streaming
}

// stdout is where the records go (the package's tests capture it).
var stdout io.Writer = os.Stdout

// watchTestBinary exits the process once the test binary named by
// FAKEPI_TEST_PID is gone (see the package doc). No-op without it.
func watchTestBinary() {
	pid, err := strconv.Atoi(os.Getenv("FAKEPI_TEST_PID"))
	if err != nil || pid <= 1 {
		return
	}
	go func() {
		for {
			if syscall.Kill(pid, 0) == syscall.ESRCH {
				os.Exit(97)
			}
			time.Sleep(time.Second)
		}
	}()
}

func parkForever() {
	for {
		time.Sleep(time.Hour)
	}
}

func nowStamp() string { return time.Now().UTC().Format(time.RFC3339Nano) }

type spawnJournalEntry struct {
	PID           int    `json:"pid"`
	Step          string `json:"step_id"`
	WorkItem      string `json:"work_item"`
	SessionHandle string `json:"session_handle"`
	SpawnN        int    `json:"spawn_n"`
	Transcript    string `json:"transcript"`
}

func sessionDispatch(wi string) (spawnJournalEntry, bool) {
	step := os.Getenv("PF_STEP")
	round, err := strconv.Atoi(os.Getenv("PF_ROUND"))
	id := claudeArg("--session-id")
	if resume := claudeArg("--resume"); resume != "" {
		id = resume
	}
	if err != nil || wi == "" || round < 1 || id == "" || step == "" {
		return spawnJournalEntry{}, false
	}
	entry := spawnJournalEntry{PID: os.Getpid(), Step: step, WorkItem: wi, SessionHandle: id, SpawnN: round, Transcript: filepath.Join(claudeArg("--session-dir"), id+".jsonl")}
	appendJournalLine(dispatchLog, map[string]any{"step_id": step, "spawn_n": round, "work_item": wi})
	return entry, true
}

// Resuming the same round must not consume another by-step action.
const dispatchLog = "logs/fake-dispatches.jsonl"

func spawnEntries(wi string) []spawnJournalEntry {
	path := dispatchLog
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	var out []spawnJournalEntry
	for _, line := range strings.Split(string(raw), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		var e spawnJournalEntry
		if json.Unmarshal([]byte(line), &e) != nil {
			continue
		}
		if wi != "" && e.WorkItem != "" && e.WorkItem != wi {
			continue
		}
		out = append(out, e)
	}
	return out
}

// stepDispatchN answers which dispatch of its step self is (1 for the
// step's first): the distinct spawn ordinals the journal records for
// self's step, up to self's own (a by-step plan's cursor, plan.ByStep).
func stepDispatchN(wi string, self spawnJournalEntry) int {
	return countStepSpawns(spawnEntries(wi), self)
}

// countStepSpawns is stepDispatchN over the given journal entries.
func countStepSpawns(entries []spawnJournalEntry, self spawnJournalEntry) int {
	seen := map[int]bool{self.SpawnN: true}
	for _, e := range entries {
		if e.Step == self.Step && e.SpawnN > 0 && e.SpawnN < self.SpawnN {
			seen[e.SpawnN] = true
		}
	}
	return len(seen)
}

// transcriptPathOf resolves this process's transcript file: the --session
// argv on a resume derivation, else the transcript path the runtime
// declared for this derivation in the spawn journal.
func transcriptPathOf(entry spawnJournalEntry) string {
	args := os.Args
	for i := 0; i+1 < len(args); i++ {
		if args[i] == "--session" {
			return args[i+1]
		}
	}
	return entry.Transcript
}
