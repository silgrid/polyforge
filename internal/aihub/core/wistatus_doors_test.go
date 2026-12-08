package core

// carries: internal/aihub/core/wistatus.go, internal/aihub/core/workitem.go, internal/aihub/core/session.go, internal/aihub/core/attrs.go, internal/aihub/core/queue.go, internal/aihub/core/owner.go

// wistatus_doors_test.go — each door's own rules on top of the table
// (wistatus_test.go): the preparation door's compare-and-set and
// waiting_on, the session end's wrapping and done, the operator pause
// that never wraps up, force-end from wrapping, resume-parked's two
// exits, the cancel and wrap sets, the create's status and source, the
// create-time relations, the new dependency kinds that hold nothing back,
// the current step mark and the list's status and source filters.

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

func mustStatus(t *testing.T, env *testEnv, id, want string) *WIView {
	t.Helper()
	wi, err := env.WIs.Get(id, GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if wi.Status != want {
		t.Fatalf("%s is %s, want %s", id, wi.Status, want)
	}
	return wi
}

func wantReason(t *testing.T, err error, code, reason, what string) {
	t.Helper()
	if !IsCode(err, code) || ErrorReason(err) != reason {
		t.Fatalf("%s: want %s %s, got %v", what, code, reason, err)
	}
}

func TestTransitionDoorCompareAndSetAndWaitingOn(t *testing.T) {
	env := newEnv(t)
	id := mustCreateWI(t, env, "prep", nil, "")
	mustStatus(t, env, id, api.StatusDraft)
	tr := func(from, to string) error {
		_, err := env.WIs.Transition(id, env.UserID, api.TransitionRequest{From: from, To: to, Note: "n"})
		return err
	}
	if err := tr(api.StatusDraft, api.StatusNeedsOwner); err != nil {
		t.Fatal(err)
	}
	wi := mustStatus(t, env, id, api.StatusNeedsOwner)
	if wi.WaitingOn == nil || *wi.WaitingOn != "owner" {
		t.Fatalf("needs_owner waits on owner: %v", wi.WaitingOn)
	}
	p := payloadOf(t, lastEventOf(t, env, id, "status_changed"))
	if p["from"] != api.StatusDraft || p["to"] != api.StatusNeedsOwner || p["note"] != "n" {
		t.Fatalf("status_changed payload %v", p)
	}
	wantReason(t, tr(api.StatusDraft, api.StatusReady), api.ErrCoreConflict, "STATUS_CHANGED", "a stale from")
	wantReason(t, tr(api.StatusNeedsOwner, api.StatusRunning), api.ErrCoreConflict, "ILLEGAL_TRANSITION", "transition to running")
	wantReason(t, tr(api.StatusNeedsOwner, api.StatusDone), api.ErrCoreConflict, "ILLEGAL_TRANSITION", "transition to done")
	if err := tr("queued", api.StatusReady); !IsCode(err, api.ErrCoreBadInput) {
		t.Fatalf("an old status word: %v", err)
	}
	if err := tr(api.StatusNeedsOwner, api.StatusReady); err != nil {
		t.Fatal(err)
	}
	if wi := mustStatus(t, env, id, api.StatusReady); wi.WaitingOn != nil {
		t.Fatalf("leaving needs_owner clears the owner wait: %v", *wi.WaitingOn)
	}
	// a dependency wait the owner set stays across a move
	if _, err := env.WIs.Patch(id, map[string]json.RawMessage{"waiting_on": json.RawMessage(`"dependency:x#1"`)}, env.UserID); err != nil {
		t.Fatal(err)
	}
	if err := tr(api.StatusReady, api.StatusDraft); err != nil {
		t.Fatal(err)
	}
	if wi := mustStatus(t, env, id, api.StatusDraft); wi.WaitingOn == nil || *wi.WaitingOn != "dependency:x#1" {
		t.Fatalf("a dependency wait must survive: %v", wi.WaitingOn)
	}
	// the PATCH field moves the status in the content write's transaction
	wi, err := env.WIs.Patch(id, map[string]json.RawMessage{
		"content":    json.RawMessage(`"## 分析\nx"`),
		"transition": json.RawMessage(`{"from":"draft","to":"needs_owner"}`),
	}, env.UserID)
	if err != nil || wi.Status != api.StatusNeedsOwner || wi.Content == nil {
		t.Fatalf("PATCH with transition: %v %+v", err, wi)
	}
	_, err = env.WIs.Patch(id, map[string]json.RawMessage{
		"content":    json.RawMessage(`"lost"`),
		"transition": json.RawMessage(`{"from":"draft","to":"ready"}`),
	}, env.UserID)
	wantReason(t, err, api.ErrCoreConflict, "STATUS_CHANGED", "a PATCH whose move is stale")
	if wi := mustStatus(t, env, id, api.StatusNeedsOwner); *wi.Content == "lost" {
		t.Fatal("a refused move wrote the content")
	}
	// one confirm binds the lane, writes the body and leaves needs_owner in
	// one transaction (the unbound ticket above is needs_owner)
	wi, err = env.WIs.Patch(id, map[string]json.RawMessage{
		"bundle_name": json.RawMessage(`"develop"`),
		"content":     json.RawMessage(`"## 分析\nconfirmed"`),
		"transition":  json.RawMessage(`{"from":"needs_owner","to":"ready"}`),
	}, env.UserID)
	if err != nil || wi.Status != api.StatusReady || wi.BundleName == nil || *wi.BundleName != "develop" || *wi.Content != "## 分析\nconfirmed" {
		t.Fatalf("bind, write and move in one PATCH: %v %+v", err, wi)
	}
	// a stale move takes the binding and the body down with it
	_, err = env.WIs.Patch(id, map[string]json.RawMessage{
		"bundle_name": json.RawMessage(`"micro"`),
		"content":     json.RawMessage(`"lost"`),
		"transition":  json.RawMessage(`{"from":"needs_owner","to":"ready"}`),
	}, env.UserID)
	wantReason(t, err, api.ErrCoreConflict, "STATUS_CHANGED", "a stale bind-and-move")
	if wi := mustStatus(t, env, id, api.StatusReady); *wi.BundleName != "develop" || *wi.Content == "lost" {
		t.Fatalf("a refused move bound or wrote: %+v", wi)
	}
	// a held work item takes no preparation move
	run := mustCreateExecWI(t, env, "held", nil, "")
	m := NewSessionManager(env.DB)
	mustSessionClaim(t, m, env, run, strings.Repeat("a1", 16))
	_, err = env.WIs.Transition(run, env.UserID, api.TransitionRequest{From: api.StatusRunning, To: api.StatusReady})
	wantReason(t, err, api.ErrCoreConflict, "ILLEGAL_TRANSITION", "a running work item moved by the preparation door")
}

func TestSessionEndWrappingThenDone(t *testing.T) {
	env, m := sessionEnv(t)
	secret := strings.Repeat("b2", 16)
	id := mustCreateExecWI(t, env, "wrap", nil, "")
	mustSessionClaim(t, m, env, id, secret)
	end := func(status string) error {
		return m.End(id, api.SessionEndRequest{SessionID: secret, Status: status}, env.UserID)
	}
	wantReason(t, end(api.StatusDone), api.ErrCoreConflict, "ILLEGAL_TRANSITION", "done straight from running")
	if err := end(api.StatusWrapping); err != nil {
		t.Fatal(err)
	}
	wi := mustStatus(t, env, id, api.StatusWrapping)
	if wi.SessionFingerprint == "" {
		t.Fatal("wrapping must keep the session")
	}
	if err := end(api.StatusWrapping); err != nil {
		t.Fatalf("a repeated wrapping is the same verdict: %v", err)
	}
	wantReason(t, m.Pause(id, secret, true, "", env.UserID), api.ErrCoreConflict, "ILLEGAL_TRANSITION", "pausing a wrapping work item")
	if _, err := env.WIs.Cancel(id, env.UserID, api.CancelRequest{}); !IsCode(err, api.ErrCoreConflict) {
		t.Fatalf("cancelling a wrapping work item: %v", err)
	}
	if err := end(api.StatusDone); err != nil {
		t.Fatal(err)
	}
	wi = mustStatus(t, env, id, api.StatusDone)
	if wi.SessionFingerprint != "" || wi.ClosedAt == nil {
		t.Fatalf("done clears the session and closes: %+v", wi)
	}
	if err := m.End(id, api.SessionEndRequest{SessionID: secret, Status: "wrapped"}, env.UserID); !IsCode(err, api.ErrCoreBadInput) {
		t.Fatalf("the old verdict word: %v", err)
	}
}

func TestPausedToWrappingOnlyForADaemonPause(t *testing.T) {
	env, m := sessionEnv(t)
	for _, operator := range []bool{false, true} {
		secret := strings.Repeat("c", 31) + map[bool]string{false: "1", true: "2"}[operator]
		id := mustCreateExecWI(t, env, "replay", nil, "")
		mustSessionClaim(t, m, env, id, secret)
		if err := m.Pause(id, secret, operator, "", env.UserID); err != nil {
			t.Fatal(err)
		}
		err := m.End(id, api.SessionEndRequest{SessionID: secret, Status: api.StatusWrapping}, env.UserID)
		if operator {
			wantReason(t, err, api.ErrCoreConflict, "ILLEGAL_TRANSITION", "wrapping an operator-paused work item")
			mustStatus(t, env, id, api.StatusPaused)
			continue
		}
		if err != nil {
			t.Fatalf("a daemon-paused replay to wrapping: %v", err)
		}
		mustStatus(t, env, id, api.StatusWrapping)
	}
}

func TestForceEndFromWrappingAndTheStepMark(t *testing.T) {
	env, m := sessionEnv(t)
	secret := strings.Repeat("d3", 16)
	id := mustCreateExecWI(t, env, "mark", nil, "")
	mark := func(machine, value string) error {
		_, err := env.WIs.WriteAttr(id, api.AttrsWriteRequest{Key: api.CurrentStepKey, Value: json.RawMessage(value)}, env.UserID, machine)
		return err
	}
	good := `{"step":"build","since":"2026-12-07T09:00:00Z","machine":"m1"}`
	wantReason(t, mark("m1", good), api.ErrCoreConflict, "EXECUTION_STATE_REJECTED", "a mark on an unheld work item")
	mustSessionClaim(t, m, env, id, secret)
	before := mustStatus(t, env, id, api.StatusRunning).UpdatedAt
	wantReason(t, mark("m2", strings.ReplaceAll(good, "m1", "m2")), api.ErrCoreConflict, "EXECUTION_STATE_REJECTED", "a mark from another machine")
	for _, bad := range []string{`{"step":"build"}`, `{"step":"","since":"2026-12-07T09:00:00Z","machine":"m1"}`,
		`{"step":"b","since":"yesterday","machine":"m1"}`, `{"step":"b","since":"2026-12-07T09:00:00Z","machine":"m9"}`, `"build"`} {
		if err := mark("m1", bad); !IsCode(err, api.ErrCoreBadInput) {
			t.Fatalf("mark %s: %v", bad, err)
		}
	}
	if err := mark("m1", good); err != nil {
		t.Fatal(err)
	}
	wi := mustStatus(t, env, id, api.StatusRunning)
	if wi.Attrs[api.CurrentStepKey] == nil || wi.UpdatedAt != before {
		t.Fatalf("the mark is written without an edit's updated_at: %v %s/%s", wi.Attrs, wi.UpdatedAt, before)
	}
	if err := m.End(id, api.SessionEndRequest{SessionID: secret, Status: api.StatusWrapping}, env.UserID); err != nil {
		t.Fatal(err)
	}
	if err := m.ForceEnd(id, "host lost", env.UserID); err != nil {
		t.Fatalf("force-end from wrapping: %v", err)
	}
	wi = mustStatus(t, env, id, api.StatusReady)
	if _, has := wi.Attrs[api.CurrentStepKey]; has || wi.SessionFingerprint != "" {
		t.Fatalf("force-end clears the session and the mark: %+v", wi)
	}
	p := payloadOf(t, lastEventOf(t, env, id, "session_superseded"))
	if p["from"] != api.StatusWrapping || p["to"] != api.StatusReady {
		t.Fatalf("session_superseded %v", p)
	}
	// a session end clears the mark too
	secret2 := strings.Repeat("d4", 16)
	mustSessionClaim(t, m, env, id, secret2)
	if err := mark("m1", good); err != nil {
		t.Fatal(err)
	}
	if err := m.End(id, api.SessionEndRequest{SessionID: secret2, Status: api.StatusParked, HeadSHA: "h1"}, env.UserID); err != nil {
		t.Fatal(err)
	}
	wi = mustStatus(t, env, id, api.StatusParked)
	if _, has := wi.Attrs[api.CurrentStepKey]; has || wi.WaitingOn == nil || *wi.WaitingOn != "owner" {
		t.Fatalf("parked: no mark, waits on owner: %+v", wi)
	}
	if seal, _ := wi.Attrs["parked_seal"].(map[string]any); seal["head"] != "h1" {
		t.Fatalf("parked records the seal: %v", wi.Attrs)
	}
}

// The step history is replayed from the attrs_written events alone: each
// mark carries the step it starts and, optionally, how the one before it
// ended; the event copies the mark's value (and no other key's).
func TestStepMarkCarriesTheLastStepAndItsEventTheValue(t *testing.T) {
	env, m := sessionEnv(t)
	secret := strings.Repeat("d5", 16)
	id := mustCreateExecWI(t, env, "history", nil, "")
	mustSessionClaim(t, m, env, id, secret)
	mark := func(value string) error {
		_, err := env.WIs.WriteAttr(id, api.AttrsWriteRequest{Key: api.CurrentStepKey, Value: json.RawMessage(value)}, env.UserID, "m1")
		return err
	}
	first := `{"step":"build","since":"2026-12-07T09:00:00Z","machine":"m1"}`
	second := `{"step":"review","since":"2026-12-07T09:10:00Z","machine":"m1","last":{"step":"build","outcome":"done","ended_at":"2026-12-07T09:09:59Z"}}`
	for _, v := range []string{first, second} {
		if err := mark(v); err != nil {
			t.Fatalf("mark %s: %v", v, err)
		}
	}
	for _, bad := range []string{
		`{"step":"r","since":"2026-12-07T09:00:00Z","machine":"m1","last":{"step":"build","outcome":"won","ended_at":"2026-12-07T09:00:00Z"}}`,
		`{"step":"r","since":"2026-12-07T09:00:00Z","machine":"m1","last":{"step":"","outcome":"done","ended_at":"2026-12-07T09:00:00Z"}}`,
		`{"step":"r","since":"2026-12-07T09:00:00Z","machine":"m1","last":{"step":"build","outcome":"done","ended_at":"soon"}}`,
		`{"step":"r","since":"2026-12-07T09:00:00Z","machine":"m1","last":{"step":"build","outcome":"done"}}`,
		`{"step":"r","since":"2026-12-07T09:00:00Z","machine":"m1","last":"build"}`,
		`{"step":"r","since":"2026-12-07T09:00:00Z","machine":"m1","next":"x"}`,
	} {
		if err := mark(bad); !IsCode(err, api.ErrCoreBadInput) {
			t.Fatalf("mark %s: %v", bad, err)
		}
	}
	if _, err := env.WIs.WriteAttr(id, attrsReq("note", `{"a":1}`, nil), env.UserID, "m1"); err != nil {
		t.Fatal(err)
	}
	evs, _ := env.WIs.Events(id)
	var values []string
	for _, e := range evs {
		if e.Type != "attrs_written" {
			continue
		}
		var p map[string]json.RawMessage
		_ = json.Unmarshal(e.Payload, &p)
		var key string
		_ = json.Unmarshal(p["key"], &key)
		if key != api.CurrentStepKey {
			if _, has := p["value"]; has {
				t.Fatalf("only the step mark's value is copied: %s", e.Payload)
			}
			continue
		}
		var v any
		_ = json.Unmarshal(p["value"], &v)
		b, _ := json.Marshal(v)
		values = append(values, string(b))
	}
	canon := func(s string) string {
		var v any
		_ = json.Unmarshal([]byte(s), &v)
		b, _ := json.Marshal(v)
		return string(b)
	}
	if want := []string{canon(first), canon(second)}; fmt.Sprint(values) != fmt.Sprint(want) {
		t.Fatalf("the events replay the marks: %v, want %v", values, want)
	}
}

func TestResumeParkedTwoExits(t *testing.T) {
	env, m := sessionEnv(t)
	park := func(goal string) string {
		id := blockedHeld(t, env, m, goal, "head1")
		mustStatus(t, env, id, api.StatusParked)
		return id
	}
	again := park("again")
	if _, err := env.WIs.ResumeParked(again, env.UserID, api.ResumeParkedRequest{}); !IsCode(err, api.ErrCoreBadInput) {
		t.Fatalf("resume-parked without to: %v", err)
	}
	if _, err := env.WIs.ResumeParked(again, env.UserID, api.ResumeParkedRequest{To: api.StatusRunning}); !IsCode(err, api.ErrCoreBadInput) {
		t.Fatalf("resume-parked to running: %v", err)
	}
	wi, err := env.WIs.ResumeParked(again, env.UserID, api.ResumeParkedRequest{To: api.StatusReady})
	if err != nil || wi.Status != api.StatusReady || wi.WaitingOn != nil {
		t.Fatalf("to ready: %v %+v", err, wi)
	}
	if _, has := wi.Attrs["parked_seal"]; !has {
		t.Fatal("another round keeps the seal")
	}
	redraft := park("redraft")
	wi, err = env.WIs.ResumeParked(redraft, env.UserID, api.ResumeParkedRequest{To: api.StatusDraft})
	if err != nil || wi.Status != api.StatusDraft {
		t.Fatalf("to draft: %v %+v", err, wi)
	}
	if _, has := wi.Attrs["parked_seal"]; has {
		t.Fatal("a new direction clears the seal")
	}
	if p := payloadOf(t, lastEventOf(t, env, redraft, "wi_resumed")); p["seal_cleared"] != true || p["to"] != api.StatusDraft {
		t.Fatalf("wi_resumed %v", p)
	}
	wantReason(t, func() error {
		_, err := env.WIs.ResumeParked(redraft, env.UserID, api.ResumeParkedRequest{To: api.StatusReady})
		return err
	}(), api.ErrCoreConflict, "NOT_PARKED", "resume-parked of a draft")
}

func TestSessionEndBackToDraft(t *testing.T) {
	env, m := sessionEnv(t)
	secret := strings.Repeat("e5", 16)
	id := blockedHeld(t, env, m, "goal changed", "head2")
	if _, err := env.WIs.ResumeParked(id, env.UserID, api.ResumeParkedRequest{To: api.StatusReady}); err != nil {
		t.Fatal(err)
	}
	mustSessionClaim(t, m, env, id, secret)
	if err := m.End(id, api.SessionEndRequest{SessionID: secret, Status: api.StatusDraft}, env.UserID); err != nil {
		t.Fatal(err)
	}
	wi := mustStatus(t, env, id, api.StatusDraft)
	if _, has := wi.Attrs["parked_seal"]; has || wi.SessionFingerprint != "" {
		t.Fatalf("back to draft clears the session and the seal: %+v", wi)
	}
}

func TestCancelAndWrapSets(t *testing.T) {
	env, m := sessionEnv(t)
	for _, st := range []string{api.StatusDraft, api.StatusNeedsOwner, api.StatusReady} {
		id := mustCreateWI(t, env, "cancel "+st, nil, "")
		if st != api.StatusDraft {
			if _, err := env.WIs.Transition(id, env.UserID, api.TransitionRequest{From: api.StatusDraft, To: st}); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := env.WIs.Cancel(id, env.UserID, api.CancelRequest{}); err != nil {
			t.Fatalf("cancel %s: %v", st, err)
		}
		id2 := mustCreateWI(t, env, "wrap "+st, nil, "")
		if st != api.StatusDraft {
			if _, err := env.WIs.Transition(id2, env.UserID, api.TransitionRequest{From: api.StatusDraft, To: st}); err != nil {
				t.Fatal(err)
			}
		}
		if wi, err := env.WIs.Wrap(id2, env.UserID, api.WrapRequest{}); err != nil || wi.Status != api.StatusDone {
			t.Fatalf("wrap %s: %v", st, err)
		}
	}
	run := mustCreateExecWI(t, env, "running", nil, "")
	mustSessionClaim(t, m, env, run, strings.Repeat("f6", 16))
	if _, err := env.WIs.Cancel(run, env.UserID, api.CancelRequest{}); !IsCode(err, api.ErrCoreConflict) {
		t.Fatalf("cancel running: %v", err)
	}
}

func TestCreateStatusAndSource(t *testing.T) {
	env := newEnv(t)
	bundle := strPtrTest("integrate")
	create := func(status, source string, b *string) (*WIView, error) {
		return env.WIs.Create(CreateRequest{Project: "alpha", Goal: "g", Reporter: env.UserID, Status: status, Source: source, BundleName: b})
	}
	for _, src := range []string{api.SourceHuman, api.SourceAI} {
		if _, err := create(api.StatusReady, src, bundle); !IsCode(err, api.ErrCoreBadInput) || ErrorReason(err) != "READY_NEEDS_BUTLER" {
			t.Fatalf("%s filing ready: %v", src, err)
		}
	}
	if _, err := create(api.StatusReady, api.SourceButler, nil); !IsCode(err, api.ErrCoreBadInput) || ErrorReason(err) != "READY_NEEDS_BUNDLE" {
		t.Fatalf("a ready create without a lane: %v", err)
	}
	wantReason(t, func() error { _, err := create(api.StatusRunning, "", nil); return err }(), api.ErrCoreConflict, "ILLEGAL_TRANSITION", "filing running")
	wi, err := create(api.StatusReady, api.SourceButler, bundle)
	if err != nil || wi.Status != api.StatusReady || wi.Source != api.SourceButler {
		t.Fatalf("the butler filing ready: %v %+v", err, wi)
	}
	// schedules are gone: a create naming one is refused, an older row keeps it
	for _, bad := range []string{"robot", "schedule:", "schedule:integrate", "schedule:Bad", "AI", "Butler"} {
		if _, err := create("", bad, nil); !IsCode(err, api.ErrCoreBadInput) {
			t.Fatalf("source %q: %v", bad, err)
		}
	}
	if _, err := env.DB.Exec(`INSERT INTO work_items(id,seq,project_id,goal,reporter,source,created_at,updated_at)
		SELECT 'wi_old_sched', MAX(seq)+1, project_id, 'old batch', reporter, 'schedule:integrate', created_at, updated_at
		  FROM work_items WHERE id=?1`, wi.ID); err != nil {
		t.Fatal(err)
	}
	if wi, err := create("", api.SourceAI, nil); err != nil || wi.Source != api.SourceAI || wi.Status != api.StatusDraft {
		t.Fatalf("an ai filing: %v %+v", err, wi)
	}
	for _, c := range []struct {
		source string
		want   int
	}{{"human", 0}, {"ai", 1}, {"butler", 1}, {"schedule", 1}, {"schedule:integrate", 1}, {"schedule:other", 0}} {
		items, _, err := env.WIs.List(ListFilters{Project: "alpha", Source: c.source})
		if err != nil || len(items) != c.want {
			t.Fatalf("source=%s: %d items (%v), want %d", c.source, len(items), err, c.want)
		}
	}
	if _, _, err := env.WIs.List(ListFilters{Source: "robot"}); !IsCode(err, api.ErrCoreBadInput) {
		t.Fatalf("an unknown source filter: %v", err)
	}
	for _, old := range []string{"queued", "blocked", "wrapped", "nope"} {
		if _, _, err := env.WIs.List(ListFilters{Status: old}); !IsCode(err, api.ErrCoreBadInput) {
			t.Fatalf("status=%s must be refused, got %v", old, err)
		}
	}
}

func TestCreateRelationsAndKindsThatHoldNothingBack(t *testing.T) {
	env, m := sessionEnv(t)
	culprit := mustCreateExecWI(t, env, "culprit", nil, "")
	original := mustCreateWI(t, env, "original", nil, "")
	fix, err := fileWI(env, CreateRequest{Project: "alpha", Goal: "fix the red", Reporter: env.UserID,
		BundleName: strPtrTest("develop"),
		Relations:  []Relation{{Kind: api.KindFixes, From: culprit}, {Kind: api.KindFollowsUp, From: original}}})
	if err != nil {
		t.Fatalf("create with relations: %v", err)
	}
	deps, err := env.WIs.Dependencies(fix.ID)
	if err != nil {
		t.Fatal(err)
	}
	kinds := map[string]string{}
	for _, e := range deps.BlockedBy {
		kinds[e.WI] = e.Kind
	}
	if kinds[culprit] != api.KindFixes || kinds[original] != api.KindFollowsUp || len(deps.BlockedBy) != 2 {
		t.Fatalf("relations written %+v", deps.BlockedBy)
	}
	// neither kind holds the new work item back: no waiting_for, in the
	// ready queue, claimable
	if fix.WaitingFor != nil {
		t.Fatalf("waiting_for %v", fix.WaitingFor)
	}
	q, err := env.WIs.ReadyQueue("alpha")
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, it := range q.Items {
		found = found || it.ID == fix.ID
	}
	if !found {
		t.Fatal("a fixes/follows_up edge took the work item out of the ready queue")
	}
	mustSessionClaim(t, m, env, fix.ID, strings.Repeat("a7", 16))
	// a blocks relation does hold it back, like after
	waiter, err := fileWI(env, CreateRequest{Project: "alpha", Goal: "waits", Reporter: env.UserID,
		BundleName: strPtrTest("develop"), Relations: []Relation{{Kind: api.KindBlocks, From: culprit}}})
	if err != nil || len(waiter.WaitingFor) != 1 {
		t.Fatalf("a blocks relation: %v %+v", err, waiter)
	}
	// AddDependency takes the new kinds, any status on the other side, no
	// cycle check
	if err := env.WIs.AddDependency(fix.ID, culprit, api.KindFollowsUp); err != nil {
		t.Fatalf("a follows_up edge back: %v", err)
	}
	// refusals: a bad kind, another project, an unknown work item
	if _, err := env.WIs.Create(CreateRequest{Project: "alpha", Goal: "g", Reporter: env.UserID,
		Relations: []Relation{{Kind: "causes", From: culprit}}}); !IsCode(err, api.ErrCoreBadInput) {
		t.Fatalf("a bad relation kind: %v", err)
	}
	if _, err := env.Admin.CreateProject(CreateProjectRequest{Name: "beta"}, env.UserID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.WIs.Create(CreateRequest{Project: "beta", Goal: "g", Reporter: env.UserID,
		Relations: []Relation{{Kind: api.KindFixes, From: culprit}}}); !IsCode(err, api.ErrCoreBadInput) {
		t.Fatalf("a cross-project relation: %v", err)
	}
	before, _, _ := env.WIs.List(ListFilters{Project: "alpha"})
	if _, err := env.WIs.Create(CreateRequest{Project: "alpha", Goal: "g", Reporter: env.UserID,
		Relations: []Relation{{Kind: api.KindFixes, From: culprit}, {Kind: api.KindFollowsUp, From: "alpha#999"}}}); !IsCode(err, api.ErrCoreNotFound) {
		t.Fatalf("an unknown relation target: %v", err)
	}
	if after, _, _ := env.WIs.List(ListFilters{Project: "alpha"}); len(after) != len(before) {
		t.Fatal("a refused create wrote a work item")
	}
}

func TestClaimForIsADeclaredStepsKeyTheClaimClears(t *testing.T) {
	env, m := sessionEnv(t)
	id := mustCreateExecWI(t, env, "fix the red", nil, "")
	write := func(value string) error {
		_, err := env.WIs.WriteAttr(id, api.AttrsWriteRequest{Key: api.ClaimForKey, Value: json.RawMessage(value)}, env.UserID, "m1")
		return err
	}
	for _, bad := range []string{`{"user":"` + env.UserIDB + `"}`, `{"user":"` + env.UserIDB + `","reason":"blame:x"}`,
		`{"user":"` + env.UserIDB + `","reason":"fixes:"}`, `{"user":"usr_nobody","reason":"fixes:alpha#1"}`, `"x"`} {
		if err := write(bad); !IsCode(err, api.ErrCoreBadInput) {
			t.Fatalf("claim_for %s: %v", bad, err)
		}
	}
	good := `{"user":"` + env.UserIDB + `","reason":"fixes:alpha#1"}`
	if err := write(good); err != nil {
		t.Fatal(err)
	}
	if wi := mustStatus(t, env, id, api.StatusReady); wi.Attrs[api.ClaimForKey] == nil {
		t.Fatalf("claim_for not written: %v", wi.Attrs)
	}
	if _, err := env.WIs.Create(CreateRequest{Project: "alpha", Goal: "g", Reporter: env.UserID,
		Attrs: map[string]any{api.ClaimForKey: map[string]any{"user": env.UserIDB, "reason": "fixes:x"}}}); !IsCode(err, api.ErrCoreBadInput) {
		t.Fatalf("a create planting claim_for: %v", err)
	}
	mustSessionClaim(t, m, env, id, strings.Repeat("c8", 16))
	if wi := mustStatus(t, env, id, api.StatusRunning); wi.Attrs[api.ClaimForKey] != nil {
		t.Fatalf("the claim must clear claim_for: %v", wi.Attrs)
	}
	wantReason(t, write(good), api.ErrCoreConflict, "EXECUTION_STATE_REJECTED", "claim_for on a running work item")
}
