// Command d3axval is the Go side of the step-ledger cross-implementation
// test (polyforge#286 dev.29 D3a): packages/pf-engine's
// test/stepcall/xval.test.ts (and the pendingwrites and sessionjsonl ones)
// build it with GOWORK=off, feed it a JSON request on stdin — a list of
// operations on files inside the test's temp dir — and compare every answer
// with the TS port's answer to the same operation, in both directions (Go
// writes → TS reads, TS writes → Go reads).
//
// The ledger, hand-off and usage operations run the conformance oracle's
// frozen copy of stepcall (conformance/go/oracle/stepcall, dev.28); the
// pending-writes executor and the session-jsonl readers run the production
// packages (internal/polyforge/pendingwrites, internal/polyforge/
// sessionjsonl), which the oracle does not copy. JSON a Go type encodes is
// answered as the exact json.Marshal bytes (a string), so the TS side
// compares bytes; int64s are answered as decimal strings; a Go string that
// may carry invalid UTF-8 is answered strconv.Quote'd. It is deleted with
// the Go engine it exercises (or turned into frozen vectors first).
package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"time"

	ocapsule "github.com/silgrid/polyforge/conformance/go/oracle/capsule"
	"github.com/silgrid/polyforge/conformance/go/oracle/stepcall"
	"github.com/silgrid/polyforge/internal/polyforge/pendingwrites"
	"github.com/silgrid/polyforge/internal/polyforge/sessionjsonl"
	pstepcall "github.com/silgrid/polyforge/internal/polyforge/stepcall"
)

type step struct {
	Append  string `json:"append"` // base64 of one Line's JSON
	Raw     string `json:"raw"`    // base64
	Read    string `json:"read"`
	Feed    string `json:"feed"` // base64
	Context bool   `json:"context"`
	Write   *struct {
		Path string `json:"path"`
		Data string `json:"data"` // base64
	} `json:"write"`
}

type op struct {
	Op       string            `json:"op"`
	Dir      string            `json:"dir"`
	Path     string            `json:"path"`
	Steps    []step            `json:"steps"`
	Step     string            `json:"step"`
	Spawn    int64             `json:"spawn,string"`
	Round    int64             `json:"round,string"`
	Header   string            `json:"header"` // base64 of a Header's JSON (Go field names, case-folded)
	Body     string            `json:"body"`   // base64 (a Go string's bytes)
	Reentry  bool              `json:"reentry"`
	Lang     string            `json:"lang"`
	Section  string            `json:"section"`  // base64
	WriteOp  string            `json:"write_op"` // base64 of one Op's JSON
	Refs     map[string]string `json:"refs"`
	Paths    []string          `json:"paths"`
	Includes bool              `json:"includes"`
	Start    *string           `json:"start"`
	Sink     *sinkSpec         `json:"sink"`
	Why      string            `json:"why"`
	N        int               `json:"n"`
	Harness  string            `json:"harness"`
	From     string            `json:"from"`
	Until    string            `json:"until"`
	Max      int               `json:"max"`
	Context  *ctxSpec          `json:"context"`
	Windows  map[string]int64  `json:"windows"`
	Src      string            `json:"src"`
	Dst      string            `json:"dst"`
}

type sinkSpec struct {
	Nil    bool              `json:"nil"`
	Filed  map[string]string `json:"filed"`
	FailOn string            `json:"fail_on"`
}

type ctxSpec struct {
	Tokens string `json:"tokens"`
	Known  bool   `json:"known"`
	Model  string `json:"model"`
	At     string `json:"at"`
}

