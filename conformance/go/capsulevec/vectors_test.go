package capsulevec

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/common/capsule"
)

var vecPath = filepath.Join("..", "..", "tables", "capsule-vectors.json")

const regen = "PF_WRITE_B3_VECTORS=1 go test ./conformance/go/capsulevec (from the repository root)"

func b64(b []byte) string { return base64.StdEncoding.EncodeToString(b) }

func mustJSON(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

type codecVec struct {
	Type    string `json:"type"`
	In      string `json:"in"`
	Err     bool   `json:"err"`
	Compact string `json:"compact,omitempty"`
	Indent  string `json:"indent,omitempty"`
}

type appendVec struct {
	Name       string   `json:"name"`
	InitialB64 *string  `json:"initial_b64"`
	Lines      []string `json:"lines"`
	Errs       []bool   `json:"errs"`
	FinalB64   *string  `json:"final_b64"`
}

type readVec struct {
	Name       string  `json:"name"`
	ContentB64 *string `json:"content_b64"`
	// Long, when set, replaces every "@LONG@" in the content with that many 'x'.
	Long  int    `json:"long,omitempty"`
	Lines string `json:"lines"`
	Err   bool   `json:"err"`
}

type openAskVec struct {
	Lines string `json:"lines"`
	Step  string `json:"step"`
	Spawn int64  `json:"spawn"`
	Want  string `json:"want"`
}

type undeliveredVec struct {
	Lines string `json:"lines"`
	Step  string `json:"step"`
	Want  string `json:"want"`
}

type dispatchVec struct {
	Execution string `json:"execution"`
	Step      string `json:"step"`
	Spawn     int64  `json:"spawn"`
	OK        bool   `json:"ok"`
}

type awaitingVec struct {
	Lines string `json:"lines"`
	Step  string `json:"step"`
	Spawn int64  `json:"spawn"`
	AskAt string `json:"ask_at"`
	NowNs string `json:"now_ns"`
	OK    bool   `json:"ok"`
	// At is the answered T0 as RFC3339Nano in UTC (UnixNano overflows
	// for the year-0 stamp).
	At string `json:"at"`
}

type overridesReadVec struct {
	Name       string  `json:"name"`
	ContentB64 *string `json:"content_b64"`
	Err        bool    `json:"err"`
	Indent     string  `json:"indent,omitempty"`
	Skips      string  `json:"skips,omitempty"`
}

type overridesWriteVec struct {
	In     string `json:"in"`
	OutB64 string `json:"out_b64"`
}

type journalVec struct {
	Name       string    `json:"name"`
	ContentB64 *string   `json:"content_b64"`
	Entries    string    `json:"entries"`
	MaxN       int       `json:"max_n"`
	Langs      []langVec `json:"langs"`
	IsLanguage []isLangV `json:"is_language,omitempty"`
}

type langVec struct {
	Step string `json:"step"`
	N    int64  `json:"n"`
	Want string `json:"want"`
}

type isLangV struct {
	V    string `json:"v"`
	Want bool   `json:"want"`
}

type subagentVec struct {
	Transcript string `json:"transcript"`
	Want       string `json:"want"`
}

type file struct {
	Comment         string              `json:"comment"`
	Constants       map[string]any      `json:"constants"`
	Codec           []codecVec          `json:"codec"`
	AsksAppend      []appendVec         `json:"asks_append"`
	AsksRead        []readVec           `json:"asks_read"`
	OpenAsk         []openAskVec        `json:"open_ask"`
	Undelivered     []undeliveredVec    `json:"undelivered"`
	CurrentDispatch []dispatchVec       `json:"current_dispatch"`
	AwaitingSince   []awaitingVec       `json:"awaiting_since"`
	OverridesRead   []overridesReadVec  `json:"overrides_read"`
	OverridesWrite  []overridesWriteVec `json:"overrides_write"`
	SpawnJournal    []journalVec        `json:"spawn_journal"`
	SubagentDir     []subagentVec       `json:"subagent_dir"`
}

// codec decodes in into a fresh T and records what Go writes back.
func codec[T any](t *testing.T, name, in string) codecVec {
	var v T
	if err := json.Unmarshal([]byte(in), &v); err != nil {
		return codecVec{Type: name, In: in, Err: true}
	}
	c, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	i, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	return codecVec{Type: name, In: in, Compact: string(c), Indent: string(i)}
}

const fullExecution = `{
 "capsule_id": "cap_1", "work_item_id": "wi_1", "current_step": "build", "workflow_status": "running",
 "steps": {
  "plan": {"status": "done", "candidate": "pi:glm-5.3", "step_started_at": "2026-12-01T00:00:00.123456789Z",
           "round": 2, "budget_consumed": {"wall_ms": 1200},
           "attempts": [{"cause": "infra_failure", "attempt_seq": 1, "started_at": "2026-12-01T00:00:00Z",
                         "consumed_budget": {"wall_ms": 5}, "result": { "verdict" : "PASS", "n": [1, 2.50, 1e3] },
                         "archived_at": "x", "rewind_gate": "g", "interrupted_at": "i", "detail": "<b>&</b>",
                         "failure_cause": "model_hung", "candidate": "claude:opus", "tree_hash": "abc"}],
           "supervision": {"failure_count": 1, "long_task_timeouts": 2, "slow_model_timeouts": 3,
                           "relaxed_tool_ms": 4, "relaxed_wall_ms": 5, "next_dispatch": "fresh", "resumed_at": "r"},
           "dispatch": 7, "start_heads": {"round": 2, "heads": {"repo-b": "bbb", "repo-a": "aaa"}}},
  "build": {"status": "in_progress", "budget_consumed": {"wall_ms": 0}, "attempts": []},
  "gone": null
 },
 "rewind_stats": {"count": 2, "rewinds": [{"gate": "review", "to_step": "build", "class": "charged"},
                  {"gate": "g", "to_step": "plan", "class": "owner", "by": "usr_1", "at": "t", "reason": "redo"}]},
 "budget_consumed": {"wall_ms": 99}, "updated_at": "2026-12-01T00:00:01Z", "version": 12,
 "blocked_reason": "", "cancel_requested": {"question_id": "q", "answer": "cancel", "answered_by": "u", "at": "t"},
 "lease_reentry": "sync"
}`

func codecVectors(t *testing.T) []codecVec {
	var out []codecVec
	for _, in := range []string{
		fullExecution,
		`{}`,
		`null`,
		`{"steps": null, "rewind_stats": {"count": 0, "rewinds": null}}`,
		`{"steps": {}, "rewind_stats": {"rewinds": []}, "version": 0, "cancel_requested": null}`,
		`{"CAPSULE_ID": "upper", "Work_Item_Id": "mixed", "unknown": {"deep": [1]}, "version": 3}`,
		`{"version": 1, "version": 2}`,
		`{"steps": {"a": {"status": "pending"}}, "steps": {"b": {"status": "done"}}}`,
		`{"steps": {"a": {"attempts": [{"cause": "c", "result": null}, {"cause": "d", "result": "s"}]}}}`,
		`{"steps": {"a": {"supervision": {}, "start_heads": {"round": 0, "heads": null}}}}`,
		`{"version": "12"}`,
		`{"version": 1.5}`,
		`{"steps": []}`,
		`[]`,
		`{"updated_at": " <"}`,
	} {
		out = append(out, codec[capsule.Execution](t, "Execution", in))
	}
	for _, in := range []string{
		`{"work_item_id":"wi_1","capsule_id":"cap_1","project":"p","bundle_name":"develop","repos":{"z":"1","a":"2"},"created_at":"2026-12-01T00:00:00Z"}`,
		`{}`,
		`{"repos": null, "generation": 3, "attempt_id": "x", "base_commit": "y"}`,
		`{"repos": {"a": 1}}`,
	} {
		out = append(out, codec[capsule.Identity](t, "Identity", in))
	}
	for _, in := range []string{
		`{"id":"wi_1","slug":"p#1","project":"p","goal":"g","content":"c","labels":["b","a"],"priority":"high","milestone":"m","bundle_name":"develop","attrs":{"z":{"n":1.0},"a":[true,null]},"updated_at":"u"}`,
		`{}`,
		`{"content": null, "labels": null, "milestone": null, "attrs": {}}`,
		`{"labels": [], "attrs": null, "slug": ""}`,
		`{"attrs": {"big": 12345678901234567890, "f": 0.1, "e": 1e21, "neg": -0}}`,
	} {
		out = append(out, codec[capsule.WorkItemDoc](t, "WorkItemDoc", in))
	}
	for _, in := range []string{
		`{"at":"2026-12-01T00:00:00.5Z","step":"build","spawn":3,"kind":"ask","text":"why <x> & y?","ask_at":"","msg_at":"","by":""}`,
		`{"at":"a","kind":"reply","ask_at":"b","by":"usr_1","text":"yes"}`,
		`{"at":"a","kind":"delivered","msg_at":"m","spawn":0}`,
		`{"at":"a","kind":"ask","spawn":"1"}`,
		`{}`,
	} {
		out = append(out, codec[capsule.AskLine](t, "AskLine", in))
	}
	for _, in := range []string{
		`{"steps":{"build":{"models":["pi:a","claude:b"],"models_by":"u","models_at":"t","tier":"high","tier_by":"u","tier_at":"t","skip":false,"skip_by":"u","skip_at":"t","params":{"z":{"value":"","by":"u","at":"t","cleared":true},"a":{"value":"1"}}},"plan":null}}`,
		`{}`,
		`{"steps": {"x": {"models": [], "skip": null, "params": {}, "models_cleared": true, "tier_cleared": true}}}`,
		`{"steps": {"x": {"skip": true}}}`,
	} {
		out = append(out, codec[capsule.StepOverrides](t, "StepOverrides", in))
	}
	for _, in := range []string{
		`{"at":"a","work_item":"wi","step_id":"s","spawn_token":"tok","pid":42,"started_at":"t","session_handle":"h","spawn_n":3,"resume":true,"transcript":"/c/session/x.jsonl","harness":"claude","harness_session":"uuid","language":"zh-CN","params":{"b":"2","a":"1"},"round":4}`,
		`{"at":"a","step_id":"s","spawn_n":1}`,
		`{"pid": -1, "params": null, "round": 0}`,
		`{"pid": 1.0}`,
	} {
		out = append(out, codec[capsule.SpawnJournalEntry](t, "SpawnJournalEntry", in))
	}
	for _, in := range []string{
		`{"version":2,"children":[{"id":"wi_2","slug":"p#2","status":"wrapped","landing":{"pr":"https://x/1", "merge" : "abc"}},{"id":"wi_3","slug":"p#3","status":"running","landing":null},{"id":"wi_4"}]}`,
		`{"version": 1, "children": null}`,
		`{}`,
	} {
		out = append(out, codec[capsule.EpicChildren](t, "EpicChildren", in))
	}
	for _, in := range []string{`{"reset_from":"sync","snapshot_version":3}`, `{}`} {
		out = append(out, codec[capsule.EpicResume](t, "EpicResume", in))
	}
	return out
}

func appendVectors(t *testing.T) []appendVec {
	str := func(s string) *string { v := b64([]byte(s)); return &v }
	lines := []string{
		`{"at":"2026-12-01T00:00:00Z","step":"build","spawn":1,"kind":"ask","text":"which <db>?"}`,
		`{"at":"2026-12-01T00:00:05Z","step":"build","spawn":1,"kind":"reply","text":"pg & redis","ask_at":"2026-12-01T00:00:00Z","by":"usr_1"}`,
		`{"at":"","kind":"ask"}`,
		`{"at":"x"}`,
		`{"at":"2026-12-01T00:00:06Z","kind":"delivered","msg_at":"2026-12-01T00:00:05Z","spawn":2,"step":"build"}`,
	}
	var out []appendVec
	for _, c := range []struct {
		name    string
		initial *string
		lines   []string
	}{
		{"absent", nil, lines},
		{"empty file", str(""), lines[:2]},
		{"ends with newline", str("{\"at\":\"a\",\"kind\":\"ask\"}\n"), lines[:1]},
		{"torn trailing line", str("{\"at\":\"a\",\"kind\":\"ask\"}\n{\"at\":\"b\",\"ki"), lines[:2]},
		{"only invalid", nil, lines[2:4]},
	} {
		dir := t.TempDir()
		path := filepath.Join(dir, capsule.AsksJSONL)
		if c.initial != nil {
			raw, _ := base64.StdEncoding.DecodeString(*c.initial)
			if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(path, raw, 0o644); err != nil {
				t.Fatal(err)
			}
		}
		v := appendVec{Name: c.name, InitialB64: c.initial, Lines: c.lines}
		for _, l := range c.lines {
			var al capsule.AskLine
			if err := json.Unmarshal([]byte(l), &al); err != nil {
				t.Fatal(err)
			}
			v.Errs = append(v.Errs, capsule.AppendAsk(dir, al) != nil)
		}
		if raw, err := os.ReadFile(path); err == nil {
			v.FinalB64 = str(string(raw))
		} else if !errors.Is(err, os.ErrNotExist) {
			t.Fatal(err)
		}
		out = append(out, v)
	}
	return out
}

func readVectors(t *testing.T) []readVec {
	str := func(s string) *string { v := b64([]byte(s)); return &v }
	const ok1 = `{"at":"a1","step":"s","spawn":1,"kind":"ask","text":"q"}`
	const ok2 = `{"at":"a2","step":"s","spawn":1,"kind":"reply","ask_at":"a1","text":"r","by":"u"}`
	const long = `{"at":"L","kind":"ask","text":"@LONG@"}`
	longOverhead := len(long) - len("@LONG@")
	var out []readVec
	for _, c := range []struct {
		name    string
		content *string
		long    int
	}{
		{"absent", nil, 0},
		{"empty", str(""), 0},
		{"two lines", str(ok1 + "\n" + ok2 + "\n"), 0},
		{"no trailing newline", str(ok1 + "\n" + ok2), 0},
		{"blank and padded lines", str("\n  " + ok1 + "  \n\n\t" + ok2 + "\t\n \n"), 0},
		{"crlf", str(ok1 + "\r\n" + ok2 + "\r\n"), 0},
		{"torn middle and tail", str(ok1 + "\n{\"at\":\"t\",\"kin\n" + ok2 + "\n{\"at\":\"z\""), 0},
		{"foreign and incomplete", str(`{"at":"x"}` + "\n" + `{"kind":"ask"}` + "\n" + `[1]` + "\n" + `"s"` + "\n" + `null` + "\n" + ok1 + "\n"), 0},
		{"type error skipped", str(`{"at":"x","kind":"ask","spawn":"1"}` + "\n" + ok2 + "\n"), 0},
		{"bom first line", str("\ufeff" + ok1 + "\n" + ok2 + "\n"), 0},
		{"nel and nbsp padding", str("\u0085" + ok1 + "\u00a0\n\u00a0" + ok2 + "\u3000\n"), 0},
		{"vertical tab padding", str("\v" + ok1 + "\f\n"), 0},
		{"two values on a line", str(ok1 + " " + ok2 + "\n"), 0},
		{"invalid utf-8 in text", str(`{"at":"u","kind":"ask","text":"a` + "\xe2\x82" + `b` + "\xff" + `"}` + "\n"), 0},
		{"line at the bound", str(ok1 + "\n" + long + "\n" + ok2 + "\n"), (1 << 20) - 1 - longOverhead},
		{"line over the bound", str(ok1 + "\n" + long + "\n" + ok2 + "\n"), (1 << 20) - longOverhead},
		{"last line at the bound, no newline", str(ok1 + "\n" + long), (1 << 20) - 1 - longOverhead},
		{"last line over the bound, no newline", str(ok1 + "\n" + long), (1 << 20) - longOverhead},
	} {
		dir := t.TempDir()
		if c.content != nil {
			raw, _ := base64.StdEncoding.DecodeString(*c.content)
			if c.long > 0 {
				raw = bytes.ReplaceAll(raw, []byte("@LONG@"), bytes.Repeat([]byte("x"), c.long))
			}
			path := filepath.Join(dir, capsule.AsksJSONL)
			if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(path, raw, 0o644); err != nil {
				t.Fatal(err)
			}
		}
		lines, err := capsule.ReadAsks(dir)
		// a line over the bound would make the vector file a megabyte: only
		// its stamp is recorded
		for i := range lines {
			if len(lines[i].Text) > 1000 {
				lines[i].Text = "@LONG@"
			}
		}
		out = append(out, readVec{Name: c.name, ContentB64: c.content, Long: c.long, Lines: mustJSON(t, lines), Err: err != nil})
	}
	return out
}

func askQueries(t *testing.T, f *file) {
	ask := func(at, step string, spawn int64) capsule.AskLine {
		return capsule.AskLine{At: at, Step: step, Spawn: spawn, Kind: capsule.AskKindAsk, Text: "q " + at}
	}
	reply := func(at, askAt, step string) capsule.AskLine {
		return capsule.AskLine{At: at, Step: step, Kind: capsule.AskKindReply, AskAt: askAt, Text: "r", By: "u"}
	}
	msg := func(at, step string) capsule.AskLine {
		return capsule.AskLine{At: at, Step: step, Kind: capsule.AskKindMessage, Text: "m", By: "u"}
	}
	delivered := func(at, msgAt string) capsule.AskLine {
		return capsule.AskLine{At: at, Kind: capsule.AskKindDelivered, MsgAt: msgAt, Spawn: 9}
	}
	awaiting := func(at, step string, spawn int64, askAt string) capsule.AskLine {
		return capsule.AskLine{At: at, Step: step, Spawn: spawn, Kind: capsule.AskKindAwaiting, AskAt: askAt}
	}
	sets := [][]capsule.AskLine{
		nil,
		{ask("a1", "s", 1)},
		{ask("a1", "s", 1), reply("r1", "a1", "s")},
		{ask("a1", "s", 1), ask("a2", "s", 1), reply("r1", "a1", "s")},
		{ask("a1", "s", 1), ask("a2", "s", 1), reply("r2", "a2", "s")},
		{ask("a1", "s", 1), ask("a2", "s", 2), reply("rx", "zz", "s"), ask("a3", "t", 1)},
		{reply("r0", "", "s"), ask("", "s", 1), msg("m1", "s"), msg("m2", "t"), msg("m3", ""), reply("r3", "a9", "s"), delivered("d1", "m1"), delivered("d2", "")},
		{msg("m1", "s"), msg("m2", "s"), delivered("d1", "m2"), reply("r1", "a1", "s"), delivered("d2", "r1"), msg("m3", "s")},
	}
	for _, lines := range sets {
		js := mustJSON(t, lines)
		for _, q := range []struct {
			step  string
			spawn int64
		}{{"s", 1}, {"s", 2}, {"t", 1}, {"", 0}} {
			f.OpenAsk = append(f.OpenAsk, openAskVec{Lines: js, Step: q.step, Spawn: q.spawn, Want: mustJSON(t, capsule.OpenAsk(lines, q.step, q.spawn))})
		}
		for _, step := range []string{"s", "t", ""} {
			f.Undelivered = append(f.Undelivered, undeliveredVec{Lines: js, Step: step, Want: mustJSON(t, capsule.Undelivered(lines, step))})
		}
	}

	for _, ex := range []string{
		`null`,
		`{"workflow_status":"running","current_step":"build","steps":{"build":{"status":"in_progress","dispatch":3}}}`,
		`{"workflow_status":"running","current_step":"build","steps":{"build":{"status":"in_progress"}}}`,
		`{"workflow_status":"running","current_step":"build","steps":{"build":{"status":"done","dispatch":3}}}`,
		`{"workflow_status":"blocked","current_step":"build","steps":{"build":{"status":"in_progress","dispatch":3}}}`,
		`{"workflow_status":"running","current_step":"","steps":{"":{"status":"in_progress","dispatch":3}}}`,
		`{"workflow_status":"running","current_step":"build","steps":{"build":null}}`,
		`{"workflow_status":"running","current_step":"build","steps":{}}`,
	} {
		var e *capsule.Execution
		if err := json.Unmarshal([]byte(ex), &e); err != nil {
			t.Fatal(err)
		}
		step, spawn, ok := capsule.CurrentDispatch(e)
		f.CurrentDispatch = append(f.CurrentDispatch, dispatchVec{Execution: ex, Step: step, Spawn: spawn, OK: ok})
	}

	now := time.Date(2026, 12, 1, 12, 0, 0, 500, time.UTC)
	awaitSets := [][]capsule.AskLine{
		nil,
		{awaiting("2026-12-01T11:00:00Z", "s", 1, "a1")},
		{awaiting("2026-12-01T11:00:00.123456789Z", "s", 1, "a1"), awaiting("2026-12-01T10:59:59.999999999Z", "s", 1, "a1"), awaiting("2026-12-01T09:00:00Z", "s", 2, "a1"), awaiting("2026-12-01T08:00:00Z", "t", 1, "a1"), awaiting("2026-12-01T07:00:00Z", "s", 1, "a2")},
		{awaiting("2026-12-01T12:00:00.000000501Z", "s", 1, "a1"), awaiting("2026-12-01T12:00:00.0000005Z", "s", 1, "a1")},
		{awaiting("2026-12-01T13:00:00Z", "s", 1, "a1")},
		{awaiting("not a time", "s", 1, "a1"), awaiting("2026-12-01T11:30:00+01:00", "s", 1, "a1")},
		{awaiting("2026-12-01T11:30:00-01:00", "s", 1, "a1"), awaiting("2026-12-01T11:30:00+24:00", "s", 1, "a1")},
		{awaiting("2026-12-01T5:30:00Z", "s", 1, "a1"), awaiting("2026-12-01T11:00:00,5Z", "s", 1, "a1")},
		{awaiting("2026-02-30T11:00:00Z", "s", 1, "a1"), awaiting("2026-12-01T24:00:00Z", "s", 1, "a1"), awaiting("2026-12-01T11:60:00Z", "s", 1, "a1")},
		{awaiting("2026-12-01T11:00:00.1234567891234Z", "s", 1, "a1"), awaiting("2026-12-01t11:00:00Z", "s", 1, "a1"), awaiting("2026-12-01T11:00:00z", "s", 1, "a1")},
		{awaiting("2026-12-01T11:00:00+0100", "s", 1, "a1"), awaiting("2026-12-01T11:00:00 ", "s", 1, "a1"), awaiting("0000-01-01T00:00:00Z", "s", 1, "a1")},
		{awaiting("2024-02-29T00:00:00Z", "s", 1, "a1"), awaiting("2026-12-01T11:00:00.Z", "s", 1, "a1"), awaiting("+2026-12-01T11:00:00Z", "s", 1, "a1")},
		{{At: "2026-12-01T10:00:00Z", Step: "s", Spawn: 1, Kind: capsule.AskKindAsk, AskAt: "a1"}},
		// time.Time's zero instant reads as "none yet" in AwaitingSince
		{awaiting("2026-12-01T11:00:00Z", "s", 1, "a1"), awaiting("0001-01-01T00:00:00Z", "s", 1, "a1")},
		{awaiting("0001-01-01T01:00:00+01:00", "s", 1, "a1"), awaiting("2026-12-01T11:30:00Z", "s", 1, "a1")},
		{awaiting("0001-01-01T00:00:00Z", "s", 1, "a1")},
		{awaiting("0001-01-01T00:00:00.000000001Z", "s", 1, "a1")},
	}
	// one candidate each: which stamps time.Parse(RFC3339Nano) takes
	for _, at := range []string{
		"2026-12-01T11:00:00+0100", "2026-12-01T11:00:00 ", "0000-01-01T00:00:00Z", "2026-12-01t11:00:00Z",
		"2026-12-01T11:00:00z", "2026-12-01T11:00:00.Z", "+2026-12-01T11:00:00Z", "2026-12-01T5:30:00Z",
		"2026-12-01T05:3:00Z", "2026-12-01T11:00:00,5Z", "2026-12-01T11:00:00+24:00", "2026-12-01T11:00:00+23:60",
		"2026-12-01T11:00:00+25:00", "2026-12-01T11:00:00+01:61", "2026-12-01T11:00:00-00:00", "2026-12-01T11:00:00+1:00",
		"2026-12-01T11:00:00+01:0", "2026-12-01T11:00:00+01:00:00", "2026-12-01T11:00:00Z ", " 2026-12-01T11:00:00Z",
		"2026-1-01T11:00:00Z", "2026-12-1T11:00:00Z", "26-12-01T11:00:00Z", "2026-12-01 11:00:00Z", "2026-12-01T11:00:00",
		"2026-12-01T11:00Z", "2026-12-01T11:00:00.000000000000000001Z", "2026-12-01T11:00:00.9999999999Z",
		"2026-02-29T00:00:00Z", "2024-02-29T00:00:00Z", "2100-02-29T00:00:00Z", "2000-02-29T00:00:00Z",
		"2026-00-01T00:00:00Z", "2026-13-01T00:00:00Z", "2026-12-00T00:00:00Z", "2026-12-32T00:00:00Z",
		"2026-12-01T23:59:59.999999999Z", "2026-12-01T11:59:60Z", "9999-12-31T23:59:59Z", "2026-12-01T11:00:00+00:00",
		"2026-12-01T11:00:00 Z", "2026-12-01T١١:00:00Z", "2026-12-01T11:00:00.5+01:00",
	} {
		awaitSets = append(awaitSets, []capsule.AskLine{awaiting(at, "s", 1, "a1")})
	}
	for _, lines := range awaitSets {
		at, ok := capsule.AwaitingSince(lines, "s", 1, "a1", now)
		v := awaitingVec{Lines: mustJSON(t, lines), Step: "s", Spawn: 1, AskAt: "a1", NowNs: strconv.FormatInt(now.UnixNano(), 10), OK: ok}
		if ok {
			v.At = at.UTC().Format(time.RFC3339Nano)
		}
		f.AwaitingSince = append(f.AwaitingSince, v)
	}
}

func overridesVectors(t *testing.T, f *file) {
	str := func(s string) *string { v := b64([]byte(s)); return &v }
	for _, c := range []struct {
		name    string
		content *string
	}{
		{"absent", nil},
		{"empty object", str(`{}`)},
		{"null steps", str(`{"steps":null}`)},
		{"full", str(`{"steps":{"b":{"models":["x"],"skip":true},"a":{"skip":false},"c":{"skip":true,"params":{"p":{"value":"v"}}}}}`)},
		{"torn", str(`{"steps":{"b":`)},
		{"empty file", str(``)},
		{"not an object", str(`[]`)},
	} {
		dir := t.TempDir()
		if c.content != nil {
			raw, _ := base64.StdEncoding.DecodeString(*c.content)
			p := filepath.Join(dir, capsule.StepOverridesJSON)
			if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(p, raw, 0o644); err != nil {
				t.Fatal(err)
			}
		}
		ov, err := capsule.ReadStepOverrides(dir)
		v := overridesReadVec{Name: c.name, ContentB64: c.content, Err: err != nil}
		if err == nil {
			b, _ := json.MarshalIndent(ov, "", "  ")
			v.Indent = string(b)
			v.Skips = mustJSON(t, capsule.OverlaySkips(ov))
		}
		f.OverridesRead = append(f.OverridesRead, v)
	}
	for _, in := range []string{
		`{}`,
		`{"steps":{}}`,
		`{"steps":{"gone":null,"empty":{},"cleared-only":{"models_cleared":true,"tier_cleared":true},"models":{"models":["pi:a"]},"by-only":{"models_by":"u"},"at-only":{"tier_at":"t"},"skip-false":{"skip":false},"params-empty":{"params":{}},"params":{"params":{"k":{"value":""}}}}}`,
		`{"steps":{"x":{"models":[],"models_at":"2026-12-01T00:00:00Z","tier":"high & low <1>"}}}`,
	} {
		var ov capsule.StepOverrides
		if err := json.Unmarshal([]byte(in), &ov); err != nil {
			t.Fatal(err)
		}
		dir := t.TempDir()
		if err := capsule.WriteStepOverrides(dir, ov); err != nil {
			t.Fatal(err)
		}
		raw, err := os.ReadFile(filepath.Join(dir, capsule.StepOverridesJSON))
		if err != nil {
			t.Fatal(err)
		}
		f.OverridesWrite = append(f.OverridesWrite, overridesWriteVec{In: in, OutB64: b64(raw)})
	}
}

func journalVectors(t *testing.T, f *file) {
	str := func(s string) *string { v := b64([]byte(s)); return &v }
	l := func(step string, n int, lang string) string {
		e := capsule.SpawnJournalEntry{At: "t", StepID: step, SpawnN: n, Language: lang}
		return mustJSON(t, e)
	}
	for _, c := range []struct {
		name    string
		content *string
	}{
		{"absent", nil},
		{"empty", str("")},
		{"lines", str(l("plan", 1, "") + "\n" + l("build", 2, "zh-CN") + "\n" + l("build", 3, "en") + "\n" + l("build", 2, "fr") + "\n")},
		{"later line wins", str(l("build", 2, "zh-CN") + "\n" + l("build", 2, "") + "\n" + l("review", 5, "zh-CN"))},
		{"torn and padded", str("  " + l("plan", 7, "zh-CN") + "\r\n\n{\"at\":\"x\",\"spawn_n\":\n" + `{"spawn_n":"9"}` + "\n" + `{"spawn_n":4.0}` + "\n" + `[]` + "\n" + `null` + "\n")},
		{"older lines", str(`{"at":"t","work_item":"wi","step_id":"s","spawn_token":"k","pid":1,"started_at":"t","session_handle":"","spawn_n":0,"resume":false,"transcript":""}` + "\n")},
		{"nel padding", str("\u0085" + l("plan", 3, "zh-CN") + " \n")},
	} {
		dir := t.TempDir()
		if c.content != nil {
			raw, _ := base64.StdEncoding.DecodeString(*c.content)
			p := filepath.Join(dir, capsule.DirRuntimeState, capsule.SpawnJournalFile)
			if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(p, raw, 0o644); err != nil {
				t.Fatal(err)
			}
		}
		entries, err := capsule.ReadSpawnJournal(dir)
		if err != nil {
			t.Fatal(err)
		}
		maxN, err := capsule.SpawnJournalMaxN(dir)
		if err != nil {
			t.Fatal(err)
		}
		v := journalVec{Name: c.name, ContentB64: c.content, Entries: mustJSON(t, entries), MaxN: maxN}
		for _, q := range []struct {
			step string
			n    int64
		}{{"plan", 1}, {"plan", 7}, {"plan", 3}, {"build", 2}, {"build", 3}, {"review", 5}, {"missing", 1}} {
			v.Langs = append(v.Langs, langVec{Step: q.step, N: q.n, Want: capsule.DispatchLanguage(dir, q.step, q.n)})
		}
		f.SpawnJournal = append(f.SpawnJournal, v)
	}
	var il []isLangV
	for _, s := range []string{"en", "zh-CN", "EN", "zh-cn", "", " en", "fr"} {
		il = append(il, isLangV{V: s, Want: capsule.IsLanguage(s)})
	}
	f.SpawnJournal[0].IsLanguage = il
}

func TestCapsuleVectorsAreCurrent(t *testing.T) {
	f := file{
		Comment: "internal/common/capsule formats and readers; byte fields are base64; " + regen,
		Constants: map[string]any{
			"DirArtifacts": capsule.DirArtifacts, "DirDownloads": capsule.DirDownloads, "DirLogs": capsule.DirLogs,
			"DirRepos": capsule.DirRepos, "DirRuntimeState": capsule.DirRuntimeState, "DirSession": capsule.DirSession,
			"DirWorkflows": capsule.DirWorkflows, "CapsuleJSON": capsule.CapsuleJSON, "WorkItemJSON": capsule.WorkItemJSON,
			"ExecutionJSON": capsule.ExecutionJSON, "RecalledMemoriesJSON": capsule.RecalledMemoriesJSON,
			"MemoryPolicyJSON": capsule.MemoryPolicyJSON, "SkippedStepsJSON": capsule.SkippedStepsJSON,
			"StepModesJSON": capsule.StepModesJSON, "TargetBranchJSON": capsule.TargetBranchJSON,
			"OversizeManifest": capsule.OversizeManifest, "StepCallsJSONL": capsule.StepCallsJSONL,
			"HandoffMD": capsule.HandoffMD, "GitignoreContent": capsule.GitignoreContent,
			"WorkflowStatusRunning": capsule.WorkflowStatusRunning, "WorkflowStatusCompleted": capsule.WorkflowStatusCompleted,
			"WorkflowStatusFailedGate": capsule.WorkflowStatusFailedGate, "WorkflowStatusBlocked": capsule.WorkflowStatusBlocked,
			"StepPending": capsule.StepPending, "StepInProgress": capsule.StepInProgress, "StepDone": capsule.StepDone,
			"StepSkipped": capsule.StepSkipped, "NextDispatchFresh": capsule.NextDispatchFresh,
			"RewindCharged": capsule.RewindCharged, "RewindOwner": capsule.RewindOwner,
			"RewindUncounted": capsule.RewindUncounted, "RewindLockCycle": capsule.RewindLockCycle,
			"MaxBlobBytes": capsule.MaxBlobBytes, "MaxTaskBlobBytes": capsule.MaxTaskBlobBytes,
			"MaxGitRequestBodyBytes": strconv.FormatInt(capsule.MaxGitRequestBodyBytes, 10),
			"AsksJSONL":              capsule.AsksJSONL, "AskKindAsk": capsule.AskKindAsk, "AskKindReply": capsule.AskKindReply,
			"AskKindMessage": capsule.AskKindMessage, "AskKindAwaiting": capsule.AskKindAwaiting,
			"AskKindDelivered": capsule.AskKindDelivered, "AutoAnswerBy": capsule.AutoAnswerBy,
			"MaxAskBytes": capsule.MaxAskBytes, "MaxOwnerMessageBytes": capsule.MaxOwnerMessageBytes,
			"ChildrenJSON": capsule.ChildrenJSON, "EpicResumeJSON": capsule.EpicResumeJSON,
			"StepOverridesJSON": capsule.StepOverridesJSON, "SpawnJournalFile": capsule.SpawnJournalFile,
			"LangEN": capsule.LangEN, "LangZhCN": capsule.LangZhCN, "DefaultLanguage": capsule.DefaultLanguage,
			"DirSubagents": capsule.DirSubagents,
		},
		Codec:      codecVectors(t),
		AsksAppend: appendVectors(t),
		AsksRead:   readVectors(t),
	}
	askQueries(t, &f)
	overridesVectors(t, &f)
	journalVectors(t, &f)
	for _, tr := range []string{"/c/session/abc.jsonl", "/c/session/abc", "rel/x.jsonl.jsonl", "/c/session/.jsonl", "", "/a//b/../c.jsonl", "x.jsonl/"} {
		f.SubagentDir = append(f.SubagentDir, subagentVec{Transcript: tr, Want: capsule.SubagentDir(tr)})
	}

	want, err := json.MarshalIndent(f, "", " ")
	if err != nil {
		t.Fatal(err)
	}
	want = append(want, '\n')
	if os.Getenv("PF_WRITE_B3_VECTORS") == "1" {
		if err := os.WriteFile(vecPath, want, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	got, err := os.ReadFile(vecPath)
	if err != nil {
		t.Fatalf("%v (write it: %s)", err, regen)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("conformance/tables/capsule-vectors.json is stale: run %s", regen)
	}
	if strings.Contains(string(want), "@LONG@x") {
		t.Fatal("a long line leaked into the vector file")
	}
}
