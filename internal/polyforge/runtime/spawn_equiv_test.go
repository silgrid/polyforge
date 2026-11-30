package runtime

// spawn_equiv_test.go: the started exec.Cmd of both step harnesses — the
// argv, cwd, env names, process-group attribute and pipe wiring a Spawn
// actually starts — pinned per harness, so the shared start path behind
// piSpawner.Spawn and claudeSpawner.Spawn cannot drift from what each
// harness's builder produces. No real pi/claude runs: the binary is a
// shell stand-in that drains stdin.

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/common/harness"
)

func envNames(env []string) []string {
	out := make([]string, 0, len(env))
	for _, kv := range env {
		name, _, _ := strings.Cut(kv, "=")
		out = append(out, name)
	}
	return out
}

func TestSpawnStartedCmdMatchesBuilder(t *testing.T) {
	dir := t.TempDir()
	bin := filepath.Join(dir, "stand-in")
	if err := os.WriteFile(bin, []byte("#!/bin/sh\ncat >/dev/null\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	cfg := &Config{PiBin: bin, ClaudeBin: bin, MachineID: "m-eq"}
	base := SpawnParams{
		WorkItemID: "wi-eq", CapsuleDir: dir, InitialPrompt: "p",
		Model: "x/y", HarnessSession: testSession,
		OnRecord: func(string) {},
	}
	piP := base
	piP.Harness = harness.Pi
	clP := base
	clP.Harness = harness.Claude
	clWant, err := (&claudeSpawner{cfg: cfg}).buildCmd(clP)
	if err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		name    string
		p       SpawnParams
		want    []string // argv after argv[0]
		wantEnv []string
		harness string // the harness the handle frames later messages for
	}{
		{"pi", piP, []string{"--mode", "rpc", "--no-skills", "--no-context-files",
			"--no-prompt-templates", "--no-approve", "--model", "x/y"},
			newPiSpawner(cfg).buildCmd(piP).Env, harness.Pi},
		{"claude", clP, clWant.Args[1:], clWant.Env, harness.Claude},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h, err := DefaultSpawner(cfg).Spawn(context.Background(), tc.p)
			if err != nil {
				t.Fatal(err)
			}
			pr := h.(*proc)
			defer func() {
				_ = pr.Terminate(time.Second)
				<-pr.exited
			}()
			c := pr.cmd
			if c.Path != bin || c.Args[0] != bin || !slices.Equal(c.Args[1:], tc.want) {
				t.Fatalf("argv %q", c.Args)
			}
			if c.Dir != dir {
				t.Fatalf("dir %q", c.Dir)
			}
			if !slices.Equal(envNames(c.Env), envNames(tc.wantEnv)) {
				t.Fatalf("env names drifted:\n got %q\nwant %q",
					envNames(c.Env), envNames(tc.wantEnv))
			}
			if !slices.Equal(c.Env, tc.wantEnv) {
				t.Fatal("env values drifted from the builder")
			}
			if c.SysProcAttr == nil || !c.SysProcAttr.Setsid {
				t.Fatal("not its own session (and so its own process group)")
			}
			if _, ok := c.Stdout.(*os.File); !ok {
				t.Fatalf("stdout is %T, want an own *os.File pipe", c.Stdout)
			}
			if _, ok := c.Stderr.(*os.File); !ok {
				t.Fatalf("stderr is %T, want an own *os.File pipe", c.Stderr)
			}
			if c.Stdin == nil {
				t.Fatal("no stdin pipe")
			}
			if pr.stdin == nil {
				t.Fatal("the handle does not hold stdin: the dispatch's message channel is gone")
			}
			if pr.harness != tc.harness {
				t.Fatalf("handle harness %q, want %q", pr.harness, tc.harness)
			}
			if len(pr.taps) != 1 {
				t.Fatalf("taps = %d, want the OnRecord tap", len(pr.taps))
			}
		})
	}
}

// standIn writes an executable shell stand-in into dir and returns it.
func standIn(t *testing.T, dir, script string) string {
	t.Helper()
	bin := filepath.Join(dir, "stand-in")
	if err := os.WriteFile(bin, []byte("#!/bin/sh\n"+script), 0o755); err != nil {
		t.Fatal(err)
	}
	return bin
}

