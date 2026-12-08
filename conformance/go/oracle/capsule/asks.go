package capsule

// asks.go: runtime-state/asks.jsonl — the record of what the owner said
// to a step. The owner's message (`pf answer`) is appended here BEFORE it
// is delivered, and its delivery is one more appended line (`delivered`,
// naming the message by its stamp), so a restart replays exactly the
// messages no delivered line names.
//
// The file is append-only and crash-safe: one JSON object per line,
// fsynced per append, never rewritten; a torn trailing line is skipped by
// the reader. Every line is keyed by its own `at` (RFC3339Nano, UTC) — a
// delivered line names its message by that stamp (`msg_at`), a hand-off's
// --per-owner cites it. The owner's words are relayed verbatim and never
// interpreted here.

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

// AsksJSONL is the capsule-relative path of the ask record.
const AsksJSONL = "runtime-state/asks.jsonl"

// The line kinds.
const (
	// AskKindMessage is one owner message to a step.
	AskKindMessage = "message"
	// AskKindDelivered records that one owner message (`msg_at`) reached
	// the step's conversation under dispatch `spawn`: the marker the daemon
	// embedded in the delivered text appeared in the harness's stream. A
	// message with no delivered line is undelivered and is replayed by the
	// step's next dispatch.
	AskKindDelivered = "delivered"
)

// MaxOwnerMessageBytes bounds one owner message's text (`pf answer`
// refuses a longer one): a message is one harness prompt, and a pasted
// log is the largest thing an owner sends.
const MaxOwnerMessageBytes = 64 * 1024

// AskLine is one line of asks.jsonl.
type AskLine struct {
	// At is the line's own stamp (RFC3339Nano, UTC): the key every other
	// line and every face refers to it by.
	At string `json:"at"`
	// Step and Spawn: on a message, the step the owner addressed and the
	// dispatch current when the owner wrote (the message belongs to the
	// STEP's conversation: a later dispatch of the step delivers it when
	// that one could not); on a delivered line, the dispatch that took it.
	Step  string `json:"step,omitempty"`
	Spawn int64  `json:"spawn,omitempty"`
	Kind  string `json:"kind"`
	// Text is the owner's words, verbatim. Empty on a delivered line.
	Text string `json:"text,omitempty"`
	// MsgAt is the `at` of the message a delivered line records.
	MsgAt string `json:"msg_at,omitempty"`
	// By is who wrote a message (the owner's user id).
	By string `json:"by,omitempty"`
}

// AppendAsk appends one line to the capsule's asks.jsonl (created on the
// first append, runtime-state/ with it) and fsyncs it. The line must
// carry its stamp and a kind.
func AppendAsk(capsuleDir string, l AskLine) error {
	if l.At == "" || l.Kind == "" {
		return fmt.Errorf("asks: a line needs its at and kind")
	}
	raw, err := json.Marshal(l)
	if err != nil {
		return fmt.Errorf("asks: %w", err)
	}
	path := filepath.Join(capsuleDir, AsksJSONL)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return fmt.Errorf("asks: %w", err)
	}
	f, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_RDWR, 0o644)
	if err != nil {
		return fmt.Errorf("asks: %w", err)
	}
	defer f.Close()
	// a torn trailing line (a crash mid-append) must not swallow this one:
	// the new line starts on its own line
	if st, err := f.Stat(); err == nil && st.Size() > 0 {
		last := make([]byte, 1)
		if _, err := f.ReadAt(last, st.Size()-1); err == nil && last[0] != '\n' {
			raw = append([]byte{'\n'}, raw...)
		}
	}
	if _, err := f.Write(append(raw, '\n')); err != nil {
		return fmt.Errorf("asks: %w", err)
	}
	if err := f.Sync(); err != nil {
		return fmt.Errorf("asks: %w", err)
	}
	return nil
}

// ReadAsks reads the capsule's asks.jsonl in order. A missing file is an
// empty record; a torn or malformed line (a crash mid-append) is skipped,
// never an error, so the record stays readable after any crash.
func ReadAsks(capsuleDir string) ([]AskLine, error) {
	f, err := os.Open(filepath.Join(capsuleDir, AsksJSONL))
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil, nil
		}
		return nil, fmt.Errorf("asks: %w", err)
	}
	defer f.Close()
	var out []AskLine
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 64*1024), 1024*1024)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		var l AskLine
		if json.Unmarshal([]byte(line), &l) != nil || l.At == "" || l.Kind == "" {
			continue // torn or foreign: not a line of the record
		}
		out = append(out, l)
	}
	if err := sc.Err(); err != nil {
		return out, fmt.Errorf("asks: %w", err)
	}
	return out, nil
}

// Undelivered answers, in order, the owner messages of one step — the
// message lines naming step — that no delivered line names by their stamp:
// what the step's next dispatch carries in its prompt. A line naming no
// step is never one of them.
func Undelivered(lines []AskLine, step string) []AskLine {
	delivered := map[string]bool{}
	for _, l := range lines {
		if l.Kind == AskKindDelivered && l.MsgAt != "" {
			delivered[l.MsgAt] = true
		}
	}
	var out []AskLine
	for _, l := range lines {
		if l.Kind != AskKindMessage || l.Step == "" || l.Step != step || delivered[l.At] {
			continue
		}
		out = append(out, l)
	}
	return out
}
