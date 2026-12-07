// carries: packages/pf-engine/src/simulate/*, packages/pf-engine/src/driver/*, packages/pf-engine/src/stepcall/*, packages/pf-cli/src/verbs/workflows/simulate.ts
// carries: packages/pf-station/src/step/*, packages/pf-station/src/engine/*, packages/pf-engine/src/runtime/*
// carries: workflows/develop/workflow.yaml, workflows/epic/workflow.yaml, workflows/integrate/workflow.yaml, workflows/micro/workflow.yaml, workflows/release/workflow.yaml

package test

// pf286_simulate_parity_test.go (polyforge#286 dev.31 TESTGAP; b15 of the
// dev.24–28 missed list): `pf workflows simulate --auto` checked against the
// real thing. For every lane this repository ships, each scenario the
// simulator generates (all green; each gate failing once; each gate with
// on_fail failing until its rewind budget is spent; each skippable step
// skipped; each human-mergeable step done by a person) also runs end to end
// through the real aihub, the real `pf daemon` and its driver, with
// test/fakepi as every step agent, to the run's stop — and the two runs
// must agree item by item:
//
//   - the step path: every dispatch, in order (the driver's step_started
//     events against the simulator's timeline);
//   - the stop: completed, failed_gate, blocked, cancelled, or parked on
//     an unanswered question (awaiting_owner) — and at which step;
//   - the steps recorded skipped, the rewinds' targets in order, the
//     number of questions put to the owner, and the landing lock's path
//     (taken and given back, with the reason, between the dispatches).
//
// The fake agent is scripted BY STEP (fakepi's plan.ByStep): the Kth
// dispatch of a step plays the scenario's Kth outcome for that step and a
// done past it, exactly the simulator's script semantics, so the script
// presumes nothing about the order the real driver dispatches in — that
// order is what the run observes. The scenario script is rebuilt from the
// scenario's kind (pf-engine/src/simulate/auto.ts), never from the
// simulator's timeline. The parts the simulator leaves out are played the
// way a real step does them: a step whose round must register a wrap attr
// (`wrap_attrs`, moved to the last running step when the tail is skipped)
// registers it before its done; a gate whose budget is spent hands off its
// fail and the work item parks; a rewind target reworked twice checks its
// premises before its done; a step a person does asks the person
// first and the test answers through `pf answer`; skip and by-human are the
// project's own switches, written with `pf config set` into the workspace
// yaml the claim freezes. The simulator's step goes idle the moment it asks
// and a person answers after it did; the daemons run with a one-second
// `--ask-warm-window` so the real step does the same, and the test answers
// (or calls the run parked) only once the asking dispatch ended and the
// landing lock it held is given back.
//
// The lanes are the shipped tree as it is (inst.keepDeliver: no step
// stripped), save `owner_asks: true` for the person's ask. The project has one local task repository (the landing lock
// guards its default branch); no step changes it, so no done needs a proof.
//
// Known differences: none today. A difference the simulator should not
// model goes into pf286ParityExpected with its reason; any other is a
// defect of one of the two.
//
// Run (targeted, one lane): GOWORK=off go test ./test/ -run '^TestPF286SimulateParity(Develop|Epic|Integrate|Micro|Release|CoversShippedLanes)$' -count=1 -v -timeout 40m

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/workflow"
)

// pf286ParityLanes are the lanes the parity tests run — every lane the
// repository ships (TestPF286SimulateParityCoversShippedLanes).
var pf286ParityLanes = []string{"develop", "epic", "integrate", "micro", "rehearse", "release"}

// pf286ParityExpected names the known, accepted differences between the
// simulator and the real run: "<lane> <scenario>" → the reason. Empty: the
// two agree on every generated scenario of every shipped lane.
var pf286ParityExpected = map[string]string{}

// pf286HumanAnswer is the person's reply to a by-human step's question.
const pf286HumanAnswer = "done by a person"