func TestStepTMPDIRProductionSpawn(t *testing.T) {
	t.Setenv("TMPDIR", filepath.Join(t.TempDir(), "inherited"))
	rootA, rootB := t.TempDir(), t.TempDir()
	binA := standIn(t, rootA, "cat >/dev/null\n")
	binB := standIn(t, rootB, "cat >/dev/null\n")
	cfgA := &Config{PiBin: binA, ClaudeBin: binA, MachineID: "m-tmp-a", HarnessRoot: t.TempDir()}
	cfgB := &Config{PiBin: binB, ClaudeBin: binB, MachineID: "m-tmp-b", HarnessRoot: t.TempDir()}
	readTMPDIR := func(t *testing.T, cfg *Config, capsule string, h string) string {
		t.Helper()
		report := filepath.Join(capsule, "tmp-report")
		script := `printf '%s|%s|%s\n' "$TMPDIR" "$(test -d "$TMPDIR" && echo true || echo false)" "$(test -w "$TMPDIR" && echo true || echo false)" > ` + report + "\ncat >/dev/null\n"
		if cfg.PiBin == cfg.ClaudeBin {
			bin := standIn(t, capsule, script)
			cfg.PiBin, cfg.ClaudeBin = bin, bin
		}
		spawnedEnv(t, cfg, SpawnParams{
			WorkItemID: "wi-tmp", CapsuleDir: capsule, InitialPrompt: "p",
			Harness: h, HarnessSession: testSession,
		})
		want := filepath.Join(capsule, "artifacts", "downloads", "tmp")
		deadline := time.Now().Add(time.Second)
		var got []byte
		for time.Now().Before(deadline) {
			got, _ = os.ReadFile(report)
			if string(got) == want+"|true|true\n" {
				return want
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatalf("child report %q, want %q", strings.TrimSpace(string(got)), want+"|true|true")
		return want
	}
	gotA := readTMPDIR(t, cfgA, rootA, harness.Pi)
	gotB := readTMPDIR(t, cfgB, rootB, harness.Claude)
	for name, got := range map[string]string{"pi": gotA, "claude": gotB} {
		if !filepath.IsAbs(got) {
			t.Errorf("%s TMPDIR %q is not absolute", name, got)
		}
		wantRoot := map[string]string{"pi": rootA, "claude": rootB}[name]
		if rel, err := filepath.Rel(wantRoot, got); err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			t.Errorf("%s TMPDIR %q escaped capsule %q", name, got, wantRoot)
		}
		info, err := os.Stat(got)
		if err != nil || !info.IsDir() {
			t.Errorf("%s TMPDIR %q is not an existing directory: %v", name, got, err)
		}
		probe := filepath.Join(got, "write-probe")
		if err := os.WriteFile(probe, []byte("ok"), 0o600); err != nil {
			t.Errorf("%s TMPDIR is not writable: %v", name, err)
		}
	}
	if gotA == gotB {
		t.Fatalf("concurrent capsules share TMPDIR %q", gotA)
	}
	if gotA == os.Getenv("TMPDIR") || gotB == os.Getenv("TMPDIR") {
		t.Fatalf("production spawn retained inherited TMPDIR: pi=%q claude=%q", gotA, gotB)
	}
}

// spawnedEnv spawns p through DefaultSpawner and returns the started env.
func spawnedEnv(t *testing.T, cfg *Config, p SpawnParams) []string {
	t.Helper()
	h, err := DefaultSpawner(cfg).Spawn(context.Background(), p)
	if err != nil {
		t.Fatal(err)
	}
	pr := h.(*proc)
	t.Cleanup(func() {
		_ = pr.Terminate(time.Second)
		<-pr.exited
	})
	return slices.Clone(pr.cmd.Env)
}

// The started env obeys the env-hygiene rules on its own terms — not just
// "equals buildCmd": a claude step inherits no ANTHROPIC_* / CLAUDECODE /
// CLAUDE_CODE_* / CLAUDE_CONFIG_DIR (only the adapter's own switches; no
// config dir at all — it runs on the operator's $HOME/.claude,
// polyforge#292), a pi step keeps them; both lose POLYFORGE_* / PF_* except
// the adapter's markers. Only names are reported, never values. A daemon
// started inside a Claude Code session inherits that session's messaging
// address: it never reaches a claude step, whose own inbox
// switch is the adapter's.
func TestSpawnStartedEnvHygiene(t *testing.T) {
	inherited := map[string]string{
		"ANTHROPIC_AUTH_TOKEN": "junk-eq", "ANTHROPIC_BASE_URL": "junk-eq",
		"CLAUDECODE": "junk-eq", "CLAUDE_CODE_ENTRYPOINT": "junk-eq",
		"CLAUDE_CODE_MESSAGING_SOCKET": "junk-eq", "CLAUDE_CODE_MESSAGING_TOKEN": "junk-eq",
		"CLAUDE_CODE_HARBOR_KITE": "junk-eq", "CLAUDE_CONFIG_DIR": "junk-eq", "POLYFORGE_EQ_KEY": "junk-eq",
		"PF_CHAT_ID": "junk-eq", "EQ_KEEP_ME": "kept-eq",
	}
	for k, v := range inherited {
		t.Setenv(k, v)
	}
	dir := t.TempDir()
	bin := standIn(t, dir, "cat >/dev/null\n")
	cfg := &Config{PiBin: bin, ClaudeBin: bin, MachineID: "m-eq", HarnessRoot: t.TempDir()}
	p := SpawnParams{
		WorkItemID: "wi-eq", CapsuleDir: dir, InitialPrompt: "p", HarnessSession: testSession,
	}
	// the adapter's own PF_ names for a derivation naming its capsule (and
	// no lane, round or step): the markers, the tool window and the
	// capsule root its scripts run from (PF_CAPSULE)
	ownPF := []string{"PF_WI_ID", "PF_DAEMON_ID", "PF_TOOL_WINDOW_MS", "PF_CAPSULE"}
	ownClaude := []string{
		"CLAUDE_CODE_DISABLE_BACKGROUND_TASKS", "CLAUDE_CODE_STARTUP_FAILURE_RESULTS",
		"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "CLAUDE_CODE_ENABLE_TASKS", "CLAUDE_CODE_HARBOR_KITE",
	}
	check := func(t *testing.T, env []string, claude bool) {
		t.Helper()
		seen := map[string]int{}
		for _, kv := range env {
			name, val, _ := strings.Cut(kv, "=")
			seen[name]++
			if strings.HasPrefix(name, "POLYFORGE_") ||
				(strings.HasPrefix(name, "PF_") && !slices.Contains(ownPF, name)) {
				t.Errorf("%s reached the step", name)
			}
			if !claude {
				continue
			}
			if strings.HasPrefix(name, "ANTHROPIC_") || name == "CLAUDECODE" {
				t.Errorf("inherited %s reached the claude step", name)
			}
			if (strings.HasPrefix(name, "CLAUDE_CODE_") || name == "CLAUDE_CONFIG_DIR") &&
				(!slices.Contains(ownClaude, name) || val == "junk-eq") {
				t.Errorf("inherited %s reached the claude step", name)
			}
			if name == "HOME" && val != os.Getenv("HOME") {
				t.Errorf("the claude step's HOME %q is not the daemon's: it would not run on the operator's ~/.claude", val)
			}
		}
		for name, n := range seen {
			if n > 1 {
				t.Errorf("%s set %d times", name, n)
			}
		}
		if seen["EQ_KEEP_ME"] != 1 {
			t.Error("an ordinary inherited variable was dropped")
		}
		for _, k := range ownPF {
			if seen[k] != 1 {
				t.Errorf("adapter marker %s missing", k)
			}
		}
		if claude {
			for _, k := range ownClaude {
				if seen[k] != 1 {
					t.Errorf("adapter variable %s missing", k)
				}
			}
			return
		}
		for _, k := range []string{"ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDECODE",
			"CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CONFIG_DIR"} {
			if !slices.Contains(env, k+"="+inherited[k]) {
				t.Errorf("the pi step lost the inherited %s", k)
			}
		}
	}
	t.Run("pi", func(t *testing.T) {
		pp := p
		pp.Harness = harness.Pi
		check(t, spawnedEnv(t, cfg, pp), false)
	})
	t.Run("claude", func(t *testing.T) {
		cp := p
		cp.Harness = harness.Claude
		check(t, spawnedEnv(t, cfg, cp), true)
	})
}

// waitGone polls until pid no longer exists (reaped by the proc's Wait).
func waitGone(t *testing.T, pid int) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if err := syscall.Kill(pid, 0); errors.Is(err, syscall.ESRCH) {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("pid %d still alive after the teardown", pid)
}

// A failing spawn journal tears the fresh process down for both harnesses.
// claude closes its stdin first: the stand-in ignores SIGTERM (the journal
// fails only once that trap is set) and writes its marker on stdin EOF, so
// the marker proves the close came before the group kill (without it cat
// would block until the SIGKILL and the marker would never be written).
func TestSpawnJournalFailureTearsDown(t *testing.T) {
	for _, h := range []string{harness.Pi, harness.Claude} {
		t.Run(h, func(t *testing.T) {
			dir := t.TempDir()
			marker := filepath.Join(dir, "eof")
			ready := filepath.Join(dir, "ready")
			bin := standIn(t, dir,
				"trap '' TERM\n: > "+ready+"\ncat >/dev/null\necho eof > "+marker+"\n")
			if h == harness.Pi {
				bin = standIn(t, dir, ": > "+ready+"\ncat >/dev/null\n")
			}
			var pid int
			journal := func(p int, _ string) error {
				pid = p
				// fail only once the stand-in's trap is in place
				for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); {
					if _, err := os.Stat(ready); err == nil {
						break
					}
					time.Sleep(10 * time.Millisecond)
				}
				return errors.New("journal down")
			}
			sp := DefaultSpawner(&Config{PiBin: bin, ClaudeBin: bin})
			_, err := sp.Spawn(context.Background(),
				SpawnParams{
					CapsuleDir: dir, InitialPrompt: "p", Harness: h, HarnessSession: testSession,
					Journal: journal,
				})
			msg := ""
			if err != nil {
				msg = err.Error()
			}
			if !strings.Contains(msg, "spawn journal failed (process torn down)") ||
				!strings.Contains(msg, "journal down") {
				t.Fatalf("err = %v", err)
			}
			if pid <= 0 {
				t.Fatal("journal never called with a pid")
			}
			waitGone(t, pid)
			if h == harness.Claude {
				if _, err := os.Stat(marker); err != nil {
					t.Fatal("claude stdin was not closed before the teardown")
				}
			}
		})
	}
}

