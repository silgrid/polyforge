package runtime

// claudespawn_test.go: the polyforge#159 Claude Code step spawner — the
// argv/env golden (clean context flags, the tool allowlist, background
// off, the zero credential injection (polyforge#171): the token never rides env or argv from the adapter) and the stdin contract
// (the prompt is the first stream-json user message, stdin stays open
// for the dispatch's later messages, and the daemon's teardown closes
// it). No real `claude` runs: the binary is a shell stand-in; the live
// contract is claude_interactive_test.go's opt-in probe.

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/common/harness"
	"github.com/silgrid/polyforge/internal/common/spawn"
)

const testSession = "0b9f6a52-3c1d-4e8f-9a7b-1c2d3e4f5a6b"

// claudeHome points HOME at a fresh dir and answers its .claude — the
// operator config dir every claude process the daemon spawns runs on
// (ClaudeConfigDir, polyforge#292).
func claudeHome(t *testing.T) string {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	return filepath.Join(home, ".claude")
}

func TestClaudeBuildCmdArgvEnv(t *testing.T) {
	t.Setenv("ANTHROPIC_AUTH_TOKEN", "")
	os.Unsetenv("ANTHROPIC_AUTH_TOKEN")
	sp := &claudeSpawner{cfg: &Config{ClaudeBin: "/opt/claude", MachineID: "m-1", DaemonSocket: "/d/daemon.sock"}}
	cmd, err := sp.buildCmd(SpawnParams{WorkItemID: "wi_1", CapsuleDir: "/caps", Model: "claude-opus-5-5", HarnessSession: testSession})
	if err != nil {
		t.Fatal(err)
	}
	// one profile in every auth mode: --safe-mode, only the
	// harness's own settings.json, the AGENTS.md plugin off
	want := []string{"/opt/claude", "-p", "--safe-mode", "--setting-sources", "user",
		"--settings", `{"enabledPlugins":{"cc-plugin-agents-md@builtin":false}}`,
		"--output-format", "stream-json", "--verbose", "--include-partial-messages",
		"--input-format", "stream-json",
		"--session-id", testSession,
		"--model", "claude-opus-5-5",
		"--tools", ClaudeStepTools, "--allowedTools", ClaudeStepTools,
		"--permission-mode", "dontAsk", "--permission-prompts", "none",
		"--strict-mcp-config", "--disable-slash-commands"}
	if strings.Join(cmd.Args, "\x00") != strings.Join(want, "\x00") {
		t.Fatalf("argv\n got %q\nwant %q", cmd.Args, want)
	}
	if cmd.Dir != "/caps" {
		t.Fatalf("cwd %q", cmd.Dir)
	}
	argv := strings.Join(cmd.Args, " ")
	for _, banned := range []string{"tok-SENTINEL-159", "--bare", "--fallback-model", "--mcp-config", "--dangerously", "bypassPermissions", "--agents", "--system-prompt", "--add-dir", "--plugin-dir"} {
		if strings.Contains(argv, banned) {
			t.Fatalf("argv carries %q: %s", banned, argv)
		}
	}
	tools := map[string]bool{}
	for _, n := range strings.Split(ClaudeStepTools, ",") {
		tools[n] = true
	}
	for _, bg := range ClaudeBackgroundTools {
		if tools[bg] {
			t.Fatalf("background tool %s is in the step allowlist", bg)
		}
	}
	env := strings.Join(cmd.Env, "\n")
	for _, kv := range []string{"PF_WI_ID=wi_1", "PF_DAEMON_ID=m-1", "PF_DAEMON_SOCKET=/d/daemon.sock", "CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1", "DISABLE_AUTOUPDATER=1", "CLAUDE_CODE_STARTUP_FAILURE_RESULTS=1", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1", "CLAUDE_CODE_ENABLE_TASKS=false", "CLAUDE_CODE_HARBOR_KITE=0"} {
		if !strings.Contains(env, kv) {
			t.Fatalf("env lacks %s", kv)
		}
	}
	if strings.Contains(env, "CLAUDE_CONFIG_DIR=") {
		t.Fatalf("the step runs on the operator's ~/.claude: no CLAUDE_CONFIG_DIR is set (polyforge#292): %s", env)
	}
	// polyforge#171 zero-credential injection (closing out #159's toml token):
	// no token ever rides the env from the adapter — the operator's
	// ~/.claude/settings.json is claude's own business.
	if strings.Contains(env, "ANTHROPIC_AUTH_TOKEN=tok-SENTINEL-159") {
		t.Errorf("env carries the injected token: %s", env)
	}
	if strings.Contains(env, "PI_CODING_AGENT_DIR") {
		t.Fatal("a claude step gets no pi agent dir")
	}

	// resume: --resume <uuid>, no --session-id; no model → no --model
	cmd, err = sp.buildCmd(SpawnParams{CapsuleDir: "/caps", Resume: true, HarnessSession: testSession})
	if err != nil {
		t.Fatal(err)
	}
	argv = strings.Join(cmd.Args, " ")
	if !strings.Contains(argv, "--resume "+testSession) || strings.Contains(argv, "--session-id") || strings.Contains(argv, "--model") {
		t.Fatalf("resume argv %s", argv)
	}
	if n := strings.Count(argv, "--safe-mode"); n != 1 || !strings.Contains(argv, "--safe-mode --setting-sources user --settings ") {
		t.Fatalf("resume argv carries --safe-mode %d times, want 1, followed by the step's settings: %s", n, argv)
	}

	// an invalid session id is refused (the id may come from the journal)
	if _, err := sp.buildCmd(SpawnParams{CapsuleDir: "/caps", HarnessSession: "../x"}); err == nil {
		t.Fatal("invalid session id accepted")
	}
}

