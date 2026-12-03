package supervise

// parsed_export_test.go (polyforge#286 dev.28, PFTS plan-test R11): what
// the Go translators and the Tracker make of every testdata/*.jsonl
// harness stream, written out as language-neutral JSON beside each stream
// (testdata/<stream>.parsed.json), so a translator in another language is
// held to the same parse without the Go test bodies:
//
//   - an RPC/stream-json stream (claude-*.jsonl through the claude
//     translator, pi-rpc-*.jsonl / pi-subagent-*.jsonl through the pi
//     one): the standard signals each line produced, in order, then the
//     signals of the process exit (code 0), and the Tracker's countable
//     facts after the whole stream (a fixed clock: no durations);
//   - the real pi session record stream (pi-session-replay.jsonl,
//     session-storage format): the signals each record maps to (the D15
//     replay's mapping, replaySignal), every non-nil verdict of the
//     production rules at each record's own instant (none, which is the
//     replay's assertion), and the positive control's verdict cause.
//
// The signal vocabulary is recSink's: alive, noise, waiting,
// output:<kind>, tool_start:<name>:<args>, tool_end:<name>,
// tool_active:<id>, turn_end:<ok>:<error>, error:<text>, exit:<code>,
// context_window:<model>:<window>. PF_WRITE_SUPERVISE_PARSED=1 rewrites
// the files; otherwise the test pins them.

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// fanSink hands every signal to each of its sinks.
type fanSink []Sink

func (f fanSink) Alive() {
	for _, s := range f {
		s.Alive()
	}
}
func (f fanSink) Noise() {
	for _, s := range f {
		s.Noise()
	}
}
func (f fanSink) WaitingModel() {
	for _, s := range f {
		s.WaitingModel()
	}
}
func (f fanSink) ModelOutput(k OutputKind) {
	for _, s := range f {
		s.ModelOutput(k)
	}
}
func (f fanSink) ToolStart(id, n, a string) {
	for _, s := range f {
		s.ToolStart(id, n, a)
	}
}
func (f fanSink) ToolEnd(id, n string) {
	for _, s := range f {
		s.ToolEnd(id, n)
	}
}
func (f fanSink) ToolActive(id string) {
	for _, s := range f {
		s.ToolActive(id)
	}
}
func (f fanSink) TurnEnded(ok bool, e string) {
	for _, s := range f {
		s.TurnEnded(ok, e)
	}
}
func (f fanSink) ErrorSeen(e string) {
	for _, s := range f {
		s.ErrorSeen(e)
	}
}
func (f fanSink) ProcessExit(i ExitInfo) {
	for _, s := range f {
		s.ProcessExit(i)
	}
}
func (f fanSink) ContextWindow(m string, w int64) {
	for _, s := range f {
		s.ContextWindow(m, w)
	}
}

// parsedLine is one input line's signals (lines that produced none are
// listed too, with an empty list: the line numbers stay dense).
type parsedLine struct {
	Line    int      `json:"line"`
	Signals []string `json:"signals"`
}

// trackerFacts are the Tracker's countable facts after a stream.
type trackerFacts struct {
	WorkSignals    int64            `json:"work_signals"`
	NoiseCount     int64            `json:"noise_count"`
	Waiting        bool             `json:"waiting"`
	ModelCalls     int              `json:"model_calls_completed"`
	RunningTools   []string         `json:"running_tools"`
	ToolCalls      int              `json:"tool_calls"`
	RecentFiles    []string         `json:"recent_files"`
	WaitCalls      int              `json:"wait_calls"`
	WaitSeconds    int64            `json:"wait_seconds"`
	WaitCallList   []WaitCall       `json:"wait_call_list"`
	TurnEnded      bool             `json:"turn_ended"`
	TurnError      bool             `json:"turn_error"`
	TurnErrText    string           `json:"turn_error_text"`
	LastError      string           `json:"last_error"`
	Exit           *ExitInfo        `json:"exit"`
	ContextWindows map[string]int64 `json:"context_windows"`
}

func factsOf(tr *Tracker, at time.Time) trackerFacts {
	s := tr.Snapshot(at)
	f := trackerFacts{
		WorkSignals: s.WorkSignals, NoiseCount: s.NoiseCount, Waiting: s.Waiting,
		ModelCalls: len(s.ModelCallLatencies), ToolCalls: s.ToolCalls, RecentFiles: s.RecentFiles,
		WaitCalls: s.WaitCalls, WaitSeconds: s.WaitSeconds, WaitCallList: tr.TakeWaitCalls(),
		TurnEnded: s.TurnEnded, TurnError: s.TurnError, TurnErrText: s.TurnErrText,
		LastError: s.LastError, Exit: s.Exit, ContextWindows: s.ContextWindows,
	}
	for _, r := range s.Tools {
		f.RunningTools = append(f.RunningTools, r.Name+":"+r.ID)
	}
	return f
}

