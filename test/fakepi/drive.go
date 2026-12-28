// drive.go: the fake agent's scripted executor. The plan file is a
// JSON document describing what each derivation does on the capsule side —
// run commands, emit record bursts, hand off, park or die. Every action is
// journaled to logs/fakepi.jsonl inside the capsule, which the scenarios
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

// planAction is one scripted step of a derivation.
type planAction struct {
	Do       string `json:"do"`
	ID       string `json:"id"`       // step id / question id
	Question string `json:"question"` // ask: the question text
	MS       int    `json:"ms"`       // sleep / ui_noise: milliseconds
	// Outcome is what the envelope action hands off (sessionResult).
	Outcome string `json:"outcome,omitempty"` // completed|gate_failed|incomplete, or a hand-off status

	// --- envelope-mode extensions (confined to fakepi) ---

	// Blocker is an incomplete's obstacle: its reason is the hand-off's body.
	Blocker map[string]any `json:"blocker,omitempty"`
	// Park is the silent-live wedge shape: open a turn, emit nothing further,
	// never write the envelope, never exit — the process sits alive at
	// zero activity while the driver's stepRun.Wait watches a drop path
	// that never changes (repro scaffolding for the step-wedge detection
	// lane; test-only, like all of fakepi).
	Park bool `json:"park,omitempty"` // park: silent live wedge, no envelope, no exit
	// Crash shapes on the envelope action: "before" dies BEFORE the
	// envelope write (the envelope never lands — the kill9 / hang
	// lanes), "after" dies right AFTER writing it (the seal-crash lane:
	// the written envelope must still be collected exactly once). Both
	// work on resume derivations too: the plan file is re-read per
	// process and resume_actions script crash + continuation in one
	// file, deterministically (the Nth envelope action fires for spawn
	// N across fresh and resume dispatches alike).
	Crash string `json:"crash,omitempty"` // "" | "before" | "after"
	// CrashStderr is written to stderr just before a crash:"before" exit
	// (a harness dying WITH a reason: a model-class text such as a
	// provider error makes the driver advance the candidate chain; the
	// bare crash stays an unclassified exit).
	CrashStderr string `json:"crash_stderr,omitempty"`
	// Output carries the hand-off's summary, verdict, fail_reason and back.
	Output map[string]any `json:"output,omitempty"`

	// Run executes shell commands (sh -c, capsule root as cwd, in order)
	// FIRST, before any other part of the action (park, crash, envelope) — the scripted stand-in for the commands a
	// real step agent runs (the deliver step's git/gh calls). Each one is
	// journaled with its exit code and output; a failing command does not
	// stop the rest.
	Run []string `json:"run,omitempty"`
	// OpenTurn opens a stdout turn and leaves it open before the
	// envelope write (the F15 record-stream shapes on driver step
	// processes).
	OpenTurn bool `json:"open_turn,omitempty"`
	// Noise streams ui_noise records (kind ui | progress) while the
	// pre-write delay runs (F15 shapes); NoiseMS is the emitter interval
	// (MS keeps its meaning as the pre-write delay).
	Noise   string `json:"noise,omitempty"`    // "" | "ui" | "progress"
	NoiseMS int    `json:"noise_ms,omitempty"` // the noise emitter interval (default 100ms)

	// --- supervision shapes (v2-converge 2.3 incident replays) ---

	// Silent is the zero-signal harness (rule 0): the dispatch
	// emits NO work record at all — not even the boot greeting turn — and
	// parks alive. Combined with Noise "ui" it is the F15 shape (UI
	// chatter only).
	Silent bool `json:"silent,omitempty"`
	// ErrorTurn is the F5 shape: the dispatch emits an assistant turn that
	// ENDS on this provider error (message_start/message_end/turn_end and
	// agent_end all carry stopReason=error), then parks alive without ever
	// writing the envelope.
	ErrorTurn string `json:"error_turn,omitempty"`
	// EndTurn is the ok-ended twin of ErrorTurn (rule 1b): the dispatch
	// emits an assistant turn that ends NORMALLY, then parks alive without
	// ever writing the envelope.
	EndTurn bool `json:"end_turn,omitempty"`
	// ToolMS runs one tool execution of this length (tool_execution_start,
	// then tool_execution_end after the delay) before the envelope write:
	// the long-tool shape. ToolHang never ends it (rule 3's shape).
	ToolMS   int    `json:"tool_ms,omitempty"`
	ToolName string `json:"tool_name,omitempty"`
	ToolHang bool   `json:"tool_hang,omitempty"`

	// --- claude persona shapes (claude.go) ---

	// ClaudeError / ClaudeStatus / ClaudeTerminal / ClaudeMessage end the
	// dispatch on a structured Claude Code API failure: an assistant
	// message carrying the error category, then an error result
	// (api_error_status, terminal_reason), then exit 1.
	ClaudeError    string `json:"claude_error,omitempty"`
	ClaudeStatus   int    `json:"claude_status,omitempty"`
	ClaudeTerminal string `json:"claude_terminal,omitempty"`
	ClaudeMessage  string `json:"claude_message,omitempty"`
	// ClaudeRetries emits that many system/api_retry records first
	// (Claude's own bounded retry), with ClaudeStatus / ClaudeError.
	ClaudeRetries int `json:"claude_retries,omitempty"`
}

