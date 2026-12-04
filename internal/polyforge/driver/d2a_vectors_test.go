package driver

// d2a_vectors_test.go: the execution.json state machine's vectors for the
// TS port (polyforge#286 dev.29 D2a, plan-test G4): for each scenario, a
// workflow, an optional starting execution.json, and a sequence of
// operations (mostly transitions); for each operation the error the
// driver answered, execution.json's bytes after it, the events it
// emitted and the spawn counter. packages/pf-engine's
// test/driver-state/vectors.test.ts replays every scenario through the TS
// port and asserts the same bytes, events and errors.
//
// conformance/tables/d2a-transitions.json is written by
// `PF_WRITE_D2A_VECTORS=1 GOWORK=off go test ./internal/polyforge/driver -run TestD2aVectors`
// and pinned by the same test without the switch. Every scenario is
// marshaled and decoded back before it runs, so Go runs exactly the input
// the TS side reads.

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/common/capsule"
	"github.com/silgrid/polyforge/internal/common/workflow"
	"github.com/silgrid/polyforge/internal/polyforge/stepcall"
	"github.com/silgrid/polyforge/internal/polyforge/supervise"
)

var d2aVecPath = filepath.Join("..", "..", "..", "conformance", "tables", "d2a-transitions.json")

const d2aRegen = "PF_WRITE_D2A_VECTORS=1 GOWORK=off go test ./internal/polyforge/driver -run TestD2aVectors (from the repository root)"

// The scenarios' clock: every now() call advances it by d2aClockStep.
const (
	d2aClockStart = "2026-09-20T08:00:00Z"
	d2aClockStep  = 1001 * time.Millisecond
	d2aWI         = "wi_d2a"
)

type d2aFile struct {
	Note        string        `json:"note"`
	ClockStart  string        `json:"clock_start"`
	ClockStepMs int64         `json:"clock_step_ms"`
	WI          string        `json:"wi"`
	Scenarios   []d2aScenario `json:"scenarios"`
}

type d2aWorkflow struct {
	MaxRewinds   int           `json:"max_rewinds,omitempty"`
	Uncounted    *d2aUncounted `json:"uncounted,omitempty"`
	LockInterval *d2aInterval  `json:"lock_interval,omitempty"`
	Steps        []d2aStep     `json:"steps"`
}

type d2aUncounted struct {
	ReasonContains string `json:"reason_contains"`
	Max            int    `json:"max"`
}

type d2aInterval struct {
	Enter string `json:"enter"`
	Exit  string `json:"exit"`
}

type d2aStep struct {
	ID          string   `json:"id"`
	Gate        bool     `json:"gate,omitempty"`
	OnFail      string   `json:"on_fail,omitempty"`
	WallMinutes int      `json:"wall_minutes,omitempty"`
	ToolMinutes int      `json:"tool_minutes,omitempty"`
	Waivable    bool     `json:"waivable,omitempty"`
	Skippable   bool     `json:"skippable,omitempty"`
	RewindOnly  bool     `json:"rewind_only,omitempty"`
	WrapAttrs   []string `json:"wrap_attrs,omitempty"`
}

type d2aScenario struct {
	Name     string      `json:"name"`
	Workflow d2aWorkflow `json:"workflow"`
	// Skips is written to runtime-state/skipped-steps.json before the driver loads.
	Skips []string `json:"skips,omitempty"`
	// InitialExec is written to runtime-state/execution.json before the driver loads.
	InitialExec     string  `json:"initial_exec,omitempty"`
	SpawnN          int64   `json:"spawn_n,omitempty"`
	MaxStepFailures int     `json:"max_step_failures,omitempty"`
	ToolMs          int64   `json:"tool_ms,omitempty"`
	StepTimeoutMs   int64   `json:"step_timeout_ms,omitempty"`
	Ops             []d2aOp `json:"ops"`
	// outputs
	NewErr string   `json:"new_err,omitempty"`
	Out    []d2aOut `json:"out"`
}

type d2aOp struct {
	// Op: "transition", "cands" (the dispatch's candidate map; null clears),
	// "parked" (the open ask the last refresh read; null clears),
	// "break_persist" (runtime-state/ becomes a file: every write fails).
	Op     string              `json:"op"`
	Req    *d2aReq             `json:"req,omitempty"`
	Cands  map[string][]string `json:"cands,omitempty"`
	Parked *capsule.AskLine    `json:"parked,omitempty"`
}

type d2aReq struct {
	Kind         string            `json:"kind"`
	Step         string            `json:"step,omitempty"`
	Model        string            `json:"model,omitempty"`
	Effort       string            `json:"effort,omitempty"`
	Candidate    string            `json:"candidate,omitempty"`
	Status       string            `json:"status,omitempty"`
	Reason       string            `json:"reason,omitempty"`
	Params       map[string]string `json:"params,omitempty"`
	WallMs       int64             `json:"wall_ms,omitempty"`
	BookWall     bool              `json:"book_wall,omitempty"`
	TreeHash     string            `json:"tree_hash,omitempty"`
	LeaseReentry string            `json:"lease_reentry,omitempty"`
	SpawnN       int64             `json:"spawn_n"`
	StartHeads   map[string]string `json:"start_heads,omitempty"`
	Result       *d2aResult        `json:"result,omitempty"`
	Failure      *d2aFailure       `json:"failure,omitempty"`
	OwnerMessage *capsule.AskLine  `json:"owner_message,omitempty"`
	OwnerRewind  *d2aRewind        `json:"owner_rewind,omitempty"`
}