// assertParsed writes (PF_WRITE_SUPERVISE_PARSED=1) or pins one stream's
// parsed document.
func assertParsed(t *testing.T, stream string, doc any) {
	t.Helper()
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", " ")
	if err := enc.Encode(doc); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("testdata", strings.TrimSuffix(stream, ".jsonl")+".parsed.json")
	if os.Getenv("PF_WRITE_SUPERVISE_PARSED") == "1" {
		if err := os.WriteFile(path, buf.Bytes(), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("%s: %v (PF_WRITE_SUPERVISE_PARSED=1 writes it)", path, err)
	}
	if !bytes.Equal(buf.Bytes(), want) {
		t.Fatalf("the parse of %s differs from %s (PF_WRITE_SUPERVISE_PARSED=1 rewrites it)", stream, path)
	}
}

func TestR11StreamParsesAreExported(t *testing.T) {
	ents, err := os.ReadDir("testdata")
	if err != nil {
		t.Fatal(err)
	}
	seen := 0
	for _, e := range ents {
		name := e.Name()
		if !strings.HasSuffix(name, ".jsonl") || name == "pi-session-replay.jsonl" {
			continue
		}
		var harness string
		var newTl func(Sink) Translator
		switch {
		case strings.HasPrefix(name, "claude-"):
			harness, newTl = "claude", func(s Sink) Translator { return NewClaude(s) }
		case strings.HasPrefix(name, "pi-"):
			harness, newTl = "pi", func(s Sink) Translator { return NewPi(s) }
		default:
			t.Fatalf("testdata/%s: no translator is known for it (claude-* or pi-*)", name)
		}
		t.Run(name, func(t *testing.T) {
			def := Defaults{}.Fill()
			c := &fixClock{now: time.Unix(1000, 0).UTC()}
			tr := newTrackerAt(c, Thresholds{Silence: DefaultSilence(GranularityToken), Tool: def.Tool, StepTimeout: def.StepTimeout})
			rec := &recSink{}
			tl := newTl(fanSink{rec, tr})
			var lines []parsedLine
			for i, line := range readFixtureLines(t, name) {
				before := len(rec.log)
				tl.Feed(line)
				lines = append(lines, parsedLine{Line: i + 1, Signals: append([]string{}, rec.log[before:]...)})
			}
			before := len(rec.log)
			tl.Exit(ExitInfo{Code: 0})
			assertParsed(t, name, struct {
				Stream      string       `json:"stream"`
				Translator  string       `json:"translator"`
				Granularity string       `json:"granularity"`
				Lines       []parsedLine `json:"lines"`
				Exit        []string     `json:"exit_signals"`
				Tracker     trackerFacts `json:"tracker"`
			}{name, harness, string(tl.Granularity()), lines, append([]string{}, rec.log[before:]...), factsOf(tr, c.now)})
		})
		seen++
	}
	if seen == 0 {
		t.Fatal("no harness stream under testdata")
	}
}

func TestR11SessionReplayParseIsExported(t *testing.T) {
	const name = "pi-session-replay.jsonl"
	def := Defaults{}.Fill()
	th := Thresholds{Silence: def.SilenceFor(GranularityMessage), Tool: def.Tool, StepTimeout: def.StepTimeout}
	type verdict struct {
		Line     int    `json:"line"`
		Dispatch int64  `json:"dispatch"`
		Cause    string `json:"cause"`
	}
	var (
		lines    []parsedLine
		verdicts = []verdict{}
		spawnN   int64
		clock    = &replayClock{}
		tr       *Tracker
		rec      = &recSink{}
	)
	for i, line := range readFixtureLines(t, name) {
		var kind struct {
			Type string `json:"type"`
		}
		if err := json.Unmarshal(line, &kind); err != nil {
			t.Fatalf("replay record is not valid JSON: %v", err)
		}
		if kind.Type == "session" {
			spawnN++
			tr = newTracker(spawnN, clock.get)
			ts := recordTime(t, line)
			clock.now = ts
			tr.Begin(StepStarted{Step: "replay", SpawnN: spawnN, StartedAt: ts, Thresholds: th})
		}
		clock.now = recordTime(t, line)
		before := len(rec.log)
		replaySignal(t, fanSink{rec, tr}, line)
		lines = append(lines, parsedLine{Line: i + 1, Signals: append([]string{}, rec.log[before:]...)})
		if v := Judge(tr.Snapshot(clock.now), clock.now, def.ModelErrorGrace); v != nil {
			verdicts = append(verdicts, verdict{Line: i + 1, Dispatch: spawnN, Cause: string(v.Cause)})
		}
	}
	control := ""
	if v := replayUntilFirstNormalTurnEnd(t, th); v != nil {
		control = string(v.Cause)
	}
	assertParsed(t, name, struct {
		Stream     string       `json:"stream"`
		Mapping    string       `json:"mapping"`
		Thresholds Thresholds   `json:"thresholds"`
		Lines      []parsedLine `json:"lines"`
		Verdicts   []verdict    `json:"verdicts"`
		Control    string       `json:"positive_control_cause"`
	}{name, "replay_test.go replaySignal (session-storage records to standard signals)", th, lines, verdicts, control})
}