// pf286Quiet is how long a run parked on an unanswered question must stay
// still (no dispatch after the question) before it counts as stopped there.
const pf286Quiet = 5 * time.Second

// pf286SimDoc is the part of `pf workflows simulate`'s document the parity
// reads.
type pf286SimDoc struct {
	OK        bool             `json:"ok"`
	Lane      string           `json:"lane"`
	Scenarios []pf286SimResult `json:"scenarios"`
}

type pf286SimResult struct {
	Name     string          `json:"name"`
	Auto     string          `json:"auto"`
	OK       bool            `json:"ok"`
	Error    string          `json:"error"`
	Final    string          `json:"final"`
	Steps    []string        `json:"steps"`
	Asks     int             `json:"asks"`
	Rewinds  int             `json:"rewinds"`
	Timeline []pf286SimEvent `json:"timeline"`
}

type pf286SimEvent struct {
	Kind   string `json:"kind"`
	Step   string `json:"step"`
	Status string `json:"status"`
	Target string `json:"target"`
	Action string `json:"action"`
	Reason string `json:"reason"`
}

// pf286Run is one run as the parity compares it.
type pf286Run struct {
	Final   string   `json:"final"`
	StopAt  string   `json:"stop_at,omitempty"` // awaiting_owner: the step the question is from
	Steps   []string `json:"steps"`
	Skipped []string `json:"skipped"`
	Rewinds []string `json:"rewinds"` // each rewind's target, in order
	Asks    int      `json:"asks"`
	// Locked is the landing lock's path: every dispatch's step id, the
	// lock taken ("lock+") and given back ("lock-(<reason>)") in order;
	// empty on a lane without a landing lock
	Locked []string `json:"locked"`
}

// simRun reads the simulator's result as a pf286Run.
func (r pf286SimResult) run() pf286Run {
	out := pf286Run{Final: r.Final, Steps: nonNilStrs(r.Steps), Skipped: []string{}, Rewinds: []string{}, Asks: r.Asks, Locked: []string{}}
	locked := false
	for _, e := range r.Timeline {
		switch e.Kind {
		case "step_start":
			out.Locked = append(out.Locked, e.Step)
		case "landing_lock":
			locked = true
			if e.Action == "enter" {
				out.Locked = append(out.Locked, "lock+")
			} else {
				out.Locked = append(out.Locked, "lock-("+e.Reason+")")
			}
		case "skipped":
			out.Skipped = append(out.Skipped, e.Step)
		case "rewind":
			out.Rewinds = append(out.Rewinds, e.Target)
		case "stop":
			if e.Status == "awaiting_owner" {
				out.StopAt = e.Step
			}
		}
	}
	if !locked {
		out.Locked = []string{}
	}
	return out
}

func nonNilStrs(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}

// diff answers every item where got (the real run) differs from want (the
// simulator).
func (want pf286Run) diff(got pf286Run) []string {
	var out []string
	if want.Final != got.Final {
		out = append(out, fmt.Sprintf("stop: simulate %s, real %s", want.Final, got.Final))
	}
	if want.StopAt != got.StopAt {
		out = append(out, fmt.Sprintf("stop step: simulate %q, real %q", want.StopAt, got.StopAt))
	}
	if !slices.Equal(want.Steps, got.Steps) {
		out = append(out, fmt.Sprintf("steps:\n    simulate [%s]\n    real     [%s]", strings.Join(want.Steps, " "), strings.Join(got.Steps, " ")))
	}
	if !slices.Equal(want.Skipped, got.Skipped) {
		out = append(out, fmt.Sprintf("skipped: simulate %v, real %v", want.Skipped, got.Skipped))
	}
	if !slices.Equal(want.Rewinds, got.Rewinds) {
		out = append(out, fmt.Sprintf("rewind targets: simulate %v, real %v", want.Rewinds, got.Rewinds))
	}
	if want.Asks != got.Asks {
		out = append(out, fmt.Sprintf("questions to the owner: simulate %d, real %d", want.Asks, got.Asks))
	}
	if !slices.Equal(want.Locked, got.Locked) {
		out = append(out, fmt.Sprintf("landing lock path:\n    simulate [%s]\n    real     [%s]", strings.Join(want.Locked, " "), strings.Join(got.Locked, " ")))
	}
	return out
}