type d2aResult struct {
	WIID    string         `json:"wi_id,omitempty"`
	StepID  string         `json:"step_id,omitempty"`
	SpawnN  int64          `json:"spawn_n"`
	Outcome string         `json:"outcome"`
	Output  string         `json:"output,omitempty"`
	Blocker map[string]any `json:"blocker,omitempty"`
	Intent  *d2aIntent     `json:"intent,omitempty"`
	Handoff *d2aHandoff    `json:"handoff,omitempty"`
}

type d2aIntent struct {
	Kind    string `json:"kind"`
	ReplyAt string `json:"reply_at,omitempty"`
	To      string `json:"to,omitempty"`
	Reason  string `json:"reason,omitempty"`
}

type d2aHandoff struct {
	Reason   string `json:"reason,omitempty"`
	PerOwner string `json:"per_owner,omitempty"`
}

type d2aFailure struct {
	Cause        string `json:"cause,omitempty"`
	Detail       string `json:"detail,omitempty"`
	ExitCode     int    `json:"exit_code,omitempty"`
	ClassifiedBy string `json:"classified_by,omitempty"`
	ErrorText    string `json:"error_text,omitempty"`
	WallMs       int64  `json:"wall_ms,omitempty"`
	BackoffMs    int64  `json:"backoff_ms,omitempty"`
	TreeHash     string `json:"tree_hash,omitempty"`
}

type d2aRewind struct {
	To     string `json:"to"`
	Reason string `json:"reason,omitempty"`
	By     string `json:"by,omitempty"`
}

type d2aOut struct {
	Err string `json:"err"`
	// Exec is execution.json after the op ("" = no file); ExecSame marks
	// bytes equal to the previous op's (or the initial file's), Exec then "".
	Exec     string      `json:"exec"`
	ExecSame bool        `json:"exec_same,omitempty"`
	Events   []d2aEvent  `json:"events"`
	SpawnN   int64       `json:"spawn_n"`
	Failure  *d2aFailure `json:"failure,omitempty"`
}

type d2aEvent struct {
	Kind string `json:"kind"`
	Body string `json:"body"`
}

// d2aLog records each event's kind and json.Marshal'ed body.
type d2aLog struct{ events []d2aEvent }

func (l *d2aLog) Append(_ string, kind string, body any) error {
	b, err := json.Marshal(body)
	if err != nil {
		return err
	}
	l.events = append(l.events, d2aEvent{Kind: kind, Body: string(b)})
	return nil
}

func (w d2aWorkflow) graph() *Workflow {
	wf := &Workflow{Name: "d2a", MaxRewinds: w.MaxRewinds}
	if w.Uncounted != nil {
		wf.UncountedRewinds = &workflow.UncountedRewinds{ReasonContains: w.Uncounted.ReasonContains, Max: w.Uncounted.Max}
	}
	if w.LockInterval != nil {
		wf.LockInterval = &workflow.LeaseInterval{Enter: w.LockInterval.Enter, Exit: w.LockInterval.Exit}
	}
	for _, s := range w.Steps {
		spec := StepSpec{ID: s.ID, Gate: s.Gate, WallMinutes: s.WallMinutes, ToolMinutes: s.ToolMinutes, Waivable: s.Waivable,
			Skippable: s.Skippable, RewindOnly: s.RewindOnly, WrapAttrs: s.WrapAttrs}
		if s.OnFail != "" {
			spec.OnFail = &OnFail{Target: s.OnFail}
		}
		wf.Steps = append(wf.Steps, spec)
	}
	return wf
}

func (r *d2aReq) request() TransitionRequest {
	req := TransitionRequest{
		Kind: TransitionKind(r.Kind), StepID: r.Step, Model: r.Model, Effort: r.Effort, Candidate: r.Candidate,
		Status: r.Status, Reason: r.Reason, Params: r.Params, WallMs: r.WallMs, BookWall: r.BookWall,
		TreeHash: r.TreeHash, LeaseReentry: r.LeaseReentry, SpawnN: r.SpawnN, StartHeads: r.StartHeads,
		OwnerMessage: r.OwnerMessage,
	}
	if r.OwnerRewind != nil {
		req.OwnerRewind = &capsule.OwnerRewindRequest{To: r.OwnerRewind.To, Reason: r.OwnerRewind.Reason, By: r.OwnerRewind.By}
	}
	if x := r.Result; x != nil {
		res := &StepResult{WIID: x.WIID, StepID: x.StepID, SpawnN: x.SpawnN, Outcome: Outcome(x.Outcome), Blocker: x.Blocker}
		if x.Output != "" {
			res.Output = json.RawMessage(x.Output)
		}
		if x.Intent != nil {
			res.Intent = &StepIntent{Kind: x.Intent.Kind, ReplyAt: x.Intent.ReplyAt, To: x.Intent.To, Reason: x.Intent.Reason}
		}
		if x.Handoff != nil {
			res.Handoff = &stepcall.Handoff{Status: "fail", Reason: x.Handoff.Reason, PerOwner: x.Handoff.PerOwner}
		}
		req.Result = res
	}
	if f := r.Failure; f != nil {
		req.Failure = &StepFailure{Cause: f.Cause, Detail: f.Detail, ExitCode: f.ExitCode, ClassifiedBy: f.ClassifiedBy,
			ErrorText: f.ErrorText, WallMs: f.WallMs, TreeHash: f.TreeHash}
	}
	return req
}

