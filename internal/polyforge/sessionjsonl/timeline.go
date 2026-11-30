package sessionjsonl

// timeline.go: the one conversation reader (polyforge#287) — a step
// session's transcript as the timeline the transcript read face serves:
// the user's and the agent's message blocks, the agent's tool calls with
// their arguments, the tool results, model errors and context
// compactions, in file order. Each harness writes its own session format
// (pi's `message` records with user / assistant / toolResult roles;
// claude's `user` / `assistant` / `system` records), mapped here onto the
// one wire shape (protocol.TranscriptEntry). Only those fields are
// carried: a record's working directory, environment snapshot, request
// shape, usage and every other key never reach an entry.
//
// Like every reader here, parsing never fails per record: a malformed,
// torn or unknown line is skipped, and only an I/O failure is an error.

import (
	"bufio"
	"encoding/json"
	"errors"
	"io"
	"os"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/silgrid/polyforge/internal/common/protocol"
)

// Timeline reads the session transcript at path in harness h's format
// ("claude", or pi's for anything else) and answers its entries whose
// record is stamped in [from, until) — a zero bound is open. A record
// without a timestamp takes the previous record's. Every Text and Input
// longer than maxChars code points is cut to that many (Truncated,
// FullChars); maxChars <= 0 cuts nothing. Seq and Spawn are left for the
// caller, which orders several dispatches into one selection. A missing
// file is the os.ErrNotExist error.
func Timeline(path, h string, from, until time.Time, maxChars int) ([]protocol.TranscriptEntry, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	r := bufio.NewReaderSize(f, 64<<10)
	var (
		out   []protocol.TranscriptEntry
		cur   time.Time
		names = map[string]string{} // claude: tool_use id → tool name
	)
	for {
		line, rerr := r.ReadBytes('\n')
		if len(line) > 0 {
			rec, ok := record(line)
			if ok {
				at := str(rec, "timestamp")
				if t, err := time.Parse(time.RFC3339Nano, at); err == nil {
					cur = t
				}
				var es []protocol.TranscriptEntry
				if h == "claude" {
					es = claudeEntries(rec, names)
				} else {
					es = piEntries(rec)
				}
				inWindow := (from.IsZero() || !cur.Before(from)) && (until.IsZero() || cur.Before(until))
				if inWindow {
					for _, e := range es {
						e.At = at
						e.Text, e.Truncated, e.FullChars = cut(e.Text, maxChars)
						if in, cutIn, full := cut(e.Input, maxChars); cutIn {
							e.Input, e.Truncated, e.FullChars = in, true, full
						}
						out = append(out, e)
					}
				}
			}
		}
		if rerr != nil {
			if errors.Is(rerr, io.EOF) {
				return out, nil
			}
			return out, rerr
		}
	}
}

// record parses one line into a JSON object; ok is false for anything
// else (blank, torn, malformed, a scalar).
func record(line []byte) (map[string]json.RawMessage, bool) {
	s := strings.TrimSpace(string(line))
	if s == "" || s[0] != '{' {
		return nil, false
	}
	var rec map[string]json.RawMessage
	if json.Unmarshal([]byte(s), &rec) != nil {
		return nil, false
	}
	return rec, true
}

// cut shortens s to max code points: the cut text, whether it was cut and
// the whole length in code points (0 when not cut).
func cut(s string, max int) (string, bool, int) {
	if max <= 0 || len(s) <= max {
		return s, false, 0
	}
	n := utf8.RuneCountInString(s)
	if n <= max {
		return s, false, 0
	}
	i := 0
	for k := 0; k < max; k++ {
		_, size := utf8.DecodeRuneInString(s[i:])
		i += size
	}
	return s[:i], true, n
}

func entry(role, kind, text string) protocol.TranscriptEntry {
	return protocol.TranscriptEntry{Role: role, Kind: kind, Text: text}
}

// blocks decodes a content value: a plain string becomes one text block.
func blocks(raw json.RawMessage) []map[string]json.RawMessage {
	var s string
	if json.Unmarshal(raw, &s) == nil {
		if s == "" {
			return nil
		}
		text, _ := json.Marshal(s)
		return []map[string]json.RawMessage{{"type": json.RawMessage(`"text"`), "text": text}}
	}
	var bs []map[string]json.RawMessage
	_ = json.Unmarshal(raw, &bs)
	return bs
}

// joinedText is the text blocks of a content value, newline-joined (an
// image or any other block carries no text).
func joinedText(raw json.RawMessage) string {
	var parts []string
	for _, b := range blocks(raw) {
		if str(b, "type") == "text" {
			parts = append(parts, str(b, "text"))
		}
	}
	return strings.Join(parts, "\n")
}

// textEntries answers one entry per non-empty text block of a content
// value.
func textEntries(raw json.RawMessage, role string) []protocol.TranscriptEntry {
	var out []protocol.TranscriptEntry
	for _, b := range blocks(raw) {
		if str(b, "type") == "text" {
			if t := str(b, "text"); t != "" {
				out = append(out, entry(role, protocol.TranscriptKindText, t))
			}
		}
	}
	return out
}