// (was polyforge#223's per-auth-mode flag): every auth mode
// runs --safe-mode, never --bare — Claude Code 2.1.319 under --bare
// offers Bash, Edit and Read whatever --tools names. The operator's
// ~/.claude/settings.json is still read at every spawn (fresh and
// resume): an unusable file refuses the spawn, one without an `env` key
// is an empty block (polyforge#292: the operator's own settings often
// carry none). No value from the file reaches the argv, env or error.
func TestClaudeStepProfileIgnoresAuthMode(t *testing.T) {
	const secret = "tok-SENTINEL-223"
	ccDir := claudeHome(t)
	cfg := &Config{HarnessRoot: t.TempDir()}
	if err := os.MkdirAll(ccDir, 0o755); err != nil {
		t.Fatal(err)
	}
	settings := filepath.Join(ccDir, "settings.json")
	write := func(body string) {
		t.Helper()
		if err := os.WriteFile(settings, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	sp := &claudeSpawner{cfg: cfg}
	check := func(name, want, banned string) {
		t.Helper()
		for _, resume := range []bool{false, true} {
			cmd, err := sp.buildCmd(SpawnParams{CapsuleDir: "/caps", Resume: resume, HarnessSession: testSession})
			if err != nil {
				t.Fatalf("%s (resume=%v): %v", name, resume, err)
			}
			if n := slices.Index(cmd.Args, want); n != 2 || strings.Count(strings.Join(cmd.Args, " "), want) != 1 {
				t.Fatalf("%s (resume=%v): want %s exactly once right after -p: %q", name, resume, want, cmd.Args)
			}
			if slices.Contains(cmd.Args, banned) {
				t.Fatalf("%s (resume=%v): argv carries %s: %q", name, resume, banned, cmd.Args)
			}
			if all := strings.Join(cmd.Args, " ") + strings.Join(cmd.Env, " "); strings.Contains(all, secret) {
				t.Fatalf("%s: a settings value reached the argv/env", name)
			}
		}
	}

	check("missing settings.json", "--safe-mode", "--bare")
	write(`{"env":{"ANTHROPIC_AUTH_TOKEN":"` + secret + `","ANTHROPIC_BASE_URL":"https://gw.example"}}`)
	check("auth token", "--safe-mode", "--bare")
	write(`{"env":{"ANTHROPIC_API_KEY":"` + secret + `"}}`)
	check("api key", "--safe-mode", "--bare")
	write(`{"env":{"ANTHROPIC_AUTH_TOKEN":"","ANTHROPIC_API_KEY":"","ANTHROPIC_BASE_URL":"https://x"}}`)
	check("empty token values", "--safe-mode", "--bare")
	write(`{"env":{}}`)
	check("empty env block", "--safe-mode", "--bare")
	write(`{"model":"x","permissions":{"allow":["Bash(ls)"]}}`)
	check("no env key", "--safe-mode", "--bare")

	for body, frag := range map[string]string{
		`{"env":{"ANTHROPIC_AUTH_TOKEN":"` + secret + `"`: "does not parse as JSON",
		`{"env":{"ANTHROPIC_AUTH_TOKEN":7}}`:              "`env` string map",
		`[]`:                                              "`env` string map",
	} {
		write(body)
		_, err := sp.buildCmd(SpawnParams{CapsuleDir: "/caps", HarnessSession: testSession})
		if err == nil || !strings.Contains(err.Error(), frag) || !strings.Contains(err.Error(), settings) {
			t.Fatalf("settings %q: err %v, want a refusal naming %s and %q", body, err, settings, frag)
		}
		if strings.Contains(err.Error(), secret) {
			t.Fatalf("the refusal carries a settings value: %v", err)
		}
	}
	if os.Geteuid() != 0 {
		write(`{"env":{}}`)
		if err := os.Chmod(settings, 0); err != nil {
			t.Fatal(err)
		}
		if _, err := sp.buildCmd(SpawnParams{CapsuleDir: "/caps", HarnessSession: testSession}); err == nil || !strings.Contains(err.Error(), "unreadable") {
			t.Fatalf("unreadable settings.json: err %v", err)
		}
	}
}

// polyforge#171 zero-credential injection (closing out #159's toml token)
// + env hygiene: the adapter never injects ANTHROPIC_AUTH_TOKEN from any
// config, and strips every inherited ANTHROPIC_* (the daemon's
// environment) — the operator's ~/.claude/settings.json is the only
// environment source.
func TestClaudeTokenPrecedence(t *testing.T) {
	for _, k := range []string{"ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "ANTHROPIC_MODEL",
		"ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_SMALL_FAST_MODEL"} {
		t.Setenv(k, "junk")
	}
	sp := &claudeSpawner{cfg: &Config{}}
	cmd, _ := sp.buildCmd(SpawnParams{CapsuleDir: "/c", HarnessSession: testSession})
	for _, kv := range cmd.Env {
		if name, _, _ := strings.Cut(kv, "="); strings.HasPrefix(name, "ANTHROPIC_") {
			t.Fatalf("the claude step inherited %s", name)
		}
	}
}

// env hygiene: pi steps keep the inherited environment unchanged (pi
// authenticates from its own auth.json; nothing ANTHROPIC_* is stripped
// there).
func TestPiStepEnvKeepsInheritedAnthropic(t *testing.T) {
	t.Setenv("ANTHROPIC_BASE_URL", "junk")
	t.Setenv("ANTHROPIC_AUTH_TOKEN", "junk")
	cmd := newPiSpawner(&Config{}).buildCmd(SpawnParams{CapsuleDir: "/c", SpawnN: 1})
	for _, k := range []string{"ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN"} {
		if !slices.Contains(cmd.Env, k+"=junk") {
			t.Fatalf("the pi step env lost the inherited %s", k)
		}
	}
}

// waitFile polls until path exists (or the deadline passes) and answers
// its content.
func waitFile(t *testing.T, path string, within time.Duration) string {
	t.Helper()
	deadline := time.Now().Add(within)
	for {
		if b, err := os.ReadFile(path); err == nil {
			return string(b)
		}
		if time.Now().After(deadline) {
			t.Fatalf("%s never appeared", path)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// claudeStandIn writes a shell stand-in for claude in interactive mode:
// it reads stream-json user messages line by line. The first line (the
// prompt) lands in <dir>/first.txt; every later line lands in
// <dir>/msg-<n>.txt and is acknowledged with command_lifecycle records
// for its uuid. Idle shape: the prompt is answered with a result record
// and each message gets `queued` then `started`. Running shape: the
// stand-in announces a turn first (system/init), never ends it, and
// acknowledges a message with `queued` only (one absorbed into the
// running turn). Mute shape: messages are read but never acknowledged.
// Dedup shape: every message is answered with a lone `completed` — what
// Claude Code 2.1.322 emits for a uuid its session already holds (no
// queued, no started, no turn). Every shape parks on stdin until EOF and
// exits 0, as claude does.
func claudeStandIn(t *testing.T, dir, shape string) string {
	t.Helper()
	first := filepath.Join(dir, "first.txt")
	msg := filepath.Join(dir, "msg-$n.txt")
	script := "#!/bin/sh\n"
	if shape == "running" {
		script += "echo '{\"type\":\"system\",\"subtype\":\"init\"}'\n"
	}
	script += "IFS= read -r l1; printf '%s' \"$l1\" > " + first + ".tmp && mv " + first + ".tmp " + first + "\n"
	if shape == "idle" {
		script += "echo '{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false}'\n"
	}
	script += "n=0\nwhile IFS= read -r l; do n=$((n+1)); printf '%s' \"$l\" > " + msg + ".tmp && mv " + msg + ".tmp " + msg + "\n" +
		"id=$(printf '%s' \"$l\" | sed 's/.*\"uuid\":\"\\([^\"]*\\)\".*/\\1/')\n"
	if shape != "mute" && shape != "dedup" {
		script += "echo \"{\\\"type\\\":\\\"command_lifecycle\\\",\\\"command_uuid\\\":\\\"$id\\\",\\\"state\\\":\\\"queued\\\"}\"\n"
	}
	if shape == "idle" {
		script += "echo \"{\\\"type\\\":\\\"command_lifecycle\\\",\\\"command_uuid\\\":\\\"$id\\\",\\\"state\\\":\\\"started\\\"}\"\n"
	}
	if shape == "dedup" {
		script += "echo \"{\\\"type\\\":\\\"command_lifecycle\\\",\\\"command_uuid\\\":\\\"$id\\\",\\\"state\\\":\\\"completed\\\"}\"\n"
	}
	script += "done\nexit 0\n"
	bin := filepath.Join(dir, "claude")
	if err := os.WriteFile(bin, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	return bin
}

// claudeUserLine decodes one stream-json user message line.
func claudeUserLine(t *testing.T, raw string) (typ, uuid, role, content string) {
	t.Helper()
	var m struct {
		Type    string `json:"type"`
		UUID    string `json:"uuid"`
		Message struct {
			Role    string `json:"role"`
			Content string `json:"content"`
		} `json:"message"`
	}
	if err := json.Unmarshal([]byte(raw), &m); err != nil {
		t.Fatalf("not a stream-json line: %v: %s", err, raw)
	}
	return m.Type, m.UUID, m.Message.Role, m.Message.Content
}

// The interactive stdin contract (workflow contract v2 §5.2): the prompt
// is the FIRST stream-json user message (its `uuid` the dispatch's
// pf-init-<spawn_n>); stdin stays open after it — the stand-in's result
// record ends the turn and the process does not exit; a later
// SendMessage (spawn.Messenger, the owner relay's face) reaches the
// process as another user message whose uuid is the message's command id
// and whose text carries the delivery marker, and the stand-in's
// command_lifecycle acknowledgement answers the wait (idle: started);
// Terminate closes stdin (the idle stand-in exits on the EOF, as Claude
// Code does) and the process is gone; no message can follow. The spawn
// journal is written before the prompt.
func TestClaudeSpawnStreamJSONPromptKeepsStdinOpen(t *testing.T) {
	dir := t.TempDir()
	bin := claudeStandIn(t, dir, "idle")
	var journaled bool
	var mu sync.Mutex
	var lines []string
	h, err := DefaultSpawner(&Config{ClaudeBin: bin}).Spawn(context.Background(), SpawnParams{
		CapsuleDir: dir, SpawnN: 3, InitialPrompt: "do the step\nline two", Harness: harness.Claude, HarnessSession: testSession,
		Journal:  func(int, string) error { journaled = true; return nil },
		OnRecord: func(l string) { mu.Lock(); lines = append(lines, l); mu.Unlock() },
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = h.Terminate(time.Second) })
	if !journaled {
		t.Fatal("spawn journal not written")
	}
	if typ, uuid, role, content := claudeUserLine(t, waitFile(t, filepath.Join(dir, "first.txt"), 10*time.Second)); typ != "user" ||
		uuid != "pf-init-3" || role != "user" || content != "do the step\nline two" {
		t.Fatalf("the first stdin line is not the prompt as user message pf-init-3: %s %s %s %q", typ, uuid, role, content)
	}
	// the turn ended (the result record reached the taps) and the process is still there
	waitUntil(t, 5*time.Second, func() bool {
		mu.Lock()
		defer mu.Unlock()
		return len(lines) >= 1 && strings.Contains(lines[0], `"result"`)
	}, "the stand-in's result record never reached the taps")
	time.Sleep(100 * time.Millisecond)
	if h.Done() || !h.Alive() {
		t.Fatal("the process exited after its first turn: stdin was not kept open")
	}
	m, ok := h.(spawn.Messenger)
	if !ok {
		t.Fatal("the claude handle is no spawn.Messenger")
	}
	if tr, ok := h.(spawn.TurnReporter); !ok || tr.TurnRunning() {
		t.Fatalf("after the result the handle must report no running turn (TurnReporter %v)", ok)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	msg := spawn.Message{Key: "2026-11-10T09:00:01Z", Text: "owner says: go on"}
	d, err := m.SendMessage(ctx, msg)
	if err != nil {
		t.Fatal(err)
	}
	if d.CommandID != "pf-msg-3-1" || d.Disposition != spawn.DispositionStarted {
		t.Fatalf("delivery %+v, want command pf-msg-3-1 started", d)
	}
	if typ, uuid, _, content := claudeUserLine(t, waitFile(t, filepath.Join(dir, "msg-1.txt"), 10*time.Second)); typ != "user" ||
		uuid != d.CommandID || content != spawn.MessageText(msg) || !strings.Contains(content, spawn.MessageMarker(msg.Key)) {
		t.Fatalf("the second stdin line is not the sent message with its marker: %s %s %q", typ, uuid, content)
	}
	if d2, err := m.SendMessage(ctx, spawn.Message{Text: "again"}); err != nil || d2.CommandID != "pf-msg-3-2" {
		t.Fatalf("second message: %+v %v, want its own command id pf-msg-3-2", d2, err)
	}
	// the daemon's teardown: stdin closed first, so the idle stand-in
	// exits on EOF, and nothing of it stays
	if err := h.Terminate(5 * time.Second); err != nil {
		t.Fatal(err)
	}
	waitUntil(t, 5*time.Second, h.Done, "the process is still there after Terminate")
	if h.Alive() {
		t.Fatal("the process is alive after Terminate")
	}
	if _, err := m.SendMessage(ctx, spawn.Message{Text: "late"}); err == nil {
		t.Fatal("a message after the teardown was accepted")
	}
}

// A message while a turn is running: claude acknowledges it `queued` and
// absorbs it into the running turn (no `started` until the current tool
// call returns), so SendMessage answers DispositionQueued at once — the
// transcript marker, not this word, proves delivery.
func TestClaudeSendMessageMidTurnIsQueued(t *testing.T) {
	dir := t.TempDir()
	h, err := DefaultSpawner(&Config{ClaudeBin: claudeStandIn(t, dir, "running")}).Spawn(context.Background(), SpawnParams{
		CapsuleDir: dir, SpawnN: 1, InitialPrompt: "p", Harness: harness.Claude, HarnessSession: testSession, OnRecord: func(string) {},
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = h.Terminate(time.Second) })
	tr := h.(spawn.TurnReporter)
	waitUntil(t, 5*time.Second, tr.TurnRunning, "the stand-in's system/init never opened a turn on the handle")
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	began := time.Now()
	d, err := h.(spawn.Messenger).SendMessage(ctx, spawn.Message{Key: "k1", Text: "while you work"})
	if err != nil {
		t.Fatal(err)
	}
	if d.Disposition != spawn.DispositionQueued || d.CommandID != "pf-msg-1-1" {
		t.Fatalf("delivery %+v, want pf-msg-1-1 queued", d)
	}
	if time.Since(began) > 3*time.Second {
		t.Fatalf("a queued message took %s to answer: it waited for a `started` that never comes mid-turn", time.Since(began))
	}
	if _, _, _, content := claudeUserLine(t, waitFile(t, filepath.Join(dir, "msg-1.txt"), 10*time.Second)); !strings.Contains(content, spawn.MessageMarker("k1")) {
		t.Fatalf("the delivered text carries no marker: %q", content)
	}
}

// No acknowledgement within ctx: the wait ends with ctx's error, the
// message is reported as not delivered and its waiter is dropped.
func TestClaudeSendMessageUnacknowledgedIsBoundedByCtx(t *testing.T) {
	dir := t.TempDir()
	h, err := DefaultSpawner(&Config{ClaudeBin: claudeStandIn(t, dir, "mute")}).Spawn(context.Background(), SpawnParams{
		CapsuleDir: dir, SpawnN: 1, InitialPrompt: "p", Harness: harness.Claude, HarnessSession: testSession,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = h.Terminate(time.Second) })
	waitFile(t, filepath.Join(dir, "first.txt"), 10*time.Second)
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	if _, err := h.(spawn.Messenger).SendMessage(ctx, spawn.Message{Text: "anyone?"}); err == nil || !strings.Contains(err.Error(), "unacknowledged") {
		t.Fatalf("an unacknowledged message answered %v, want the bounded wait's error", err)
	}
	pr := h.(*proc)
	pr.pend.Lock()
	_, pending := pr.pending["pf-msg-1-1"]
	pr.pend.Unlock()
	if pending {
		t.Fatal("the unanswered message's waiter was not dropped")
	}
}

// A message id is unique within the harness SESSION, not the process:
// claude keeps every uuid in its native session record and silently
// drops a later message that reuses one (Claude Code 2.1.322, measured on
// `--resume` by the PR 6a review). Two dispatches of the same session
// (spawn 1, then its resume as spawn 2) must therefore give their first
// message different uuids — `pf-msg-<spawn_n>-<n>`, the spawn number
// claudeInitMessageID stamps on the prompt — on the wire and in the
// Delivery.
func TestClaudeMessageIDsAreSpawnScoped(t *testing.T) {
	ids := map[int]string{}
	for _, spawnN := range []int{1, 2} {
		dir := t.TempDir()
		h, err := DefaultSpawner(&Config{ClaudeBin: claudeStandIn(t, dir, "idle")}).Spawn(context.Background(), SpawnParams{
			CapsuleDir: dir, SpawnN: spawnN, InitialPrompt: "p", Harness: harness.Claude, HarnessSession: testSession, OnRecord: func(string) {},
		})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = h.Terminate(time.Second) })
		waitFile(t, filepath.Join(dir, "first.txt"), 10*time.Second)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		d, err := h.(spawn.Messenger).SendMessage(ctx, spawn.Message{Key: "k", Text: "after the resume"})
		cancel()
		if err != nil {
			t.Fatal(err)
		}
		want := "pf-msg-" + strconv.Itoa(spawnN) + "-1"
		if d.CommandID != want {
			t.Fatalf("spawn %d: delivery %+v, want command id %s", spawnN, d, want)
		}
		if _, uuid, _, _ := claudeUserLine(t, waitFile(t, filepath.Join(dir, "msg-1.txt"), 10*time.Second)); uuid != want {
			t.Fatalf("spawn %d: the uuid on stdin is %q, want %s", spawnN, uuid, want)
		}
		ids[spawnN] = d.CommandID
	}
	if ids[1] == ids[2] {
		t.Fatalf("both dispatches of the session gave their first message the uuid %q: the resumed session already holds it and claude drops the message", ids[1])
	}
}

// A lone `completed` acknowledgement — no `queued`, no `started` for the
// uuid — is what claude emits for a message it dropped (a uuid its
// session already holds): SendMessage reports it as NOT delivered (an
// error, by the Messenger contract), never as "started", and drops the
// waiter.
func TestClaudeLoneCompletedIsNotDelivered(t *testing.T) {
	dir := t.TempDir()
	h, err := DefaultSpawner(&Config{ClaudeBin: claudeStandIn(t, dir, "dedup")}).Spawn(context.Background(), SpawnParams{
		CapsuleDir: dir, SpawnN: 2, InitialPrompt: "p", Harness: harness.Claude, HarnessSession: testSession, OnRecord: func(string) {},
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = h.Terminate(time.Second) })
	waitFile(t, filepath.Join(dir, "first.txt"), 10*time.Second)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	d, err := h.(spawn.Messenger).SendMessage(ctx, spawn.Message{Key: "k", Text: "did you get this?"})
	if err == nil {
		t.Fatalf("a message claude completed without queuing or starting it was reported delivered: %+v", d)
	}
	if !strings.Contains(err.Error(), "dropped") || !strings.Contains(err.Error(), "pf-msg-2-1") {
		t.Fatalf("error %v, want the dropped-message error naming pf-msg-2-1", err)
	}
	waitFile(t, filepath.Join(dir, "msg-1.txt"), 10*time.Second) // it was written; claude just did not take it
	pr := h.(*proc)
	pr.pend.Lock()
	_, pending := pr.pending["pf-msg-2-1"]
	pr.pend.Unlock()
	if pending {
		t.Fatal("the dropped message's waiter was not dropped")
	}
}

// waitUntil polls cond until it holds or within passes.
func waitUntil(t *testing.T, within time.Duration, cond func() bool, msg string) {
	t.Helper()
	deadline := time.Now().Add(within)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatal(msg)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func TestHarnessSpawnerRefusesUnknownHarness(t *testing.T) {
	if _, err := DefaultSpawner(&Config{}).Spawn(context.Background(), SpawnParams{Harness: "codex", InitialPrompt: "x"}); err == nil {
		t.Fatal("unknown harness accepted")
	}
}

// The seal/pause sync copies a claude dispatch's NATIVE session (found
// by the journaled uuid) onto that dispatch's own capsule file — on a
// resumed dispatch too (the native file is outside the capsule).
func TestSyncLiveTranscriptClaude(t *testing.T) {
	// polyforge#171/#292: the locator takes the claude config dir
	// explicitly — the operator's $HOME/.claude the step ran on; the
	// daemon's CLAUDE_CONFIG_DIR is never consulted (the step never
	// carries it).
	root := t.TempDir()
	ccDir := claudeHome(t)
	capDir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(capDir, "session"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CLAUDE_CONFIG_DIR", filepath.Join(t.TempDir(), "elsewhere"))
	native := filepath.Join(ccDir, "projects", harness.ClaudeProjectDirName(capDir), testSession+".jsonl")
	if err := os.MkdirAll(filepath.Dir(native), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(native, []byte("{\"type\":\"user\"}\n{\"type\":\"assistant\"}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	dst := sessionPathFor(capDir, "fp#2")
	line := `{"step_id":"fix","spawn_token":"fp#2","spawn_n":3,"resume":true,"started_at":"2026-10-15T00:00:00Z","transcript":"` + dst + `","harness":"claude","harness_session":"` + testSession + `"}` + "\n"
	if err := os.MkdirAll(filepath.Join(capDir, "runtime-state"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(capDir, "runtime-state", "spawn-journal.jsonl"), []byte(line), 0o644); err != nil {
		t.Fatal(err)
	}
	r := &Runtime{cfg: Config{HarnessRoot: root}}
	r.syncLiveTranscript(capDir)
	got, err := os.ReadFile(dst)
	if err != nil || !strings.Contains(string(got), `"assistant"`) {
		t.Fatalf("capsule copy %q (%v)", got, err)
	}
}

// Inherited Claude Code session markers and switches never reach the
// step; the adapter's own switches do — an inherited CLAUDE_CONFIG_DIR
// is stripped and none is set (polyforge#292: the step runs on the
// operator's $HOME/.claude, the HOME it inherits), and NONESSENTIAL
// traffic is switched off (value semantics: existence is ON, so "1" is
// the adapter's form).
func TestClaudeEnvStripsInheritedClaudeCode(t *testing.T) {
	t.Setenv("CLAUDECODE", "1")
	t.Setenv("CLAUDE_CODE_ENTRYPOINT", "cli")
	t.Setenv("CLAUDE_CODE_DISABLE_BACKGROUND_TASKS", "0")
	t.Setenv("CLAUDE_CODE_SSE_PORT", "1234")
	t.Setenv("CLAUDE_CONFIG_DIR", "/cfg")
	t.Setenv("ANTHROPIC_BASE_URL", "http://x")
	root := t.TempDir()
	sp := &claudeSpawner{cfg: &Config{HarnessRoot: root}}
	cmd, err := sp.buildCmd(SpawnParams{CapsuleDir: "/c", HarnessSession: testSession})
	if err != nil {
		t.Fatal(err)
	}
	seen := map[string][]string{}
	for _, kv := range cmd.Env {
		name, val, _ := strings.Cut(kv, "=")
		seen[name] = append(seen[name], val)
	}
	for _, gone := range []string{"CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SSE_PORT"} {
		if _, ok := seen[gone]; ok {
			t.Fatalf("%s leaked into the step env", gone)
		}
	}
	// the inherited value is stripped and the adapter sets none: the
	// step's claude resolves $HOME/.claude from the inherited HOME
	if v, ok := seen["CLAUDE_CONFIG_DIR"]; ok {
		t.Fatalf("CLAUDE_CONFIG_DIR entries %v, want none", v)
	}
	if v := seen["HOME"]; len(v) != 1 || v[0] != os.Getenv("HOME") {
		t.Fatalf("HOME entries %v, want exactly the daemon's %q", v, os.Getenv("HOME"))
	}
	if v := seen["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"]; len(v) != 1 || v[0] != "1" {
		t.Fatalf("NONESSENTIAL switch %v", v)
	}
	if v := seen["CLAUDE_CODE_DISABLE_BACKGROUND_TASKS"]; len(v) != 1 || v[0] != "1" {
		t.Fatalf("background switch %v, want exactly the adapter's 1", v)
	}
	if len(seen["CLAUDE_CODE_STARTUP_FAILURE_RESULTS"]) != 1 {
		t.Fatalf("CLAUDE_CODE_STARTUP_FAILURE_RESULTS = %v", seen["CLAUDE_CODE_STARTUP_FAILURE_RESULTS"])
	}
	if _, ok := seen["ANTHROPIC_BASE_URL"]; ok {
		t.Fatal("ANTHROPIC_BASE_URL leaked into the step env")
	}
}

// clearBashTimeoutEnv makes the test independent of an ambient Bash
// timeout pair (a test run inside a claude step inherits the adapter's).
func clearBashTimeoutEnv(t *testing.T) {
	t.Helper()
	for _, k := range []string{envBashDefaultTimeout, envBashMaxTimeout} {
		t.Setenv(k, "")
		os.Unsetenv(k)
	}
}

// envEntries answers every value one name carries in a built env.
func envEntries(env []string, name string) []string {
	var out []string
	for _, kv := range env {
		if n, v, _ := strings.Cut(kv, "="); n == name {
			out = append(out, v)
		}
	}
	return out
}

// A claude step's Bash tool timeouts: with no settings.json key the
// adapter sets the default to 10m and the max to the supervision tool
// window minus 1m (30m when the window is unset), each exactly once — an
// inherited copy (an outer claude step's) is stripped, never duplicated.
func TestClaudeBashTimeoutsInjectedWhenSettingsLacksThem(t *testing.T) {
	clearBashTimeoutEnv(t)
	t.Setenv(envBashDefaultTimeout, "1")
	t.Setenv(envBashMaxTimeout, "2")
	ccDir := claudeHome(t)
	cfg := &Config{HarnessRoot: t.TempDir()}
	if err := os.MkdirAll(ccDir, 0o755); err != nil {
		t.Fatal(err)
	}
	settings := filepath.Join(ccDir, "settings.json")
	for name, body := range map[string]string{
		"no settings.json":           "",
		"empty env block":            `{"env":{}}`,
		"token, no timeout keys":     `{"env":{"ANTHROPIC_AUTH_TOKEN":"tok","BASH_MAX_OUTPUT_LENGTH":"1"}}`,
		"near-miss key names differ": `{"env":{"BASH_DEFAULT_TIMEOUT":"5","bash_max_timeout_ms":"5"}}`,
	} {
		_ = os.Remove(settings)
		if body != "" {
			if err := os.WriteFile(settings, []byte(body), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		for _, resume := range []bool{false, true} {
			cmd, err := (&claudeSpawner{cfg: cfg}).buildCmd(SpawnParams{CapsuleDir: "/c", Resume: resume, HarnessSession: testSession})
			if err != nil {
				t.Fatalf("%s: %v", name, err)
			}
			if got := envEntries(cmd.Env, envBashDefaultTimeout); !slices.Equal(got, []string{"600000"}) {
				t.Fatalf("%s (resume=%v): %s entries %q, want exactly [600000]", name, resume, envBashDefaultTimeout, got)
			}
			if got := envEntries(cmd.Env, envBashMaxTimeout); !slices.Equal(got, []string{"1740000"}) {
				t.Fatalf("%s (resume=%v): %s entries %q, want exactly [1740000] (30m - 1m)", name, resume, envBashMaxTimeout, got)
			}
		}
	}
}

// The max follows the tool window the daemon threads into the runtime
// config (max = Y - 1m, default 10m clamped to the max: a window of 11m
// or less gives default = max), and a test/dev-only window of 2m or less
// keeps half of itself as the margin.
func TestClaudeBashTimeoutsFollowToolWindow(t *testing.T) {
	clearBashTimeoutEnv(t)
	for _, tc := range []struct {
		window   time.Duration
		def, max string
	}{
		{0, "600000", "1740000"},                              // unset: the supervision default 30m
		{-time.Minute, "600000", "1740000"},                   // negative: unset as well
		{30 * time.Minute, "600000", "1740000"},               // the default, explicit
		{60 * time.Minute, "600000", "3540000"},               // a longer window raises only the max
		{20 * time.Minute, "600000", "1140000"},               // a shorter one lowers it
		{11 * time.Minute, "600000", "600000"},                // max = default exactly
		{10*time.Minute + 30*time.Second, "570000", "570000"}, // max < 10m: default clamped to it
		{10 * time.Minute, "540000", "540000"},                // window <= 10m: default = max
		{5 * time.Minute, "240000", "240000"},
		{2 * time.Minute, "60000", "60000"},  // the 1m margin still fits
		{90 * time.Second, "45000", "45000"}, // below 2m: half the window is the margin
		{time.Nanosecond, "1", "1"},          // never below 1ms
	} {
		cfg := &Config{ToolWindow: tc.window}
		cmd, err := (&claudeSpawner{cfg: cfg}).buildCmd(SpawnParams{CapsuleDir: "/c", HarnessSession: testSession})
		if err != nil {
			t.Fatal(err)
		}
		if got := envEntries(cmd.Env, envBashDefaultTimeout); !slices.Equal(got, []string{tc.def}) {
			t.Errorf("window %v: %s %q, want [%s]", tc.window, envBashDefaultTimeout, got, tc.def)
		}
		if got := envEntries(cmd.Env, envBashMaxTimeout); !slices.Equal(got, []string{tc.max}) {
			t.Errorf("window %v: %s %q, want [%s]", tc.window, envBashMaxTimeout, got, tc.max)
		}
	}
}

// An operator override in the ~/.claude/settings.json env block wins
// key by key: the adapter adds neither key the block carries (claude
// applies the block itself; the daemon never writes it), and an
// inherited copy is stripped either way. A default injected next to the
// operator's own max is clamped to that max — claude would otherwise
// raise its max to the larger default.
func TestClaudeBashTimeoutsSettingsOverrideWins(t *testing.T) {
	clearBashTimeoutEnv(t)
	t.Setenv(envBashDefaultTimeout, "1")
	t.Setenv(envBashMaxTimeout, "2")
	ccDir := claudeHome(t)
	cfg := &Config{HarnessRoot: t.TempDir(), ToolWindow: 30 * time.Minute}
	if err := os.MkdirAll(ccDir, 0o755); err != nil {
		t.Fatal(err)
	}
	settings := filepath.Join(ccDir, "settings.json")
	for _, tc := range []struct {
		name, body string
		def, max   []string // the adapter's entries; nil = not injected
	}{
		{"both keys", `{"env":{"BASH_DEFAULT_TIMEOUT_MS":"900000","BASH_MAX_TIMEOUT_MS":"3600000"}}`, nil, nil},
		{"both keys, empty values", `{"env":{"BASH_DEFAULT_TIMEOUT_MS":"","BASH_MAX_TIMEOUT_MS":""}}`, nil, nil},
		{"default only", `{"env":{"BASH_DEFAULT_TIMEOUT_MS":"900000"}}`, nil, []string{"1740000"}},
		{"max only, below 10m", `{"env":{"BASH_MAX_TIMEOUT_MS":"300000"}}`, []string{"300000"}, nil},
		{"max only, above 10m", `{"env":{"BASH_MAX_TIMEOUT_MS":"7200000"}}`, []string{"600000"}, nil},
		{"max only, not a number", `{"env":{"BASH_MAX_TIMEOUT_MS":"soon"}}`, []string{"600000"}, nil},
		{"max only, zero", `{"env":{"BASH_MAX_TIMEOUT_MS":"0"}}`, []string{"600000"}, nil},
	} {
		if err := os.WriteFile(settings, []byte(tc.body), 0o600); err != nil {
			t.Fatal(err)
		}
		cmd, err := (&claudeSpawner{cfg: cfg}).buildCmd(SpawnParams{CapsuleDir: "/c", HarnessSession: testSession})
		if err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		if got := envEntries(cmd.Env, envBashDefaultTimeout); !slices.Equal(got, tc.def) {
			t.Errorf("%s: %s entries %q, want %q", tc.name, envBashDefaultTimeout, got, tc.def)
		}
		if got := envEntries(cmd.Env, envBashMaxTimeout); !slices.Equal(got, tc.max) {
			t.Errorf("%s: %s entries %q, want %q", tc.name, envBashMaxTimeout, got, tc.max)
		}
	}
}

// Negative control: pi steps are untouched — no Bash timeout variable is
// added whatever the tool window, and an inherited one passes through
// unchanged (pi has no such tool setting).
func TestPiStepEnvGetsNoBashTimeouts(t *testing.T) {
	clearBashTimeoutEnv(t)
	sp := newPiSpawner(&Config{ToolWindow: 20 * time.Minute})
	cmd := sp.buildCmd(SpawnParams{CapsuleDir: "/c", SpawnN: 1})
	for _, k := range []string{envBashDefaultTimeout, envBashMaxTimeout} {
		if got := envEntries(cmd.Env, k); got != nil {
			t.Fatalf("the pi step env carries %s %q", k, got)
		}
	}
	t.Setenv(envBashDefaultTimeout, "123")
	cmd = sp.buildCmd(SpawnParams{CapsuleDir: "/c", SpawnN: 1})
	if got := envEntries(cmd.Env, envBashDefaultTimeout); !slices.Equal(got, []string{"123"}) {
		t.Fatalf("the pi step env changed the inherited %s: %q", envBashDefaultTimeout, got)
	}
	if got := envEntries(cmd.Env, envBashMaxTimeout); got != nil {
		t.Fatalf("the pi step env carries %s %q", envBashMaxTimeout, got)
	}
}
