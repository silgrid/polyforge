package sessionjsonl

// timeline_test.go: the conversation reader (polyforge#287) over both
// harnesses' session formats — the record mapping, the time window, the
// per-field cut and the never-fail posture on torn and malformed lines.

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/common/protocol"
)

func writeTranscript(t *testing.T, body string) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "session.jsonl")
	if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
	return p
}

// short is an entry reduced to the fields a mapping decides.
type short struct {
	role, kind, text, tool, id, input string
	isErr                             bool
}

func shorten(es []protocol.TranscriptEntry) []short {
	out := make([]short, 0, len(es))
	for _, e := range es {
		out = append(out, short{e.Role, e.Kind, e.Text, e.Tool, e.ToolCallID, e.Input, e.IsError})
	}
	return out
}

func assertEntries(t *testing.T, got []protocol.TranscriptEntry, want []short) {
	t.Helper()
	g := shorten(got)
	if len(g) != len(want) {
		t.Fatalf("got %d entries, want %d:\n%+v", len(g), len(want), g)
	}
	for i := range want {
		if g[i] != want[i] {
			t.Errorf("entry %d = %+v, want %+v", i, g[i], want[i])
		}
	}
}

const piSession = `{"type":"session","version":3,"id":"s1","timestamp":"2026-11-30T10:00:00.000Z","cwd":"/capsule"}
{"type":"model_change","id":"a","timestamp":"2026-11-30T10:00:00.001Z","provider":"p","modelId":"m"}
{"type":"message","id":"b","timestamp":"2026-11-30T10:00:00.002Z","message":{"role":"system","content":"","sections":{"preamble":"harness boilerplate"}}}
{"type":"message","id":"c","timestamp":"2026-11-30T10:00:01.000Z","message":{"role":"user","content":[{"type":"text","text":"# This dispatch"},{"type":"image","data":"…"}]}}
{"type":"message","id":"d","timestamp":"2026-11-30T10:00:02.000Z","message":{"role":"assistant","content":[{"type":"thinking","thinking":"read first"},{"type":"thinking","thinking":""},{"type":"text","text":"Reading."},{"type":"toolCall","id":"call_1","name":"bash","arguments":{"command":"ls -la"}}],"usage":{"totalTokens":5},"stopReason":"toolUse"}}
{"type":"message","id":"e","timestamp":"2026-11-30T10:00:03.000Z","message":{"role":"toolResult","toolCallId":"call_1","toolName":"bash","content":[{"type":"text","text":"line1"},{"type":"text","text":"line2"}],"isError":true}}
{"type":"message","id":"f","timestamp":"2026-11-30T10:00:04.000Z","message":{"role":"assistant","content":[],"stopReason":"error","errorMessage":"502: upstream"}}
{"type":"compaction","id":"g","timestamp":"2026-11-30T10:00:05.000Z","summary":"earlier work summarized"}
{"type":"custom_message","id":"h","timestamp":"2026-11-30T10:00:06.000Z","customType":"x","content":"extension note","display":true}
{"type":"message","id":"i","timestamp":"2026-11-30T10:00:07.000Z","message":{"role":"user","content":"Owner reply: go on"}}
`

func TestTimelinePiRecords(t *testing.T) {
	es, err := Timeline(writeTranscript(t, piSession), "pi", time.Time{}, time.Time{}, 0)
	if err != nil {
		t.Fatal(err)
	}
	assertEntries(t, es, []short{
		{role: "user", kind: "text", text: "# This dispatch"},
		{role: "assistant", kind: "thinking", text: "read first"},
		{role: "assistant", kind: "text", text: "Reading."},
		{role: "assistant", kind: "tool_call", tool: "bash", id: "call_1", input: `{"command":"ls -la"}`},
		{role: "tool", kind: "tool_result", tool: "bash", id: "call_1", text: "line1\nline2", isErr: true},
		{role: "assistant", kind: "error", text: "502: upstream"},
		{role: "system", kind: "compaction", text: "earlier work summarized"},
		{role: "system", kind: "text", text: "extension note"},
		{role: "user", kind: "text", text: "Owner reply: go on"},
	})
	if es[0].At != "2026-11-30T10:00:01.000Z" {
		t.Fatalf("an entry carries its record's timestamp verbatim: %q", es[0].At)
	}
}

