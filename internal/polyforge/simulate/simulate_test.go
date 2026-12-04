package simulate_test

// simulate_test.go (polyforge#286, dev.28 workflow management): a
// scenario runs through the real driver over the stub step agent, and the
// timeline is the driver's own record — the step order, a gate FAIL's
// rewind and its budget, an ask and its answer, a spent budget asking the
// owner and the owner's word carried out, a skipped step, a step a person
// does, the landing-lock interval, a blocked step — and an expect that
// does not hold fails the scenario. Nothing outside the temporary capsule
// is written: the lane directory is left byte for byte.

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/workflow"
	"github.com/silgrid/polyforge/internal/common/workflow/workflowtest"
	"github.com/silgrid/polyforge/internal/polyforge/simulate"
)

// notesLane is the custom lane the tests run: draft → check (a gate
// rewinding to draft under max_rewinds 2) → publish (skippable,
// human-mergeable, a protected stop holding the merge lock), the landing
// lock over check..publish.
const notesLane = `max_rewinds: 2
landing_lock: { enter: check, exit: publish }
steps:
  - id: draft
    budget: { wall_minutes: 20 }
  - id: check
    gate: true
    on_fail: { target: draft }
    budget: { wall_minutes: 10 }
  - id: publish
    budget: { wall_minutes: 10 }
    protected_stop: true
    human_mergeable: true
    skippable: true
    resources: { locks: [merge] }
`

func loadNotes(t *testing.T) *workflow.Lane {
	t.Helper()
	root := filepath.Join(t.TempDir(), "workflows")
	if err := os.MkdirAll(filepath.Join(root, workflow.SharedDir), 0o755); err != nil {
		t.Fatal(err)
	}
	dir := workflowtest.WriteLane(t, root, "notes", notesLane)
	lane, errs := workflow.Load(dir)
	if len(errs) > 0 {
		t.Fatalf("load: %v", errs)
	}
	return lane
}

func scenario(t *testing.T, yaml string) *simulate.Scenario {
	t.Helper()
	path := filepath.Join(t.TempDir(), "s.yaml")
	if err := os.WriteFile(path, []byte(yaml), 0o644); err != nil {
		t.Fatal(err)
	}
	sc, err := simulate.Load(path)
	if err != nil {
		t.Fatalf("load scenario: %v", err)
	}
	return sc
}

func runScenario(t *testing.T, lane *workflow.Lane, yaml string) simulate.Result {
	t.Helper()
	return simulate.Run(context.Background(), lane, scenario(t, yaml), simulate.Options{})
}

// kinds renders the timeline as `kind:step[:detail]` lines.
func kinds(res simulate.Result) []string {
	var out []string
	for _, e := range res.Timeline {
		s := e.Kind + ":" + e.Step
		switch e.Kind {
		case simulate.KindHandoff, simulate.KindWrap, simulate.KindStop:
			s += ":" + e.Status
		case simulate.KindRewind:
			s += ":" + e.Target
		case simulate.KindLandingLock:
			s += ":" + e.Action
		}
		out = append(out, s)
	}
	return out
}

func wantRun(t *testing.T, res simulate.Result, final string, steps []string) {
	t.Helper()
	if res.Error != "" || res.Final != final || !reflect.DeepEqual(res.Steps, steps) {
		t.Fatalf("run: error %q final %q steps %v, want final %q steps %v\n%s", res.Error, res.Final, res.Steps, final, steps, strings.Join(kinds(res), "\n"))
	}
}

