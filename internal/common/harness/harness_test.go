package harness

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestParseCandidate(t *testing.T) {
	ok := []struct{ in, h, m string }{
		{"pi:example-gateway/model-a", "pi", "example-gateway/model-a"},
		{"claude:claude-opus-5-5", "claude", "claude-opus-5-5"},
		{"pi:anthropic/claude-opus-5", "pi", "anthropic/claude-opus-5"}, // the prefix, not the id shape, decides
		{"claude:example-gateway/model-a", "claude", "example-gateway/model-a"},
		{"pi:ollama/llama3:8b", "pi", "ollama/llama3:8b"}, // split on the FIRST ':'
		{"  pi : x/y  ", "pi", "x/y"},
	}
	for _, c := range ok {
		got, err := ParseCandidate(c.in)
		if err != nil || got.Harness != c.h || got.Model != c.m {
			t.Errorf("ParseCandidate(%q) = %+v, %v; want %s / %s", c.in, got, err, c.h, c.m)
		}
	}
	if s, _ := Normalize("  pi : x/y "); s != "pi:x/y" {
		t.Errorf("Normalize = %q", s)
	}
	bad := []struct{ in, want string }{
		{"example-gateway/model-a", `"example-gateway/model-a" needs a harness prefix (pi:… or claude:…)`},
		{"claude-opus-5-5", "needs a harness prefix"},
		{"codex:gpt-6", `unknown harness prefix "codex"`},
		{"PI:x", `unknown harness prefix "PI"`}, // the prefix is case-sensitive
		{"Claude:claude-opus-5-5", `unknown harness prefix "Claude"`},
		{"ollama/llama3:8b", `unknown harness prefix "ollama/llama3"`},
		{"claude-code:claude-opus-5-5", "unknown harness prefix"},
		{":m", "unknown harness prefix"},
		{"pi:", "names no model"},
		{"claude:  ", "names no model"},
		{"", "needs a harness prefix"},
	}
	for _, c := range bad {
		_, err := ParseCandidate(c.in)
		if err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("ParseCandidate(%q) err = %v, want %q", c.in, err, c.want)
		}
	}
	if !Valid("pi") || !Valid("claude") || Valid("") || Valid("claude-code") {
		t.Fatal("Valid closed set")
	}
}

func TestSessionIDs(t *testing.T) {
	id, err := NewSessionID()
	if err != nil || !ValidSessionID(id) {
		t.Fatalf("minted %q (%v) is not valid", id, err)
	}
	for _, bad := range []string{"", "x", "../../etc/passwd", "ABCDEF01-2345-6789-abcd-ef0123456789", "0123456789abcdef0123456789abcdef0123", "01234567-89ab-cdef-0123-456789abcdeg"} {
		if ValidSessionID(bad) {
			t.Fatalf("%q accepted", bad)
		}
	}
}

