// Command hx1xval answers the HX1 cross-implementation test (polyforge#286 dev.29 HX1): it feeds the calls it reads
// (one JSON array on stdin) through the frozen Go harness translators (supervise.NewClaude, supervise.NewPi,
// supervise.ClaudeCanonicalError) and the task usage parser (task.NewStreamParser), and writes one answer per call
// (a JSON array on stdout). The TS test (packages/harness/test/parse/xval.test.ts) builds it with GOWORK=off and
// compares its answers with the TS ports'. The signal vocabulary is supervise's recSink.
package main

import (
	"encoding/json"
	"fmt"
	"os"

	"github.com/silgrid/polyforge/internal/polyforge/supervise"
	"github.com/silgrid/polyforge/internal/polyforge/task"
)

type call struct {
	Op       string   `json:"op"`
	Harness  string   `json:"harness"`
	Lines    []string `json:"lines"`
	Category string   `json:"category"`
	Status   int      `json:"status"`
	Terminal string   `json:"terminal"`
	Message  string   `json:"message"`
}

type answer struct {
	Lines  [][]string `json:"lines,omitempty"`
	Exit   []string   `json:"exit,omitempty"`
	Tokens []int64    `json:"tokens,omitempty"`
	Texts  []string   `json:"texts,omitempty"`
	Out    string     `json:"out"`
	On     bool       `json:"on"`
}

// recSink is supervise's test recSink: every signal as one string.
type recSink struct{ log []string }

func (r *recSink) Alive()                             { r.log = append(r.log, "alive") }
func (r *recSink) Noise()                             { r.log = append(r.log, "noise") }
func (r *recSink) WaitingModel()                      { r.log = append(r.log, "waiting") }
func (r *recSink) ModelOutput(k supervise.OutputKind) { r.log = append(r.log, "output:"+string(k)) }
func (r *recSink) ToolStart(id, n, a string)          { r.log = append(r.log, "tool_start:"+id+":"+n+":"+a) }
func (r *recSink) ToolEnd(id, n string)               { r.log = append(r.log, "tool_end:"+id+":"+n) }
func (r *recSink) ToolActive(id string)               { r.log = append(r.log, "tool_active:"+id) }
func (r *recSink) TurnEnded(ok bool, e string) {
	r.log = append(r.log, fmt.Sprintf("turn_end:%v:%s", ok, e))
}
func (r *recSink) ErrorSeen(t string) { r.log = append(r.log, "error:"+t) }
func (r *recSink) ProcessExit(i supervise.ExitInfo) {
	r.log = append(r.log, fmt.Sprintf("exit:%d:%s:%s", i.Code, i.Signal, i.LastError))
}
func (r *recSink) ContextWindow(model string, window int64) {
	r.log = append(r.log, fmt.Sprintf("context_window:%s:%d", model, window))
}

func main() {
	var calls []call
	if err := json.NewDecoder(os.Stdin).Decode(&calls); err != nil {
		fmt.Fprintln(os.Stderr, "hx1xval:", err)
		os.Exit(2)
	}
	out := make([]answer, 0, len(calls))
	for _, c := range calls {
		var a answer
		switch c.Op {
		case "claude", "pi":
			rs := &recSink{}
			var tl supervise.Translator = supervise.NewClaude(rs)
			if c.Op == "pi" {
				tl = supervise.NewPi(rs)
			}
			for _, l := range c.Lines {
				before := len(rs.log)
				tl.Feed([]byte(l))
				a.Lines = append(a.Lines, append([]string{}, rs.log[before:]...))
			}
			before := len(rs.log)
			tl.Exit(supervise.ExitInfo{Code: 7, Signal: "SIGTERM", LastError: "tail"})
			a.Exit = append([]string{}, rs.log[before:]...)
			a.Out = tl.Name() + "/" + string(tl.Granularity())
		case "usage":
			p := task.NewStreamParser(c.Harness)
			for _, l := range c.Lines {
				p.Feed([]byte(l))
				a.Tokens = append(a.Tokens, p.Tokens())
				a.Texts = append(a.Texts, p.Text())
			}
		case "canonical":
			a.Out = supervise.ClaudeCanonicalError(c.Category, c.Status, c.Terminal, c.Message)
		case "supports":
			a.On = task.SupportsUsage(c.Harness)
		default:
			fmt.Fprintln(os.Stderr, "hx1xval: unknown op", c.Op)
			os.Exit(2)
		}
		out = append(out, a)
	}
	enc := json.NewEncoder(os.Stdout)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(out); err != nil {
		fmt.Fprintln(os.Stderr, "hx1xval:", err)
		os.Exit(2)
	}
}
