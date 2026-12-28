// The fake agent's scripted executor. Every action is journaled to logs/fakepi.jsonl inside the capsule, which the scenarios
// assert on.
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
	ID       string `json:"id"`                // step id / question id
	Question string `json:"question"`          // ask: the question text
	MS       int    `json:"ms"`                // sleep / ui_noise: milliseconds
	Outcome  string `json:"outcome,omitempty"` // completed|gate_failed|incomplete, or a hand-off status

	// Blocker is an incomplete's obstacle: its reason is the hand-off's body.
	Blocker map[string]any `json:"blocker,omitempty"`
	// Park opens a turn, then emits nothing, hands nothing off and never exits.
	Park bool `json:"park,omitempty"` // park: silent live wedge, no envelope, no exit
	// Crash "before" dies before the hand-off, "after" right after it.
	Crash string `json:"crash,omitempty"` // "" | "before" | "after"
	// CrashStderr is written just before a crash "before": a model-class text there makes the host treat the exit as the model's.
	CrashStderr string `json:"crash_stderr,omitempty"`
	// Output carries the hand-off's summary, verdict, fail_reason and back.
	Output map[string]any `json:"output,omitempty"`

	// Run executes shell commands in the capsule before a park, a crash or the hand-off; a failing one does not stop the rest.
	Run []string `json:"run,omitempty"`
	// OpenTurn opens a turn before the hand-off and leaves it open.
	OpenTurn bool `json:"open_turn,omitempty"`
	// Noise streams UI or progress records while the MS delay runs.
	Noise   string `json:"noise,omitempty"`    // "" | "ui" | "progress"
	NoiseMS int    `json:"noise_ms,omitempty"` // the noise emitter interval (default 100ms)

	// Silent emits no work record at all, not even the greeting turn; with Noise "ui" it emits UI chatter only.
	Silent bool `json:"silent,omitempty"`
	// ErrorTurn ends the turn on this provider error, then parks without a hand-off.
	ErrorTurn string `json:"error_turn,omitempty"`
	// EndTurn ends the turn normally, then parks without a hand-off.
	EndTurn bool `json:"end_turn,omitempty"`
	// ToolMS runs one tool execution of this length before the hand-off; ToolHang never ends it.
	ToolMS   int    `json:"tool_ms,omitempty"`
	ToolName string `json:"tool_name,omitempty"`
	ToolHang bool   `json:"tool_hang,omitempty"`

	// ClaudeError, ClaudeStatus, ClaudeTerminal and ClaudeMessage end the turn on a structured Claude Code API failure: an
	// assistant message with the error category, then an error result.
	ClaudeError    string `json:"claude_error,omitempty"`
	ClaudeStatus   int    `json:"claude_status,omitempty"`
	ClaudeTerminal string `json:"claude_terminal,omitempty"`
	ClaudeMessage  string `json:"claude_message,omitempty"`
	// ClaudeRetries emits that many system/api_retry records first.
	ClaudeRetries int `json:"claude_retries,omitempty"`
}