// pf286Scenario is one generated scenario, translated for the real run.
type pf286Scenario struct {
	sim     pf286SimResult
	kind    string // all-green | gate-fail | rewinds-exhausted | skip | human
	step    string // the step the kind names ("" for all-green)
	project string // the workspace yaml switch it needs ("" = none): "skip" | "by-human"
	plan    map[string]any
}

// pf286Plan builds the fake agent's by-step plan of a scenario (plan.ByStep
// and plan.StepDefaults of test/fakepi) over the lane spec.
func pf286Plan(t *testing.T, lane *workflow.Lane, sc *pf286Scenario) map[string]any {
	t.Helper()
	// the steps whose round registers a wrap attr: each declaring one, and
	// — the lane's tail skipped — the last running step takes the skipped
	// tail's attrs (Workflow.withSkipped)
	wrap := map[string][]string{}
	last := len(lane.Steps) - 1
	for last >= 0 && sc.kind == "skip" && lane.Steps[last].ID == sc.step {
		last--
	}
	for i, s := range lane.Steps {
		if len(s.WrapAttrs) == 0 {
			continue
		}
		owner := s.ID
		if sc.kind == "skip" && i > last && last >= 0 {
			owner = lane.Steps[last].ID
		}
		wrap[owner] = append(wrap[owner], s.WrapAttrs...)
	}
	done := func(step string) map[string]any {
		output := map[string]any{"summary": "parity: " + step + " done"}
		for _, a := range wrap[step] {
			switch a {
			case "integration":
				output["landing"] = map[string]any{"state": "recorded", "by": "simulate parity"}
			case "integration_batch":
				output["integration_batch"] = map[string]any{"state": "recorded", "by": "simulate parity"}
			case "rehearsal":
				output["rehearsal"] = map[string]any{"state": "recorded", "by": "simulate parity"}
			default:
				t.Fatalf("lane %s step %s declares the wrap attr %q, which the fake agent cannot register (test/fakepi writeEnvelope knows integration, integration_batch and rehearsal)", lane.Name, step, a)
			}
		}
		return map[string]any{"id": step, "outcome": "completed", "output": output}
	}
	fail := func(step, text string) map[string]any {
		return map[string]any{"id": step, "outcome": "gate_failed", "output": map[string]any{"fail_reason": text, "summary": text}}
	}
	byStep := map[string][]map[string]any{}
	switch sc.kind {
	case "all-green", "skip":
	case "gate-fail":
		byStep[sc.step] = []map[string]any{fail(sc.step, "the scenario fails "+sc.step+" once")}
	case "rewinds-exhausted":
		text := "the scenario fails " + sc.step + " until the rewind budget is spent"
		var list []map[string]any
		for i := 0; i < lane.MaxRewinds; i++ {
			list = append(list, fail(sc.step, text))
		}
		// the fail past the budget: accepted, it parks the work item
		byStep[sc.step] = append(list, fail(sc.step, text))
		// the rewind target's rounds after its second charged rework check
		// their premises first (the simulator leaves the check out)
		target := ""
		for _, s := range lane.Steps {
			if s.ID == sc.step {
				target = s.OnFailTarget
			}
		}
		rewindOnly := false
		for _, s := range lane.Steps {
			if s.ID == target {
				rewindOnly = s.RewindOnly
			}
		}
		if target != "" && lane.MaxRewinds >= 2 {
			// a rewind_only target is first dispatched by the first rework
			reworked := []map[string]any{done(target), done(target)}
			if rewindOnly {
				reworked = reworked[:1]
			}
			for k := 2; k <= lane.MaxRewinds; k++ {
				d := done(target)
				d["run"] = premisesRun()
				reworked = append(reworked, d)
			}
			byStep[target] = reworked
		}
	case "human":
		ask := map[string]any{"id": sc.step, "end_turn": true,
			"run":        []string{"pf step ask " + shellQuote("this step's work is done by a person (by: human): reply once it is done")},
			"on_message": done(sc.step)}
		byStep[sc.step] = []map[string]any{ask}
	default:
		t.Fatalf("scenario %s: the generated kind %q has no real-run translation in this test", sc.sim.Name, sc.kind)
	}
	defaults := map[string]any{}
	for step := range wrap {
		defaults[step] = done(step)
	}
	return map[string]any{"by_step": byStep, "step_defaults": defaults}
}

