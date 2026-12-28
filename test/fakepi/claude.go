package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const fakeClaudeVersion = "2.1.296"

func claudeArg(name string) string {
	for i := 0; i+1 < len(os.Args); i++ {
		if os.Args[i] == name {
			return os.Args[i+1]
		}
	}
	return ""
}

func claudeHasFlag(name string) bool {
	for _, a := range os.Args {
		if a == name {
			return true
		}
	}
	return false
}

func claudeLog(name string) string {
	if os.Getenv("PF_ACTOR") == "butler" {
		plans := os.Getenv("FAKEPI_PLANS")
		if plans == "" {
			return ""
		}
		return filepath.Join(plans, "logs", name)
	}
	return filepath.Join("logs", name)
}

func claudeJournal(kind string, body map[string]any) {
	if path := claudeLog("fakeclaude.jsonl"); path != "" {
		appendJournalLine(path, withKind(body, kind))
	}
}

func claudeConfigRoot() string {
	if root := os.Getenv("CLAUDE_CONFIG_DIR"); root != "" {
		return root
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".claude")
}

func claudeNativeSession(uuid string) string {
	root := claudeConfigRoot()
	cwd, _ := os.Getwd()
	dashed := strings.Map(func(r rune) rune {
		if r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' {
			return r
		}
		return '-'
	}, cwd)
	return filepath.Join(root, "projects", dashed, uuid+".jsonl")
}

func claudeEnvironFacts() (claudeConfigDirCount, anthropicAuthTokenCount, nonessentialOff int, claudeConfigDirVal string) {
	for _, kv := range os.Environ() {
		name, val, ok := strings.Cut(kv, "=")
		if !ok {
			continue
		}
		switch name {
		case "CLAUDE_CONFIG_DIR":
			claudeConfigDirCount++
			claudeConfigDirVal = val
		case "ANTHROPIC_AUTH_TOKEN":
			anthropicAuthTokenCount++
		case "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC":
			nonessentialOff = 1
		}
	}
	return
}

func claudeSettingsEnvFacts() (authTokenSet, baseUrlSet, cfgDirSet bool) {
	raw, err := os.ReadFile(filepath.Join(claudeConfigRoot(), "settings.json"))
	if err != nil {
		return
	}
	var doc struct {
		Env map[string]any `json:"env"`
	}
	if json.Unmarshal(raw, &doc) != nil || doc.Env == nil {
		return
	}
	if doc.Env["ANTHROPIC_AUTH_TOKEN"] != nil {
		authTokenSet = true
	}
	if doc.Env["ANTHROPIC_BASE_URL"] != nil {
		baseUrlSet = true
	}
	if doc.Env["CLAUDE_CONFIG_DIR"] != nil {
		cfgDirSet = true
	}
	return
}

func emitClaude(rec map[string]any) {
	if _, ok := rec["parent_tool_use_id"]; !ok && rec["type"] != "result" && rec["type"] != "system" {
		rec["parent_tool_use_id"] = nil
	}
	emitRecord(rec)
}

func claudeControl(line string) bool {
	var req struct {
		Type    string
		ID      string `json:"request_id"`
		Request struct{ Subtype string }
	}
	if json.Unmarshal([]byte(line), &req) != nil || req.Type != "control_request" {
		return false
	}
	response := map[string]any{"request_id": req.ID}
	switch req.Request.Subtype {
	case "initialize", "set_max_thinking_tokens":
		response["subtype"] = "success"
		response["response"] = map[string]any{}
	default:
		response["subtype"] = "error"
		response["error"] = "unsupported request: " + req.Request.Subtype
	}
	emitRecord(map[string]any{"type": "control_response", "response": response})
	return true
}

