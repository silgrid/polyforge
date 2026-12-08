package server

// release_bind_test.go: binding the release lane is a maintainer's release
// confirmation — never at create, only together with needs_owner → ready,
// only by a maintainer or an admin; a bound work item reaches ready again
// only from parked under the same gate, and never goes back to the prepare
// phase.

import (
	"net/http"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
)

func TestReleaseLaneIsBoundOnlyByAMaintainersConfirmation(t *testing.T) {
	e := newActorEnv(t)
	create := func(key string, body map[string]any) (int, []byte, string) {
		var wi struct {
			ID string `json:"id"`
		}
		code, raw := e.do(t, "POST", "/api/v1/work-items", key, body, &wi)
		return code, raw, wi.ID
	}
	move := func(key, wi, from, to string) (int, []byte) {
		return e.do(t, "POST", "/api/v1/work-items/"+wi+"/transition", key, api.TransitionRequest{From: from, To: to}, nil)
	}
	confirm := func(key, wi string) (int, []byte) {
		return e.do(t, "PATCH", "/api/v1/work-items/"+wi, key, map[string]any{
			"bundle_name": "release",
			"transition":  map[string]any{"from": api.StatusNeedsOwner, "to": api.StatusReady, "note": "release confirmed"},
		}, nil)
	}
	statusOf := func(wi string) (string, string) {
		var got struct {
			Status     string  `json:"status"`
			BundleName *string `json:"bundle_name"`
		}
		if code, raw := e.do(t, "GET", "/api/v1/work-items/"+wi, e.key, nil, &got); code != 200 {
			t.Fatalf("get %s: %d %s", wi, code, raw)
		}
		b := ""
		if got.BundleName != nil {
			b = *got.BundleName
		}
		return got.Status, b
	}

	// R1: filing on the release lane is refused, whoever files, whatever the status asked
	for _, key := range []string{e.alice, e.maint, e.key} {
		code, raw, _ := create(key, map[string]any{"project": "alpha", "goal": "ship v2", "bundle_name": "release"})
		e.wantErr(t, "create on the release lane", code, raw, api.ErrCoreConflict, "RELEASE_NEEDS_CONFIRM", http.StatusConflict)
	}

	// a version ticket: unbound, through the prepare phase
	code, raw, wi := create(e.alice, map[string]any{"project": "alpha", "goal": "发版 v2", "milestone": "v2", "attrs": map[string]any{"release": map[string]any{"milestone": "v2"}}})
	if code != 201 {
		t.Fatalf("create the version ticket: %d %s", code, raw)
	}
	if code, raw := move(e.alice, wi, api.StatusDraft, api.StatusNeedsOwner); code != 200 {
		t.Fatalf("the gate's move to needs_owner: %d %s", code, raw)
	}

	// R2: binding alone, or with another move, is refused; a writer (even the reporter) may not confirm
	code, raw = e.do(t, "PATCH", "/api/v1/work-items/"+wi, e.maint, map[string]any{"bundle_name": "release"}, nil)
	e.wantErr(t, "binding without the transition", code, raw, api.ErrCoreConflict, "RELEASE_NEEDS_CONFIRM", http.StatusConflict)
	code, raw = e.do(t, "PATCH", "/api/v1/work-items/"+wi, e.maint, map[string]any{
		"bundle_name": "release", "transition": map[string]any{"from": api.StatusNeedsOwner, "to": api.StatusDraft}}, nil)
	e.wantErr(t, "binding with another move", code, raw, api.ErrCoreConflict, "RELEASE_NEEDS_CONFIRM", http.StatusConflict)
	code, raw = confirm(e.alice, wi)
	e.wantErr(t, "the reporter confirming", code, raw, api.ErrAuthForbidden, "", http.StatusForbidden)
	code, raw = confirm(e.bob, wi)
	e.wantErr(t, "a writer confirming", code, raw, api.ErrAuthForbidden, "", http.StatusForbidden)
	if st, b := statusOf(wi); st != api.StatusNeedsOwner || b != "" {
		t.Fatalf("after the refusals: %s %q, want needs_owner unbound", st, b)
	}

	// the maintainer confirms: bound and ready in one write
	if code, raw := confirm(e.maint, wi); code != 200 {
		t.Fatalf("the maintainer's confirmation: %d %s", code, raw)
	}
	if st, b := statusOf(wi); st != api.StatusReady || b != "release" {
		t.Fatalf("after the confirmation: %s %q, want ready on release", st, b)
	}

	// R4: a bound version ticket does not go back to the prepare phase
	code, raw = move(e.maint, wi, api.StatusReady, api.StatusNeedsOwner)
	e.wantErr(t, "back to needs_owner", code, raw, api.ErrCoreConflict, "RELEASE_BOUND", http.StatusConflict)
	code, raw = move(e.maint, wi, api.StatusReady, api.StatusDraft)
	e.wantErr(t, "back to draft", code, raw, api.ErrCoreConflict, "RELEASE_BOUND", http.StatusConflict)

	// R3: parked → ready is the maintainer's; parked → draft is refused
	if _, err := e.db.Exec(`UPDATE work_items SET status=?1 WHERE id=?2`, api.StatusParked, wi); err != nil {
		t.Fatal(err)
	}
	code, raw = e.do(t, "POST", "/api/v1/work-items/"+wi+"/resume-parked", e.alice, map[string]any{"to": api.StatusReady}, nil)
	e.wantErr(t, "the reporter resuming a parked release", code, raw, api.ErrAuthForbidden, "", http.StatusForbidden)
	code, raw = e.do(t, "POST", "/api/v1/work-items/"+wi+"/resume-parked", e.maint, map[string]any{"to": api.StatusDraft}, nil)
	e.wantErr(t, "a parked release to draft", code, raw, api.ErrCoreConflict, "RELEASE_BOUND", http.StatusConflict)
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+wi+"/resume-parked", e.maint, map[string]any{"to": api.StatusReady}, nil); code != 200 {
		t.Fatalf("the maintainer resuming: %d %s", code, raw)
	}
	if st, _ := statusOf(wi); st != api.StatusReady {
		t.Fatalf("after the resume: %s, want ready", st)
	}

	// the admin confirms too; other lanes stay as they were
	_, _, wi2 := create(e.alice, map[string]any{"project": "alpha", "goal": "发版 v3", "milestone": "v3"})
	if code, raw := move(e.alice, wi2, api.StatusDraft, api.StatusNeedsOwner); code != 200 {
		t.Fatalf("to needs_owner: %d %s", code, raw)
	}
	if code, raw := confirm(e.key, wi2); code != 200 {
		t.Fatalf("the admin's confirmation: %d %s", code, raw)
	}
	code, raw, other := create(e.alice, map[string]any{"project": "alpha", "goal": "a fix", "bundle_name": "demo-bundle"})
	if code != 201 {
		t.Fatalf("another lane at create: %d %s", code, raw)
	}
	if code, raw := move(e.alice, other, api.StatusReady, api.StatusDraft); code != 200 {
		t.Fatalf("another lane back to draft by its writer: %d %s", code, raw)
	}
}