// plan is the whole scripted behavior of one derivation.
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
	// ResumeActions, when set, replace Actions for a RESUME derivation
	// (the recovery engine re-derives with --session): a scenario scripts
	// the crash and the continuation in one file, deterministically —
	// no rewrite race against the recovery spawn.
	ResumeActions []planAction `json:"resume_actions"`
	// BadModels lists pinned model ids this harness cannot resolve (F4):
	// a dispatch spawned with `--model <one of them>` prints the error to
	// stderr and exits non-zero at startup.
	BadModels []string `json:"bad_models,omitempty"`
	// FailSpawnResume true makes every RESUME derivation die AT BIRTH:
	// the process exits before it reads one byte of stdin, so the
	// daemon's initial-prompt injection finds no reader, the pipe write
	// fails and Spawn itself returns an error. A derivation that accepts
	// the prompt and dies AFTERWARDS is a materially different lane — a
	// new agent_death recovery, which RESETS the budgets — so this mode
	// must never degrade into that one; see the pipe-capacity contract
	// below.
	FailSpawnResume bool `json:"fail_spawn_resume"`
	// FailSpawnFresh true makes every fresh RE-derivation die the same
	// way. "Re-derivation" is discriminated on the derivation counter the
	// runtime injects as PF_SPAWN_N (> 1 on every derivation after the
	// first): the ORIGINAL derivation carries counter 1 and is NEVER
	// affected by this flag. One plan file therefore scripts a healthy
	// first run AND a must-fail recovery ladder with no rewrite race
	// against the recovery spawn.
	//
	// PIPE-CAPACITY CONTRACT (both flags). "Dies before the prompt
	// lands" is not something this process can win by racing: the daemon
	// writes the prompt a few hundred microseconds after fork/exec,
	// while a Go binary spends about as long in runtime start-up
	// (measured on the ladder's own shape: a child that exits
	// immediately loses the race ~93% of the time against a ~27 KiB
	// prompt). The mode is deterministic only when the daemon's prompt
	// write CANNOT complete into the stdin pipe buffer — i.e. the
	// initial prompt exceeds the pipe capacity (64 KiB on Linux). Then
	// both orderings converge on the same answer: the parent blocks
	// mid-write and this process's exit breaks the pipe (EPIPE), or this
	// process is gone first and the very first write breaks it. A
	// scenario using these flags MUST size the daemon's executor prompt
	// accordingly (test/v1_s17_recovery_budget_test.go does, and asserts
	// it).
	FailSpawnFresh bool `json:"fail_spawn_fresh"`
	// ByStep scripts the dispatches by step instead of by spawn ordinal
	// (the simulate parity runs, test/pf286_simulate_parity_test.go): the
	// Kth dispatch of step S runs ByStep[S][K-1], K counted from the
	// capsule's spawn journal (its entries naming S, up to this one), so
	// the script presumes nothing about the order the driver dispatches
	// the steps in — the order is what such a run observes. Past a step's
	// list (or for a step the map does not name) the dispatch runs
	// StepDefaults[S], else a plain completed envelope. A plan carrying
	// either map ignores Actions and ResumeActions.
	ByStep       map[string][]planAction `json:"by_step,omitempty"`
	StepDefaults map[string]planAction   `json:"step_defaults,omitempty"`
}

// byStep reports whether the plan scripts its dispatches by step (ByStep).
func (pl *plan) byStep() bool {
	return pl.ByStep != nil || pl.StepDefaults != nil
}

