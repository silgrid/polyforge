package cli

// w287_watch_transcript_test.go: `pf watch <wi> --transcript`
// (polyforge#287) — the selection and page flags reach the daemon's
// transcript route as its query, --json prints the daemon's answer
// verbatim, the text form prints one line per entry and the next page's
// command, and a misplaced or out-of-range flag is a usage error before
// any request.

import (
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"testing"

	"github.com/silgrid/polyforge/internal/common/protocol"
)

type transcriptDaemon struct {
	mu      sync.Mutex
	sock    string
	queries []url.Values
	paths   []string
	ans     protocol.TranscriptAnswer
}

func newTranscriptDaemon(t *testing.T, ans protocol.TranscriptAnswer) *transcriptDaemon {
	t.Helper()
	d := &transcriptDaemon{ans: ans}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /jobs/{wi}/transcript", func(w http.ResponseWriter, r *http.Request) {
		d.mu.Lock()
		d.queries = append(d.queries, r.URL.Query())
		d.paths = append(d.paths, r.URL.EscapedPath())
		d.mu.Unlock()
		_ = json.NewEncoder(w).Encode(d.ans)
	})
	d.sock = newFakeDaemon(t, mux)
	return d
}

func (d *transcriptDaemon) env(t *testing.T) map[string]string {
	return map[string]string{"PF_DAEMON_SOCKET": d.sock, "XDG_RUNTIME_DIR": t.TempDir()}
}

func (d *transcriptDaemon) calls() ([]url.Values, []string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	return append([]url.Values(nil), d.queries...), append([]string(nil), d.paths...)
}

func sampleTranscript() protocol.TranscriptAnswer {
	return protocol.TranscriptAnswer{
		WorkItem: "wi_1", Slug: "proj#7",
		Dispatches: []protocol.TranscriptDispatch{{Spawn: 3, Step: "build", Round: 2, Harness: "pi", Running: true}},
		Selection:  protocol.TranscriptSelection{Step: "build", Round: 2, Spawns: []int64{3}},
		Entries: []protocol.TranscriptEntry{
			{Seq: 1, Spawn: 3, At: "2026-11-30T10:00:01Z", Role: "user", Kind: "text", Text: "# This dispatch\nmore lines", Truncated: true, FullChars: 9000},
			{Seq: 2, Spawn: 3, At: "2026-11-30T10:00:02Z", Role: "assistant", Kind: "tool_call", Tool: "bash", ToolCallID: "c1", Input: `{"command":"go test ./..."}`},
			{Seq: 3, Spawn: 3, At: "2026-11-30T10:00:03Z", Role: "tool", Kind: "tool_result", Tool: "bash", ToolCallID: "c1", Text: "FAIL", IsError: true},
		},
		Total: 10, After: 0, NextAfter: 3, More: true,
	}
}

func TestWatchTranscriptFlagsReachTheRoute(t *testing.T) {
	d := newTranscriptDaemon(t, sampleTranscript())
	code, stdout, stderr := runPf(t, d.env(t), "watch", "proj#7", "--transcript", "--step", "build", "--round", "2", "--after", "40", "--limit", "50", "--max-chars", "300", "--json")
	if code != 0 {
		t.Fatalf("code=%d stderr=%q", code, stderr)
	}
	var echoed protocol.TranscriptAnswer
	if err := json.Unmarshal([]byte(stdout), &echoed); err != nil || echoed.Total != 10 || len(echoed.Entries) != 3 {
		t.Fatalf("--json must print the daemon's answer: %q (%v)", stdout, err)
	}
	if code, _, stderr := runPf(t, d.env(t), "watch", "wi_1", "--transcript", "--spawn", "5"); code != 0 {
		t.Fatalf("code=%d stderr=%q", code, stderr)
	}
	qs, paths := d.calls()
	if len(qs) != 2 {
		t.Fatalf("requests: %v", qs)
	}
	if paths[0] != "/jobs/proj%237/transcript" {
		t.Fatalf("the work item rides the path escaped: %q", paths[0])
	}
	want := url.Values{"step": {"build"}, "round": {"2"}, "after": {"40"}, "limit": {"50"}, "max_chars": {"300"}}
	if qs[0].Encode() != want.Encode() {
		t.Fatalf("query = %q, want %q", qs[0].Encode(), want.Encode())
	}
	if qs[1].Get("spawn") != "5" || qs[1].Get("step") != "" || qs[1].Get("round") != "" {
		t.Fatalf("--spawn query: %q", qs[1].Encode())
	}
}

