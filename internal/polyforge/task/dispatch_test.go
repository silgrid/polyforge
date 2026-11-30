package task

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/common/harness"
	"github.com/silgrid/polyforge/internal/common/protocol"
)

func fakePi(t *testing.T, body string) *ExecRunner {
	t.Helper()
	dir := t.TempDir()
	bin := filepath.Join(dir, "pi")
	if err := os.WriteFile(bin, []byte("#!/bin/sh\n"+body), 0o755); err != nil {
		t.Fatal(err)
	}
	return &ExecRunner{PiBin: bin, DaemonID: "d"}
}

func piSpec(t *testing.T, max int64) RunSpec {
	c, _ := harness.ParseCandidate("pi:m")
	return RunSpec{Candidate: c, Prompt: "hi", MaxTokens: max, TaskID: "task_0123456789abcdef", WorkDir: t.TempDir()}
}

// containsSeq reports whether args carries seq as a contiguous run.
func containsSeq(args []string, seq ...string) bool {
	for i := 0; i+len(seq) <= len(args); i++ {
		ok := true
		for j := range seq {
			if args[i+j] != seq[j] {
				ok = false
				break
			}
		}
		if ok {
			return true
		}
	}
	return false
}

func TestExecRunnerCompletes(t *testing.T) {
	r := fakePi(t, `cat >/dev/null
echo '{"type":"turn_start"}'
echo '{"type":"message_update","usage":{"input":10,"output":2,"cacheRead":900,"cacheWrite":0}}'
echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"done"}]}}'
`)
	res, err := r.Run(context.Background(), piSpec(t, 1000), nil)
	if err != nil || res.Report != "done" || res.Tokens != 12 || res.TokenCapped {
		t.Fatalf("res=%+v err=%v", res, err)
	}
}

func TestExecRunnerTokenKill(t *testing.T) {
	r := fakePi(t, `cat >/dev/null
echo '{"type":"message_update","usage":{"input":400,"output":100,"cacheRead":9000,"cacheWrite":0}}'
sleep 30
`)
	start := time.Now()
	res, err := r.Run(context.Background(), piSpec(t, 100), nil)
	if err != nil || !res.TokenCapped {
		t.Fatalf("res=%+v err=%v", res, err)
	}
	if time.Since(start) > 10*time.Second {
		t.Fatal("token cap did not kill the process promptly")
	}
}

func TestExecRunnerNoUsageAndFailure(t *testing.T) {
	r := fakePi(t, "cat >/dev/null\necho hello\n")
	if _, err := r.Run(context.Background(), piSpec(t, 100), nil); err == nil || !strings.Contains(err.Error(), "no token usage") {
		t.Fatalf("err=%v", err)
	}
	r = fakePi(t, "cat >/dev/null\necho boom >&2\nexit 3\n")
	if _, err := r.Run(context.Background(), piSpec(t, 100), nil); err == nil || !strings.Contains(err.Error(), "boom") {
		t.Fatalf("err=%v", err)
	}
}

func TestExecRunnerHarnessToolAllowlist(t *testing.T) {
	r := &ExecRunner{}
	pc, _ := harness.ParseCandidate("pi:m")
	pia, err := r.innerArgv(pc, false)
	if err != nil {
		t.Fatal(err)
	}
	if !containsSeq(pia, "--tools", TaskPiTools) {
		t.Fatalf("pi argv misses the tool allowlist: %v", pia)
	}
	cc, _ := harness.ParseCandidate("claude:m")
	ca, err := r.innerArgv(cc, false)
	if err != nil {
		t.Fatal(err)
	}
	if !containsSeq(ca, "--tools", TaskClaudeTools) || !containsSeq(ca, "--allowedTools", TaskClaudeTools) {
		t.Fatalf("claude argv misses the tool allowlist: %v", ca)
	}
	for _, banned := range []string{"bypassPermissions", "--dangerously-skip-permissions", "Edit", "Write"} {
		for _, a := range ca {
			if a == banned || strings.Contains(a, banned) {
				t.Fatalf("claude argv carries banned %q: %v", banned, ca)
			}
		}
	}
}

func TestExecRunnerReadOnlyToolProfile(t *testing.T) {
	if TaskClaudeTools != "Read,Glob,Grep,Bash,WebSearch,WebFetch" || TaskPiTools != "read,grep,find,ls,bash" {
		t.Fatalf("the standard surface changed: %q / %q", TaskClaudeTools, TaskPiTools)
	}
	r := &ExecRunner{}
	pc, _ := harness.ParseCandidate("pi:m")
	pia, err := r.innerArgv(pc, true)
	if err != nil {
		t.Fatal(err)
	}
	if !containsSeq(pia, "--tools", "read,grep,find,ls") {
		t.Fatalf("pi read-only argv: %v", pia)
	}
	cc, _ := harness.ParseCandidate("claude:m")
	ca, err := r.innerArgv(cc, true)
	if err != nil {
		t.Fatal(err)
	}
	if !containsSeq(ca, "--tools", "Read,Glob,Grep") || !containsSeq(ca, "--allowedTools", "Read,Glob,Grep") {
		t.Fatalf("claude read-only argv: %v", ca)
	}
	for _, banned := range []string{"Bash", "bash", "WebSearch", "WebFetch", "Edit", "Write", "bypassPermissions"} {
		for _, list := range []string{ReadOnlyClaudeTools, ReadOnlyPiTools} {
			for _, tool := range strings.Split(list, ",") {
				if tool == banned {
					t.Fatalf("read-only profile carries %q", banned)
				}
			}
		}
		for _, a := range append(append([]string{}, ca...), pia...) {
			if strings.Contains(a, banned) {
				t.Fatalf("read-only argv carries %q: %v %v", banned, ca, pia)
			}
		}
	}
	// The standard profile keeps its bytes when the flag is off.
	std, _ := r.innerArgv(cc, false)
	if !containsSeq(std, "--tools", TaskClaudeTools) {
		t.Fatalf("standard claude argv: %v", std)
	}
}