func runClaude() {
	watchTestBinary()
	resume := claudeArg("--resume")
	session := claudeArg("--session-id")
	if resume != "" {
		session = resume
	}
	wi := os.Getenv("PF_WI_ID")
	term := make(chan os.Signal, 1)
	signal.Notify(term, syscall.SIGTERM)
	go func() {
		<-term
		claudeExit(wi, "sigterm", 143)
	}()
	sc := bufio.NewScanner(os.Stdin)
	sc.Buffer(make([]byte, 1<<20), 16<<20)
	var first string
	for sc.Scan() {
		if !claudeControl(sc.Text()) {
			first = sc.Text()
			break
		}
	}
	prompt, initUUID, streamJSON := parseClaudeUserMessage(first)
	msgs := make(chan claudeUserMessage, 64)
	go func() {
		defer close(msgs)
		for sc.Scan() {
			if claudeControl(sc.Text()) {
				continue
			}
			if text, id, ok := parseClaudeUserMessage(sc.Text()); ok {
				claudeLifecycle(id, "queued")
				msgs <- claudeUserMessage{uuid: id, text: text}
			}
		}
	}()
	entry, ok := sessionDispatch(wi)
	settingsTokenSet, settingsBaseURLSet, settingsCfgDirSet := claudeSettingsEnvFacts()
	argv := append([]string(nil), os.Args[1:]...)
	clCfgDirCount, clAuthTokenCount, clNonessentialOff, clCfgDirVal := claudeEnvironFacts()
	claudeJournal("spawn", map[string]any{
		"pid":                         os.Getpid(),
		"spawn_n":                     entry.SpawnN,
		"step":                        entry.Step,
		"argv":                        argv,
		"session":                     session,
		"resume":                      resume != "",
		"model":                       claudeArg("--model"),
		"auth_token_set":              os.Getenv("ANTHROPIC_AUTH_TOKEN") != "",
		"background_off":              os.Getenv("CLAUDE_CODE_DISABLE_BACKGROUND_TASKS") == "1",
		"autoupdater_off":             os.Getenv("DISABLE_AUTOUPDATER") == "1",
		"startup_results":             os.Getenv("CLAUDE_CODE_STARTUP_FAILURE_RESULTS") == "1",
		"tasks_off":                   os.Getenv("CLAUDE_CODE_ENABLE_TASKS") == "false",
		"pi_agent_dir":                os.Getenv("PI_CODING_AGENT_DIR"),
		"bash_default_timeout_ms":     os.Getenv("BASH_DEFAULT_TIMEOUT_MS"),
		"bash_max_timeout_ms":         os.Getenv("BASH_MAX_TIMEOUT_MS"),
		"env_count_claude_config_dir": clCfgDirCount,
		"env_count_auth_token":        clAuthTokenCount,
		"claude_config_dir":           clCfgDirVal,
		"nonessential_off":            clNonessentialOff == 1,
		"settings_auth_token_set":     settingsTokenSet,
		"settings_base_url_set":       settingsBaseURLSet,
		"settings_cfg_dir_set":        settingsCfgDirSet,
		"prompt_bytes":                len(prompt),
		"prompt_sha256":               promptDigest(prompt),
		"prompt_headings":             promptHeadings(prompt),
		"prompt_has_handoff":          strings.Contains(prompt, "# Handoff from step"),
		"prompt_has_reference":        strings.Contains(prompt, "Previous attempt (read-only reference)"),
		"stdin_stream_json":           streamJSON,
		"init_uuid":                   initUUID,
		"wi":                          wi,
	})
	if ok && entry.SpawnN > 0 {
		if path := claudeLog("fakeclaude-prompt-" + strconv.Itoa(entry.SpawnN) + ".txt"); path != "" {
			_ = os.WriteFile(path, []byte(prompt), 0o644)
		}
	}
	if !ok || entry.SpawnN <= 0 || session == "" {
		fmt.Fprintln(os.Stderr, "fakeclaude: no dispatch identity or session id; exiting")
		os.Exit(2)
	}
	pl, path := loadPlan(wi)
	if pl == nil {
		fmt.Fprintf(os.Stderr, "fakeclaude: no plan file for %s (looked at %s)\n", wi, path)
		os.Exit(2)
	}
	if resume != "" && len(pl.ResumeActions) > 0 {
		pl.Actions = pl.ResumeActions
	}
	native := claudeNativeSession(session)
	d := &driveEnv{
		wi:         wi,
		handle:     entry.SessionHandle,
		spawnN:     entry.SpawnN,
		sessionArg: session,
		resumed:    resume != "",
		transcript: native,
		plan:       pl,
		msgs:       msgs,
	}
	if pl.byStep() {
		act := pl.stepAction(entry.Step, stepDispatchN(wi, entry))
		d.stepAct = &act
	}
	d.appendTranscript(map[string]any{"type": "user", "sessionId": session, "spawn_n": d.spawnN, "at": nowStamp(), "message": map[string]any{"role": "user", "content": "(step prompt)"}})

	emitClaude(map[string]any{"type": "system", "subtype": "init", "session_id": session,
		"tools": []string{"Bash", "Read", "Edit", "Write", "Glob", "Grep", "TodoWrite", "Agent"},
		"model": claudeArg("--model"), "permissionMode": "dontAsk", "mcp_servers": []any{}})

	if pl.SessionTurn && streamJSON && initUUID != "" {
		claudeLifecycle(initUUID, "queued")
		claudeLifecycle(initUUID, "started")
	}
	switch act := d.currentAction(); {
	case d.badModel() != "":
		bad := d.badModel()
		claudeJournal("model_fail", map[string]any{"model": bad, "spawn_n": d.spawnN})
		claudeFail("model_not_found", 404, "", fmt.Sprintf("There's an issue with the selected model (%s). It may not exist or you may not have access to it.", bad))
	case act == nil:
		claudeAssistantText("fakeclaude: no envelope action for this spawn")
		claudeResultOK(d)
	default:
		d.runClaudeAction(*act)
	}
	claudeMessageLoop(d, msgs)
}

