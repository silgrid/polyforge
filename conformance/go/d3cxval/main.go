// Command d3cxval is the Go side of the supervise cross-implementation test
// (polyforge#286 dev.29 D3c): packages/pf-engine's
// test/supervise/xval.test.ts builds it, feeds it a JSON list of scenarios on
// stdin — a tracker's thresholds and a script of Sink signals, clock steps,
// observation ticks, wait-call takes, snapshots and judgements — and compares
// every answer with the TS port's answer to the same script.
//
// It calls only the exported API of internal/polyforge/supervise (a Link's
// tracker on an injected clock). Instants are Unix milliseconds (null = the
// zero time), durations milliseconds, and every string in an answer is
// strconv.Quote'd (lossless for the invalid UTF-8 a 240-byte cut can leave;
// the TS side compares goQuote of its own string). It is deleted with the Go
// engine it exercises.
package main

import (
	"encoding/json"
	"fmt"
	"os"
	"strconv"
	"time"

	"github.com/silgrid/polyforge/internal/polyforge/supervise"
)

type thresholds struct {
	Silence      int64 `json:"silence_ms"`
	Tool         int64 `json:"tool_ms"`
	StepTimeout  int64 `json:"step_timeout_ms"`
	Prior        int64 `json:"prior_runtime_ms"`
	SlowMedian   int64 `json:"slow_median_ms"`
	SlowP90      int64 `json:"slow_p90_ms"`
	StepFloorMin int64 `json:"step_timeout_floor_ms"`
}

// op is one scripted step; the fields an op does not use stay zero.
type op struct {
	Op      string `json:"op"`
	Ms      int64  `json:"ms"`
	ID      string `json:"id"`
	Name    string `json:"name"`
	Args    string `json:"args"`
	Kind    string `json:"kind"`
	OK      bool   `json:"ok"`
	Text    string `json:"text"`
	Code    int    `json:"code"`
	Window  int64  `json:"window"`
	Cutoff  *int64 `json:"cutoff_back_ms"` // nil = the zero time
	GraceMs int64  `json:"grace_ms"`
}

type scenario struct {
	StartMs    int64      `json:"start_ms"`
	Spawn      int64      `json:"spawn"`
	Begin      bool       `json:"begin"`
	ZeroStart  bool       `json:"zero_started_at"`
	Thresholds thresholds `json:"thresholds"`
	Ops        []op       `json:"ops"`
}

func ms(d int64) time.Duration { return time.Duration(d) * time.Millisecond }

func inst(t time.Time) any {
	if t.IsZero() {
		return nil
	}
	return t.UnixMilli()
}

func durMs(d time.Duration) float64 { return float64(d) / float64(time.Millisecond) }

func q(s string) string { return strconv.Quote(s) }

func verdict(v *supervise.StepDead) any {
	if v == nil {
		return nil
	}
	return map[string]any{"cause": string(v.Cause), "evidence": q(v.Evidence), "turn_error": q(v.TurnError), "step": q(v.Step), "spawn_n": v.SpawnN}
}

func snapshot(s supervise.Snapshot) any {
	tools := []any{}
	for _, r := range s.Tools {
		tools = append(tools, map[string]any{"id": q(r.ID), "name": q(r.Name), "args": q(r.Args), "summary": q(r.Summary), "since": inst(r.Since), "last_active": inst(r.LastActive), "clock_start": inst(r.ClockStart())})
	}
	lat := []float64{}
	for _, d := range s.ModelCallLatencies {
		lat = append(lat, durMs(d))
	}
	files := []string{}
	for _, f := range s.RecentFiles {
		files = append(files, q(f))
	}
	var exit any
	if s.Exit != nil {
		exit = map[string]any{"code": s.Exit.Code, "signal": q(s.Exit.Signal), "last_error": q(s.Exit.LastError)}
	}
	cw := map[string]int64{}
	for k, v := range s.ContextWindows {
		cw[q(k)] = v
	}
	stalest := any(nil)
	if r, ok := s.StalestTool(); ok {
		stalest = q(r.ID)
	}
	return map[string]any{
		"spawn_n": s.SpawnN, "step": q(s.Step), "started_at": inst(s.StartedAt), "begun": s.Begun,
		"work": s.WorkSignals, "noise": s.NoiseCount, "last_work": inst(s.LastWork), "last_noise": inst(s.LastNoise),
		"waiting": s.Waiting, "waiting_since": inst(s.WaitingSince), "last_output": inst(s.LastOutput),
		"latencies_ms": lat, "tools": tools, "stalest": stalest,
		"turn_ended": s.TurnEnded, "turn_ended_at": inst(s.TurnEndedAt), "turn_error": s.TurnError,
		"turn_err_text": q(s.TurnErrText), "turn_err_at": inst(s.TurnErrAt),
		"tool_calls": s.ToolCalls, "recent_files": files, "wait_calls": s.WaitCalls, "wait_seconds": s.WaitSeconds,
		"last_error": q(s.LastError), "exit": exit, "context_windows": cw,
	}
}