// stepAction answers the action of the stepN-th dispatch of step under a
// by-step plan (plan.ByStep): the step's scripted entry, else its default,
// else a plain completed envelope; the action's id is the step's.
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

// driveEnv is the shared state of one fake agent process.
type driveEnv struct {
	wi string
	// handle is the PUBLIC session fingerprint (PF_SESSION_HANDLE,
	// display only); spawnN is the v1.5 B2 derivation counter
	// (PF_SPAWN_N).
	handle     string
	spawnN     int
	sessionArg string
	resumed    bool

	mu         sync.Mutex // guards journal, transcript
	plan       *plan
	transcript string
	// mustFail: this derivation is scripted to die at birth, before it
	// reads the daemon's initial prompt (see plan.FailSpawnResume).
	mustFail bool
	// promptTurnDone: the scripted error_turn / end_turn was emitted as a
	// prompt's own turn (the stdin loop's goroutine only).
	promptTurnDone bool
	// promptsSeen counts the prompts this process answered (the stdin
	// loop's goroutine only): 1 is the dispatch's initial prompt, later
	// ones are messages into the resident session.
	promptsSeen int
	// steers are the messages queued while a run is active, delivered at
	// the next turn boundary (drainSteers; guarded by mu).
	steers []queuedMessage
	// msgs is the claude persona's later stdin messages (claude.go): read
	// by the idle message loop, or absorbed into a running turn after its
	// tool call (absorbQueued); absorbed holds the uuids whose `completed`
	// the turn's result is followed by.
	msgs     <-chan claudeUserMessage
	absorbed []string
	// stepAct is this dispatch's action under a by-step plan (plan.ByStep;
	// nil otherwise), chosen once from the spawn journal at start.
	stepAct *planAction
}

// newDriveEnv assembles the executor from the spawn identity (the capsule
// spawn journal's entry for THIS process — pid-matched; the deleted
// PF_SESSION_HANDLE / PF_SPAWN_N env injections are re-sourced from there)
// + the plan file.
// A missing plan parks the agent loudly (the scenario fails on its own
// bounded wait — never a silent no-op).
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

// mustFailSpawn decides whether THIS derivation is the scripted
// must-fail-at-spawn kind: a resume derivation under FailSpawnResume, or
// a fresh RE-derivation (counter > 1) under FailSpawnFresh. The original
// derivation (counter 1) is never selected by either flag.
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

// loadPlan reads the plan file: FAKEPI_PLANS/<wi>.json, falling back to
// FAKEPI_PLANS/default.json. The file is re-read at every process start,
// so a scenario rewrites it to steer a re-derived agent.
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

// pinnedModelOf reads the --model argv the runtime pinned this derivation
// with ("" when the spawn carried no pin — the no-chain shape).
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

// startNoise launches the F15 background record emitter: every interval
// milliseconds one record of the chosen family lands on stdout — kind
// ""/"ui" (default): the extension_ui_request shape a background-task
// extension's UI updates produce continuously (the pilot probe measured
// it dominating a stuck window's record stream — under the old progress
// semantics it kept the stream forever fresh); kind "progress": an
// ordinary message_update delta of the open turn — legal slow work
// (shape B: a turn streaming for a long time keeps proving life).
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

// badModel answers the pinned model this derivation was spawned with when
// the plan declares it unresolvable ("" otherwise).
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

// currentAction answers the envelope action this derivation executes
// (the Nth envelope action fires for spawn N; under a by-step plan, the
// step's own — plan.ByStep); nil when none.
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

// promptTurnAction answers this derivation's action when its scripted
// turn is the answer to the prompt (error_turn / end_turn); nil otherwise.
func (d *driveEnv) promptTurnAction() *planAction {
	a := d.currentAction()
	if a == nil || a.Silent || (a.ErrorTurn == "" && !a.EndTurn) {
		return nil
	}
	return a
}

// emitScriptedTurn emits an error_turn / end_turn action's one turn:
// F5, a turn that ends on a fatal provider error (after pi's own
// auto-retry rounds when scripted), or rule 1b, a turn that ends normally
// without a result. Nothing follows it.
func (d *driveEnv) emitScriptedTurn(act planAction) {
	if act.ErrorTurn != "" {
		d.journal("error_turn", map[string]any{"step": act.ID, "error": act.ErrorTurn, "spawn_n": d.spawnN})
		emitAssistantTurn(d, "the provider connection dropped mid-reply", act.ErrorTurn)
		return
	}
	// an end_turn action's scripted commands are the tool calls the turn
	// makes before it ends (`pf step ask "<question>"` then the turn's end is
	// the v2 ask shape, PR 6c)
	d.runCommands(act.Run)
	d.journal("end_turn", map[string]any{"step": act.ID, "spawn_n": d.spawnN})
	emitAssistantTurn(d, "I have finished my reply.", "")
}

