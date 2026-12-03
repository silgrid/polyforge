package simulate

// run.go: one scenario's run — the lane staged into a temporary capsule,
// the real driver (driver.New + Run) over the stub step agent below, and
// the timeline its events and the stub's hand-offs make.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/silgrid/polyforge/internal/common/capsule"
	"github.com/silgrid/polyforge/internal/common/workflow"
	"github.com/silgrid/polyforge/internal/polyforge/driver"
	"github.com/silgrid/polyforge/internal/polyforge/stepcall"
	"github.com/silgrid/polyforge/internal/polyforge/supervise"
)

// The bounds of one run (Options' zero values).
const (
	DefaultMaxDispatches = 200
	DefaultTimeout       = 30 * time.Second
)

// The implicit ask of a step a person does (`by: human`).
const (
	humanQuestion = "this step's work is done by a person (by: human)"
	humanAnswer   = "done by a person"
)

// simWI is the temporary capsule's work item id.
const simWI = "wi_simulate"

// Options bound a run.
type Options struct {
	// MaxDispatches caps the step dispatches (0 = DefaultMaxDispatches).
	MaxDispatches int
	// Timeout caps the wall time (0 = DefaultTimeout).
	Timeout time.Duration
}

// Result is one scenario's run (`pf workflows simulate`'s scenario entry).
type Result struct {
	Name       string   `json:"name"`
	File       string   `json:"file"`
	Auto       string   `json:"auto"`
	OK         bool     `json:"ok"`
	Error      string   `json:"error"`
	Final      string   `json:"final"`
	Steps      []string `json:"steps"`
	Asks       int      `json:"asks"`
	Rewinds    int      `json:"rewinds"`
	Timeline   []Event  `json:"timeline"`
	Expect     *Expect  `json:"expect"`
	Mismatches []string `json:"mismatches"`
}

// Event is one timeline entry.
type Event struct {
	Seq      int    `json:"seq"`
	Kind     string `json:"kind"`
	Step     string `json:"step"`
	Round    int64  `json:"round,omitempty"`
	Resume   *bool  `json:"resume,omitempty"`
	Status   string `json:"status,omitempty"`
	Summary  string `json:"summary,omitempty"`
	PerOwner bool   `json:"per_owner,omitempty"`
	Target   string `json:"target,omitempty"`
	Count    *int64 `json:"count,omitempty"`
	Max      *int   `json:"max,omitempty"`
	Class    string `json:"class,omitempty"`
	Who      string `json:"who,omitempty"`
	Why      string `json:"why,omitempty"`
	Answer   string `json:"answer,omitempty"`
	Action   string `json:"action,omitempty"`
	Reason   string `json:"reason,omitempty"`
}

// The timeline's event kinds.
const (
	KindStepStart     = "step_start"
	KindHandoff       = "handoff"
	KindRewind        = "rewind"
	KindAsk           = "ask"
	KindProtectedStop = "protected_stop"
	KindLandingLock   = "landing_lock"
	KindSkipped       = "skipped"
	KindWrap          = "wrap"
	KindStop          = "stop"
)