// run plays one scenario and fills its outputs.
func (sc *d2aScenario) run(t *testing.T) {
	t.Helper()
	dir := t.TempDir()
	execPath := filepath.Join(dir, capsule.ExecutionJSON)
	if err := os.MkdirAll(filepath.Dir(execPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if sc.Skips != nil {
		raw, _ := json.Marshal(sc.Skips)
		if err := os.WriteFile(filepath.Join(dir, capsule.SkippedStepsJSON), raw, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if sc.InitialExec != "" {
		if err := os.WriteFile(execPath, []byte(sc.InitialExec), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	start, _ := time.Parse(time.RFC3339Nano, d2aClockStart)
	clk := start
	log := &d2aLog{}
	d, err := New(Config{
		WI:              WIInfo{ID: d2aWI, CapsuleDir: dir, BundleName: "d2a"},
		ExecPath:        execPath,
		Workflow:        sc.Workflow.graph(),
		Spawner:         &fakeSpawner{},
		Log:             log,
		Now:             func() time.Time { clk = clk.Add(d2aClockStep); return clk },
		SpawnN:          sc.SpawnN,
		MaxStepFailures: sc.MaxStepFailures,
		Limits: supervise.Defaults{
			Tool:        time.Duration(sc.ToolMs) * time.Millisecond,
			StepTimeout: time.Duration(sc.StepTimeoutMs) * time.Millisecond,
		},
	})
	if err != nil {
		sc.NewErr = strings.ReplaceAll(err.Error(), dir, "<capsule>")
		sc.Out = nil
		return
	}
	sc.Out = make([]d2aOut, 0, len(sc.Ops))
	prev := sc.InitialExec
	for _, op := range sc.Ops {
		log.events = nil
		var out d2aOut
		var req TransitionRequest
		switch op.Op {
		case "transition":
			req = op.Req.request()
			if err := d.transition(req); err != nil {
				out.Err = strings.ReplaceAll(err.Error(), dir, "<capsule>")
			}
			if f := req.Failure; f != nil {
				out.Failure = &d2aFailure{Cause: f.Cause, Detail: f.Detail, BackoffMs: f.Backoff.Milliseconds()}
			}
		case "cands":
			d.mu.Lock()
			d.cands = op.Cands
			d.mu.Unlock()
		case "parked":
			d.mu.Lock()
			d.parked = op.Parked
			d.mu.Unlock()
		case "break_persist":
			rs := filepath.Dir(execPath)
			if err := os.Rename(rs, rs+".moved"); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(rs, []byte("not a directory\n"), 0o644); err != nil {
				t.Fatal(err)
			}
		default:
			t.Fatalf("%s: unknown op %q", sc.Name, op.Op)
		}
		if raw, err := os.ReadFile(execPath); err == nil {
			out.Exec = string(raw)
		}
		if out.Exec == prev {
			out.ExecSame, out.Exec = true, ""
		} else {
			prev = out.Exec
		}
		out.Events = append([]d2aEvent{}, log.events...)
		out.SpawnN = d.SpawnN()
		sc.Out = append(sc.Out, out)
	}
}

// --- scenario builders ---------------------------------------------------

func d2aT(kind string, n int64) *d2aReq { return &d2aReq{Kind: kind, SpawnN: n} }

func d2aTr(r *d2aReq) d2aOp { return d2aOp{Op: "transition", Req: r} }

func d2aInit() d2aOp { return d2aTr(d2aT("init", 0)) }

func d2aStart(step string, n int64, cand string) d2aOp {
	r := d2aT("step_start", n)
	r.Step, r.Candidate = step, cand
	if cand != "" {
		r.Model = cand[len("pi:"):]
	}
	return d2aTr(r)
}

func d2aResultOp(step string, n int64, res *d2aResult) *d2aReq {
	r := d2aT("step_result", n)
	r.Step = step
	if res.StepID == "" {
		res.StepID = step
	}
	if res.WIID == "" {
		res.WIID = d2aWI
	}
	r.Result = res
	return r
}

func d2aDone(step string, n int64, wall int64) d2aOp {
	r := d2aResultOp(step, n, &d2aResult{SpawnN: n, Outcome: "completed", Output: "{}"})
	r.WallMs = wall
	return d2aTr(r)
}

func d2aFail(step string, n int64, failReason string, h *d2aHandoff) d2aOp {
	out, _ := json.Marshal(map[string]any{"verdict": "fail", "fail_reason": failReason})
	return d2aTr(d2aResultOp(step, n, &d2aResult{SpawnN: n, Outcome: "gate_failed", Output: string(out), Handoff: h}))
}

func d2aMsg(step string, n int64, text, by string) *capsule.AskLine {
	return &capsule.AskLine{At: "2026-09-20T07:59:00.5Z", Step: step, Spawn: n, Kind: capsule.AskKindMessage, Text: text, By: by}
}

func d2aIntentOp(step string, n int64, kind, to, reason string, msg *capsule.AskLine, outcome string) d2aOp {
	r := d2aResultOp(step, n, &d2aResult{SpawnN: n, Outcome: outcome, Output: "{}",
		Intent: &d2aIntent{Kind: kind, ReplyAt: "2026-09-20T07:59:00.5Z", To: to, Reason: reason}})
	r.OwnerMessage = msg
	return d2aTr(r)
}

func d2aFailed(step string, n int64, cause, detail string, wall int64) d2aOp {
	r := d2aT("step_failed", n)
	r.Step = step
	r.Failure = &d2aFailure{Cause: cause, Detail: detail, WallMs: wall}
	return d2aTr(r)
}

func d2aKind(kind, step string, n int64) d2aOp {
	r := d2aT(kind, n)
	r.Step = step
	return d2aTr(r)
}

func d2aSteps(ids ...string) []d2aStep {
	out := make([]d2aStep, 0, len(ids))
	for _, id := range ids {
		out = append(out, d2aStep{ID: id})
	}
	return out
}

// d2aScenarios is the vector set: every transition kind and every branch of
// its apply, the refusals (fence, validation, terminal, blocked), the
// persist failure, and the load of an existing execution.json.
func d2aScenarios() []d2aScenario {
	var all []d2aScenario

	// linear: the success path, params and start heads, the by-value
	// request (a result whose request names no step), terminal refusals.
	{
		b := d2aStart("b", 2, "pi:m1")
		b.Req.Effort, b.Req.Params, b.Req.StartHeads = "high", map[string]string{"y": "2", "x": "<1>"}, map[string]string{"repo1": "abc", "repo0": "def"}
		noStep := d2aResultOp("b", 2, &d2aResult{SpawnN: 2, Outcome: "completed"})
		noStep.Step = ""
		term := d2aT("terminal", 3)
		term.Status, term.Reason = StatusCompleted, "all done"
		term2 := d2aT("terminal", 3)
		term2.Status = StatusFailedGate
		blocked := d2aKind("blocked", "a", 3)
		blocked.Req.Reason = "late"
		all = append(all, d2aScenario{Name: "linear", Workflow: d2aWorkflow{Steps: d2aSteps("a", "b", "c")}, Ops: []d2aOp{
			d2aInit(), d2aStart("a", 1, "pi:m1"), d2aDone("a", 1, 5000), b, d2aTr(noStep),
			d2aStart("c", 3, "pi:m2"), d2aDone("c", 3, 0), d2aTr(term), d2aTr(term2), d2aStart("a", 4, ""), blocked,
			d2aDone("c", 3, 0),
		}})
	}

	// refusals: the fence and every validation before mutation.
	{
		stale := d2aResultOp("a", 2, &d2aResult{SpawnN: 1, Outcome: "completed"})
		other := d2aResultOp("a", 2, &d2aResult{SpawnN: 2, StepID: "b", Outcome: "completed"})
		wi := d2aResultOp("a", 2, &d2aResult{SpawnN: 2, WIID: "wi_other", Outcome: "completed"})
		bogus := d2aResultOp("a", 2, &d2aResult{SpawnN: 2, Outcome: "bogus"})
		notCur := d2aResultOp("b", 2, &d2aResult{SpawnN: 2, Outcome: "completed"})
		noRes := d2aT("step_result", 2)
		noRes.Step = "a"
		running := d2aT("terminal", 2)
		running.Status = "running"
		complete := d2aT("terminal", 2)
		complete.Status = StatusCompleted
		all = append(all, d2aScenario{Name: "refusals", Workflow: d2aWorkflow{Steps: []d2aStep{{ID: "a"}, {ID: "b", Gate: true, OnFail: "a"}}}, Ops: []d2aOp{
			d2aInit(), d2aStart("a", 2, ""), d2aStart("zz", 1, ""), d2aStart("a", 1, "pi:m1"), d2aStart("a", 2, "pi:m1"),
			d2aTr(stale), d2aTr(other), d2aTr(wi), d2aTr(bogus), d2aTr(notCur), d2aTr(noRes),
			d2aDone("a", 2, 0), d2aDone("a", 2, 0), d2aInit(), d2aTr(d2aT("init", 2)), d2aKind("bogus", "", 2),
			d2aTr(running), d2aTr(complete), d2aKind("step_failed", "a", 2), d2aFailed("b", 2, FailExitOther, "x", 0),
			d2aKind("unblock", "", 2), d2aKind("lease_reentry", "a", 2), d2aKind("step_skipped", "a", 2),
			d2aKind("epic_resume", "", 2), d2aKind("interrupted", "", 2), d2aKind("claim_reentry", "", 2),
		}})
	}

	// gate-rewind: two charged rewinds, the resume re-entry, the gate's
	// closed round, the rewind reason, a candidate change at the gate.
	{
		wf := d2aWorkflow{MaxRewinds: 2, Steps: []d2aStep{{ID: "build"}, {ID: "test"}, {ID: "review", Gate: true, OnFail: "build"}, {ID: "deliver"}}}
		f1 := d2aFail("review", 3, "tests missing <x> & y", &d2aHandoff{Reason: "  first line ghp_0123456789abcdefghijklmnopqrstuvwxyzAB\nsecond line  "})
		f1.Req.WallMs = 2000
		term := d2aT("terminal", 10)
		term.Status = StatusCompleted
		all = append(all, d2aScenario{Name: "gate-rewind", Workflow: wf, Ops: []d2aOp{
			d2aInit(), d2aStart("build", 1, "pi:m1"), d2aDone("build", 1, 1000), d2aStart("test", 2, "pi:m1"), d2aDone("test", 2, 0),
			d2aStart("review", 3, "pi:r1"), f1,
			d2aStart("build", 4, "pi:m1"), d2aDone("build", 4, 0), d2aStart("test", 5, "pi:m2"), d2aDone("test", 5, 0),
			d2aStart("review", 6, "pi:r2"), d2aFail("review", 6, "y", nil),
			d2aStart("build", 7, "pi:m1"), d2aDone("build", 7, 0), d2aStart("test", 8, "pi:m2"), d2aDone("test", 8, 0),
			d2aStart("review", 9, "pi:r2"), d2aDone("review", 9, 0), d2aStart("deliver", 10, "pi:m1"), d2aDone("deliver", 10, 0),
			d2aTr(term),
		}})
	}

	// gate-terminal: a gate without on_fail ends the workflow failed_gate.
	all = append(all, d2aScenario{Name: "gate-terminal", Workflow: d2aWorkflow{Steps: []d2aStep{{ID: "a"}, {ID: "g", Gate: true}}}, Ops: []d2aOp{
		d2aInit(), d2aStart("a", 1, ""), d2aDone("a", 1, 0), d2aStart("g", 2, ""), d2aFail("g", 2, "bad", &d2aHandoff{Reason: "r"}),
		d2aKind("unblock", "", 2), d2aStart("g", 3, ""), d2aKind("claim_reentry", "", 2),
	}})

	// gate-classes: the uncounted class, the owner's FAIL, a charged one.
	all = append(all, d2aScenario{Name: "gate-classes", Workflow: d2aWorkflow{MaxRewinds: 1,
		Uncounted: &d2aUncounted{ReasonContains: "flaky:", Max: 1},
		Steps:     []d2aStep{{ID: "a"}, {ID: "g", Gate: true, OnFail: "a"}}}, Ops: []d2aOp{
		d2aInit(), d2aStart("a", 1, ""), d2aDone("a", 1, 0), d2aStart("g", 2, ""), d2aFail("g", 2, "flaky: net reset", nil),
		d2aStart("a", 3, ""), d2aDone("a", 3, 0), d2aStart("g", 4, ""), d2aFail("g", 4, "nope", &d2aHandoff{Reason: "owner says", PerOwner: "2026-09-20T07:59:00.5Z"}),
		d2aStart("a", 5, ""), d2aDone("a", 5, 0), d2aStart("g", 6, ""), d2aFail("g", 6, "real", nil),
	}})

	// incomplete: the park, the stale result, the unblock, the blank
	// reason, the driver's own block naming the next step.
	{
		inc := func(n int64, reason string) d2aOp {
			r := d2aResultOp("a", n, &d2aResult{SpawnN: n, Outcome: "incomplete",
				Blocker: map[string]any{"reason": reason, "evidence": "log.txt", "required_action": "add creds"}})
			r.WallMs = 300
			return d2aTr(r)
		}
		blk := d2aKind("blocked", "b", 3)
		blk.Req.Reason = "compose failed: no list"
		all = append(all, d2aScenario{Name: "incomplete", Workflow: d2aWorkflow{Steps: d2aSteps("a", "b")}, Ops: []d2aOp{
			d2aInit(), d2aStart("a", 1, "pi:m1"), inc(1, "need creds"), inc(1, "again"), d2aStart("b", 2, ""),
			d2aKind("unblock", "", 1), d2aStart("a", 2, "pi:m1"), inc(2, "  "), d2aKind("unblock", "", 2), d2aKind("unblock", "", 2),
			d2aStart("a", 3, "pi:m1"), d2aDone("a", 3, 0), blk, d2aKind("unblock", "", 3), d2aStart("b", 4, ""), d2aDone("b", 4, 0),
		}})
	}

	// intents: retry, a refused intent that leaks its in-memory mutation
	// into the next write (Go's order), rewind, refusals, cancel.
	{
		msg := d2aMsg("b", 2, "please redo", "alice")
		noMsg := d2aIntentOp("b", 3, IntentRewind, "a", "go back", nil, "intent")
		noMsg.Req.WallMs = 700
		// astral runes: a rune count and a UTF-16 count differ (clipRunes cuts runes)
		long := strings.Repeat("😀长", 1001)
		all = append(all, d2aScenario{Name: "intents", Workflow: d2aWorkflow{Steps: d2aSteps("a", "b", "c")}, Ops: []d2aOp{
			d2aInit(), d2aStart("a", 1, "pi:m1"), d2aDone("a", 1, 0), d2aStart("b", 2, "pi:m1"),
			d2aIntentOp("b", 2, IntentRetry, "b", "redo it", msg, "intent"),
			d2aStart("b", 3, "pi:m1"), noMsg,
			d2aIntentOp("b", 3, IntentRewind, "a", string(long), d2aMsg("b", 3, "send it back", ""), "intent"),
			d2aStart("a", 4, "pi:m1"), d2aDone("a", 4, 0), d2aStart("b", 5, "pi:m1"), d2aDone("b", 5, 0), d2aStart("c", 6, "pi:m1"),
			d2aIntentOp("c", 6, "bogus", "", "?", d2aMsg("c", 6, "hm", "bob"), "intent"),
			d2aIntentOp("c", 6, IntentRewind, "c", "self", d2aMsg("c", 6, "hm", "bob"), "intent"),
			d2aIntentOp("c", 6, IntentRewind, "zz", "nowhere", d2aMsg("c", 6, "hm", "bob"), "intent"),
			d2aIntentOp("c", 6, IntentCancel, "", "they want to stop", d2aMsg("c", 6, "stop <now> & here", "bob"), "intent"),
			d2aKind("unblock", "", 6),
		}})
	}

	// waive: a waived gate is accepted; malformed waives are refused.
	all = append(all, d2aScenario{Name: "waive", Workflow: d2aWorkflow{Steps: []d2aStep{{ID: "a"}, {ID: "g", Gate: true, OnFail: "a", Waivable: true}, {ID: "d"}}}, Ops: []d2aOp{
		d2aInit(), d2aStart("a", 1, ""), d2aDone("a", 1, 0), d2aStart("g", 2, "pi:m1"),
		d2aIntentOp("g", 2, IntentWaive, "", "owner accepts", nil, "gate_failed"),
		d2aIntentOp("g", 2, IntentRetry, "", "owner accepts", d2aMsg("g", 2, "ok", "carol"), "gate_failed"),
		d2aIntentOp("g", 2, IntentWaive, "", "owner accepts", d2aMsg("g", 2, "ok", "carol"), "gate_failed"),
		d2aStart("d", 3, ""), d2aDone("d", 3, 0),
	}})

	// waive-last: the last agent step's waiver re-runs it in place.
	all = append(all, d2aScenario{Name: "waive-last", Workflow: d2aWorkflow{Steps: []d2aStep{{ID: "a"}, {ID: "g", Gate: true, OnFail: "a", Waivable: true}}}, Ops: []d2aOp{
		d2aInit(), d2aStart("a", 1, ""), d2aDone("a", 1, 0), d2aStart("g", 2, "pi:m1"),
		d2aIntentOp("g", 2, IntentWaive, "", "ship it", d2aMsg("g", 2, "waive", ""), "gate_failed"),
		d2aStart("g", 3, "pi:m1"), d2aDone("g", 3, 0),
	}})

	// step-failed: the death-cause table over one step.
	{
		ratelimit := d2aFailed("a", 3, FailRateLimited, "429", 100)
		ratelimit.Req.Failure.ClassifiedBy, ratelimit.Req.Failure.ErrorText, ratelimit.Req.Failure.TreeHash = "builtin", "HTTP 429 <slow down>", "th3"
		first := d2aFailed("a", 1, FailModelError, "boom", 1500)
		first.Req.Failure.ExitCode = 1
		all = append(all, d2aScenario{Name: "step-failed", Workflow: d2aWorkflow{Steps: []d2aStep{{ID: "a", WallMinutes: 10, ToolMinutes: 5}, {ID: "b"}}}, Ops: []d2aOp{
			d2aInit(), {Op: "cands", Cands: map[string][]string{"a": {"pi:m1", "pi:m2"}}}, d2aStart("a", 1, "pi:m1"), first,
			d2aStart("a", 2, "pi:m2"), d2aFailed("a", 2, FailModelHung, "hung", 0), d2aFailed("a", 2, FailExitOther, "blocked now", 0),
			d2aKind("unblock", "", 2), d2aStart("a", 3, "pi:m2"), ratelimit,
			d2aStart("a", 4, "pi:m2"), d2aFailed("a", 4, FailUpstreamTransient, "eof", 0),
			d2aStart("a", 5, "pi:m2"), d2aFailed("a", 5, FailEndedWithoutResult, "no handoff", 0),
			d2aStart("a", 6, "pi:m2"), d2aFailed("a", 6, FailRateLimited, "429", 0),
			d2aStart("a", 7, "pi:m2"), d2aFailed("a", 7, FailEndedWithoutResult, "no handoff", 0),
			d2aStart("a", 8, "pi:m2"), d2aFailed("a", 8, FailEndedWithoutResult, "no handoff", 0),
			d2aKind("unblock", "", 8), d2aStart("a", 9, "pi:m2"), d2aFailed("a", 9, FailToolHung, "tool", 0),
			d2aStart("a", 10, "pi:m2"), d2aFailed("a", 10, FailStepTimeoutLongTask, "long", 0),
			d2aKind("unblock", "", 10), d2aStart("a", 11, "pi:m2"), d2aFailed("a", 11, FailStepTimeoutSlowModel, "slow", 0),
			{Op: "cands", Cands: map[string][]string{"a": {"pi:m1", "pi:m2", "pi:m3"}}},
			d2aKind("unblock", "", 11), d2aStart("a", 12, "pi:m3"), d2aFailed("a", 12, FailStepTimeoutSlowModel, "slow again", 0),
			d2aStart("a", 13, "pi:m3"), d2aFailed("a", 13, FailExitOther, "crash", 0),
			d2aStart("a", 14, "pi:m3"), d2aFailed("a", 14, FailHarnessSilent, "silent", 0),
			{Op: "cands"}, d2aKind("unblock", "", 14), d2aStart("a", 15, ""), d2aFailed("a", 15, FailExitModel, "401", 0),
			d2aKind("unblock", "", 15), d2aStart("a", 16, "pi:m9"), d2aFailed("a", 16, FailExitHost, "enospc", 0),
			d2aStart("a", 17, "pi:x"), d2aFailed("a", 16, FailExitHost, "stale", 0),
		}})
	}

	// step-failed-limits: a lower failure bound and other global limits.
	all = append(all, d2aScenario{Name: "step-failed-limits", MaxStepFailures: 2, ToolMs: 60_000, StepTimeoutMs: 120_000,
		Workflow: d2aWorkflow{Steps: []d2aStep{{ID: "a", WallMinutes: 1}}}, Ops: []d2aOp{
			d2aInit(), d2aStart("a", 1, ""), d2aFailed("a", 1, FailToolHung, "t", 0), d2aStart("a", 2, ""),
			d2aFailed("a", 2, FailEndedWithoutResult, "e", 0), d2aStart("a", 3, ""), d2aFailed("a", 3, FailEndedWithoutResult, "e", 0),
		}})

	// interrupted: the audit-only archive, the wall booking, the claim
	// re-entry, the open ask that settles a dispatch.
	{
		i1 := d2aKind("interrupted", "", 1)
		i1.Req.Reason, i1.Req.BookWall, i1.Req.TreeHash = FailDriverRelaunch, true, "t1"
		i2 := d2aKind("interrupted", "", 1)
		i2.Req.Reason, i2.Req.BookWall = FailDaemonRestart, true
		i3 := d2aKind("interrupted", "", 1)
		i3.Req.Reason = "operator pause"
		ask := &capsule.AskLine{At: "2026-09-20T08:00:09Z", Step: "a", Spawn: 1, Kind: capsule.AskKindAsk, Text: "which?"}
		all = append(all, d2aScenario{Name: "interrupted", Workflow: d2aWorkflow{Steps: d2aSteps("a", "b")}, Ops: []d2aOp{
			d2aInit(), d2aStart("a", 1, "pi:m1"), i1, i2, d2aKind("claim_reentry", "", 1), i2,
			{Op: "parked", Parked: ask}, i3, d2aKind("claim_reentry", "", 1), {Op: "parked"}, i3,
			d2aDone("a", 1, 10), i3,
		}})
	}

	// skips: a skippable step, a rewind_only step before and after a
	// rewind covers it.
	{
		term := d2aT("terminal", 5)
		term.Status = StatusCompleted
		blk := d2aKind("blocked", "", 5)
		blk.Req.Reason = "parked"
		all = append(all, d2aScenario{Name: "skips", Skips: []string{"b", "zz"},
			Workflow: d2aWorkflow{Steps: []d2aStep{{ID: "a", WrapAttrs: []string{"w0"}}, {ID: "b", Skippable: true, WrapAttrs: []string{"w1"}}, {ID: "c", RewindOnly: true}, {ID: "d", Gate: true, OnFail: "a"}}},
			Ops: []d2aOp{
				d2aInit(), d2aStart("a", 1, ""), d2aDone("a", 1, 0), d2aKind("step_skipped", "b", 1), d2aKind("step_skipped", "b", 1),
				d2aKind("step_skipped", "c", 1), d2aKind("step_skipped", "a", 1), d2aStart("d", 2, ""), d2aFail("d", 2, "redo", nil),
				d2aStart("a", 3, ""), d2aDone("a", 3, 0), d2aKind("step_skipped", "b", 3), d2aKind("step_skipped", "c", 3),
				d2aStart("c", 4, ""), d2aDone("c", 4, 0), d2aStart("d", 5, ""), d2aDone("d", 5, 0), d2aTr(term), blk,
			}})
	}

	// lease: the landing interval's re-entry and its persisted mark.
	{
		mark := d2aKind("lease_mark", "", 3)
		mark.Req.LeaseReentry = "b"
		all = append(all, d2aScenario{Name: "lease", Workflow: d2aWorkflow{LockInterval: &d2aInterval{Enter: "b", Exit: "c"}, Steps: d2aSteps("a", "b", "c", "d")}, Ops: []d2aOp{
			d2aInit(), d2aStart("a", 1, ""), d2aDone("a", 1, 0), d2aStart("b", 2, "pi:m1"), d2aDone("b", 2, 0), d2aStart("c", 3, "pi:m1"),
			mark, d2aKind("lease_reentry", "c", 3), d2aKind("lease_reentry", "a", 3), d2aKind("lease_reentry", "d", 3),
			d2aStart("b", 4, "pi:m1"), d2aKind("lease_mark", "", 4),
		}})
	}

	// epic: the resume marker as an owner rewind (no events: emitLocked
	// returns for the kind), a stale marker, the blocked work item.
	{
		er := func(n int64, to string) d2aOp {
			r := d2aT("epic_resume", n)
			r.OwnerRewind = &d2aRewind{To: to, Reason: "children changed: c1 failed", By: "daemon"}
			return d2aTr(r)
		}
		blk := d2aKind("blocked", "review", 4)
		blk.Req.Reason = "children changed"
		all = append(all, d2aScenario{Name: "epic", Workflow: d2aWorkflow{Steps: d2aSteps("plan", "impl", "review", "merge")}, Ops: []d2aOp{
			d2aInit(), d2aStart("plan", 1, ""), d2aDone("plan", 1, 0), d2aStart("impl", 2, ""), d2aDone("impl", 2, 0),
			d2aStart("review", 3, ""), er(3, "impl"), er(3, "merge"), d2aStart("impl", 4, ""), d2aDone("impl", 4, 0),
			blk, er(4, "plan"),
		}})
	}

	// candidate-switch: the start write names the death a pending advance
	// owes, else a config change.
	all = append(all, d2aScenario{Name: "candidate-switch", Workflow: d2aWorkflow{Steps: d2aSteps("a")}, Ops: []d2aOp{
		d2aInit(), d2aStart("a", 1, "pi:m1"), d2aFailed("a", 1, FailModelError, "e", 0), d2aKind("unblock", "", 1),
		d2aStart("a", 2, "pi:m9"), d2aFailed("a", 2, FailExitOther, "x", 0), d2aStart("a", 3, "pi:x"),
	}})

	// load: an existing execution.json (normalized: a missing step ensured,
	// a null one kept, a raw result compacted and escaped, unknown fields
	// dropped) and the spawn seed taken from the current dispatch.
	all = append(all, d2aScenario{Name: "load", SpawnN: 2, Workflow: d2aWorkflow{Steps: d2aSteps("a", "b", "c")},
		InitialExec: `{"capsule_id":"cap_wi_d2a","work_item_id":"wi_d2a","current_step":"a","workflow_status":"blocked","blocked_reason":"why","cancel_requested":{"question_id":"q","answer":"no"},"unknown":1,"version":7,
"steps":{"a":{"status":"in_progress","dispatch":4,"candidate":"pi:m1","step_started_at":"2026-09-20T07:00:00.120Z","round":2,"budget_consumed":{"wall_ms":5},"attempts":[{"cause":"gate_fail_rewind","attempt_seq":3,"started_at":"x","result":{ "z" : [1, 2.50, "<&>"], "a":null }}]},"c":null},
"rewind_stats":{"count":1,"rewinds":[{"gate":"b","to_step":"a","class":"charged"}]},"budget_consumed":{"wall_ms":5},"updated_at":"2026-09-20T07:00:00Z"}`,
		Ops: []d2aOp{d2aInit(), d2aKind("unblock", "", 4), d2aStart("a", 5, "pi:m1"), d2aDone("a", 5, 1), d2aStart("b", 6, ""), d2aDone("b", 6, 0), d2aStart("c", 7, "")}})

	all = append(all, d2aScenario{Name: "load-removed-step", Workflow: d2aWorkflow{Steps: d2aSteps("a")},
		InitialExec: `{"steps":{"a":{"status":"done"},"zz":{"status":"done"},"b\"q":{"status":"done"}}}`, Ops: []d2aOp{d2aInit()}})

	// persist: a failed write fails the driver; every later write answers it.
	all = append(all, d2aScenario{Name: "persist", Workflow: d2aWorkflow{Steps: d2aSteps("a", "b")}, Ops: []d2aOp{
		d2aInit(), d2aStart("a", 1, ""), {Op: "break_persist"}, d2aDone("a", 1, 0), d2aDone("a", 1, 0), d2aStart("b", 2, ""), d2aStart("b", 3, ""),
	}})

	// gate-target: a rewind whose target is itself a gate resets its
	// candidate (a gate never resumes); a non-gate target keeps it.
	all = append(all, d2aScenario{Name: "gate-target", Workflow: d2aWorkflow{Steps: []d2aStep{{ID: "a"}, {ID: "g1", Gate: true, OnFail: "a"}, {ID: "g2", Gate: true, OnFail: "g1"}}}, Ops: []d2aOp{
		d2aInit(), d2aStart("a", 1, "pi:m1"), d2aDone("a", 1, 0), d2aStart("g1", 2, "pi:g"), d2aDone("g1", 2, 0),
		d2aStart("g2", 3, "pi:h"), d2aFail("g2", 3, "again", &d2aHandoff{Reason: strings.Repeat("😀", 250)}),
		d2aStart("g1", 4, "pi:g"), d2aFail("g1", 4, "no", nil), d2aStart("a", 5, "pi:m1"),
	}})

	// slow-model: S3 — a second slow-model blame since the timeout ledger's
	// reset is archived as the long task it is; a switch the death decided
	// is the anchor (a later list change is a config change, not a death's).
	all = append(all, d2aScenario{Name: "slow-model", Workflow: d2aWorkflow{Steps: []d2aStep{{ID: "a", WallMinutes: 40}}}, Ops: []d2aOp{
		d2aInit(), {Op: "cands", Cands: map[string][]string{"a": {"pi:m1", "pi:m2", "pi:m3"}}},
		d2aStart("a", 1, "pi:m1"), d2aFailed("a", 1, FailStepTimeoutSlowModel, "slow", 1000),
		d2aStart("a", 2, "pi:m2"), d2aFailed("a", 2, FailStepTimeoutSlowModel, "slow again", 1000),
		d2aStart("a", 3, "pi:m2"), d2aFailed("a", 3, FailModelError, "boom", 0),
		{Op: "cands", Cands: map[string][]string{"a": {"pi:m0", "pi:m3", "pi:m4"}}},
		d2aStart("a", 4, "pi:m4"), d2aFailed("a", 4, FailModelHung, "hung", 0),
		d2aStart("a", 5, "pi:m4"),
	}})

	// parked-elsewhere: an open ask of another dispatch never settles the
	// current one (the interruption archives).
	{
		i := d2aKind("interrupted", "", 1)
		i.Req.Reason = FailDriverRelaunch
		all = append(all, d2aScenario{Name: "parked-elsewhere", Workflow: d2aWorkflow{Steps: d2aSteps("a")}, Ops: []d2aOp{
			d2aInit(), d2aStart("a", 1, "pi:m1"),
			{Op: "parked", Parked: &capsule.AskLine{At: "2026-09-20T08:00:05Z", Step: "a", Spawn: 9, Kind: capsule.AskKindAsk, Text: "?"}}, i,
			{Op: "parked", Parked: &capsule.AskLine{At: "2026-09-20T08:00:06Z", Step: "b", Spawn: 1, Kind: capsule.AskKindAsk, Text: "?"}}, i,
		}})
	}

	return all
}

func d2aBuild(t *testing.T) []byte {
	t.Helper()
	scs := d2aScenarios()
	// Go runs exactly what the TS side reads: the inputs round-trip first.
	raw, err := json.Marshal(scs)
	if err != nil {
		t.Fatal(err)
	}
	var decoded []d2aScenario
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	for i := range decoded {
		decoded[i].run(t)
	}
	blob, err := json.MarshalIndent(d2aFile{
		Note:        "written by " + d2aRegen + "; replayed by packages/pf-engine/test/driver-state/vectors.test.ts",
		ClockStart:  d2aClockStart,
		ClockStepMs: d2aClockStep.Milliseconds(),
		WI:          d2aWI,
		Scenarios:   decoded,
	}, "", " ")
	if err != nil {
		t.Fatal(err)
	}
	return append(blob, '\n')
}

func TestD2aVectors(t *testing.T) {
	got := d2aBuild(t)
	if os.Getenv("PF_WRITE_D2A_VECTORS") == "1" {
		if err := os.WriteFile(d2aVecPath, got, 0o644); err != nil {
			t.Fatal(err)
		}
		t.Logf("wrote %s (%d bytes)", d2aVecPath, len(got))
		return
	}
	want, err := os.ReadFile(d2aVecPath)
	if errors.Is(err, os.ErrNotExist) {
		t.Fatalf("%s is missing: run %s", d2aVecPath, d2aRegen)
	}
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != string(want) {
		t.Fatalf("%s is stale against the Go driver: run %s", d2aVecPath, d2aRegen)
	}
}

// TestD2aTreeHashProbe answers capsuleTreeHash for the capsule roots the TS
// treehash test built (PF_D2A_TREEHASH_ROOTS, one per line) into the file
// PF_D2A_TREEHASH_OUT, one `<hash>` or `ERR` line per root: the TS hash of
// the same tree must be Go's (a hash one implementation archived is what the
// other's fast path compares against). Without the variables it skips.
func TestD2aTreeHashProbe(t *testing.T) {
	roots, out := os.Getenv("PF_D2A_TREEHASH_ROOTS"), os.Getenv("PF_D2A_TREEHASH_OUT")
	if roots == "" || out == "" {
		t.Skip("PF_D2A_TREEHASH_ROOTS / PF_D2A_TREEHASH_OUT not set (driven by packages/pf-engine/test/driver-state/treehash.test.ts)")
	}
	var b strings.Builder
	for _, root := range strings.Split(strings.TrimSpace(roots), "\n") {
		h, err := capsuleTreeHash(root)
		if err != nil {
			h = "ERR"
		}
		b.WriteString(h + "\n")
	}
	if err := os.WriteFile(out, []byte(b.String()), 0o644); err != nil {
		t.Fatal(err)
	}
}