func run(sc scenario) []any {
	now := time.UnixMilli(sc.StartMs).UTC()
	l := supervise.NewLink("xval")
	l.Now = func() time.Time { return now }
	tr := l.Tracker(sc.Spawn)
	if sc.Begin {
		th := sc.Thresholds
		started := now
		if sc.ZeroStart {
			started = time.Time{}
		}
		tr.Begin(supervise.StepStarted{Step: "s", SpawnN: sc.Spawn, StartedAt: started, Thresholds: supervise.Thresholds{
			Silence: ms(th.Silence), Tool: ms(th.Tool), StepTimeout: ms(th.StepTimeout), PriorRuntime: ms(th.Prior),
			SlowModelMedianLatency: ms(th.SlowMedian), SlowModelP90Latency: ms(th.SlowP90), StepTimeoutFloor: ms(th.StepFloorMin),
		}})
	}
	var out []any
	for _, o := range sc.Ops {
		switch o.Op {
		case "advance":
			now = now.Add(ms(o.Ms))
		case "alive":
			tr.Alive()
		case "noise":
			tr.Noise()
		case "waiting":
			tr.WaitingModel()
		case "output":
			tr.ModelOutput(supervise.OutputKind(o.Kind))
		case "tool_start":
			tr.ToolStart(o.ID, o.Name, o.Args)
		case "tool_end":
			tr.ToolEnd(o.ID, o.Name)
		case "tool_active":
			tr.ToolActive(o.ID)
		case "turn_end":
			tr.TurnEnded(o.OK, o.Text)
		case "error":
			tr.ErrorSeen(o.Text)
		case "exit":
			tr.ProcessExit(supervise.ExitInfo{Code: o.Code, LastError: o.Text})
		case "context_window":
			tr.ContextWindow(o.Name, o.Window)
		case "observe":
			var cutoff time.Time
			if o.Cutoff != nil {
				cutoff = now.Add(-ms(*o.Cutoff))
			}
			tr.ObserveTick(cutoff, ms(o.Ms))
		case "finish_waits":
			tr.FinishOpenWaitCalls()
		case "take_waits":
			calls := []any{}
			for _, w := range tr.TakeWaitCalls() {
				calls = append(calls, map[string]any{"form": w.Form, "seconds": w.Seconds, "argv": q(w.Argv), "id": q(w.ToolCallID), "at": inst(w.At), "calls": w.WaitCalls, "secs": w.WaitSeconds})
			}
			out = append(out, calls)
		case "snapshot":
			out = append(out, snapshot(tr.Snapshot(now)))
		case "judge":
			at := now.Add(ms(o.Ms))
			out = append(out, verdict(supervise.Judge(tr.Snapshot(at), at, ms(o.GraceMs))))
		case "judge_task":
			at := now.Add(ms(o.Ms))
			out = append(out, verdict(supervise.JudgeTask(tr.Snapshot(at), at)))
		default:
			fmt.Fprintf(os.Stderr, "d3cxval: unknown op %q\n", o.Op)
			os.Exit(2)
		}
	}
	return out
}

func main() {
	var scs []scenario
	if err := json.NewDecoder(os.Stdin).Decode(&scs); err != nil {
		fmt.Fprintf(os.Stderr, "d3cxval: %v\n", err)
		os.Exit(2)
	}
	answers := make([][]any, len(scs))
	for i, sc := range scs {
		answers[i] = run(sc)
	}
	enc := json.NewEncoder(os.Stdout)
	if err := enc.Encode(answers); err != nil {
		fmt.Fprintf(os.Stderr, "d3cxval: %v\n", err)
		os.Exit(2)
	}
}