type plan struct {
	ProjectExitLimit int `json:"project_exit_limit,omitempty"`
	// ProjectNotes: the butler persona hands an owner's reply to a step that already runs again. Only for a step that is
	// held: one that ends meanwhile would be dispatched a second time.
	ProjectNotes bool `json:"project_notes,omitempty"`
	// ParkAsksNothing: the butler persona parks without a question, which gives the ticket's claim up; a park with one keeps
	// it. pf always asks, so this one goes to the station itself.
	ParkAsksNothing bool `json:"park_asks_nothing,omitempty"`

	SessionTurn  bool         `json:"session_turn,omitempty"`
	ProjectSteps []string     `json:"project_steps,omitempty"`
	Actions      []planAction `json:"actions"`
	// ResumeActions, when set, replace Actions for a resumed session, so one file scripts the crash and the continuation without a
	// rewrite racing the resume.
	ResumeActions []planAction `json:"resume_actions"`
	// BadModels are pinned model ids this harness cannot resolve: such a start fails with the error on stderr.
	BadModels []string `json:"bad_models,omitempty"`
	// FailSpawnResume makes every resumed session's process die at birth, before it reads a prompt.
	FailSpawnResume bool `json:"fail_spawn_resume"`
	// FailSpawnFresh does the same to every fresh process after a step's first round (PF_ROUND > 1), so one file scripts a healthy
	// first run and a failing retry.
	FailSpawnFresh bool `json:"fail_spawn_fresh"`
	// ByStep scripts dispatches by step instead of by spawn ordinal, for runs whose dispatch order is what the test observes: the
	// Kth dispatch of step S runs ByStep[S][K-1], past the list StepDefaults[S], else a plain completed hand-off. With either
	// map set, Actions and ResumeActions are ignored.
	ByStep       map[string][]planAction `json:"by_step,omitempty"`
	StepDefaults map[string]planAction   `json:"step_defaults,omitempty"`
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

	mu         sync.Mutex // guards journal, transcript
	plan       *plan
	transcript string
	mustFail   bool
	// promptTurnDone: the scripted turn was already emitted. Used by the stdin loop's goroutine alone, as is promptsSeen.
	promptTurnDone bool
	// promptsSeen: 1 is the dispatch's initial prompt, later ones are messages into the resident session.
	promptsSeen int
	// steers are the messages queued while a run is active (drainSteers); guarded by mu.
	steers []queuedMessage
	// msgs are the claude persona's later stdin messages. absorbed holds the uuids of those a running turn took in: the turn's
	// result is followed by a `completed` for each.
	msgs     <-chan claudeUserMessage
	absorbed []string
	// stepAct is this dispatch's action under a by-step plan, chosen once at the start; nil otherwise.
	stepAct *planAction
}

// newDriveEnv answers nil without a dispatch identity or a plan file: the agent then parks, and the scenario's own bounded wait
// fails.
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
	// Pi reopens its native file by session id, without a resume switch.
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

// loadPlan falls back to default.json. The file is re-read at every process start, so a scenario rewrites it to steer the next
// process.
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

// startNoise emits one record per interval: kind "ui" (the default) is what an extension's UI updates produce and proves no
// work, "progress" is a delta of the open turn, which does.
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

// currentAction: the Nth envelope action fires for spawn N; a by-step plan names the step's own.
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
	// The scripted commands are the tool calls the turn makes before it ends.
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
	// As in pi, a steering message reaches the model once the turn's tool calls are done.
	d.drainSteers()
}

// appendTranscript also mirrors a fresh dispatch's line into $PI_CODING_AGENT_SESSION_DIR when that is set, where real pi
// writes a fresh session; a resumed pi appends to its --session file alone.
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

// journal appends one record to the capsule's assertion ledger. A butler runs at the
// workspace root, so its journal goes beside the plans instead of creating logs/ there.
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
	}
	appendJournalLine(path, withKind(body, kind))
}

// appendJournalLine appends body as one JSON line in a single write(2) under O_APPEND: a line is small, so the kernel
// adds it whole or not at all, even when the daemon kills this process right after — never half a line.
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
	cmd.Env = harnessEnv() // a bare pf is the binary under test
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
		// Each command is a tool execution in the record stream, as a real agent's bash call is: a running command is then judged by
		// the tool window and not by the shorter silence bound.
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
		cmd.Env = harnessEnv() // a bare pf is the binary under test
		// The daemon may end this process during a scripted ask or hand-off, before the "run" line below.
		d.journal("run_start", map[string]any{"cmd": c})
		out, err := cmd.CombinedOutput()
		emitRecord(map[string]any{"type": "tool_execution_end", "toolCallId": callID, "toolName": "bash", "result": map[string]any{}})
		emitRecord(map[string]any{"type": "turn_end", "message": map[string]any{"role": "assistant", "stopReason": "toolUse", "content": []any{}}, "toolResults": []any{}})
		d.journal("run", map[string]any{"cmd": c, "exit_code": exitOf(err), "output": string(out)})
		// The call ended a turn: a queued message reaches the model here.
		d.drainSteers()
	}
}

// capsuleRoot is the cwd: a step agent starts in its capsule.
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