// Run runs the scenario sc on the loaded lane (one the loader accepted,
// read over its shared tree lane.Shared): it validates the scenario, then
// stages the lane into a temporary directory removed when it returns.
func Run(ctx context.Context, lane *workflow.Lane, sc *Scenario, opt Options) Result {
	res := Result{Name: sc.Name, File: sc.File, Auto: sc.Auto, Steps: []string{}, Timeline: []Event{}, Expect: sc.Expect, Mismatches: []string{}}
	if problems := sc.Validate(lane); len(problems) > 0 {
		res.Error = "the scenario is invalid: " + strings.Join(problems, "; ")
		return res
	}
	if opt.MaxDispatches <= 0 {
		opt.MaxDispatches = DefaultMaxDispatches
	}
	if opt.Timeout <= 0 {
		opt.Timeout = DefaultTimeout
	}
	tmp, err := os.MkdirTemp("", "pf-simulate-")
	if err != nil {
		res.Error = "the temporary capsule cannot be made: " + err.Error()
		return res
	}
	defer os.RemoveAll(tmp)
	r, err := stage(tmp, lane, sc)
	if err != nil {
		res.Error = "the lane cannot be staged: " + err.Error()
		return res
	}
	r.max = opt.MaxDispatches
	r.run(ctx, opt.Timeout)
	res.Timeline = r.events
	for i := range res.Timeline {
		res.Timeline[i].Seq = i + 1
		switch res.Timeline[i].Kind {
		case KindStepStart:
			res.Steps = append(res.Steps, res.Timeline[i].Step)
		case KindAsk, KindProtectedStop:
			res.Asks++
		case KindRewind:
			res.Rewinds++
		}
	}
	res.Final, res.Error = r.final, r.err
	if res.Error == "" {
		res.Mismatches = judge(sc.Expect, res)
	}
	res.OK = res.Error == "" && len(res.Mismatches) == 0 && res.Final != FinalLimit
	if res.Final == FinalLimit && res.Error == "" {
		res.Error = r.finalReason
	}
	return res
}

// judge answers every way the run differs from what sc expects.
func judge(e *Expect, res Result) []string {
	out := []string{}
	if e == nil {
		return out
	}
	if e.Steps != nil && strings.Join(e.Steps, ",") != strings.Join(res.Steps, ",") {
		out = append(out, fmt.Sprintf("steps: want [%s], got [%s]", strings.Join(e.Steps, " "), strings.Join(res.Steps, " ")))
	}
	if e.Final != "" && e.Final != res.Final {
		out = append(out, fmt.Sprintf("final: want %s, got %s", e.Final, res.Final))
	}
	if e.Asks != nil && *e.Asks != res.Asks {
		out = append(out, fmt.Sprintf("asks: want %d, got %d", *e.Asks, res.Asks))
	}
	if e.Rewinds != nil && *e.Rewinds != res.Rewinds {
		out = append(out, fmt.Sprintf("rewinds: want %d, got %d", *e.Rewinds, res.Rewinds))
	}
	return out
}

// run is one scenario's run state: the temporary capsule, the driver,
// the stub's script cursors and the timeline.
type run struct {
	lane    *workflow.Lane
	wf      *driver.Workflow
	sc      *Scenario
	capsule string
	bundle  string
	max     int

	d      *driver.Driver
	cancel context.CancelFunc

	mu          sync.Mutex
	events      []Event
	cursor      map[string]int
	humanAsked  map[string]bool
	owner       map[string]ownerWord
	pending     map[string]*pendingAsk
	parkPending bool
	reply       *pendingReply
	rewindsSeen int
	wrap        *Event
	dispatches  int
	lastStamp   time.Time
	final       string
	finalStep   string
	finalReason string
	err         string
}

// ownerWord is the owner's reply a step carries out at its next dispatch:
// the word (OwnerWaive, OwnerRewind, OwnerCancel) and the reply's stamp
// its hand-off cites (--per-owner).
type ownerWord struct {
	word, replyAt string
}

// pendingReply is an answered ask's reply, appended once the driver
// parks on the ask (a person answers after the step went idle).
type pendingReply struct {
	line capsule.AskLine
	word string
}

// pendingAsk is one ask a stub dispatch wrote, until the driver noticed it.
type pendingAsk struct {
	step, who, question, answer string
	hasAnswer, protected        bool
	word                        string
	noticed                     chan struct{}
}