// pf286Scenarios reads the simulator's document into scenarios, checking
// it covers the kinds the lane spec implies.
func pf286Scenarios(t *testing.T, lane *workflow.Lane, doc pf286SimDoc) []*pf286Scenario {
	t.Helper()
	var out []*pf286Scenario
	for _, r := range doc.Scenarios {
		parts := strings.SplitN(r.Name, ":", 3)
		if len(parts) < 2 || parts[0] != "auto" || parts[1] != r.Auto {
			t.Fatalf("simulate scenario %q (auto %q): not a generated scenario name", r.Name, r.Auto)
		}
		sc := &pf286Scenario{sim: r, kind: r.Auto}
		if len(parts) == 3 {
			sc.step = parts[2]
		}
		switch sc.kind {
		case "skip":
			sc.project = "skip"
		case "human":
			sc.project = "by-human"
		}
		sc.plan = pf286Plan(t, lane, sc)
		out = append(out, sc)
	}
	// the generated set is the spec's: one all-green, a gate-fail per gate,
	// a rewinds-exhausted per gate with on_fail, a skip per skippable step,
	// a human per human-mergeable step
	want := []string{"auto:all-green"}
	for _, s := range lane.Steps {
		if s.Gate {
			want = append(want, "auto:gate-fail:"+s.ID)
		}
	}
	for _, s := range lane.Steps {
		if s.Gate && s.OnFailTarget != "" {
			want = append(want, "auto:rewinds-exhausted:"+s.ID)
		}
	}
	for _, s := range lane.Steps {
		if s.Skippable {
			want = append(want, "auto:skip:"+s.ID)
		}
	}
	for _, s := range lane.Steps {
		if s.HumanMergeable {
			want = append(want, "auto:human:"+s.ID)
		}
	}
	var got []string
	for _, sc := range out {
		got = append(got, sc.sim.Name)
	}
	if !slices.Equal(got, want) {
		t.Fatalf("SYMPTOM: simulate --auto generated %v for lane %s, the spec implies %v", got, lane.Name, want)
	}
	return out
}

// pf286Live is one scenario's real run in flight.
type pf286Live struct {
	sc       *pf286Scenario
	wi       string
	d        *v1Daemon
	capDir   string
	answered map[string]bool // the asks (ask_at) this test answered
	stopped  bool
	got      pf286Run
	stillAt  time.Time // when the run was first seen parked on its current unanswered ask
	stillAsk string
}

// pf286Event is the part of a driver event's body the parity reads.
type pf286Event struct {
	Step    string `json:"step"`
	AskAt   string `json:"ask_at"`
	Reason  string `json:"reason"`
	Outcome string `json:"outcome"`
}