type claudeUserMessage struct{ uuid, text string }

func parseClaudeUserMessage(line string) (text, uuid string, ok bool) {
	var m struct {
		Type    string `json:"type"`
		UUID    string `json:"uuid"`
		Message struct {
			Role    string `json:"role"`
			Content string `json:"content"`
		} `json:"message"`
	}
	if json.Unmarshal([]byte(line), &m) != nil || m.Type != "user" || m.Message.Role != "user" {
		return line, "", false
	}
	return m.Message.Content, m.UUID, true
}

func claudeMessageLoop(d *driveEnv, msgs <-chan claudeUserMessage) {
	for m := range msgs {
		claudeLifecycle(m.uuid, "started")
		claudeJournal("message", map[string]any{"spawn_n": d.spawnN, "uuid": m.uuid, "text": m.text})
		d.appendTranscript(map[string]any{"type": "user", "uuid": m.uuid, "sessionId": d.sessionArg, "spawn_n": d.spawnN, "at": nowStamp(),
			"message": map[string]any{"role": "user", "content": m.text}})
		emitClaude(map[string]any{"type": "system", "subtype": "init", "session_id": d.sessionArg})
		claudeAssistantText("fakeclaude: message " + m.uuid + " received: " + m.text)
		claudeResultOK(d)
		claudeLifecycle(m.uuid, "completed")
	}
	claudeExit(d.wi, "stdin_eof", 0)
}

func (d *driveEnv) absorbQueued() {
	for {
		select {
		case m, ok := <-d.msgs:
			if !ok {
				return
			}
			claudeLifecycle(m.uuid, "started")
			claudeJournal("message_absorbed", map[string]any{"spawn_n": d.spawnN, "uuid": m.uuid, "text": m.text})
			d.appendTranscript(map[string]any{"type": "queue-operation", "operation": "remove", "reason": "absorbed_mid_turn",
				"commandUuid": m.uuid, "sessionId": d.sessionArg, "spawn_n": d.spawnN, "at": nowStamp(), "content": m.text})
			d.absorbed = append(d.absorbed, m.uuid)
		default:
			return
		}
	}
}

func (d *driveEnv) completeAbsorbed() {
	for _, id := range d.absorbed {
		claudeLifecycle(id, "completed")
	}
	d.absorbed = nil
}

func claudeLifecycle(uuid, state string) {
	emitRecord(map[string]any{"type": "command_lifecycle", "command_uuid": uuid, "state": state})
}

// The host's teardown closes stdin and signals the group at once: only the first reason is journaled.
var claudeExitOnce sync.Once

func claudeExit(wi, reason string, code int) {
	claudeExitOnce.Do(func() {
		claudeJournal("exit", map[string]any{"pid": os.Getpid(), "reason": reason, "wi": wi})
		os.Exit(code)
	})
}