func TestTaskEnvStripsMarkersAndCredentials(t *testing.T) {
	env := taskEnv([]string{"PF_WI_ID=x", "PF_DAEMON_ID=other", "AIHUB_KEY=s", "ANTHROPIC_API_KEY=s",
		"PI_CODING_AGENT_DIR=/inherited-agent", "CLAUDE_CONFIG_DIR=/h/.claude", "PATH=/bin", "HOME=/h"},
		"task_1", "d", "/sock", "/step-agent")
	j := strings.Join(env, "\n")
	// no CLAUDE_CONFIG_DIR at all: a claude task runs on the operator's
	// $HOME/.claude like a step (polyforge#292)
	for _, bad := range []string{"PF_WI_ID", "PF_DAEMON_ID=other", "AIHUB_KEY", "ANTHROPIC_API_KEY", "PI_CODING_AGENT_DIR=/inherited-agent", "CLAUDE_CONFIG_DIR"} {
		if strings.Contains(j, bad) {
			t.Fatalf("env leaks %s: %v", bad, env)
		}
	}
	// HOME is the daemon user's own: a task agent's filesystem trust equals a
	// session agent's (owner ruling 2026-10-26).
	for _, want := range []string{"PATH=/bin", "HOME=/h", "PF_TASK_ID=task_1", "PF_DAEMON_ID=d",
		"PF_DAEMON_SOCKET=/sock", "PI_CODING_AGENT_DIR=/step-agent"} {
		if !strings.Contains(j, want) {
			t.Fatalf("env missing %s in %v", want, env)
		}
	}
}

// TestResolveBinFollowsLookPathAndSymlinks pins carried bar F2 (
// review): the harness binary is resolved with exec.LookPath and then
// filepath.EvalSymlinks. A native-installer `claude` is a stable symlink
// into a versioned directory; execing the bare name (or the link) without
// resolving it leaves the child's own install root behind — and, when the
// name is not on the daemon's PATH at all, the spawn must name the
// configured value rather than a guessed path.
func TestResolveBinFollowsLookPathAndSymlinks(t *testing.T) {
	root := t.TempDir()
	if resolved, err := filepath.EvalSymlinks(root); err == nil {
		root = resolved // darwin: /var -> /private/var
	}
	real := filepath.Join(root, "releases", "1.2.3", "claude")
	if err := os.MkdirAll(filepath.Dir(real), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(real, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(root, "bin", "claude")
	if err := os.MkdirAll(filepath.Dir(link), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(real, link); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", filepath.Dir(link)+string(os.PathListSeparator)+os.Getenv("PATH"))

	if got := resolveBin("claude"); got != real {
		t.Fatalf("resolveBin(\"claude\") = %q; want the symlink target %q", got, real)
	}
	if got := resolveBin(link); got != real {
		t.Fatalf("resolveBin(%q) = %q; want the symlink target %q", link, got, real)
	}
	if got := resolveBin(real); got != real {
		t.Fatalf("resolveBin(%q) = %q; want it unchanged", real, got)
	}
	if got := resolveBin("/nonexistent/w53-nope"); got != "/nonexistent/w53-nope" {
		t.Fatalf("an unresolvable binary must be answered as configured; got %q", got)
	}
	// The runner execs the resolved target, not the configured name.
	r := &ExecRunner{ClaudeBin: func() string { return "claude" }}
	if got := r.bin(harness.Claude); got != real {
		t.Fatalf("ExecRunner.bin(claude) = %q; want %q", got, real)
	}
}

// TestExecRunnerFeedsContext: the runner reports the attempt's context usage
// as the stream records arrive, through the same fold the step lane reads a
// transcript with (polyforge#230 AC1): a pi message_end whose assistant
// message carries usage 1000+200+3000+0 is a context of 4200 on openai/m1,
// with a receive-time as_of, while the budget keeps counting from the
// message_update's fresh part.
func TestExecRunnerFeedsContext(t *testing.T) {
	r := fakePi(t, `cat >/dev/null
echo '{"type":"turn_start"}'
echo '{"type":"message_update","usage":{"input":10,"output":2,"cacheRead":900,"cacheWrite":0}}'
echo '{"type":"message_end","message":{"role":"assistant","provider":"openai","model":"m1","stopReason":"toolUse","content":[],"usage":{"input":1000,"output":200,"cacheRead":3000,"cacheWrite":0}}}'
`)
	spec := piSpec(t, 100000)
	var seen []*protocol.ContextUsage
	spec.OnContext = func(u *protocol.ContextUsage) { seen = append(seen, u) }
	if _, err := r.Run(context.Background(), spec, nil); err != nil {
		t.Fatal(err)
	}
	if len(seen) == 0 {
		t.Fatal("the runner reported no context")
	}
	last := seen[len(seen)-1]
	if last.Tokens == nil || *last.Tokens != 4200 {
		t.Fatalf("context = %#v, want tokens 4200", last)
	}
	if last.Model != "openai/m1" || last.AsOf == "" || last.Window != nil || last.Percent != nil {
		t.Fatalf("context = %#v, want openai/m1 with its as_of and no guessed window", last)
	}
}