// observe reads the run's events and record; it answers a by-human step's
// question once the step went idle over it, and reports the run stopped at a
// terminal workflow, or parked on a question nobody will answer: the asking
// dispatch ended, the landing lock given back, and nothing more for
// pf286Quiet.
func (p *pf286Live) observe(t *testing.T, inst *v1Install) {
	t.Helper()
	if p.capDir == "" {
		p.capDir = p.d.capsuleDir(p.wi)
	}
	got := pf286Run{Steps: []string{}, Skipped: []string{}, Rewinds: []string{}, Locked: []string{}}
	asks := map[string]string{} // ask_at → step
	var askOrder []string
	lastStart, lastAsk, lastIdle := -1, -1, -1
	locked, held := false, false
	for i, e := range p.d.eventsOf(t, p.wi) {
		var b pf286Event
		_ = json.Unmarshal(e.Body, &b)
		switch e.Kind {
		case "step_started":
			got.Steps = append(got.Steps, b.Step)
			got.Locked = append(got.Locked, b.Step)
			lastStart = i
		case "step_skipped":
			got.Skipped = append(got.Skipped, b.Step)
		case "merge_lock_granted":
			locked, held = true, true
			got.Locked = append(got.Locked, "lock+")
		case "merge_lock_released":
			locked, held = true, false
			got.Locked = append(got.Locked, "lock-("+b.Reason+")")
		case "awaiting_owner":
			if _, seen := asks[b.AskAt]; !seen && b.AskAt != "" {
				asks[b.AskAt] = b.Step
				askOrder = append(askOrder, b.AskAt)
			}
			lastAsk = i
		case "dispatch_ended":
			if b.Outcome == "awaiting_owner" {
				lastIdle = i
			}
		}
	}
	if !locked {
		got.Locked = []string{}
	}
	got.Asks = len(askOrder)
	x, err := readExecutionFile(p.capDir)
	if err != nil {
		return // not claimed yet
	}
	if rs, ok := x.RewindStats["rewinds"].([]any); ok {
		for _, r := range rs {
			m, _ := r.(map[string]any)
			to, _ := m["to_step"].(string)
			got.Rewinds = append(got.Rewinds, to)
		}
	}
	switch x.WorkflowStatus {
	case "completed", "failed_gate":
		got.Final = x.WorkflowStatus
	case "blocked":
		got.Final = "blocked"
		if raw, err := os.ReadFile(filepath.Join(p.capDir, "runtime-state", "execution.json")); err == nil {
			var full map[string]any
			if json.Unmarshal(raw, &full) == nil && full["cancel_requested"] != nil {
				got.Final = "cancelled"
			}
		}
	}
	if got.Final == "blocked" && held {
		return // the park's driver run has not given the landing lock back yet
	}
	if got.Final != "" {
		if got.Final == "completed" {
			p.d.settleClose(p.wi)
		}
		p.got, p.stopped = got, true
		return
	}
	// parked: the last dispatch asked, its process ended over the question
	// (the warm window is over) and the landing lock, if it was held, is
	// given back — the simulator's park (a person answers after the step
	// went idle)
	if len(askOrder) == 0 || lastAsk < lastStart || lastIdle < lastAsk || held {
		p.stillAsk = ""
		return // running
	}
	at := askOrder[len(askOrder)-1]
	if p.answered[at] {
		return // answered: the run goes on
	}
	if p.sc.kind == "human" && asks[at] == p.sc.step && len(p.answered) == 0 {
		out := p.d.pf(t, "answer", p.wi, "--text", pf286HumanAnswer, "--by", "usr_root")
		if !strings.Contains(out, "reply to ask "+at) {
			t.Fatalf("scenario %s: pf answer must reply to the person's question %s: %s", p.sc.sim.Name, at, out)
		}
		p.answered[at] = true
		return
	}
	if p.stillAsk != at {
		p.stillAsk, p.stillAt = at, time.Now()
		return
	}
	if time.Since(p.stillAt) >= pf286Quiet {
		got.Final, got.StopAt = "awaiting_owner", asks[at]
		p.got, p.stopped = got, true
	}
}

// pf286WarmWindow keeps a step process that asked resident for one second
// (`--ask-warm-window`, default 15m): the simulator's step goes idle the
// moment it asks and a person answers after it did, so the real run is
// observed — and answered — the same way.
func pf286WarmWindow(d *v1Daemon) {
	d.extraArgs = append(d.extraArgs, "--ask-warm-window", "1s")
}