func (d *driveEnv) runClaudeAction(act planAction) {
	if act.Silent {
		claudeJournal("silent", map[string]any{"step": act.ID, "spawn_n": d.spawnN})
		parkForever()
	}
	for i := 1; i <= act.ClaudeRetries; i++ {
		emitClaude(map[string]any{"type": "system", "subtype": "api_retry", "attempt": i, "max_retries": 10,
			"retry_delay_ms": 10, "error_status": act.ClaudeStatus, "error": act.ClaudeError})
		time.Sleep(10 * time.Millisecond)
	}
	if act.ClaudeError != "" || act.ClaudeTerminal != "" {
		claudeJournal("error_result", map[string]any{"step": act.ID, "spawn_n": d.spawnN, "error": act.ClaudeError, "status": act.ClaudeStatus})
		claudeFail(act.ClaudeError, act.ClaudeStatus, act.ClaudeTerminal, act.ClaudeMessage)
		return
	}
	emitClaude(map[string]any{"type": "stream_event", "event": map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant"}}})
	emitClaude(map[string]any{"type": "stream_event", "event": map[string]any{"type": "content_block_delta", "index": 0,
		"delta": map[string]any{"type": "text_delta", "text": "Working on " + act.ID}}})
	emitClaude(map[string]any{"type": "stream_event", "event": map[string]any{"type": "message_stop"}})
	d.runCommands(act.Run)
	if act.EndTurn {
		claudeJournal("end_turn", map[string]any{"step": act.ID, "spawn_n": d.spawnN})
		claudeAssistantText("I have finished my reply.")
		claudeResultOK(d)
		return
	}
	if act.ToolMS > 0 || act.ToolHang {
		claudeToolUse("toolu_wait", "Bash", map[string]any{"command": "sleep"})
		claudeJournal("tool_start", map[string]any{"step": act.ID, "spawn_n": d.spawnN, "ms": act.ToolMS, "hang": act.ToolHang})
		if act.ToolHang {
			parkForever()
		}
		sleepMS(act.ToolMS)
		claudeToolResult("toolu_wait")
		d.absorbQueued()
	}
	sleepMS(act.MS)
	if act.Crash == "before" {
		claudeJournal("crash_before", map[string]any{"step": act.ID, "spawn_n": d.spawnN})
		if act.CrashStderr != "" {
			fmt.Fprintln(os.Stderr, act.CrashStderr)
		}
		os.Exit(101)
	}
	claudeToolUse("toolu_handoff", "Bash", map[string]any{"command": "pf step handoff --body -"})
	claudeJournal("envelope", map[string]any{"step": act.ID, "outcome": act.Outcome, "spawn_n": d.spawnN})
	if d.sessionHandoff(act) != 0 {
		claudeToolResult("toolu_handoff")
		claudeAssistantText("Handoff refused.")
		claudeResultOK(d)
		return
	}
	claudeToolResult("toolu_handoff")
	if act.Crash == "after" {
		os.Exit(101)
	}
	claudeAssistantText("Handed off.")
	claudeResultOK(d)
	d.completeAbsorbed()
}

func runOneShotSummarize() {
	watchTestBinary()
	prompt, _ := io.ReadAll(os.Stdin)
	model := claudeArg("--model")
	ctx := "none"
	if claudeHasFlag("--bare") {
		ctx = "--bare"
	} else if claudeHasFlag("--safe-mode") {
		ctx = "--safe-mode"
	}
	argvPrompt := "no-prompt"
	if len(prompt) >= 32 {
		head := string(prompt[:32])
		for _, a := range os.Args[1:] {
			if len(a) >= 32 && strings.Contains(a, head) {
				argvPrompt = "carries-prompt"
			}
		}
	}
	if strings.Contains(model, "fail") {
		fmt.Fprintf(os.Stderr, "w224 fake summarize dispatch failed: model=%s, %d prompt bytes, exit 1 by plan, pid=%d",
			model, len(prompt), os.Getpid())
		os.Exit(1)
	}
	if strings.Contains(model, "slow") {
		time.Sleep(12 * time.Second)
	}
	fmt.Printf("w224 fake summary: model=%s, %d prompt bytes on stdin, ctx=%s, argv=%s, pid=%d\n",
		model, len(prompt), ctx, argvPrompt, os.Getpid())
	os.Exit(0)
}

func claudeToolUse(id, name string, input map[string]any) {
	emitClaude(map[string]any{"type": "assistant", "message": map[string]any{"role": "assistant",
		"content": []any{map[string]any{"type": "tool_use", "id": id, "name": name, "input": input}}}})
}

func claudeToolResult(id string) {
	emitClaude(map[string]any{"type": "user", "message": map[string]any{"role": "user",
		"content": []any{map[string]any{"type": "tool_result", "tool_use_id": id, "content": "ok"}}}})
}

func claudeAssistantText(text string) {
	emitClaude(map[string]any{"type": "assistant", "message": map[string]any{"role": "assistant",
		"content": []any{map[string]any{"type": "text", "text": text}}}})
}

func claudeResultOK(d *driveEnv) {
	d.appendTranscript(map[string]any{"type": "assistant", "spawn_n": d.spawnN, "at": nowStamp(), "message": map[string]any{"role": "assistant", "content": "done"}})
	emitRecord(map[string]any{"type": "result", "subtype": "success", "is_error": false, "result": "done", "session_id": d.sessionArg})
}

func claudeFail(category string, status int, terminal, message string) {
	if message == "" {
		message = "API Error: " + category
	}
	if category != "" {
		emitClaude(map[string]any{"type": "assistant", "error": category, "message": map[string]any{"role": "assistant",
			"content": []any{map[string]any{"type": "text", "text": message}}}})
	}
	res := map[string]any{"type": "result", "subtype": "error_during_execution", "is_error": true, "result": message}
	if status > 0 {
		res["api_error_status"] = status
	}
	if terminal != "" {
		res["terminal_reason"] = terminal
	}
	emitRecord(res)
}