// A harness that dies at startup never reads the prompt: the prompt write
// fails (the prompt outgrows the pipe buffer, so the write blocks until
// the reader is gone and then EPIPEs — no timing race) and the spawn error
// carries the stand-in's stderr for the driver's classification.
func TestSpawnPromptFailureCarriesStderr(t *testing.T) {
	big := strings.Repeat("x", 1<<20)
	for _, h := range []string{harness.Pi, harness.Claude} {
		t.Run(h, func(t *testing.T) {
			dir := t.TempDir()
			bin := standIn(t, dir, "exec 0<&-\necho stand-in-died-at-startup >&2\nexit 3\n")
			var pid int
			sp := DefaultSpawner(&Config{PiBin: bin, ClaudeBin: bin})
			_, err := sp.Spawn(context.Background(),
				SpawnParams{
					CapsuleDir: dir, InitialPrompt: big, Harness: h, HarnessSession: testSession,
					Journal: func(p int, _ string) error { pid = p; return nil },
				})
			if err == nil {
				t.Fatal("spawn succeeded against a dead harness")
			}
			msg := err.Error()
			if !strings.Contains(msg, "initial prompt injection failed (process torn down)") ||
				!strings.Contains(msg, "harness stderr: stand-in-died-at-startup") {
				t.Fatalf("err = %v", err)
			}
			waitGone(t, pid)
		})
	}
}
