package main

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

type planAction struct {
	Do       string `json:"do"`
	ID       string `json:"id"`
	Question string `json:"question"`
	MS       int    `json:"ms"`
	Outcome  string `json:"outcome,omitempty"`

	Blocker     map[string]any `json:"blocker,omitempty"`
	Park        bool           `json:"park,omitempty"`
	Crash       string         `json:"crash,omitempty"`
	CrashStderr string         `json:"crash_stderr,omitempty"`
	Output      map[string]any `json:"output,omitempty"`

	Run      []string `json:"run,omitempty"`
	OpenTurn bool     `json:"open_turn,omitempty"`
	Noise    string   `json:"noise,omitempty"`
	NoiseMS  int      `json:"noise_ms,omitempty"`

	Silent    bool   `json:"silent,omitempty"`
	ErrorTurn string `json:"error_turn,omitempty"`
	EndTurn   bool   `json:"end_turn,omitempty"`
	ToolMS    int    `json:"tool_ms,omitempty"`
	ToolName  string `json:"tool_name,omitempty"`
	ToolHang  bool   `json:"tool_hang,omitempty"`

	ClaudeError    string `json:"claude_error,omitempty"`
	ClaudeStatus   int    `json:"claude_status,omitempty"`
	ClaudeTerminal string `json:"claude_terminal,omitempty"`
	ClaudeMessage  string `json:"claude_message,omitempty"`
	ClaudeRetries  int    `json:"claude_retries,omitempty"`
}

type plan struct {
	ProjectExitLimit int `json:"project_exit_limit,omitempty"`
	// Only for a step that is held: one that ends meanwhile would be dispatched a second time.
	ProjectNotes bool `json:"project_notes,omitempty"`

	SessionTurn     bool                    `json:"session_turn,omitempty"`
	ProjectSteps    []string                `json:"project_steps,omitempty"`
	Actions         []planAction            `json:"actions"`
	ResumeActions   []planAction            `json:"resume_actions"`
	BadModels       []string                `json:"bad_models,omitempty"`
	FailSpawnResume bool                    `json:"fail_spawn_resume"`
	FailSpawnFresh  bool                    `json:"fail_spawn_fresh"`
	ByStep          map[string][]planAction `json:"by_step,omitempty"`
	StepDefaults    map[string]planAction   `json:"step_defaults,omitempty"`
}

func (pl *plan) byStep() bool {
	return pl.ByStep != nil || pl.StepDefaults != nil
}

func (pl *plan) stepAction(step string, stepN int) planAction {
	act := planAction{Do: "envelope", Outcome: "completed"}
	if list := pl.ByStep[step]; stepN >= 1 && stepN <= len(list) {
		act = list[stepN-1]
	} else if def, ok := pl.StepDefaults[step]; ok {
		act = def
	}
	act.Do = "envelope"
	if act.ID == "" {
		act.ID = step
	}
	if act.Outcome == "" {
		act.Outcome = "completed"
	}
	return act
}

type driveEnv struct {
	wi         string
	handle     string
	spawnN     int
	sessionArg string
	resumed    bool

	mu             sync.Mutex
	plan           *plan
	transcript     string
	mustFail       bool
	promptTurnDone bool
	promptsSeen    int
	steers         []queuedMessage
	msgs           <-chan claudeUserMessage
	absorbed       []string
	stepAct        *planAction
	person         bool
}

func newDriveEnv() *driveEnv {
	wi := os.Getenv("PF_WI_ID")
	entry, ok := sessionDispatch(wi)
	spawnN := entry.SpawnN
	if !ok || spawnN <= 0 {
		fmt.Fprintln(os.Stderr, "fakepi: missing session dispatch identity; parking")
		return nil
	}
	pl, path := loadPlan(wi)
	if pl == nil {
		fmt.Fprintf(os.Stderr, "fakepi: no plan file for %s (looked at %s); parking\n", wi, path)
		return nil
	}
	d := &driveEnv{
		wi:         wi,
		handle:     entry.SessionHandle,
		spawnN:     spawnN,
		sessionArg: transcriptPathOf(entry),
		resumed:    hasSessionArg(),
		transcript: transcriptPathOf(entry),
	}
	if !d.resumed && claudeArg("--session-dir") != "" {
		info, err := os.Stat(d.transcript)
		d.resumed = err == nil && info.Mode().IsRegular() && info.Size() > 0
	}
	if pl.byStep() {
		n := stepDispatchN(wi, entry)
		act := pl.stepAction(entry.Step, n)
		d.stepAct = &act
		d.journal("by_step", map[string]any{"step": entry.Step, "step_n": n, "spawn_n": spawnN, "outcome": act.Outcome})
	} else if d.resumed && len(pl.ResumeActions) > 0 {
		pl.Actions = pl.ResumeActions
	}
	d.mustFail = mustFailSpawn(pl, d.resumed, spawnN)
	d.plan = pl
	return d
}