// TestKnownRedWaiverIsAMaintainers: a waiver needs a project maintainer or
// an admin, a known red that is open or not fixed, a reason and an end
// later than now; it lands in known_red.waived with who signed it.
func TestKnownRedWaiverIsAMaintainers(t *testing.T) {
	e := newActorEnv(t)
	file := func(attrs map[string]any) string {
		var wi struct {
			ID string `json:"id"`
		}
		if code, raw := e.do(t, "POST", "/api/v1/work-items", e.alice, map[string]any{"project": "alpha", "goal": "fix the red", "attrs": attrs}, &wi); code != 201 {
			t.Fatalf("create: %d %s", code, raw)
		}
		return wi.ID
	}
	red := func(state string) map[string]any {
		return map[string]any{"known_red": map[string]any{"branch": "main", "state": state, "tests": []any{}}}
	}
	waive := func(key, wi string, body map[string]any) (int, []byte) {
		return e.do(t, "POST", "/api/v1/work-items/"+wi+"/known-red/waive", key, body, nil)
	}
	later := time.Now().Add(48 * time.Hour).UTC().Format(time.RFC3339)
	ok := map[string]any{"reason": "flaky on one CI host only", "until": later}

	wi := file(red("open"))
	code, raw := waive(e.alice, wi, ok)
	e.wantErr(t, "a writer waiving", code, raw, api.ErrAuthForbidden, "", http.StatusForbidden)
	code, raw = waive(e.maint, wi, map[string]any{"reason": " ", "until": later})
	e.wantErr(t, "no reason", code, raw, api.ErrCoreBadInput, "", http.StatusBadRequest)
	code, raw = waive(e.maint, wi, map[string]any{"reason": "r", "until": "2020-01-01T00:00:00Z"})
	e.wantErr(t, "an end already past", code, raw, api.ErrCoreBadInput, "", http.StatusBadRequest)
	code, raw = waive(e.maint, wi, map[string]any{"reason": "r", "until": "tomorrow"})
	e.wantErr(t, "an unreadable end", code, raw, api.ErrCoreBadInput, "", http.StatusBadRequest)
	code, raw = waive(e.maint, file(nil), ok)
	e.wantErr(t, "no known red", code, raw, api.ErrCoreConflict, "NO_KNOWN_RED", http.StatusConflict)
	code, raw = waive(e.maint, file(red("fixed")), ok)
	e.wantErr(t, "a fixed red", code, raw, api.ErrCoreConflict, "NO_KNOWN_RED", http.StatusConflict)
	code, raw = waive(e.maint, file(red("not_fixed")), ok)
	e.wantErr(t, "a not fixed red (a new fix ticket carries it)", code, raw, api.ErrCoreConflict, "NO_KNOWN_RED", http.StatusConflict)

	var got struct {
		Attrs struct {
			KnownRed struct {
				State  string            `json:"state"`
				Branch string            `json:"branch"`
				Waived map[string]string `json:"waived"`
			} `json:"known_red"`
		} `json:"attrs"`
	}
	if code, raw := waive(e.maint, wi, ok); code != 200 {
		t.Fatalf("the maintainer's waiver: %d %s", code, raw)
	}
	if code, raw := e.do(t, "GET", "/api/v1/work-items/"+wi, e.key, nil, &got); code != 200 {
		t.Fatalf("get: %d %s", code, raw)
	}
	w := got.Attrs.KnownRed.Waived
	if got.Attrs.KnownRed.State != "waived" || got.Attrs.KnownRed.Branch != "main" || w["reason"] != "flaky on one CI host only" || w["until"] != later || w["by"] != e.maintID || w["at"] == "" {
		t.Fatalf("the waived red: %+v", got.Attrs.KnownRed)
	}
	if code, raw := waive(e.key, wi, map[string]any{"reason": "extended", "until": later}); code != 200 {
		t.Fatalf("the admin's renewal of a waived red: %d %s", code, raw)
	}
}