func errText(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

// marshal answers json.Marshal's bytes, base64 (lossless: a RawMessage may
// carry invalid UTF-8 through).
func marshal(v any) string {
	raw, err := json.Marshal(v)
	if err != nil {
		return "marshal error: " + err.Error()
	}
	return base64.StdEncoding.EncodeToString(raw)
}

func i64(n int64) string { return strconv.FormatInt(n, 10) }

func b64(s string) []byte {
	raw, err := base64.StdEncoding.DecodeString(s)
	if err != nil {
		panic(err)
	}
	return raw
}

// fakeSink is the pendingwrites test's sink: it records every write, files
// once per key (the hub's idempotency) and fails the named call.
type fakeSink struct {
	calls  []string
	filed  map[string]string
	failOn string
}

func (s *fakeSink) File(_ context.Context, op pstepcall.Op) (string, error) {
	s.calls = append(s.calls, "file:"+op.Key)
	if s.failOn == "file:"+op.Key {
		return "", errors.New("hub down")
	}
	if ref, ok := s.filed[op.Key]; ok {
		return ref, nil
	}
	ref := fmt.Sprintf("proj#%d", 10+len(s.filed))
	s.filed[op.Key] = ref
	return ref, nil
}

func (s *fakeSink) Attrs(_ context.Context, op pstepcall.Op) error {
	conds, _ := json.Marshal(op.If)
	call := "attrs:" + op.Target + ":" + op.Name + ":" + string(op.Value) + ":if" + string(conds)
	if om := op.OwnerMessage; om != nil {
		call += ":" + om.By + "@" + om.At + ":" + om.Words
	}
	s.calls = append(s.calls, call)
	if s.failOn == "attrs:"+op.Target {
		return errors.New("fence refused")
	}
	return nil
}

func quoted(list []string) []string {
	out := make([]string, 0, len(list))
	for _, s := range list {
		out = append(out, strconv.Quote(s))
	}
	return out
}

func usageAnswer(u stepcall.UsageSummary) map[string]any {
	return map[string]any{
		"input": i64(u.Input), "cacheRead": i64(u.CacheRead), "cacheWrite": i64(u.CacheWrite), "output": i64(u.Output),
		"contextPeak": i64(u.ContextPeak), "known": u.Known, "includesSubagents": u.IncludesSubagents,
	}
}

func contextAnswer(c sessionjsonl.Context) map[string]any {
	return map[string]any{"tokens": i64(c.Tokens), "known": c.TokensKnown, "model": strconv.Quote(c.Model), "at": strconv.Quote(c.At)}
}

func timeOf(s string) time.Time {
	if s == "" {
		return time.Time{}
	}
	t, err := time.Parse(time.RFC3339Nano, s)
	if err != nil {
		panic(err)
	}
	return t
}

func run(o op) map[string]any {
	switch o.Op {
	case "ledger_script":
		var out []map[string]any
		for _, s := range o.Steps {
			if s.Append != "" {
				var l stepcall.Line
				if err := json.Unmarshal(b64(s.Append), &l); err != nil {
					out = append(out, map[string]any{"err": "decode: " + err.Error()})
					continue
				}
				got, err := stepcall.Append(o.Dir, l)
				out = append(out, map[string]any{"line": marshal(got), "err": errText(err)})
				continue
			}
			err := os.MkdirAll(filepath.Dir(stepcall.Path(o.Dir)), 0o755)
			var f *os.File
			if err == nil {
				f, err = os.OpenFile(stepcall.Path(o.Dir), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
			}
			if err == nil {
				_, err = f.Write(b64(s.Raw))
				f.Close()
			}
			out = append(out, map[string]any{"err": errText(err)})
		}
		return map[string]any{"steps": out}
	case "ledger_read":
		lines, err := stepcall.Read(o.Dir)
		return map[string]any{"lines": marshal(lines), "n": len(lines), "err": errText(err)}
	case "ledger_query":
		lines, err := stepcall.Read(o.Dir)
		plines, _ := pstepcall.Read(o.Dir)
		var last any
		if l := stepcall.LastHandoff(lines, o.Step); l != nil {
			last = marshal(*l)
		}
		var of any
		if l := stepcall.HandoffOf(lines, o.Step, o.Spawn); l != nil {
			of = marshal(*l)
		}
		return map[string]any{
			"err":               errText(err),
			"handoff_of":        of,
			"step_handoffs":     marshal(stepcall.StepHandoffs(lines, o.Step)),
			"pending_ops":       marshal(stepcall.PendingOps(lines, o.Step, o.Round)),
			"executions":        marshal(stepcall.Executions(lines)),
			"ended_with":        stepcall.EndedWith(lines, o.Step, o.Spawn),
			"last_handoff":      last,
			"writes_unfinished": stepcall.WritesUnfinished(lines, o.Step, o.Round),
			"wrap_attrs":        marshal(pendingwrites.WrapAttrs(plines)),
		}
	case "waivers":
		lines, err := stepcall.Read(o.Dir)
		if err != nil {
			return map[string]any{"err": err.Error()}
		}
		asks, err := ocapsule.ReadAsks(o.Dir)
		if err != nil {
			return map[string]any{"err": err.Error()}
		}
		ws, err := stepcall.Waivers(lines, asks)
		return map[string]any{"waivers": marshal(ws), "err": errText(err)}
	case "render":
		var h stepcall.Header
		if err := json.Unmarshal(b64(o.Header), &h); err != nil {
			return map[string]any{"err": err.Error()}
		}
		return map[string]any{"section": base64.StdEncoding.EncodeToString([]byte(stepcall.RenderSection(h, string(b64(o.Body)))))}
	case "check_body":
		return map[string]any{"err": errText(stepcall.CheckBody(string(b64(o.Body)), o.Reentry, o.Lang))}
	case "append_handoff":
		return map[string]any{"err": errText(stepcall.AppendHandoff(o.Dir, string(b64(o.Section))))}
	case "check_op", "key_refs", "resolve_refs":
		var w stepcall.Op
		if err := json.Unmarshal(b64(o.WriteOp), &w); err != nil {
			return map[string]any{"decode": err.Error()}
		}
		switch o.Op {
		case "check_op":
			return map[string]any{"err": errText(stepcall.CheckOp(w))}
		case "key_refs":
			return map[string]any{"refs": stepcall.KeyRefs(w)}
		}
		r, err := stepcall.ResolveRefs(w, o.Refs)
		if err != nil {
			return map[string]any{"err": err.Error()}
		}
		return map[string]any{"op": marshal(r)}
	case "usage":
		var u stepcall.UsageSummary
		if o.Start != nil {
			u = stepcall.ReadUsage(o.Paths, o.Includes, *o.Start)
		} else {
			u = stepcall.ReadUsage(o.Paths, o.Includes)
		}
		return usageAnswer(u)
	case "labels":
		l := stepcall.LabelsOf(o.Lang)
		v := reflect.ValueOf(l)
		var fields [][2]string
		for i := 0; i < v.NumField(); i++ {
			fields = append(fields, [2]string{v.Type().Field(i).Name, v.Field(i).String()})
		}
		return map[string]any{"fields": fields, "sections": stepcall.BodySectionsOf(o.Lang), "reentry": stepcall.ReentrySectionOf(o.Lang)}
	case "pending_execute":
		var sink pendingwrites.Sink
		fs := &fakeSink{filed: map[string]string{}}
		if o.Sink != nil && !o.Sink.Nil {
			for k, v := range o.Sink.Filed {
				fs.filed[k] = v
			}
			fs.failOn = o.Sink.FailOn
			sink = fs
		}
		outs, err := pendingwrites.Execute(context.Background(), o.Dir, o.Step, o.Round, sink)
		var done []map[string]any
		for _, x := range outs {
			done = append(done, map[string]any{"op": x.Op, "verb": x.Verb, "key": x.Key, "ref": x.Ref, "replayed": x.Replayed})
		}
		return map[string]any{"calls": quoted(fs.calls), "outcomes": done, "err": errText(err)}
	case "pending_drop":
		dropped, err := pendingwrites.Drop(o.Dir, o.Step, o.Round, o.Why)
		return map[string]any{"dropped": dropped, "err": errText(err)}
	case "tail":
		recs, err := sessionjsonl.Tail(o.Path, o.N)
		var rs []map[string]any
		for _, r := range recs {
			rs = append(rs, map[string]any{"line": r.Line, "raw": strconv.Quote(r.Raw), "torn": r.Torn, "type": strconv.Quote(r.Type), "at": strconv.Quote(r.At)})
		}
		return map[string]any{"records": rs, "err": errText(err), "notexist": errors.Is(err, os.ErrNotExist)}
	case "context_seq":
		r := sessionjsonl.NewContextReader(o.Harness)
		var cs []map[string]any
		for _, s := range o.Steps {
			switch {
			case s.Write != nil:
				if err := os.WriteFile(s.Write.Path, b64(s.Write.Data), 0o644); err != nil {
					panic(err)
				}
			case s.Read != "":
				cs = append(cs, contextAnswer(r.Read(s.Read)))
			case s.Feed != "":
				cs = append(cs, contextAnswer(r.Feed(b64(s.Feed))))
			case s.Context:
				cs = append(cs, contextAnswer(r.Context()))
			}
		}
		return map[string]any{"contexts": cs}
	case "context_usage":
		tokens, err := strconv.ParseInt(o.Context.Tokens, 10, 64)
		if err != nil {
			panic(err)
		}
		c := sessionjsonl.Context{Tokens: tokens, TokensKnown: o.Context.Known, Model: o.Context.Model, At: o.Context.At}
		u := c.Usage(o.Windows)
		if u == nil {
			return map[string]any{"usage": nil}
		}
		return map[string]any{"usage": marshal(u)}
	case "timeline":
		es, err := sessionjsonl.Timeline(o.Path, o.Harness, timeOf(o.From), timeOf(o.Until), o.Max)
		return map[string]any{"entries": marshal(es), "n": len(es), "err": errText(err), "notexist": errors.Is(err, os.ErrNotExist)}
	case "copy":
		return map[string]any{"err": errText(sessionjsonl.CopyReadonly(o.Src, o.Dst))}
	}
	panic("unknown op " + o.Op)
}

func main() {
	var req struct {
		Ops []op `json:"ops"`
	}
	if err := json.NewDecoder(os.Stdin).Decode(&req); err != nil {
		fmt.Fprintln(os.Stderr, "d3axval:", err)
		os.Exit(2)
	}
	answers := make([]map[string]any, 0, len(req.Ops))
	for _, o := range req.Ops {
		answers = append(answers, run(o))
	}
	enc := json.NewEncoder(os.Stdout)
	if err := enc.Encode(map[string]any{"answers": answers}); err != nil {
		fmt.Fprintln(os.Stderr, "d3axval:", err)
		os.Exit(2)
	}
}