func mustFailSpawn(pl *plan, resumed bool, spawnN int) bool {
	if resumed {
		return pl.FailSpawnResume
	}
	return pl.FailSpawnFresh && spawnN > 1
}
func hasSessionArg() bool {
	for i, a := range os.Args {
		if a == "--session" && i+1 < len(os.Args) {
			return true
		}
	}
	return false
}

func loadPlan(wi string) (*plan, string) {
	dir := os.Getenv("FAKEPI_PLANS")
	if dir == "" {
		return nil, ""
	}
	path := filepath.Join(dir, wi+".json")
	raw, err := os.ReadFile(path)
	if err != nil {
		path = filepath.Join(dir, "default.json")
		raw, err = os.ReadFile(path)
		if err != nil {
			return nil, path
		}
	}
	var pl plan
	if json.Unmarshal(raw, &pl) != nil {
		return nil, path
	}
	return &pl, path
}

func sleepMS(n int) {
	if n <= 0 {
		n = 50
	}
	time.Sleep(time.Duration(n) * time.Millisecond)
}

func pinnedModelOf() string {
	args := os.Args
	for i := 0; i+1 < len(args); i++ {
		if args[i] == "--model" {
			return args[i+1]
		}
	}
	return ""
}

func (d *driveEnv) beginOpenTurn(journalKind string) {
	d.journal(journalKind, map[string]any{"at": nowStamp()})
	emitOpenTurn()
}

func (d *driveEnv) startNoise(kind string, intervalMS int) {
	if kind == "" {
		kind = "ui"
	}
	if intervalMS <= 0 {
		intervalMS = 100
	}
	d.journal("ui_noise", map[string]any{"kind": kind, "interval_ms": intervalMS})
	go func() {
		seq := 0
		for {
			if kind == "progress" {
				emitRecord(map[string]any{"type": "message_update",
					"assistantMessageEvent": map[string]any{
						"type": "text_delta", "contentIndex": 0, "delta": " still working",
					}})
			} else {
				emitRecord(map[string]any{"type": "extension_ui_request",
					"request": map[string]any{"method": "setStatus", "payload": "tick"},
					"seq":     seq})
			}
			seq++
			sleepMS(intervalMS)
		}
	}()
}

func (d *driveEnv) badModel() string {
	m := pinnedModelOf()
	if m == "" {
		return ""
	}
	for _, b := range d.plan.BadModels {
		if b == m {
			return m
		}
	}
	return ""
}

func (d *driveEnv) currentAction() *planAction {
	if d.stepAct != nil {
		return d.stepAct
	}
	idx := 0
	for i := range d.plan.Actions {
		if d.plan.Actions[i].Do == "envelope" {
			idx++
			if idx == int(d.spawnNumber()) {
				return &d.plan.Actions[i]
			}
		}
	}
	return nil
}

func (d *driveEnv) promptTurnAction() *planAction {
	a := d.currentAction()
	if a == nil || a.Silent || (a.ErrorTurn == "" && !a.EndTurn) {
		return nil
	}
	return a
}

func (d *driveEnv) emitScriptedTurn(act planAction) {
	if act.ErrorTurn != "" {
		d.journal("error_turn", map[string]any{"step": act.ID, "error": act.ErrorTurn, "spawn_n": d.spawnN})
		emitAssistantTurn(d, "the provider connection dropped mid-reply", act.ErrorTurn)
		return
	}
	d.runCommands(act.Run)
	d.journal("end_turn", map[string]any{"step": act.ID, "spawn_n": d.spawnN})
	emitAssistantTurn(d, "I have finished my reply.", "")
}

func (d *driveEnv) silentThisSpawn() bool {
	a := d.currentAction()
	return a != nil && a.Silent
}