// stage lays the temporary capsule out under tmp — the lane copied to
// workflows/<lane> beside a read-only link to its shared tree (the claim's
// snapshot layout), and runtime-state/ holding the scenario's work item,
// skipped steps and step modes — and answers the run over it.
func stage(tmp string, lane *workflow.Lane, sc *Scenario) (*run, error) {
	wfDir := filepath.Join(tmp, capsule.DirWorkflows)
	bundle := filepath.Join(wfDir, lane.Name)
	if err := copyLane(lane.Dir, bundle); err != nil {
		return nil, err
	}
	shared, err := filepath.Abs(lane.Shared)
	if err != nil {
		return nil, err
	}
	if err := os.Symlink(shared, filepath.Join(wfDir, workflow.SharedDir)); err != nil {
		return nil, err
	}
	capsuleDir := filepath.Join(tmp, "capsule")
	if err := os.MkdirAll(filepath.Join(capsuleDir, capsule.DirRuntimeState), 0o755); err != nil {
		return nil, err
	}
	body := sc.WorkItem.Body
	doc := capsule.WorkItemDoc{ID: simWI, Project: "simulate", Goal: sc.WorkItem.Goal, Content: &body, Labels: []string{}, Priority: "normal", BundleName: lane.Name, Attrs: sc.WorkItem.Attrs}
	skips := []string{}
	modes := map[string]string{}
	for _, s := range lane.Steps {
		ps := sc.Project.Steps[s.ID]
		if ps.Skip {
			skips = append(skips, s.ID)
		}
		if ps.By != "" {
			modes[s.ID] = ps.By
		}
	}
	for rel, v := range map[string]any{capsule.WorkItemJSON: doc, capsule.SkippedStepsJSON: skips, capsule.StepModesJSON: modes} {
		blob, err := json.Marshal(v)
		if err != nil {
			return nil, err
		}
		if err := os.WriteFile(filepath.Join(capsuleDir, filepath.FromSlash(rel)), blob, 0o644); err != nil {
			return nil, err
		}
	}
	wf, err := driver.LoadWorkflow(bundle)
	if err != nil {
		return nil, err
	}
	return &run{
		lane: lane, wf: wf, sc: sc, capsule: capsuleDir, bundle: bundle,
		cursor: map[string]int{}, humanAsked: map[string]bool{}, owner: map[string]ownerWord{}, pending: map[string]*pendingAsk{},
	}, nil
}

// copyLane copies the regular files of the lane directory src to dst (a
// symlink is never followed nor copied).
func copyLane(src, dst string) error {
	return filepath.Walk(src, func(p string, info os.FileInfo, werr error) error {
		if werr != nil {
			return werr
		}
		rel, err := filepath.Rel(src, p)
		if err != nil {
			return err
		}
		target := filepath.Join(dst, rel)
		if info.IsDir() {
			return os.MkdirAll(target, 0o755)
		}
		if !info.Mode().IsRegular() {
			return nil
		}
		in, err := os.Open(p)
		if err != nil {
			return err
		}
		defer in.Close()
		out, err := os.Create(target)
		if err != nil {
			return err
		}
		if _, err := io.Copy(out, in); err != nil {
			out.Close()
			return err
		}
		return out.Close()
	})
}

