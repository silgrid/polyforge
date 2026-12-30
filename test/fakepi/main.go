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

const journalPath = "logs/fakepi.jsonl"

var outMu sync.Mutex

var drv *driveEnv

func main() {
	if len(os.Args) == 3 && os.Args[1] == "--offline" && os.Args[2] == "--version" {
		fmt.Println("1.4.0")
		return
	}
	if len(os.Args) > 1 && os.Args[1] == "--version" {
		fmt.Println(fakeClaudeVersion + " (Claude Code)")
		return
	}
	if len(os.Args) > 1 && os.Args[1] == "-p" {
		if os.Getenv("PF_WI_ID") == "" && claudeArg("--session-id") == "" && claudeArg("--resume") == "" {
			runOneShotSummarize()
			return
		}
		runClaude()
		return
	}
	watchTestBinary()
	if os.Getenv("PF_ACTOR") == "butler" || os.Getenv("PF_WI_ID") == "" || claudeHasFlag("--no-session") {
		drv = &driveEnv{person: os.Getenv("PF_ACTOR") != "butler"}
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
		drv.journal("model_fail", map[string]any{"model": bad, "spawn_n": drv.spawnN, "pid": os.Getpid()})
		fmt.Fprintf(os.Stderr, "error: model %q not found (unknown model); available models: none\n", bad)
		os.Exit(1)
	}
	drv.journal("spawn", map[string]any{
		"pid":       os.Getpid(),
		"handle":    drv.handle,
		"spawn_n":   drv.spawnN,
		"resume":    drv.resumed,
		"session":   drv.sessionArg,
		"model":     pinnedModelOf(),
		"wi":        drv.wi,
		"argv":      os.Args,
		"agent_dir": os.Getenv("PI_CODING_AGENT_DIR"),
	})
	serveRPC()
	parkForever()
}

func serveRPC() {
	sessionID := claudeArg("--session-id")
	if dir := claudeArg("--session-dir"); dir != "" && sessionID != "" {
		drv.transcript = filepath.Join(dir, sessionID+".jsonl")
	}
	state := map[string]any{"sessionId": sessionID, "sessionFile": drv.transcript}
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

func emitUserMessage(text string) {
	message := map[string]any{
		"role": "user", "content": []any{map[string]any{"type": "text", "text": text}},
	}
	emitRecord(map[string]any{"type": "message_start", "message": message})
	emitRecord(map[string]any{"type": "message_end", "message": message})
}

// Exactly one assistant turn: a greeting before a scripted turn would end normally and be judged as a turn without a
// result.
func (drv *driveEnv) answerPrompt(id, message string) {
	emitRecord(map[string]any{
		"id": id, "type": "response", "command": "prompt", "success": true,
		"data": map[string]any{"disposition": "started"},
	})
	if os.Getenv("PF_ACTOR") == "butler" {
		drv.ticketPrompt(message)
		return
	}
	if drv.person {
		emitUserMessage(message)
		emitAssistantTurn(nil, "fakepi: heard.", "")
		return
	}
	drv.promptsSeen++
	drv.journal("prompt", map[string]any{
		"spawn_n":              drv.spawnN,
		"n_in_session":         drv.promptsSeen,
		"prompt_has_reference": strings.Contains(message, "Previous attempt (read-only reference)"),
		"prompt_bytes":         len(message),
		"prompt_sha256":        promptDigest(message),
		"prompt_headings":      promptHeadings(message),
	})
	drv.appendTranscript(map[string]any{"t": "user", "at": nowStamp(), "n_in_session": drv.promptsSeen, "text": message})
	if !drv.silentThisSpawn() {
		emitUserMessage(message)
	}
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
	if len(firstDelta) > 16 {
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

var streaming bool

func isStreaming() bool {
	outMu.Lock()
	defer outMu.Unlock()
	return streaming
}

var stdout io.Writer = os.Stdout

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