func TestLocateClaudeSession(t *testing.T) {
	// polyforge#171/#292: the locator is told the claude config dir
	// explicitly (the caller names the operator's ~/.claude its steps run
	// on); the process env is never consulted.
	dir := t.TempDir()
	capDir := "/tmp/ws/capsules/e2e-7"
	id, _ := NewSessionID()
	if LocateClaudeSession(id, dir, "") != "" || LocateClaudeSession(id, "", capDir) != "" {
		t.Fatal("a missing claude config dir or capsule locates nothing")
	}
	if LocateClaudeSession(id, dir, capDir) != "" {
		t.Fatal("located a missing session")
	}
	p := filepath.Join(dir, "projects", "-tmp-ws-capsules-e2e-7", id+".jsonl")
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if LocateClaudeSession(id, dir, capDir) != "" {
		t.Fatal("an empty file is not a session")
	}
	if err := os.WriteFile(p, []byte("{}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := LocateClaudeSession(id, dir, capDir); got != p {
		t.Fatalf("located %q, want %q", got, p)
	}
	// the same uuid under another cwd's project dir is never taken
	if got := LocateClaudeSession(id, dir, "/tmp/ws/capsules/other-1"); got != "" {
		t.Fatalf("located another capsule's session %q", got)
	}
	if LocateClaudeSession("*", dir, capDir) != "" {
		t.Fatal("a glob pattern is not an id")
	}
}

// polyforge#176: `<harness>:<model>[:<effort>]` — only a LAST segment of
// the closed effort set is the effort; every other `:` is the model's.
func TestParseCandidateEffort(t *testing.T) {
	ok := []struct{ in, h, m, e, canon string }{
		{"claude:claude-opus-5-5:high", "claude", "claude-opus-5-5", "high", "claude:claude-opus-5-5:high"},
		{"pi:example-gateway/model-a:low", "pi", "example-gateway/model-a", "low", "pi:example-gateway/model-a:low"},
		{"pi:ollama/llama3:8b", "pi", "ollama/llama3:8b", "", "pi:ollama/llama3:8b"},
		{"pi:ollama/llama3:8b:xhigh", "pi", "ollama/llama3:8b", "xhigh", "pi:ollama/llama3:8b:xhigh"},
		{"pi:x/y:off", "pi", "x/y", "off", "pi:x/y:off"},
		{"pi:x/y:minimal", "pi", "x/y", "minimal", "pi:x/y:minimal"},
		{"claude:m:max", "claude", "m", "max", "claude:m:max"},
		{"claude:m:medium", "claude", "m", "medium", "claude:m:medium"},
		{" pi : x/y : high ", "pi", "x/y", "high", "pi:x/y:high"},
		{"pi:x/y:High", "pi", "x/y:High", "", "pi:x/y:High"}, // case-sensitive: not an effort
		{"pi:x/y:hgih", "pi", "x/y:hgih", "", "pi:x/y:hgih"}, // a typo is part of the model id
		{"pi:high", "pi", "high", "", "pi:high"},             // no second segment: the model id
		{"pi:high:low", "pi", "high", "low", "pi:high:low"},  // only the LAST segment is examined
	}
	for _, c := range ok {
		got, err := ParseCandidate(c.in)
		if err != nil || got.Harness != c.h || got.Model != c.m || got.Effort != c.e || got.String() != c.canon {
			t.Errorf("ParseCandidate(%q) = %+v (%q), %v; want %s / %s / %s", c.in, got, got.String(), err, c.h, c.m, c.e)
		}
	}
	bad := []struct{ in, want string }{
		{"claude:claude-opus-5-5:off", `effort "off" is not accepted by claude (it accepts low|medium|high|xhigh|max)`},
		{"claude:claude-opus-5-5:minimal", `effort "minimal" is not accepted by claude`},
		{"pi:x/y:high:low", `names two efforts ("high" and "low")`},
		{"pi::high", "names no model"},
		{"claude: :max", "names no model"},
	}
	for _, c := range bad {
		_, err := ParseCandidate(c.in)
		if err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("ParseCandidate(%q) err = %v, want %q", c.in, err, c.want)
		}
	}
	for _, e := range Efforts {
		if !ValidEffort(e) {
			t.Fatalf("%q not valid", e)
		}
		if _, err := ParseCandidate("pi:m:" + e); err != nil {
			t.Fatalf("pi refuses %q: %v", e, err)
		}
	}
	if ValidEffort("") || ValidEffort("ultra") || EffortsOf("codex") != nil {
		t.Fatal("closed effort set")
	}
}

func TestEffortArgs(t *testing.T) {
	cases := []struct {
		c    Candidate
		want string
	}{
		{Candidate{Harness: Pi, Model: "x/y", Effort: "high"}, "--thinking high"},
		{Candidate{Harness: Claude, Model: "m", Effort: "xhigh"}, "--effort xhigh"},
		{Candidate{Harness: Pi, Model: "x/y"}, ""},
		{Candidate{Harness: Claude, Model: "m"}, ""},
	}
	for _, c := range cases {
		if got := strings.Join(c.c.EffortArgs(), " "); got != c.want {
			t.Errorf("%+v EffortArgs = %q, want %q", c.c, got, c.want)
		}
	}
}