// piEntries maps one pi session record.
func piEntries(rec map[string]json.RawMessage) []protocol.TranscriptEntry {
	switch str(rec, "type") {
	case "compaction":
		return []protocol.TranscriptEntry{entry(protocol.TranscriptRoleSystem, protocol.TranscriptKindCompaction, str(rec, "summary"))}
	case "custom_message":
		return textEntries(rec["content"], protocol.TranscriptRoleSystem)
	case "message":
	default:
		return nil
	}
	msg, ok := field[map[string]json.RawMessage](rec, "message")
	if !ok {
		return nil
	}
	switch str(msg, "role") {
	case "user":
		return textEntries(msg["content"], protocol.TranscriptRoleUser)
	case "custom":
		return textEntries(msg["content"], protocol.TranscriptRoleSystem)
	case "branchSummary", "compactionSummary":
		return []protocol.TranscriptEntry{entry(protocol.TranscriptRoleSystem, protocol.TranscriptKindCompaction, str(msg, "summary"))}
	case "toolResult":
		isErr, _ := field[bool](msg, "isError")
		e := entry(protocol.TranscriptRoleTool, protocol.TranscriptKindToolResult, joinedText(msg["content"]))
		e.Tool, e.ToolCallID, e.IsError = str(msg, "toolName"), str(msg, "toolCallId"), isErr
		return []protocol.TranscriptEntry{e}
	case "assistant":
		var out []protocol.TranscriptEntry
		for _, b := range blocks(msg["content"]) {
			switch str(b, "type") {
			case "text":
				if t := str(b, "text"); t != "" {
					out = append(out, entry(protocol.TranscriptRoleAssistant, protocol.TranscriptKindText, t))
				}
			case "thinking":
				if t := str(b, "thinking"); t != "" {
					out = append(out, entry(protocol.TranscriptRoleAssistant, protocol.TranscriptKindThinking, t))
				}
			case "toolCall":
				e := entry(protocol.TranscriptRoleAssistant, protocol.TranscriptKindToolCall, "")
				e.Tool, e.ToolCallID, e.Input = str(b, "name"), str(b, "id"), inputText(b["arguments"])
				out = append(out, e)
			}
		}
		if m := str(msg, "errorMessage"); m != "" {
			out = append(out, entry(protocol.TranscriptRoleAssistant, protocol.TranscriptKindError, m))
		}
		return out
	}
	return nil
}

// claudeEntries maps one claude session record. names collects every
// tool_use id's tool name (a result names only the id).
func claudeEntries(rec map[string]json.RawMessage, names map[string]string) []protocol.TranscriptEntry {
	if side, _ := field[bool](rec, "isSidechain"); side {
		return nil // a subagent's conversation, not the step's
	}
	switch str(rec, "type") {
	case "system":
		switch str(rec, "subtype") {
		case "api_error":
			errObj, _ := field[map[string]json.RawMessage](rec, "error")
			text := str(errObj, "formatted")
			if text == "" {
				text = str(errObj, "message")
			}
			if text == "" {
				text = str(rec, "content")
			}
			return []protocol.TranscriptEntry{entry(protocol.TranscriptRoleSystem, protocol.TranscriptKindError, text)}
		case "compact_boundary":
			return []protocol.TranscriptEntry{entry(protocol.TranscriptRoleSystem, protocol.TranscriptKindCompaction, str(rec, "content"))}
		}
		return nil
	case "user":
		if meta, _ := field[bool](rec, "isMeta"); meta {
			return nil // a harness-injected note, not the conversation
		}
		msg, ok := field[map[string]json.RawMessage](rec, "message")
		if !ok {
			return nil
		}
		if summary, _ := field[bool](rec, "isCompactSummary"); summary {
			return []protocol.TranscriptEntry{entry(protocol.TranscriptRoleSystem, protocol.TranscriptKindCompaction, joinedText(msg["content"]))}
		}
		var out []protocol.TranscriptEntry
		for _, b := range blocks(msg["content"]) {
			switch str(b, "type") {
			case "text":
				if t := str(b, "text"); t != "" {
					out = append(out, entry(protocol.TranscriptRoleUser, protocol.TranscriptKindText, t))
				}
			case "tool_result":
				isErr, _ := field[bool](b, "is_error")
				id := str(b, "tool_use_id")
				e := entry(protocol.TranscriptRoleTool, protocol.TranscriptKindToolResult, joinedText(b["content"]))
				e.Tool, e.ToolCallID, e.IsError = names[id], id, isErr
				out = append(out, e)
			}
		}
		return out
	case "assistant":
		msg, ok := field[map[string]json.RawMessage](rec, "message")
		if !ok {
			return nil
		}
		textKind := protocol.TranscriptKindText
		if apiErr, _ := field[bool](rec, "isApiErrorMessage"); apiErr {
			textKind = protocol.TranscriptKindError
		} else if str(msg, "model") == "<synthetic>" {
			return nil // the harness's own placeholder reply (a resume's "No response requested."), no model's
		}
		var out []protocol.TranscriptEntry
		for _, b := range blocks(msg["content"]) {
			switch str(b, "type") {
			case "text":
				if t := str(b, "text"); t != "" {
					out = append(out, entry(protocol.TranscriptRoleAssistant, textKind, t))
				}
			case "thinking":
				if t := str(b, "thinking"); t != "" {
					out = append(out, entry(protocol.TranscriptRoleAssistant, protocol.TranscriptKindThinking, t))
				}
			case "tool_use", "server_tool_use":
				id, name := str(b, "id"), str(b, "name")
				if id != "" {
					names[id] = name
				}
				e := entry(protocol.TranscriptRoleAssistant, protocol.TranscriptKindToolCall, "")
				e.Tool, e.ToolCallID, e.Input = name, id, inputText(b["input"])
				out = append(out, e)
			}
		}
		return out
	}
	return nil
}

// inputText is a tool call's arguments as compact JSON text; a string
// argument (a provider that sends its arguments pre-encoded) is kept as
// it is.
func inputText(raw json.RawMessage) string {
	if len(raw) == 0 || string(raw) == "null" {
		return ""
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s
	}
	return string(compactJSON(raw))
}
