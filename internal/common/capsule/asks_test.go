package capsule

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The message line's wire shape: exactly {at, step, spawn, kind, text, by}
// (no empty optional key); appended lines read back in order; a line
// without its stamp is refused.
func TestAsksAppendAndReadShape(t *testing.T) {
	dir := t.TempDir()
	if lines, err := ReadAsks(dir); lines != nil || err != nil {
		t.Fatalf("absent record: %v %v", lines, err)
	}
	msg := AskLine{At: "2026-11-10T20:00:00.000000001Z", Step: "fix", Spawn: 3, Kind: AskKindMessage, Text: "lean", By: "owner"}
	if err := AppendAsk(dir, msg); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(filepath.Join(dir, AsksJSONL))
	if err != nil {
		t.Fatal(err)
	}
	var keys map[string]any
	if err := json.Unmarshal([]byte(strings.TrimSpace(string(raw))), &keys); err != nil {
		t.Fatal(err)
	}
	for _, k := range []string{"at", "step", "spawn", "kind", "text", "by"} {
		if _, ok := keys[k]; !ok {
			t.Fatalf("message line misses %q: %s", k, raw)
		}
	}
	for _, k := range []string{"ask_at", "msg_at", "question_id"} {
		if _, ok := keys[k]; ok {
			t.Fatalf("message line carries %q: %s", k, raw)
		}
	}
	if lines, _ := ReadAsks(dir); len(lines) != 1 || lines[0] != msg {
		t.Fatalf("read back %+v", lines)
	}
	if err := AppendAsk(dir, AskLine{Kind: AskKindMessage}); err == nil {
		t.Fatal("a line without its stamp must be refused")
	}
}

// A torn trailing line (a crash mid-append) is skipped by the reader and
// never swallows the next append: the new line starts on its own line.
func TestAsksTornTrailingLine(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, AsksJSONL)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	torn := `{"at":"t1","step":"fix","spawn":1,"kind":"message","text":"m1"}` + "\n" + `{"at":"t2","step":"fix","sp`
	if err := os.WriteFile(p, []byte(torn), 0o644); err != nil {
		t.Fatal(err)
	}
	if lines := mustRead(t, dir); len(lines) != 1 || lines[0].At != "t1" {
		t.Fatalf("torn line not skipped: %+v", lines)
	}
	if err := AppendAsk(dir, AskLine{At: "t3", Step: "fix", Spawn: 2, Kind: AskKindMessage, Text: "m3"}); err != nil {
		t.Fatal(err)
	}
	lines := mustRead(t, dir)
	if len(lines) != 2 || lines[1].At != "t3" || lines[1].Spawn != 2 {
		t.Fatalf("the append after a torn line was lost: %+v", lines)
	}
}

func mustRead(t *testing.T, dir string) []AskLine {
	t.Helper()
	lines, err := ReadAsks(dir)
	if err != nil {
		t.Fatal(err)
	}
	return lines
}

// A delivered line names its message by `msg_at` (wire shape
// `{at, step, spawn, kind, msg_at}`, no text); Undelivered answers, per
// step, the message lines no delivered line names — never a line naming
// no step, never another step's, never a line of a kind this record no
// longer writes — and stays empty once every message has its delivered
// line.
func TestAsksDeliveredAndUndelivered(t *testing.T) {
	dir := t.TempDir()
	msg1 := AskLine{At: "2026-11-10T20:05:00Z", Step: "fix", Spawn: 1, Kind: AskKindMessage, Text: "lean", By: "usr_root"}
	msg2 := AskLine{At: "2026-11-10T20:06:00Z", Step: "fix", Spawn: 1, Kind: AskKindMessage, Text: "and keep the tests", By: "usr_root"}
	noStep := AskLine{At: "2026-11-10T20:07:00Z", Kind: AskKindMessage, Text: "no step", By: "usr_root"}
	old := AskLine{At: "2026-11-10T20:07:30Z", Step: "fix", Spawn: 1, Kind: "reply", Text: "an older record's kind"}
	other := AskLine{At: "2026-11-10T20:08:00Z", Step: "review", Spawn: 3, Kind: AskKindMessage, Text: "for review"}
	for _, l := range []AskLine{msg1, msg2, noStep, old, other} {
		if err := AppendAsk(dir, l); err != nil {
			t.Fatal(err)
		}
	}
	lines := mustRead(t, dir)
	if u := Undelivered(lines, "fix"); len(u) != 2 || u[0].At != msg1.At || u[1].At != msg2.At {
		t.Fatalf("undelivered of fix: %+v", u)
	}
	if u := Undelivered(lines, "review"); len(u) != 1 || u[0].At != other.At {
		t.Fatalf("undelivered of review: %+v", u)
	}
	if u := Undelivered(lines, "publish"); u != nil {
		t.Fatalf("undelivered of a step nobody wrote to: %+v", u)
	}
	delivered := AskLine{At: "2026-11-10T20:09:00Z", Step: "fix", Spawn: 1, Kind: AskKindDelivered, MsgAt: msg1.At}
	if err := AppendAsk(dir, delivered); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(filepath.Join(dir, AsksJSONL))
	if err != nil {
		t.Fatal(err)
	}
	all := strings.TrimSpace(string(raw))
	last := all[strings.LastIndex(all, "\n")+1:]
	var keys map[string]any
	if err := json.Unmarshal([]byte(last), &keys); err != nil {
		t.Fatal(err)
	}
	for _, k := range []string{"at", "step", "spawn", "kind", "msg_at"} {
		if _, ok := keys[k]; !ok {
			t.Fatalf("delivered line misses %q: %s", k, last)
		}
	}
	for _, k := range []string{"text", "by"} {
		if _, ok := keys[k]; ok {
			t.Fatalf("delivered line carries an empty %q: %s", k, last)
		}
	}
	lines = mustRead(t, dir)
	if u := Undelivered(lines, "fix"); len(u) != 1 || u[0].At != msg2.At {
		t.Fatalf("after the first delivery: %+v", u)
	}
	if err := AppendAsk(dir, AskLine{At: "2026-11-10T20:10:00Z", Step: "fix", Spawn: 2, Kind: AskKindDelivered, MsgAt: msg2.At}); err != nil {
		t.Fatal(err)
	}
	if u := Undelivered(mustRead(t, dir), "fix"); len(u) != 0 {
		t.Fatalf("after every delivery: %+v", u)
	}
}