// pf286Simulate runs `pf workflows simulate <laneDir> --auto` (the real pf
// binary, the daemon's own lane copy) and answers its document.
func pf286Simulate(t *testing.T, inst *v1Install, laneDir string) pf286SimDoc {
	t.Helper()
	out := inst.pf(t, "workflows", "simulate", laneDir, "--auto")
	var doc pf286SimDoc
	if err := json.Unmarshal([]byte(out), &doc); err != nil {
		t.Fatalf("simulate document: %v\n%s", err, out)
	}
	if !doc.OK {
		t.Fatalf("SYMPTOM: simulate --auto is not green on the shipped lane %s:\n%s", laneDir, out)
	}
	return doc
}

// pf286File files one scenario's work item on the lane and writes its plan.
func pf286File(t *testing.T, inst *v1Install, lane string, sc *pf286Scenario) string {
	t.Helper()
	req := aihubclient.CreateWorkItemRequest{
		Project:    v1Project,
		Goal:       "simulate parity " + lane + " " + sc.sim.Name,
		Content:    strPtr(v1AcceptanceContent),
		BundleName: strPtr(lane),
	}
	var raw json.RawMessage
	if lane == "release" {
		raw = confirmRelease(t, inst.client, req)
	} else {
		var err error
		if raw, err = inst.client.CreateWorkItem(req); err != nil {
			t.Fatalf("create the %s work item of %s: %v", lane, sc.sim.Name, err)
		}
		raw = handOver(t, inst.client, raw)
	}
	var wi struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &wi); err != nil || wi.ID == "" {
		t.Fatalf("create work item answer: %v (%s)", err, raw)
	}
	blob, err := json.Marshal(sc.plan)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(inst.planDir, wi.ID+".json"), blob, 0o644); err != nil {
		t.Fatal(err)
	}
	inst.trackWI(wi.ID)
	t.Cleanup(func() { killOrphans(wi.ID) })
	return wi.ID
}

// pf286Await observes the runs until every one stopped (or the bound). The
// bound ends a minute before the test binary's own timeout: a wait cut by
// that timeout panics without naming the runs that never stopped.
func pf286Await(t *testing.T, inst *v1Install, runs []*pf286Live, bound time.Duration) {
	t.Helper()
	deadline := time.Now().Add(bound)
	if end, ok := t.Deadline(); ok && end.Add(-time.Minute).Before(deadline) {
		deadline = end.Add(-time.Minute)
		bound = time.Until(deadline).Round(time.Second)
	}
	for {
		pending := 0
		for _, r := range runs {
			if !r.stopped {
				r.observe(t, inst)
			}
			if !r.stopped {
				pending++
			}
		}
		if pending == 0 {
			return
		}
		if time.Now().After(deadline) {
			var names []string
			for _, r := range runs {
				if !r.stopped {
					names = append(names, fmt.Sprintf("%s (%s, events %v)", r.sc.sim.Name, r.wi, r.d.eventKinds(t, r.wi)))
				}
			}
			t.Fatalf("timeout (%v): the real runs never stopped: %s", bound, strings.Join(names, "; "))
		}
		time.Sleep(300 * time.Millisecond)
	}
}

// pf286ProjectSwitch writes the scenario's project switch into the
// daemon's workspace yaml with `pf config set` (the claim freezes it).
func pf286ProjectSwitch(t *testing.T, inst *v1Install, d *v1Daemon, sc *pf286Scenario) {
	t.Helper()
	key, val := "", ""
	switch sc.project {
	case "skip":
		key, val = "steps."+v1Project+"."+sc.step+".skip", "true"
	case "by-human":
		key, val = "steps."+v1Project+"."+sc.step+".by", "human"
	default:
		return
	}
	env := w113Env{socket: d.sock, config: d.configPath()}
	if out, code := w113Pf(t, inst, env, "config", "set", key, val, "--workspace", d.workspace, "--expect-hash", "absent"); code != 0 {
		t.Fatalf("scenario %s: pf config set %s %s: exit %d, %s", sc.sim.Name, key, val, code, out)
	}
}