// run drives the workflow to a stop: a terminal or blocked workflow (Run
// returns), an unanswered ask the driver parked on, or a bound.
func (r *run) run(parent context.Context, timeout time.Duration) {
	ctx, cancel := context.WithTimeout(parent, timeout)
	defer cancel()
	r.cancel = cancel
	off := false
	params := map[string]map[string]string{}
	for _, s := range r.lane.Steps {
		if len(s.Params) == 0 {
			continue
		}
		params[s.ID] = map[string]string{}
		for k, v := range s.Params {
			params[s.ID][k] = v
		}
		for k, v := range r.sc.Project.Steps[s.ID].Params {
			params[s.ID][k] = v
		}
	}
	d, err := driver.New(driver.Config{
		WI:             driver.WIInfo{ID: simWI, CapsuleDir: r.capsule, BundleName: r.lane.Name},
		BundleDir:      r.bundle,
		Spawner:        stubSpawner{r},
		Log:            recorder{r},
		Limits:         supervise.Defaults{AskAutoReplyEnabled: &off},
		AskPoll:        2 * time.Millisecond,
		IntervalLeases: leases{},
		Forge:          forge{},
		OwnerWait:      r.ownerWait,
		Params:         func() (map[string]map[string]string, error) { return params, nil },
	})
	if err != nil {
		r.err = "the driver cannot start: " + err.Error()
		return
	}
	r.d = d
	runErr := d.Run(ctx)
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.err != "" {
		return // the run could not go on (its own record failed)
	}
	if r.final == "" && errors.Is(ctx.Err(), context.DeadlineExceeded) {
		r.final, r.finalReason = FinalLimit, fmt.Sprintf("the run did not stop within %s", timeout)
	}
	if r.final != "" {
		r.events = append(r.events, Event{Kind: KindStop, Step: r.finalStep, Status: r.final, Reason: r.finalReason})
		return
	}
	if r.wrap != nil {
		r.events = append(r.events, *r.wrap)
	}
	ex := d.Snapshot()
	switch {
	case ex.WorkflowStatus == capsule.WorkflowStatusCompleted:
		r.final = FinalCompleted
	case ex.WorkflowStatus == capsule.WorkflowStatusFailedGate:
		r.final = FinalFailedGate
	case ex.WorkflowStatus == capsule.WorkflowStatusBlocked && ex.CancelRequested != nil:
		// the daemon's blocked close ends such a work item canceled
		r.final = FinalCancelled
		r.events = append(r.events, Event{Kind: KindWrap, Status: FinalCancelled, Reason: ex.BlockedReason})
	case ex.WorkflowStatus == capsule.WorkflowStatusBlocked:
		r.final = FinalBlocked
		r.events = append(r.events, Event{Kind: KindStop, Step: ex.CurrentStep, Status: FinalBlocked, Reason: ex.BlockedReason})
	default:
		r.err = fmt.Sprintf("the driver stopped with the workflow %s at step %s: %v", ex.WorkflowStatus, ex.CurrentStep, runErr)
	}
}

// stopLocked records the run's stop at a human point or a bound and
// cancels it (r.mu held).
func (r *run) stopLocked(final, step, reason string) {
	if r.final == "" {
		r.final, r.finalStep, r.finalReason = final, step, reason
	}
	r.cancel()
}

// ownerWait is the driver's slot signal: true at a step that awaits the
// owner. Once a stub dispatch ended idle after asking, the next true is
// the plan pass parking on that ask (its landing lock released): an
// answered ask gets its reply now — the way `pf answer` appends it, a
// person answering after the step went idle — and the driver re-plans
// (resuming a gate in place, re-entering the interval at its enter step
// for any other step); an unanswered one stops the run there.
func (r *run) ownerWait(waiting bool) {
	if !waiting {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.parkPending {
		r.stopLocked(FinalAwaitingOwner, r.finalStep, r.finalReason)
		return
	}
	if p := r.reply; p != nil {
		r.reply = nil
		p.line.At = r.stampLocked()
		if err := capsule.AppendAsk(r.capsule, p.line); err != nil {
			r.err = "the owner's reply cannot be recorded: " + err.Error()
			r.cancel()
			return
		}
		if p.word != "" {
			r.owner[p.line.Step] = ownerWord{word: p.word, replyAt: p.line.At}
		}
	}
}

// stamp answers a fresh, strictly increasing RFC 3339 stamp for an asks
// line (the key every reply names).
func (r *run) stamp() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.stampLocked()
}

func (r *run) stampLocked() string {
	now := time.Now().UTC()
	if !now.After(r.lastStamp) {
		now = r.lastStamp.Add(time.Microsecond)
	}
	r.lastStamp = now
	return now.Format(time.RFC3339Nano)
}