func TestWatchTranscriptTextForm(t *testing.T) {
	d := newTranscriptDaemon(t, sampleTranscript())
	code, stdout, stderr := runPf(t, d.env(t), "watch", "wi_1", "--transcript")
	if code != 0 {
		t.Fatalf("code=%d stderr=%q", code, stderr)
	}
	for _, want := range []string{
		"transcript: proj#7 — step build, round 2, dispatch #3 (running); entries 10",
		"    1 2026-11-30T10:00:01Z user/text: # This dispatch …",
		`    2 2026-11-30T10:00:02Z assistant/tool_call bash: {"command":"go test ./..."}`,
		"    3 2026-11-30T10:00:03Z tool/tool_result bash (error): FAIL",
		"more: pf watch 'wi_1' --transcript --step build --round 2 --after 3",
	} {
		if !strings.Contains(stdout, want) {
			t.Errorf("text form lacks %q:\n%s", want, stdout)
		}
	}
	empty := newTranscriptDaemon(t, protocol.TranscriptAnswer{WorkItem: "wi_2", Dispatches: []protocol.TranscriptDispatch{}, Entries: []protocol.TranscriptEntry{}})
	if code, stdout, _ := runPf(t, empty.env(t), "watch", "wi_2", "--transcript"); code != 0 || !strings.Contains(stdout, "no step has run") {
		t.Fatalf("no records: code=%d %q", code, stdout)
	}
}

func TestWatchTranscriptUsageErrors(t *testing.T) {
	d := newTranscriptDaemon(t, sampleTranscript())
	for _, tc := range []struct {
		args  []string
		want  string
		typed bool // the transcript refusals are DAEMON-400, as watch.md documents
	}{
		{[]string{"watch", "wi_1", "--once", "--step", "build"}, "--step belongs to --transcript", true},
		{[]string{"watch", "wi_1", "--once", "--limit", "5"}, "--limit belongs to --transcript", true},
		{[]string{"watch", "wi_1", "--transcript", "--artifact", "plan.md"}, "--artifact belongs to the snapshot read", true},
		{[]string{"watch", "wi_1", "--transcript", "--demand"}, "--demand", false},
		{[]string{"watch", "wi_1", "--transcript", "--spawn", "2", "--round", "1"}, "not both", true},
		{[]string{"watch", "wi_1", "--transcript", "--limit", "0"}, "--limit 0 is out of range", true},
		{[]string{"watch", "wi_1", "--transcript", "--max-chars", "70000"}, "--max-chars 70000 is out of range", true},
		{[]string{"watch", "wi_1", "--transcript", "--round", "0"}, "--round 0 is out of range", true},
	} {
		code, _, stderr := runPf(t, d.env(t), tc.args...)
		if code != 1 || !strings.Contains(stderr, tc.want) {
			t.Errorf("%v: code=%d stderr=%q, want a usage error naming %q", tc.args, code, stderr, tc.want)
		}
		if tc.typed && !strings.Contains(stderr, "pf: DAEMON-400: ") {
			t.Errorf("%v: stderr=%q, want the typed DAEMON-400 refusal", tc.args, stderr)
		}
	}
	// --json: the refusal is the typed envelope on stderr, not the human line.
	for _, args := range [][]string{
		{"--json", "watch", "wi_1", "--transcript", "--spawn", "1", "--step", "a"},
		{"watch", "wi_1", "--transcript", "--json", "--limit", "0"},
	} {
		code, _, stderr := runPf(t, d.env(t), args...)
		var env struct{ Code, Detail string }
		if code != 1 || json.Unmarshal([]byte(stderr), &env) != nil || env.Code != "DAEMON-400" || env.Detail == "" {
			t.Errorf("%v: code=%d stderr=%q, want one DAEMON-400 JSON envelope", args, code, stderr)
		}
	}
	if qs, _ := d.calls(); len(qs) != 0 {
		t.Fatalf("a usage error still asked the daemon: %v", qs)
	}
}