// the subagent sidecars Claude Code writes beside a native
// session — <session dir>/<uuid>/subagents/agent-<id>.jsonl plus its
// agent-<id>.meta.json — are listed for the capsule copy, from the same
// per-cwd project directory the session itself is located in; anything
// else in that directory (another name shape, a directory, a symlink)
// and another capsule's or a non-uuid session are never listed.
func TestClaudeSubagentFiles(t *testing.T) {
	dir := t.TempDir()
	capDir := "/tmp/ws/capsules/e2e-8"
	id, _ := NewSessionID()
	if got := ClaudeSubagentFiles(id, dir, capDir); len(got) != 0 {
		t.Fatalf("no sidecar dir: %v", got)
	}
	sub := filepath.Join(dir, "projects", "-tmp-ws-capsules-e2e-8", id, "subagents")
	if err := os.MkdirAll(filepath.Join(sub, "agent-nested"), 0o755); err != nil {
		t.Fatal(err)
	}
	write := func(name, body string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(sub, name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("agent-a0222063905c966f0.jsonl", "{}\n")
	write("agent-a0222063905c966f0.meta.json", "{}")
	write("agent-b1.jsonl", "{}\n")
	write("notes.txt", "x")
	write("agent-..jsonl", "{}\n")
	outside := filepath.Join(t.TempDir(), "secret.jsonl")
	if err := os.WriteFile(outside, []byte("secret\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(sub, "agent-link.jsonl")); err != nil {
		t.Fatal(err)
	}
	got := ClaudeSubagentFiles(id, dir, capDir)
	want := []string{
		filepath.Join(sub, "agent-a0222063905c966f0.jsonl"),
		filepath.Join(sub, "agent-a0222063905c966f0.meta.json"),
		filepath.Join(sub, "agent-b1.jsonl"),
	}
	if strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Fatalf("sidecars = %v, want %v", got, want)
	}
	if got := ClaudeSubagentFiles(id, dir, "/tmp/ws/capsules/other-1"); len(got) != 0 {
		t.Fatalf("another capsule's sidecars listed: %v", got)
	}
	if got := ClaudeSubagentFiles("../"+id, dir, capDir); len(got) != 0 {
		t.Fatalf("a non-uuid id listed sidecars: %v", got)
	}
	if got := ClaudeSubagentFiles(id, "", capDir); len(got) != 0 {
		t.Fatalf("no config dir listed sidecars: %v", got)
	}
}

// A symlinked <uuid>/subagents (or <uuid>) directory is never followed:
// the sidecars are listed only from the real directory Claude Code writes.
func TestClaudeSubagentFilesIgnoresSymlinkedDirs(t *testing.T) {
	dir := t.TempDir()
	capDir := "/tmp/ws/capsules/e2e-9"
	id, _ := NewSessionID()
	elsewhere := t.TempDir()
	if err := os.WriteFile(filepath.Join(elsewhere, "agent-x1.jsonl"), []byte("{}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	session := filepath.Join(dir, "projects", "-tmp-ws-capsules-e2e-9", id)
	if err := os.MkdirAll(session, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(elsewhere, filepath.Join(session, "subagents")); err != nil {
		t.Fatal(err)
	}
	if got := ClaudeSubagentFiles(id, dir, capDir); len(got) != 0 {
		t.Fatalf("a symlinked subagents dir was followed: %v", got)
	}
	if err := os.RemoveAll(session); err != nil {
		t.Fatal(err)
	}
	linked := t.TempDir()
	if err := os.Symlink(elsewhere, filepath.Join(linked, "subagents")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(linked, session); err != nil {
		t.Fatal(err)
	}
	if got := ClaudeSubagentFiles(id, dir, capDir); len(got) != 0 {
		t.Fatalf("a symlinked session dir was followed: %v", got)
	}
}

// TestCandidateVectors holds ParseCandidate and the effort sets to the cases
// the TS readers share (conformance/tables/candidate-vectors.json).
func TestCandidateVectors(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "conformance", "tables", "candidate-vectors.json"))
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Efforts map[string][]string `json:"efforts"`
		Cases   []struct {
			Input string `json:"input"`
			Pf    struct {
				Harness string  `json:"harness"`
				Model   string  `json:"model"`
				Effort  string  `json:"effort"`
				Error   *string `json:"error"`
			} `json:"pf"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(doc.Efforts, harnessEfforts) || !reflect.DeepEqual(doc.Efforts[Pi], Efforts) {
		t.Errorf("efforts = %v, want %v (Efforts %v)", doc.Efforts, harnessEfforts, Efforts)
	}
	if len(doc.Cases) == 0 {
		t.Fatal("no cases")
	}
	for _, c := range doc.Cases {
		got, err := ParseCandidate(c.Input)
		if c.Pf.Error != nil {
			if err == nil || err.Error() != *c.Pf.Error {
				t.Errorf("ParseCandidate(%q) = %+v, %v; want error %q", c.Input, got, err, *c.Pf.Error)
			}
			continue
		}
		want := Candidate{Harness: c.Pf.Harness, Model: c.Pf.Model, Effort: c.Pf.Effort}
		if err != nil || got != want {
			t.Errorf("ParseCandidate(%q) = %+v, %v; want %+v", c.Input, got, err, want)
		}
	}
}