// execution reads the capsule's execution.json as the driver last
// persisted it (the recorder runs inside the driver's write, after the
// rename, so the file is the write's own state).
func (r *run) execution() *capsule.Execution {
	raw, err := os.ReadFile(filepath.Join(r.capsule, filepath.FromSlash(capsule.ExecutionJSON)))
	if err != nil {
		return nil
	}
	var ex capsule.Execution
	if json.Unmarshal(raw, &ex) != nil {
		return nil
	}
	return &ex
}

// recorder maps the driver's events onto the timeline.
type recorder struct{ r *run }

func (rec recorder) Append(_, kind string, body any) error {
	r := rec.r
	b, _ := body.(map[string]any)
	str := func(k string) string { s, _ := b[k].(string); return s }
	switch kind {
	case "step_started":
		resume, _ := b["resume"].(bool)
		ev := Event{Kind: KindStepStart, Step: str("step"), Resume: &resume}
		if ex := r.execution(); ex != nil {
			r.reentries(ex)
			if ex.Steps[ev.Step] != nil {
				ev.Round = ex.Steps[ev.Step].Round
			}
		}
		r.add(ev)
	case "step_skipped":
		id := str("step")
		reason := "skip"
		if s := r.lane.Step(id); s != nil && s.RewindOnly && !r.sc.Project.Steps[id].Skip {
			reason = "rewind_only"
		}
		r.add(Event{Kind: KindSkipped, Step: id, Reason: reason})
	case "rewind":
		ev := Event{Kind: KindRewind, Step: str("gate"), Target: str("target"), Max: &r.wf.MaxRewinds}
		if ex := r.execution(); ex != nil {
			n := driver.AgentRewindCount(ex.RewindStats.Rewinds)
			ev.Count = &n
			if l := len(ex.RewindStats.Rewinds); l > 0 {
				ev.Class = ex.RewindStats.Rewinds[l-1].Class
			}
			r.mu.Lock()
			r.rewindsSeen = len(ex.RewindStats.Rewinds)
			r.mu.Unlock()
		}
		r.add(ev)
	case driver.EvAwaitingOwner:
		r.mu.Lock()
		p := r.pending[str("ask_at")]
		if p != nil {
			delete(r.pending, str("ask_at"))
		}
		r.mu.Unlock()
		if p == nil {
			return nil // a re-announcement of an ask already on the timeline
		}
		ev := Event{Kind: KindAsk, Step: p.step, Who: p.who, Why: p.question}
		if p.protected {
			ev.Kind = KindProtectedStop
		}
		if p.hasAnswer {
			ev.Answer = p.answer
		}
		r.add(ev)
		close(p.noticed)
	case driver.EvLeaseGranted:
		if ex := r.execution(); ex != nil {
			r.reentries(ex) // a re-entry lands before the interval's lock is taken again
		}
		r.add(Event{Kind: KindLandingLock, Step: str("step"), Action: "enter"})
	case driver.EvLeaseReleased:
		step := ""
		if ex := r.execution(); ex != nil {
			step = ex.CurrentStep
		}
		r.add(Event{Kind: KindLandingLock, Step: step, Action: "exit", Reason: str("reason")})
	case "terminal":
		// held until the run ends: the driver releases the landing lock
		// after a gate's terminal verdict, and the wrap stays the last event
		r.mu.Lock()
		r.wrap = &Event{Kind: KindWrap, Status: str("status")}
		r.mu.Unlock()
	}
	return nil
}

// reentries adds the rewinds ex records that no driver event announced —
// a landing-lock re-entry (the lock released for an ask of a non-gate
// step, the interval re-run from its enter step, charged to no budget) —
// before the lock grant or step start that follows them. A gate FAIL's
// rewind is announced by the driver's own rewind event, which lands in
// the same write as the record, before either.
func (r *run) reentries(ex *capsule.Execution) {
	r.mu.Lock()
	recs := ex.RewindStats.Rewinds
	seen := r.rewindsSeen
	r.rewindsSeen = len(recs)
	r.mu.Unlock()
	for i := seen; i < len(recs); i++ {
		n := driver.AgentRewindCount(recs[:i+1])
		r.add(Event{Kind: KindRewind, Step: "", Target: recs[i].ToStep, Count: &n, Max: &r.wf.MaxRewinds, Class: recs[i].Class, Reason: recs[i].Reason})
	}
}

