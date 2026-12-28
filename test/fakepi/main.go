// Command fakepi stands in for the real `pi --mode rpc`, one process per step; run with -p it is the fake `claude` (claude.go).
// It reads one JSON command per line on stdin, echoes a prompt's id in its response, writes pi's event records to stdout and
// the transcript to the session file its arguments name, so that crash recovery really resumes.
// The script is a JSON plan (plan, drive.go): FAKEPI_PLANS/<PF_WI_ID>.json or default.json, read at every process start.
// Unlike the real harness it does not exit on stdin EOF: the crash scenarios need an agent that outlives the daemon. It exits
// instead once the test binary FAKEPI_TEST_PID names is gone, so that a killed test run leaves no agent behind.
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

// journalPath lies in logs/, which the capsule's git chain carries, so the sealed scene can be asserted too.
const journalPath = "logs/fakepi.jsonl"

// outMu serializes stdout records between the stdin loop and the other goroutines.
var outMu sync.Mutex

var drv *driveEnv

func main() {
	if len(os.Args) == 3 && os.Args[1] == "--offline" && os.Args[2] == "--version" {
		fmt.Println("1.4.0")
		return
	}
	// The same binary is the fake `claude` (claude.go).
	if len(os.Args) > 1 && os.Args[1] == "--version" {
		fmt.Println(fakeClaudeVersion + " (Claude Code)")
		return
	}
	if len(os.Args) > 1 && os.Args[1] == "-p" {
		// Without a step identity, -p is a one-shot summary call.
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
		// Die at birth: nothing of this process may look like a live agent, so no record, no transcript line and no stdin read. The
		// journal line lets the scenario see that the mode engaged.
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
		// An unresolvable pinned model: a non-zero exit at startup, the error on stderr.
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
		// The launch configuration, for the scenarios to pin without engine internals.
		"argv":      os.Args,
		"agent_dir": os.Getenv("PI_CODING_AGENT_DIR"),
	})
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
	// The real harness emits agent_settled for a session before any prompt arrives.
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
			drv.queueMessage(cmd.ID, cmd.Type, cmd.Message)
		}
	}
}

// handlePrompt takes a prompt as pi does: idle, it starts a run; while a run is active a prompt without streamingBehavior is
// refused with pi's own error text, and one with it is queued.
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

// queueMessage answers as the real harness does and leaves the message for the next turn boundary (drainSteers). park and
// open_turn never reach one: there a message is acknowledged but never delivered.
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

type queuedMessage struct{ id, message string }

// drainSteers hands each queued message over as pi does: written to the session file, then a user message in the stream, which
// the host takes as its delivery.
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

// answerPrompt answers with exactly one assistant turn: a greeting before a scripted turn would end normally and be judged as
// a turn without a result. The scripted turn fires once; every prompt goes to the transcript first.
func (drv *driveEnv) answerPrompt(id, message string) {
	emitRecord(map[string]any{
		"id": id, "type": "response", "command": "prompt", "success": true,
		"data": map[string]any{"disposition": "started"},
	})
	if os.Getenv("PF_ACTOR") == "butler" {
		drv.ticketPrompt(message)
		return
	}
	drv.promptsSeen++
	drv.journal("prompt", map[string]any{
		"spawn_n": drv.spawnN,
		// 1 is the dispatch's initial prompt, a later one a message into the resident session.
		"n_in_session":              drv.promptsSeen,
		"ended_without_result_hint": strings.Contains(message, "ended without `pf step handoff`"),
		"prompt_has_reference":      strings.Contains(message, "Previous attempt (read-only reference)"),
		"prompt_bytes":              len(message),
		"prompt_sha256":             promptDigest(message),
		"prompt_headings":           promptHeadings(message),
	})
	drv.appendTranscript(map[string]any{"t": "user", "at": nowStamp(), "n_in_session": drv.promptsSeen, "text": message})
	// A silent dispatch emits no record at all, this one included.
	if !drv.silentThisSpawn() {
		emitUserMessage(message)
	}
	// The initial prompt alone is kept beside the journal: a later message never overwrites it.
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
	if !drv.silentThisSpawn() {
		emitAssistantTurn(drv, "fakepi: instruction received; standing by.", "")
	}
}

// emitAssistantTurn: a provider error rides the ordinary records (message_start, message_end and turn_end carry
// stopReason=error and errorMessage); there is no type:"error" record.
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
	if len(firstDelta) > 16 { // two deltas, as real text may be split anywhere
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

// emitRecord also keeps the run-active flag, pi's isStreaming: set by agent_start, cleared by agent_settled.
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

// streaming is guarded by outMu.
var streaming bool

func isStreaming() bool {
	outMu.Lock()
	defer outMu.Unlock()
	return streaming
}

// stdout is a variable so that the package's tests can capture it.
var stdout io.Writer = os.Stdout

// watchTestBinary exits the process once the test binary FAKEPI_TEST_PID names is gone.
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
	if err != nil || wi == "" || round < 0 || id == "" || step == "" {
		return spawnJournalEntry{}, false
	}
	spawnN := round
	if spawnN == 0 {
		// A woken step carries round zero; keep a distinct positive spawn ordinal for the step's dispatch count.
		for _, e := range spawnEntries(wi) {
			if e.SpawnN > spawnN {
				spawnN = e.SpawnN
			}
		}
		spawnN++
	}
	entry := spawnJournalEntry{PID: os.Getpid(), Step: step, WorkItem: wi, SessionHandle: id, SpawnN: spawnN, Transcript: filepath.Join(claudeArg("--session-dir"), id+".jsonl")}
	appendJournalLine(dispatchLog, map[string]any{"step_id": step, "spawn_n": spawnN, "work_item": wi})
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

// stepDispatchN is the by-step plan's cursor: 1 for the step's first dispatch.
func stepDispatchN(wi string, self spawnJournalEntry) int {
	return countStepSpawns(spawnEntries(wi), self)
}

func countStepSpawns(entries []spawnJournalEntry, self spawnJournalEntry) int {
	seen := map[int]bool{self.SpawnN: true}
	for _, e := range entries {
		if e.Step == self.Step && e.SpawnN > 0 && e.SpawnN < self.SpawnN {
			seen[e.SpawnN] = true
		}
	}
	return len(seen)
}

func transcriptPathOf(entry spawnJournalEntry) string {
	args := os.Args
	for i := 0; i+1 < len(args); i++ {
		if args[i] == "--session" {
			return args[i+1]
		}
	}
	return entry.Transcript
}