const claudeSession = `{"type":"queue-operation","operation":"enqueue","timestamp":"2026-11-30T10:00:00.000Z","content":"# This dispatch"}
{"type":"user","isSidechain":false,"message":{"role":"user","content":"# This dispatch"},"uuid":"u1","timestamp":"2026-11-30T10:00:00.010Z","cwd":"/capsule","sessionId":"x"}
{"type":"attachment","attachment":{"type":"environment","snapshot":{"workingDirectory":"/capsule"}},"timestamp":"2026-11-30T10:00:00.011Z"}
{"type":"assistant","message":{"model":"claude-x","id":"m1","role":"assistant","content":[{"type":"thinking","thinking":"","signature":"sig"}]},"timestamp":"2026-11-30T10:00:01.000Z"}
{"type":"assistant","message":{"model":"claude-x","id":"m1","role":"assistant","content":[{"type":"thinking","thinking":"plan it"}]},"timestamp":"2026-11-30T10:00:01.100Z"}
{"type":"assistant","message":{"model":"claude-x","id":"m1","role":"assistant","content":[{"type":"tool_use","id":"toolu_1","name":"Bash","input":{"command":"git status"}}]},"timestamp":"2026-11-30T10:00:02.000Z"}
{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_1","content":[{"type":"text","text":"clean"}],"is_error":false}]},"toolUseResult":{"stdout":"clean"},"timestamp":"2026-11-30T10:00:03.000Z"}
{"type":"user","isMeta":true,"message":{"role":"user","content":"<local-command-caveat>"},"timestamp":"2026-11-30T10:00:03.100Z"}
{"type":"assistant","isSidechain":true,"message":{"role":"assistant","content":[{"type":"text","text":"subagent talk"}]},"timestamp":"2026-11-30T10:00:03.200Z"}
{"type":"system","subtype":"api_error","level":"error","error":{"message":"401 Invalid API key","formatted":"401 Invalid API key"},"timestamp":"2026-11-30T10:00:04.000Z"}
{"type":"assistant","message":{"model":"<synthetic>","role":"assistant","content":[{"type":"text","text":"No response requested."}]},"timestamp":"2026-11-30T10:00:04.500Z"}
{"type":"assistant","isApiErrorMessage":true,"message":{"model":"<synthetic>","role":"assistant","content":[{"type":"text","text":"API Error: 529 overloaded"}]},"timestamp":"2026-11-30T10:00:04.600Z"}
{"type":"system","subtype":"compact_boundary","content":"Conversation compacted","compactMetadata":{"postTokens":100},"timestamp":"2026-11-30T10:00:05.000Z"}
{"type":"user","isCompactSummary":true,"message":{"role":"user","content":[{"type":"text","text":"summary of the work"}]},"timestamp":"2026-11-30T10:00:05.100Z"}
{"type":"user","message":{"role":"user","content":[{"type":"text","text":"Owner reply: ship it"}]},"timestamp":"2026-11-30T10:00:06.000Z"}
{"type":"assistant","message":{"model":"claude-x","id":"m2","role":"assistant","content":[{"type":"text","text":"Done."}]},"timestamp":"2026-11-30T10:00:07.000Z"}
{"type":"cost-state","sessionId":"x","totalCostUSD":1}
`

func TestTimelineClaudeRecords(t *testing.T) {
	es, err := Timeline(writeTranscript(t, claudeSession), "claude", time.Time{}, time.Time{}, 0)
	if err != nil {
		t.Fatal(err)
	}
	assertEntries(t, es, []short{
		{role: "user", kind: "text", text: "# This dispatch"},
		{role: "assistant", kind: "thinking", text: "plan it"},
		{role: "assistant", kind: "tool_call", tool: "Bash", id: "toolu_1", input: `{"command":"git status"}`},
		{role: "tool", kind: "tool_result", tool: "Bash", id: "toolu_1", text: "clean"},
		{role: "system", kind: "error", text: "401 Invalid API key"},
		{role: "assistant", kind: "error", text: "API Error: 529 overloaded"},
		{role: "system", kind: "compaction", text: "Conversation compacted"},
		{role: "system", kind: "compaction", text: "summary of the work"},
		{role: "user", kind: "text", text: "Owner reply: ship it"},
		{role: "assistant", kind: "text", text: "Done."},
	})
	for _, e := range es {
		if strings.Contains(e.Text+e.Input, "/capsule") {
			t.Fatalf("a record's cwd/environment leaked into an entry: %+v", e)
		}
	}
}