func (r *run) add(ev Event) {
	r.mu.Lock()
	r.events = append(r.events, ev)
	r.mu.Unlock()
}

// stubSpawner is the in-process stub step agent: each dispatch takes the
// step's next scripted outcome (done past the list), or carries out the
// owner's word a spent rewind budget asked for, or — the first dispatch of
// a step a person does — asks that person.
type stubSpawner struct{ r *run }

func (s stubSpawner) SpawnStep(_ context.Context, sp driver.StepSpawn) (driver.StepRun, error) {
	r := s.r
	r.mu.Lock()
	defer r.mu.Unlock()
	r.dispatches++
	if r.dispatches > r.max {
		// the refused dispatch never runs: its step start (the driver's
		// write just before this spawn) leaves the timeline
		if n := len(r.events); n > 0 && r.events[n-1].Kind == KindStepStart && r.events[n-1].Step == sp.StepID {
			r.events = r.events[:n-1]
		}
		r.stopLocked(FinalLimit, sp.StepID, fmt.Sprintf("the run reached %d dispatches without a stop", r.max))
		return nil, errors.New("simulate: the dispatch bound is reached")
	}
	run := &stubRun{r: r, sp: sp}
	id := sp.StepID
	if w, ok := r.owner[id]; ok {
		delete(r.owner, id)
		run.word = &w
		return run, nil
	}
	if r.sc.Project.Steps[id].By == "human" && !r.humanAsked[id] {
		r.humanAsked[id] = true
		run.o, run.who = Outcome{Kind: OutcomeAsk, Text: humanQuestion, Answer: humanAnswer, HasAnswer: true}, "person"
		return run, nil
	}
	run.o, run.who = Outcome{Kind: OutcomeDone}, "owner"
	if list := r.sc.Script[id]; r.cursor[id] < len(list) {
		run.o = list[r.cursor[id]]
		r.cursor[id]++
	}
	return run, nil
}

// stubRun is one stub dispatch.
type stubRun struct {
	r    *run
	sp   driver.StepSpawn
	o    Outcome
	who  string
	word *ownerWord
}

// errIdle is a stub dispatch's end after it asked: the process went idle
// with no hand-off (the driver keeps the ask; the owner's reply resumes
// the step).
var errIdle = errors.New("simulate: the step ended its turn after asking")

func (s *stubRun) Wait(ctx context.Context) (*driver.StepResult, error) {
	r, id := s.r, s.sp.StepID
	if w := s.word; w != nil {
		switch w.word {
		case OwnerWaive:
			return s.handoff(stepcall.Handoff{Status: stepcall.StatusWaive, PerOwner: w.replyAt, Reason: "the owner accepts the FAIL"})
		case OwnerCancel:
			return s.handoff(stepcall.Handoff{Status: stepcall.StatusCancel, PerOwner: w.replyAt, Reason: "the owner cancels the work item"})
		default:
			return s.handoff(stepcall.Handoff{Status: stepcall.StatusFail, PerOwner: w.replyAt, Reason: "the owner orders one more round"})
		}
	}
	switch s.o.Kind {
	case OutcomeFail:
		if spec := r.lane.Step(id); spec != nil && spec.OnFailTarget != "" {
			if spent := driver.FailRewindBudgetSpent(r.wf, r.d.Snapshot(), s.o.Text); spent != "" {
				// `pf step handoff` refuses a fail without the owner's
				// word once the budget is spent: the gate asks first
				answer := ""
				if s.o.Owner != "" {
					answer = s.o.Owner
				}
				return s.ask(ctx, spent+": one more round, accepting the FAIL, or cancelling the work item?", answer, s.o.Owner != "", s.o.Owner)
			}
		}
		return s.handoff(stepcall.Handoff{Status: stepcall.StatusFail, Reason: s.o.Text})
	case OutcomeBlocked:
		return s.handoff(stepcall.Handoff{Status: stepcall.StatusBlocked, Reason: s.o.Text})
	case OutcomeAsk:
		return s.ask(ctx, s.o.Text, s.o.Answer, s.o.HasAnswer, "")
	}
	return s.handoff(stepcall.Handoff{Status: stepcall.StatusDone, Reason: s.o.Text})
}