// pf286Parity runs the parity of one shipped lane.
func pf286Parity(t *testing.T, laneName string) {
	// one local task repository (file:// behind a forge-shaped URL): the
	// landing lock names the repository whose default branch it guards
	remote := newTaskRemote(t)
	inst := newV1InstallRepos(t, []api.ProjectRepo{{Name: "demo", URL: remote.url}})
	inst.keepDeliver = true
	// the simulator's person asks (its model of a by-human step): the
	// lane copy takes the question the shipped lane would refuse
	inst.ownerAsks = []string{laneName}
	laneDir := filepath.Join(inst.workflowsPath(), laneName)
	lane, errs := workflow.Load(laneDir)
	if len(errs) > 0 || lane == nil {
		t.Fatalf("load the shipped %s lane: %v", laneName, errs)
	}
	doc := pf286Simulate(t, inst, laneDir)
	scenarios := pf286Scenarios(t, lane, doc)

	var runs []*pf286Live
	start := func(d *v1Daemon, sc *pf286Scenario) *pf286Live {
		wi := pf286File(t, inst, laneName, sc)
		d.pf(t, "submit", wi)
		r := &pf286Live{sc: sc, wi: wi, d: d, answered: map[string]bool{}}
		runs = append(runs, r)
		return r
	}
	// the scenarios without a project switch on one daemon: all at once,
	// or — an exclusive lane holds a project to one unfinished work item —
	// one after another, a parked one paused and cancelled before the next
	// is filed
	main := newV1Daemon(t, inst, pf286WarmWindow)
	main.start()
	var batch []*pf286Live
	for _, sc := range scenarios {
		if sc.project != "" {
			continue
		}
		if lane.Exclusive && len(runs) > 0 && runs[len(runs)-1].got.Final == "blocked" {
			// the parked one holds the exclusive slot: cancelled before the next is filed
			prev := runs[len(runs)-1].wi
			main.pf(t, "cancel", prev)
			waitUntil(t, 120*time.Second, "the parked exclusive work item "+prev+" canceled", func() bool { return inst.wiStatus(t, prev) == "canceled" })
		}
		if lane.Exclusive && len(runs) > 0 && runs[len(runs)-1].got.Final == "awaiting_owner" {
			// the parked one is still running: paused (its session ends), then cancelled, before the next is filed
			prev := runs[len(runs)-1].wi
			main.pf(t, "pause", prev)
			waitUntil(t, 120*time.Second, "the parked exclusive work item "+prev+" paused", func() bool { return inst.wiStatus(t, prev) == "paused" })
			main.pf(t, "cancel", prev)
			waitUntil(t, 120*time.Second, "the parked exclusive work item "+prev+" canceled", func() bool { return inst.wiStatus(t, prev) == "canceled" })
		}
		r := start(main, sc)
		if lane.Exclusive {
			pf286Await(t, inst, []*pf286Live{r}, 10*time.Minute)
			continue
		}
		batch = append(batch, r)
	}
	pf286Await(t, inst, batch, 20*time.Minute)
	main.stop()
	// a project switch is the workspace's: each such scenario on its own
	// daemon and workspace
	for i, sc := range scenarios {
		if sc.project == "" {
			continue
		}
		// its own machine too: a machine's key is its first daemon's
		d := newV1Daemon(t, inst, pf286WarmWindow, optMachineID(fmt.Sprintf("m-e2e-%d", i)))
		d.start()
		pf286ProjectSwitch(t, inst, d, sc)
		r := start(d, sc)
		pf286Await(t, inst, []*pf286Live{r}, 10*time.Minute)
		d.stop()
	}

	// the parity, item by item; the report lands in the log either way
	report := map[string]any{}
	var bad []string
	for _, r := range runs {
		want := r.sc.sim.run()
		diffs := want.diff(r.got)
		key := laneName + " " + r.sc.sim.Name
		report[r.sc.sim.Name] = map[string]any{"simulate": want, "real": r.got, "differences": diffs}
		if len(diffs) == 0 {
			if why, ok := pf286ParityExpected[key]; ok {
				t.Errorf("pf286ParityExpected names %q (%s), but the runs agree now: remove the entry", key, why)
			}
			continue
		}
		if why, ok := pf286ParityExpected[key]; ok {
			t.Logf("known difference %s (%s):\n  %s", key, why, strings.Join(diffs, "\n  "))
			continue
		}
		bad = append(bad, fmt.Sprintf("%s (work item %s):\n  %s", key, r.wi, strings.Join(diffs, "\n  ")))
	}
	// the real half of the spent budget: the gate's fail past the budget was
	// accepted and parked the work item on the rework-exhausted reason
	for _, r := range runs {
		if r.sc.kind != "rewinds-exhausted" || r.got.Final != "blocked" {
			continue
		}
		if x := readExecution(t, r.capDir); !strings.HasPrefix(x.BlockedReason, "rework exhausted: ") {
			bad = append(bad, fmt.Sprintf("%s %s (work item %s): the fail past the budget must park the work item as rework exhausted, got %q",
				laneName, r.sc.sim.Name, r.wi, x.BlockedReason))
		}
	}
	if blob, err := json.MarshalIndent(report, "", "  "); err == nil {
		t.Logf("parity report of lane %s:\n%s", laneName, blob)
	}
	if len(bad) > 0 {
		t.Fatalf("SYMPTOM: the real run and simulate --auto disagree on %d scenario(s) of lane %s:\n%s", len(bad), laneName, strings.Join(bad, "\n"))
	}
	fmt.Printf("PASS lane %s: %d generated scenario(s), the real runs agree with simulate --auto\n", laneName, len(runs))
}