func TestSimulateAllGreen(t *testing.T) {
	lane := loadNotes(t)
	res := runScenario(t, lane, "name: green\n")
	wantRun(t, res, simulate.FinalCompleted, []string{"draft", "check", "publish"})
	want := []string{
		"step_start:draft", "handoff:draft:done",
		"landing_lock:check:enter", "step_start:check", "handoff:check:done",
		"step_start:publish", "handoff:publish:done",
		"landing_lock:publish:exit", "wrap::completed",
	}
	if got := kinds(res); !reflect.DeepEqual(got, want) {
		t.Fatalf("timeline\n%s\nwant\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	if !res.OK || res.Asks != 0 || res.Rewinds != 0 || res.Timeline[0].Seq != 1 || res.Timeline[0].Round != 1 || res.Timeline[0].Resume == nil || *res.Timeline[0].Resume {
		t.Fatalf("result facts: %+v", res)
	}
}

func TestSimulateGateFailRewindsWithinTheBudget(t *testing.T) {
	lane := loadNotes(t)
	res := runScenario(t, lane, "script:\n  check:\n    - fail: tests red\nexpect:\n  final: completed\n  rewinds: 1\n")
	wantRun(t, res, simulate.FinalCompleted, []string{"draft", "check", "draft", "check", "publish"})
	var rw *simulate.Event
	for i := range res.Timeline {
		if res.Timeline[i].Kind == simulate.KindRewind {
			rw = &res.Timeline[i]
		}
	}
	if rw == nil || rw.Step != "check" || rw.Target != "draft" || rw.Count == nil || *rw.Count != 1 || rw.Max == nil || *rw.Max != 2 || rw.Class != "charged" {
		t.Fatalf("the rewind event: %+v\n%s", rw, strings.Join(kinds(res), "\n"))
	}
	if !res.OK || len(res.Mismatches) != 0 {
		t.Fatalf("the expect holds: %+v", res.Mismatches)
	}
	// the rewound target re-enters in its next round
	for _, e := range res.Timeline {
		if e.Kind == simulate.KindStepStart && e.Step == "draft" && e.Round == 2 {
			return
		}
	}
	t.Fatalf("draft's second round is missing:\n%s", strings.Join(kinds(res), "\n"))
}

func TestSimulateSpentBudgetAsksTheOwner(t *testing.T) {
	lane := loadNotes(t)
	// three FAILs on a budget of two: the third asks, nobody answers
	res := runScenario(t, lane, "script:\n  check: [{fail: red}, {fail: red}, {fail: red}]\n")
	wantRun(t, res, simulate.FinalAwaitingOwner, []string{"draft", "check", "draft", "check", "draft", "check"})
	last := res.Timeline[len(res.Timeline)-1]
	if res.Rewinds != 2 || res.Asks != 1 || last.Kind != simulate.KindStop || last.Status != simulate.FinalAwaitingOwner || last.Step != "check" {
		t.Fatalf("a spent budget stops at the owner's question:\n%s", strings.Join(kinds(res), "\n"))
	}
	var ask *simulate.Event
	for i := range res.Timeline {
		if res.Timeline[i].Kind == simulate.KindAsk {
			ask = &res.Timeline[i]
		}
	}
	if ask == nil || ask.Who != "owner" || !strings.Contains(ask.Why, "rewind budget is spent") || ask.Answer != "" {
		t.Fatalf("the owner's question: %+v", ask)
	}
	// the owner's word: one more round (charged to nothing), then green
	res = runScenario(t, lane, "script:\n  check: [{fail: red}, {fail: red}, {fail: red, owner: rewind}]\n")
	wantRun(t, res, simulate.FinalCompleted, []string{"draft", "check", "draft", "check", "draft", "check", "check", "draft", "check", "publish"})
	var classes []string
	for _, e := range res.Timeline {
		if e.Kind == simulate.KindRewind {
			classes = append(classes, e.Class)
		}
		if e.Kind == simulate.KindHandoff && e.PerOwner && e.Status != "fail" {
			t.Fatalf("the owner's rewind hands off fail --per-owner: %+v", e)
		}
	}
	if !reflect.DeepEqual(classes, []string{"charged", "charged", "owner"}) {
		t.Fatalf("rewind classes %v\n%s", classes, strings.Join(kinds(res), "\n"))
	}
	// the owner cancels
	res = runScenario(t, lane, "script:\n  check: [{fail: red}, {fail: red}, {fail: red, owner: cancel}]\n")
	if res.Final != simulate.FinalCancelled || res.Error != "" || res.Timeline[len(res.Timeline)-1].Kind != simulate.KindWrap {
		t.Fatalf("the owner's cancel: %q %q\n%s", res.Final, res.Error, strings.Join(kinds(res), "\n"))
	}
}

func TestSimulateAskAndAnswer(t *testing.T) {
	lane := loadNotes(t)
	res := runScenario(t, lane, "script:\n  draft:\n    - {ask: 'Which layout?', answer: the compact one}\n")
	wantRun(t, res, simulate.FinalCompleted, []string{"draft", "draft", "check", "publish"})
	if res.Timeline[1].Kind != simulate.KindAsk || res.Timeline[1].Why != "Which layout?" || res.Timeline[1].Answer != "the compact one" || res.Timeline[1].Who != "owner" {
		t.Fatalf("the ask: %+v", res.Timeline[1])
	}
	if r := res.Timeline[2]; r.Kind != simulate.KindStepStart || r.Step != "draft" || r.Resume == nil || !*r.Resume || r.Round != 1 {
		t.Fatalf("the answer resumes the step's conversation in its round: %+v", r)
	}
	// unanswered: the run stops awaiting the owner
	res = runScenario(t, lane, "script:\n  draft:\n    - ask: Which layout?\n")
	wantRun(t, res, simulate.FinalAwaitingOwner, []string{"draft"})
	// a protected stop's question is the owner's alone
	res = runScenario(t, lane, "script:\n  publish:\n    - {ask: 'Ship it?', answer: 'yes'}\n")
	if res.Final != simulate.FinalCompleted || res.Asks != 1 {
		t.Fatalf("a protected stop: %q %d\n%s", res.Final, res.Asks, strings.Join(kinds(res), "\n"))
	}
	found := false
	for _, e := range res.Timeline {
		if e.Kind == simulate.KindProtectedStop && e.Step == "publish" && e.Answer == "yes" {
			found = true
		}
	}
	if !found {
		t.Fatalf("the protected stop event is missing:\n%s", strings.Join(kinds(res), "\n"))
	}
	// a person answers after the step went idle: the ask released the
	// landing lock, and a non-gate step re-enters the interval at its
	// enter step (charged to no budget) while a gate resumes in place
	wantRun(t, res, simulate.FinalCompleted, []string{"draft", "check", "publish", "check", "publish"})
	reentry := false
	for _, e := range res.Timeline {
		if e.Kind == simulate.KindRewind && e.Target == "check" && e.Class == "landing" && e.Count != nil && *e.Count == 0 {
			reentry = true
		}
	}
	if !reentry {
		t.Fatalf("the landing-lock re-entry is missing:\n%s", strings.Join(kinds(res), "\n"))
	}
	res = runScenario(t, lane, "script:\n  check:\n    - {ask: 'Waive?', answer: 'no'}\n")
	wantRun(t, res, simulate.FinalCompleted, []string{"draft", "check", "check", "publish"})
	if got := strings.Join(kinds(res)[:8], ","); got != "step_start:draft,handoff:draft:done,landing_lock:check:enter,step_start:check,ask:check,landing_lock:check:exit,landing_lock:check:enter,step_start:check" {
		t.Fatalf("a gate's ask resumes in place: %s", got)
	}
}

func TestSimulateSkipHumanAndBlocked(t *testing.T) {
	lane := loadNotes(t)
	res := runScenario(t, lane, "project:\n  steps:\n    publish: { skip: true }\n")
	wantRun(t, res, simulate.FinalCompleted, []string{"draft", "check"})
	skipped := false
	for _, e := range res.Timeline {
		if e.Kind == simulate.KindSkipped && e.Step == "publish" && e.Reason == "skip" {
			skipped = true
		}
	}
	if !skipped {
		t.Fatalf("the skipped step is missing:\n%s", strings.Join(kinds(res), "\n"))
	}
	res = runScenario(t, lane, "project:\n  steps:\n    publish: { by: human }\n")
	if res.Final != simulate.FinalCompleted || res.Asks != 1 {
		t.Fatalf("a step a person does: %q %d\n%s", res.Final, res.Asks, strings.Join(kinds(res), "\n"))
	}
	person := false
	for _, e := range res.Timeline {
		if (e.Kind == simulate.KindAsk || e.Kind == simulate.KindProtectedStop) && e.Who == "person" && e.Step == "publish" {
			person = true
		}
	}
	if !person {
		t.Fatalf("the person's ask is missing:\n%s", strings.Join(kinds(res), "\n"))
	}
	res = runScenario(t, lane, "script:\n  draft:\n    - blocked: dependency unavailable\n")
	wantRun(t, res, simulate.FinalBlocked, []string{"draft"})
	if last := res.Timeline[len(res.Timeline)-1]; last.Kind != simulate.KindStop || last.Status != simulate.FinalBlocked || !strings.Contains(last.Reason, "dependency unavailable") {
		t.Fatalf("the blocked stop: %+v", last)
	}
}

func TestSimulateExpectAndInvalidScenarios(t *testing.T) {
	lane := loadNotes(t)
	res := runScenario(t, lane, "expect:\n  steps: [draft, publish]\n  final: blocked\n  asks: 2\n  rewinds: 1\n")
	if res.OK || len(res.Mismatches) != 4 || !strings.Contains(strings.Join(res.Mismatches, "\n"), "final: want blocked, got completed") {
		t.Fatalf("an expect that does not hold fails the scenario: %+v", res.Mismatches)
	}
	for _, bad := range []struct{ yaml, want string }{
		{"script:\n  draft: [{fail: x}]\n", "draft is no gate"},
		{"script:\n  nowhere: [done]\n", "nowhere is no step of lane notes"},
		{"script:\n  check: [{fail: x, owner: waive}]\n", "needs a waivable gate"},
		{"project:\n  steps:\n    draft: { skip: true }\n", "draft is not skippable"},
		{"project:\n  steps:\n    check: { by: human }\n", "check is not human_mergeable"},
		{"expect:\n  final: done\n", "expect.final"},
	} {
		res := runScenario(t, lane, bad.yaml)
		if res.OK || res.Final != "" || !strings.Contains(res.Error, bad.want) || len(res.Timeline) != 0 {
			t.Errorf("%q: want an invalid scenario naming %q, got %+v", bad.yaml, bad.want, res)
		}
	}
	// a malformed file is refused at its load
	path := filepath.Join(t.TempDir(), "bad.yaml")
	if err := os.WriteFile(path, []byte("scirpt: {}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := simulate.Load(path); err == nil || !strings.Contains(err.Error(), "scirpt") {
		t.Fatalf("an unknown key: %v", err)
	}
	if err := os.WriteFile(path, []byte("script:\n  check: [{fail: x, answer: y}]\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := simulate.Load(path); err == nil || !strings.Contains(err.Error(), "answer is no key of a fail outcome") {
		t.Fatalf("a foreign outcome key: %v", err)
	}
	for body, want := range map[string]string{
		"project:\n  stpes: {}\n":                         "project takes steps, not stpes",
		"project:\n  steps:\n    draft: { skpi: true }\n": "project.steps.draft takes skip, by, params, not skpi",
	} {
		if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
		if _, err := simulate.Load(path); err == nil || !strings.Contains(err.Error(), want) {
			t.Fatalf("%q: want %q, got %v", body, want, err)
		}
	}
}

func TestSimulateAutoScenarios(t *testing.T) {
	lane := loadNotes(t)
	var names []string
	finals := map[string]string{}
	for _, sc := range simulate.Auto(lane) {
		names = append(names, sc.Name)
		res := simulate.Run(context.Background(), lane, sc, simulate.Options{})
		if !res.OK || res.Error != "" {
			t.Fatalf("%s: %+v\n%s", sc.Name, res, strings.Join(kinds(res), "\n"))
		}
		finals[sc.Name] = res.Final
	}
	want := []string{"auto:all-green", "auto:gate-fail:check", "auto:rewinds-exhausted:check", "auto:skip:publish", "auto:human:publish"}
	if !reflect.DeepEqual(names, want) {
		t.Fatalf("auto scenarios %v, want %v", names, want)
	}
	if finals["auto:rewinds-exhausted:check"] != simulate.FinalAwaitingOwner || finals["auto:all-green"] != simulate.FinalCompleted || finals["auto:gate-fail:check"] != simulate.FinalCompleted {
		t.Fatalf("auto finals: %v", finals)
	}
}

// The timeline is the driver's deterministic record (no stamps, no
// paths), and the run writes nothing into the lane directory.
func TestSimulateIsDeterministicAndLeavesTheLane(t *testing.T) {
	lane := loadNotes(t)
	before := treeSums(t, filepath.Dir(lane.Dir))
	yaml := "script:\n  check: [{fail: red}]\n  draft: [done, {ask: 'why?', answer: because}]\n"
	a, b := runScenario(t, lane, yaml), runScenario(t, lane, yaml)
	ja, _ := json.Marshal(a.Timeline)
	jb, _ := json.Marshal(b.Timeline)
	if string(ja) != string(jb) {
		t.Fatalf("two runs differ:\n%s\n%s", ja, jb)
	}
	if strings.Contains(string(ja), os.TempDir()) {
		t.Fatalf("the timeline carries a path: %s", ja)
	}
	if after := treeSums(t, filepath.Dir(lane.Dir)); !reflect.DeepEqual(before, after) {
		t.Fatalf("the lanes root changed:\n%v\n%v", before, after)
	}
}

func treeSums(t *testing.T, root string) map[string]string {
	t.Helper()
	out := map[string]string{}
	err := filepath.Walk(root, func(p string, info os.FileInfo, err error) error {
		if err != nil || info.IsDir() {
			return err
		}
		raw, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		sum := sha256.Sum256(raw)
		out[p] = hex.EncodeToString(sum[:])
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return out
}

// The dispatch bound stops the run before the dispatch it refuses: that
// dispatch never ran, so its step start is not on the timeline.
func TestSimulateDispatchBoundDropsTheUnrunStart(t *testing.T) {
	lane := loadNotes(t)
	res := simulate.Run(context.Background(), lane, scenario(t, "name: bounded\n"), simulate.Options{MaxDispatches: 2})
	if res.OK || res.Final != simulate.FinalLimit || strings.Join(res.Steps, ",") != "draft,check" {
		t.Fatalf("the bound: ok %v final %q steps %v\n%s", res.OK, res.Final, res.Steps, strings.Join(kinds(res), "\n"))
	}
	last := res.Timeline[len(res.Timeline)-1]
	if last.Kind != simulate.KindStop || last.Status != simulate.FinalLimit {
		t.Fatalf("the stop is the last event: %+v", last)
	}
	for _, e := range res.Timeline {
		if e.Kind == simulate.KindStepStart && e.Step == "publish" {
			t.Fatalf("the refused dispatch's start is on the timeline:\n%s", strings.Join(kinds(res), "\n"))
		}
	}
}

// The wrap (or the stop) is always the timeline's last event: a gate
// without on_fail failing inside the landing-lock interval ends the
// workflow, and the lock's release lands before the wrap.
func TestSimulateWrapIsLast(t *testing.T) {
	root := filepath.Join(t.TempDir(), "workflows")
	if err := os.MkdirAll(filepath.Join(root, workflow.SharedDir), 0o755); err != nil {
		t.Fatal(err)
	}
	dir := workflowtest.WriteLane(t, root, "gated", "landing_lock: { enter: a, exit: b }\nsteps:\n  - id: a\n  - id: b\n    gate: true\n")
	lane, errs := workflow.Load(dir)
	if len(errs) > 0 {
		t.Fatal(errs)
	}
	res := runScenario(t, lane, "script:\n  b: [{fail: red}]\n")
	got := kinds(res)
	if res.Final != simulate.FinalFailedGate || len(got) < 2 || got[len(got)-1] != "wrap::failed_gate" || got[len(got)-2] != "landing_lock:b:exit" {
		t.Fatalf("the wrap comes last, after the lock's release:\n%s", strings.Join(got, "\n"))
	}
}