// handoff records the dispatch's hand-off and answers it as the call
// ledger's accepted hand-off would reach the driver.
func (s *stubRun) handoff(h stepcall.Handoff) (*driver.StepResult, error) {
	s.r.add(Event{Kind: KindHandoff, Step: s.sp.StepID, Status: h.Status, Summary: h.Reason, PerOwner: h.PerOwner != ""})
	return &driver.StepResult{WIID: simWI, StepID: s.sp.StepID, SpawnN: s.sp.SpawnN, Handoff: &h, SubmittedAt: time.Now()}, nil
}

// ask writes the dispatch's ask the way `pf ask` does, waits until the
// driver marks the step awaiting the owner, and ends the turn idle; the
// reply (word: the owner's word the next dispatch carries out) is
// appended once the driver parks on the ask (ownerWait), and an
// unanswered ask stops the run there.
func (s *stubRun) ask(ctx context.Context, question, answer string, hasAnswer bool, word string) (*driver.StepResult, error) {
	r, id := s.r, s.sp.StepID
	at := r.stamp()
	spec := r.lane.Step(id)
	p := &pendingAsk{step: id, who: s.who, question: question, answer: answer, hasAnswer: hasAnswer, protected: spec != nil && spec.ProtectedStop, word: word, noticed: make(chan struct{})}
	r.mu.Lock()
	r.pending[at] = p
	r.mu.Unlock()
	if err := capsule.AppendAsk(r.capsule, capsule.AskLine{At: at, Step: id, Spawn: s.sp.SpawnN, Kind: capsule.AskKindAsk, Text: question}); err != nil {
		return nil, err
	}
	select {
	case <-p.noticed:
	case <-ctx.Done():
		// the driver may end the wait the moment it marks the step
		// awaiting (a step holding declared resources keeps no warm
		// window): a noticed ask is still answered, so the plan pass
		// that parks on it finds the reply
		select {
		case <-p.noticed:
		default:
			return nil, ctx.Err()
		}
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if !hasAnswer {
		r.parkPending, r.finalStep, r.finalReason = true, id, question
		return nil, errIdle
	}
	by := "owner"
	if s.who == "person" {
		by = "person"
	}
	r.reply = &pendingReply{line: capsule.AskLine{Step: id, Spawn: s.sp.SpawnN, Kind: capsule.AskKindReply, AskAt: at, Text: answer, By: by}, word: word}
	return nil, errIdle
}

func (s *stubRun) Terminate(time.Duration) error { return nil }

// leases is the landing-lock manager of the temporary capsule: every hold
// is granted at once and never lost (no server, no repository).
type leases struct{}

func (leases) Hold(context.Context, string, string, []string, func(driver.LeaseQueue)) (driver.IntervalLease, error) {
	return lease{}, nil
}

type lease struct{}

func (lease) Err() error                  { return nil }
func (lease) Check(context.Context) error { return nil }
func (lease) Release()                    {}

// forge is the forge binding of the temporary capsule: it has no task
// repository, so a merge lock names no key and is free at once.
type forge struct{}

func (forge) CommandEnv() []string { return nil }
func (forge) LockRepo(context.Context, string) (func(), error) {
	return func() {}, nil
}