// TestPF286SimulateParityCoversShippedLanes: the parity tests run every lane
// the repository ships — a new shipped lane needs its parity test.
func TestPF286SimulateParityCoversShippedLanes(t *testing.T) {
	dirs, err := workflow.LaneDirs(filepath.Join(v1Root(t), "workflows"))
	if err != nil {
		t.Fatal(err)
	}
	var shipped []string
	for _, d := range dirs {
		shipped = append(shipped, filepath.Base(d))
	}
	sort.Strings(shipped)
	if !slices.Equal(shipped, pf286ParityLanes) {
		t.Fatalf("SYMPTOM: the shipped lanes are %v, the parity tests run %v: add a TestPF286SimulateParity<Lane> for each new lane", shipped, pf286ParityLanes)
	}
	// every parity test is declared in this file
	src, err := os.ReadFile("pf286_simulate_parity_test.go")
	if err != nil {
		t.Fatal(err)
	}
	for _, l := range pf286ParityLanes {
		name := "TestPF286SimulateParity" + strings.ToUpper(l[:1]) + l[1:]
		if !regexp.MustCompile(`(?m)^func ` + name + `\(t \*testing\.T\) \{\n\tpf286Parity\(t, "` + l + `"\)\n\}$`).Match(src) {
			t.Errorf("SYMPTOM: no %s running pf286Parity(t, %q)", name, l)
		}
	}
}

func TestPF286SimulateParityDevelop(t *testing.T) {
	pf286Parity(t, "develop")
}

func TestPF286SimulateParityEpic(t *testing.T) {
	pf286Parity(t, "epic")
}

func TestPF286SimulateParityIntegrate(t *testing.T) {
	pf286Parity(t, "integrate")
}

func TestPF286SimulateParityMicro(t *testing.T) {
	pf286Parity(t, "micro")
}

func TestPF286SimulateParityRehearse(t *testing.T) {
	pf286Parity(t, "rehearse")
}

func TestPF286SimulateParityRelease(t *testing.T) {
	pf286Parity(t, "release")
}