// The window keeps the records stamped in [from, until); a record without
// a timestamp takes the previous record's.
func TestTimelineWindow(t *testing.T) {
	body := `{"type":"message","timestamp":"2026-11-30T10:00:01Z","message":{"role":"user","content":"one"}}
{"type":"message","timestamp":"2026-11-30T10:00:02Z","message":{"role":"user","content":"two"}}
{"type":"message","message":{"role":"user","content":"two-b (no stamp)"}}
{"type":"message","timestamp":"2026-11-30T10:00:03Z","message":{"role":"user","content":"three"}}
`
	p := writeTranscript(t, body)
	at := func(s string) time.Time { tm, _ := time.Parse(time.RFC3339, s); return tm }
	texts := func(es []protocol.TranscriptEntry) string {
		var out []string
		for _, e := range es {
			out = append(out, e.Text)
		}
		return strings.Join(out, "|")
	}
	for _, tc := range []struct {
		from, until time.Time
		want        string
	}{
		{time.Time{}, time.Time{}, "one|two|two-b (no stamp)|three"},
		{at("2026-11-30T10:00:02Z"), time.Time{}, "two|two-b (no stamp)|three"},
		{time.Time{}, at("2026-11-30T10:00:03Z"), "one|two|two-b (no stamp)"},
		{at("2026-11-30T10:00:02Z"), at("2026-11-30T10:00:03Z"), "two|two-b (no stamp)"},
	} {
		es, err := Timeline(p, "pi", tc.from, tc.until, 0)
		if err != nil {
			t.Fatal(err)
		}
		if got := texts(es); got != tc.want {
			t.Errorf("window [%v, %v) = %q, want %q", tc.from, tc.until, got, tc.want)
		}
	}
}

// A text or a tool input over maxChars code points is cut to that many and
// marked with its whole length; one at or under it is untouched.
func TestTimelineTruncation(t *testing.T) {
	body := `{"type":"message","timestamp":"2026-11-30T10:00:01Z","message":{"role":"user","content":"交接文档全部读完了"}}
{"type":"message","timestamp":"2026-11-30T10:00:02Z","message":{"role":"assistant","content":[{"type":"toolCall","id":"c","name":"bash","arguments":{"command":"echo hi"}}]}}
{"type":"message","timestamp":"2026-11-30T10:00:03Z","message":{"role":"user","content":"abcd"}}
`
	p := writeTranscript(t, body)
	es, err := Timeline(p, "pi", time.Time{}, time.Time{}, 4)
	if err != nil {
		t.Fatal(err)
	}
	if len(es) != 3 {
		t.Fatalf("entries: %+v", es)
	}
	if es[0].Text != "交接文档" || !es[0].Truncated || es[0].FullChars != 9 {
		t.Errorf("a multi-byte text is cut on code points and marked: %+v", es[0])
	}
	if es[1].Input != `{"co` || !es[1].Truncated || es[1].FullChars != len(`{"command":"echo hi"}`) {
		t.Errorf("a tool input is cut and marked: %+v", es[1])
	}
	if es[2].Text != "abcd" || es[2].Truncated || es[2].FullChars != 0 {
		t.Errorf("a text exactly at the bound is untouched: %+v", es[2])
	}
	whole, _ := Timeline(p, "pi", time.Time{}, time.Time{}, 0)
	if whole[0].Text != "交接文档全部读完了" || whole[0].Truncated {
		t.Errorf("maxChars 0 cuts nothing: %+v", whole[0])
	}
}

// Malformed lines are skipped; a complete last record without its newline
// is read, a torn one (the harness still writing it) is not; a missing
// file is os.ErrNotExist.
func TestTimelineTornAndMalformed(t *testing.T) {
	body := "garbage\n[1,2]\n\n" +
		`{"type":"message","timestamp":"2026-11-30T10:00:01Z","message":{"role":"user","content":"kept"}}` + "\n" +
		`{"type":"message","timestamp":"2026-11-30T10:00:02Z","message":{"role":"user","content":"last, no newline"}}`
	es, err := Timeline(writeTranscript(t, body), "claude", time.Time{}, time.Time{}, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(es) != 0 {
		t.Fatalf("pi-shaped records read as claude must map to nothing: %+v", es)
	}
	es, err = Timeline(writeTranscript(t, body), "pi", time.Time{}, time.Time{}, 0)
	if err != nil || len(es) != 2 || es[1].Text != "last, no newline" {
		t.Fatalf("entries %+v err %v", es, err)
	}
	torn := body[:len(body)-10]
	es, err = Timeline(writeTranscript(t, torn), "pi", time.Time{}, time.Time{}, 0)
	if err != nil || len(es) != 1 || es[0].Text != "kept" {
		t.Fatalf("a torn last line must be skipped: %+v %v", es, err)
	}
	if _, err := Timeline(filepath.Join(t.TempDir(), "absent.jsonl"), "pi", time.Time{}, time.Time{}, 0); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("a missing transcript: %v, want os.ErrNotExist", err)
	}
}