// silentThisSpawn reports whether this derivation is the zero-signal
// harness: it must not even answer the initial instruction.
func (d *driveEnv) silentThisSpawn() bool {
	a := d.currentAction()
	return a != nil && a.Silent
}

// emitToolRun plays one tool execution as the real stream does: a model
// reply that ends in a tool call, tool_execution_start, the run, and
// tool_execution_end (unless hanging).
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
	// the assistant turn's tool calls are done: a steering message queued
	// meanwhile is handed to the model here, before the next model call
	d.drainSteers()
}

// appendTranscript lands one JSONL line on the harness transcript — the
// recovery engine's resume discriminator reads this file (exists,
// non-empty, first line parses as a JSON record).
//
// a FRESH dispatch's line ALSO lands in the harness session store — a
// per-process file under $PI_CODING_AGENT_SESSION_DIR — mirroring the
// real pi, which writes its sessions flat into that dir when no
// --session resume path was passed (the store the daemon's
// live-transcript locator scans: a fake that wrote ONLY the capsule
// session copy would leave the store empty, and no live
// transcript could ever be located for a fake-driven dispatch). A
// RESUMED dispatch mirrors the real pi the other way: pi's
// SessionManager.open appends to the --session path (the capsule
// transcript) and never writes a store file — so the resumed fake
// appends to the capsule copy alone, and the store carries no file for
// it. The capsule session copy stays the resume path's source
// (unchanged); the store file is the FRESH dispatch's live transcript.
// A claude step's env carries no PI_CODING_AGENT_SESSION_DIR, so the
// store write is a no-op there, exactly as
// for a real claude dispatch.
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
	// the session-store mirror (the FRESH dispatch's live transcript): a
	// resumed dispatch appends to the capsule file itself (the --session
	// path above) and never writes a store file, exactly as the real pi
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

// pfStepIn runs `pf step` with stdin (a `-` argument's content); it answers the
// command's exit code.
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

// str answers m[k] as a string ("" when absent or not one).
func str(m map[string]any, k string) string {
	s, _ := m[k].(string)
	return s
}

// runCommands executes an action's Run commands (see planAction.Run).
func (d *driveEnv) runCommands(cmds []string) {
	for i, c := range cmds {
		// Fixture fidelity: each scripted command is a TOOL EXECUTION in
		// the record stream — the real agent's bash tool emits
		// tool_execution_start/end around every command it runs, and the
		// supervision's ended_without_result grace (60 s after the last
		// turn end) would otherwise kill a dispatch whose scripted command
		// merely takes longer than that (the w224 growth lever sleeps 75 s
		// past a 60 s interval): the tool window (30 m) governs a running
		// command, exactly as for a real agent. The records mirror
		// emitToolRun (records only — the transcript is untouched: the
		// fake's transcript grows only from its own turns, so a scenario's
		// growth lever stays the lever's own writer).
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
		// a scripted `pf step ask` or hand-off may make the daemon end this process before the "run" line below
		d.journal("run_start", map[string]any{"cmd": c})
		out, err := cmd.CombinedOutput()
		emitRecord(map[string]any{"type": "tool_execution_end", "toolCallId": callID, "toolName": "bash", "result": map[string]any{}})
		emitRecord(map[string]any{"type": "turn_end", "message": map[string]any{"role": "assistant", "stopReason": "toolUse", "content": []any{}}, "toolResults": []any{}})
		d.journal("run", map[string]any{"cmd": c, "exit_code": exitOf(err), "output": string(out)})
		// The tool call ended a turn: a message queued meanwhile reaches the model here, as Pi's steer/follow-up does.
		d.drainSteers()
	}
}

// capsuleRoot answers the capsule directory: the fakepi runs with the
// capsule as its cwd.
func (d *driveEnv) capsuleRoot() string {
	cwd, err := os.Getwd()
	if err != nil {
		return "."
	}
	return cwd
}

// spawnNumber answers this derivation's counter (the spawn-journal
// identity; 1 when unset).
func (d *driveEnv) spawnNumber() int64 {
	if d.spawnN > 0 {
		return int64(d.spawnN)
	}
	return 1
}