func (d *driveEnv) emitToolRun(name string, ms int, hang bool) {
	if name == "" {
		name = "bash"
	}
	msg := map[string]any{"role": "assistant", "stopReason": "toolUse", "content": []any{}}
	emitRecord(map[string]any{"type": "agent_start"})
	emitRecord(map[string]any{"type": "turn_start"})
	emitRecord(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant", "stopReason": "pending", "content": []any{}}})
	emitRecord(map[string]any{"type": "message_update", "assistantMessageEvent": map[string]any{"type": "thinking_delta", "delta": "running the tool"}})
	emitRecord(map[string]any{"type": "message_end", "message": msg})
	emitRecord(map[string]any{"type": "tool_execution_start", "toolCallId": "call_1", "toolName": name,
		"args": map[string]any{"command": "fakepi " + name}})
	d.journal("tool_start", map[string]any{"name": name, "ms": ms, "hang": hang})
	if hang {
		parkForever()
		return
	}
	sleepMS(ms)
	emitRecord(map[string]any{"type": "tool_execution_end", "toolCallId": "call_1", "toolName": name, "result": map[string]any{}})
	emitRecord(map[string]any{"type": "turn_end", "message": msg, "toolResults": []any{}})
	d.journal("tool_end", map[string]any{"name": name})
	d.drainSteers()
}

func (d *driveEnv) appendTranscript(rec map[string]any) {
	d.mu.Lock()
	path := d.transcript
	d.mu.Unlock()
	if path == "" {
		return
	}
	raw, err := json.Marshal(rec)
	if err != nil {
		return
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return
	}
	f, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		return
	}
	_, _ = f.Write(append(raw, '\n'))
	f.Close()
	if d.resumed {
		return
	}
	if store := os.Getenv("PI_CODING_AGENT_SESSION_DIR"); store != "" {
		live := filepath.Join(store, fmt.Sprintf("fakepi-%d.jsonl", os.Getpid()))
		if err := os.MkdirAll(store, 0o755); err != nil {
			return
		}
		lf, err := os.OpenFile(live, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
		if err != nil {
			return
		}
		_, _ = lf.Write(append(raw, '\n'))
		lf.Close()
	}
}

func (d *driveEnv) journal(kind string, body map[string]any) {
	d.mu.Lock()
	defer d.mu.Unlock()
	path := journalPath
	if os.Getenv("PF_ACTOR") == "butler" {
		plans := os.Getenv("FAKEPI_PLANS")
		if plans == "" {
			return
		}
		path = filepath.Join(plans, journalPath)
	} else if d.person {
		return
	}
	appendJournalLine(path, withKind(body, kind))
}

func appendJournalLine(path string, body map[string]any) {
	raw, err := json.Marshal(body)
	if err != nil {
		return
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return
	}
	f, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		return
	}
	defer f.Close()
	_, _ = f.Write(append(raw, '\n'))
}

func withKind(body map[string]any, kind string) map[string]any {
	if body == nil {
		body = map[string]any{}
	}
	out := make(map[string]any, len(body)+2)
	for k, v := range body {
		out[k] = v
	}
	out["type"] = kind
	out["at"] = nowStamp()
	return out
}

func (d *driveEnv) pfStepIn(what, stdin string, args ...string) int {
	cmd := exec.Command(harnessPf(), append([]string{"step"}, args...)...)
	if stdin != "" {
		cmd.Stdin = strings.NewReader(stdin)
	}
	cmd.Dir = d.capsuleRoot()
	cmd.Env = harnessEnv()
	d.journal("step_"+what, map[string]any{"args": args})
	out, err := cmd.CombinedOutput()
	if code := exitOf(err); code != 0 {
		d.journal("step_"+what+"_failed", map[string]any{"args": args, "exit_code": code, "output": string(out)})
	}
	return exitOf(err)
}

func str(m map[string]any, k string) string {
	s, _ := m[k].(string)
	return s
}

func (d *driveEnv) runCommands(cmds []string) {
	for i, c := range cmds {
		callID := fmt.Sprintf("call_run_%d", i+1)
		emitRecord(map[string]any{"type": "agent_start"})
		emitRecord(map[string]any{"type": "turn_start"})
		emitRecord(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant", "stopReason": "pending", "content": []any{}}})
		emitRecord(map[string]any{"type": "message_update", "assistantMessageEvent": map[string]any{"type": "thinking_delta", "delta": "running the tool"}})
		emitRecord(map[string]any{"type": "message_end", "message": map[string]any{"role": "assistant", "stopReason": "toolUse", "content": []any{}}})
		emitRecord(map[string]any{"type": "tool_execution_start", "toolCallId": callID, "toolName": "bash",
			"args": map[string]any{"command": c}})
		cmd := exec.Command("sh", "-c", c)
		cmd.Dir = d.capsuleRoot()
		cmd.Env = harnessEnv()
		d.journal("run_start", map[string]any{"cmd": c})
		out, err := cmd.CombinedOutput()
		emitRecord(map[string]any{"type": "tool_execution_end", "toolCallId": callID, "toolName": "bash", "result": map[string]any{}})
		emitRecord(map[string]any{"type": "turn_end", "message": map[string]any{"role": "assistant", "stopReason": "toolUse", "content": []any{}}, "toolResults": []any{}})
		d.journal("run", map[string]any{"cmd": c, "exit_code": exitOf(err), "output": string(out)})
		d.drainSteers()
	}
}

func (d *driveEnv) capsuleRoot() string {
	cwd, err := os.Getwd()
	if err != nil {
		return "."
	}
	return cwd
}

func (d *driveEnv) spawnNumber() int64 {
	if d.spawnN > 0 {
		return int64(d.spawnN)
	}
	return 1
}
