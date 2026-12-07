package server

// followups_test.go: the follow-up ledger's HTTP face. A workflow step
// reports only through the machine holding its work item's session while
// it wraps up; a report of an item the ledger has (same fingerprint, or
// recurs) adds a source instead of a row; a member reports for a work item
// it may decide on; the list counts and pages; a claim is a writer's, a
// dismissal a decision; a claim whose work item was canceled reads as
// unclaimed, and a recurrence after the claiming work item finished puts
// the item back; a create that claims items is all or nothing.

import (
	"crypto/ed25519"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

var fuNonce int

// signedReport sends a machine-face report with a fresh nonce, as the
// station's client does.
func signedReport(t *testing.T, e *srvEnv, wi, machine string, priv ed25519.PrivateKey, req api.FollowupAdd) (int, []byte) {
	t.Helper()
	fuNonce++
	req.Nonce = strconv.Itoa(fuNonce)
	return e.doSigned(t, "POST", "/api/v1/work-items/"+wi+"/followups", e.key, machine, priv, 0, req)
}

// holdSession puts wi into a session machine holds, with status.
func holdSession(t *testing.T, e *srvEnv, wi, machine, status string) {
	t.Helper()
	if _, err := e.db.Exec(`UPDATE work_items SET status=?3, session_machine=?2, session_hash='h', session_fingerprint='f' WHERE id=?1`,
		wi, machine, status); err != nil {
		t.Fatal(err)
	}
}

func setStatus(t *testing.T, e *srvEnv, wi, status string) {
	t.Helper()
	if _, err := e.db.Exec(`UPDATE work_items SET status=?2, session_machine=NULL, session_hash=NULL WHERE id=?1`, wi, status); err != nil {
		t.Fatal(err)
	}
}

func TestFollowupStepReportsOnlyFromTheHoldingMachineWhileWrapping(t *testing.T) {
	e := newSrvEnv(t)
	wi := createExecWIOverHTTP(t, e, "fu step")
	path := "/api/v1/work-items/" + wi + "/followups"
	body := api.FollowupAdd{Title: "F1 retry budget is not logged", Body: "seen in the gate log", Area: "core", Step: "wrap", NoteID: "win_1"}

	if code, raw := e.do(t, "POST", path, e.key, body, nil); code != http.StatusUnauthorized {
		t.Fatalf("an unsigned report: %d %s", code, raw)
	}
	priv, _ := signedMachineFor(t, e, "m_fu", e.adminID)
	other, _ := signedMachineFor(t, e, "m_fu_other", e.adminID)
	if code, raw := signedReport(t, e, wi, "m_fu", priv, body); code != http.StatusConflict || !strings.Contains(string(raw), "NOT_SESSION_MACHINE") {
		t.Fatalf("a work item no machine holds: %d %s", code, raw)
	}
	holdSession(t, e, wi, "m_fu", api.StatusPaused)
	if code, raw := signedReport(t, e, wi, "m_fu", priv, body); code != http.StatusConflict || !strings.Contains(string(raw), "NOT_WRAPPING") {
		t.Fatalf("a paused work item: %d %s", code, raw)
	}
	holdSession(t, e, wi, "m_fu", api.StatusRunning)
	if code, raw := signedReport(t, e, wi, "m_fu", priv, body); code != http.StatusConflict || !strings.Contains(string(raw), "NOT_WRAPPING") {
		t.Fatalf("a running work item (not wrapping up yet): %d %s", code, raw)
	}
	holdSession(t, e, wi, "m_fu", api.StatusWrapping)
	if code, raw := signedReport(t, e, wi, "m_fu_other", other, body); code != http.StatusConflict || !strings.Contains(string(raw), "NOT_SESSION_MACHINE") {
		t.Fatalf("another machine: %d %s", code, raw)
	}
	withWI := body
	withWI.WorkItem = wi
	if code, raw := signedReport(t, e, wi, "m_fu", priv, withWI); code != http.StatusBadRequest {
		t.Fatalf("work_item on the path's route: %d %s", code, raw)
	}

	var first api.FollowupAddResult
	if code, raw := signedReport(t, e, wi, "m_fu", priv, body); code != http.StatusOK {
		t.Fatalf("the holder's report: %d %s", code, raw)
	} else if err := jsonInto(raw, &first); err != nil {
		t.Fatal(err)
	}
	f := first.Followup
	if !first.Created || !first.Linked || f.FP != "retry-budget-is-not-logged" || f.State != api.FollowupUnclaimed ||
		f.Severity != api.FollowupSeverityUnrated || f.Occurrences != 1 || f.Sources[0].Step != "wrap" ||
		f.Sources[0].MachineID != "m_fu" || f.Sources[0].NoteID != "win_1" || f.Project != "alpha" {
		t.Fatalf("the first report: %+v", first)
	}
	var again api.FollowupAddResult
	if code, raw := signedReport(t, e, wi, "m_fu", priv, body); code != http.StatusOK {
		t.Fatalf("the same report again: %d %s", code, raw)
	} else if err := jsonInto(raw, &again); err != nil {
		t.Fatal(err)
	}
	if again.Created || again.Linked || again.Followup.ID != f.ID || again.Followup.Occurrences != 1 {
		t.Fatalf("a repeated report changes nothing: %+v", again)
	}

	wi2 := createExecWIOverHTTP(t, e, "fu step 2")
	holdSession(t, e, wi2, "m_fu", api.StatusWrapping)
	var second api.FollowupAddResult
	code, raw := signedReport(t, e, wi2, "m_fu", priv,
		api.FollowupAdd{Title: "- alpha#42 Retry budget, is NOT logged!"})
	if code != http.StatusOK {
		t.Fatalf("a recurrence: %d %s", code, raw)
	}
	if err := jsonInto(raw, &second); err != nil {
		t.Fatal(err)
	}
	if second.Created || !second.Linked || second.Followup.ID != f.ID || second.Followup.Occurrences != 2 {
		t.Fatalf("a recurrence is a second source of the same row: %+v", second)
	}
	var judged api.FollowupAddResult
	code, raw = signedReport(t, e, wi2, "m_fu", priv,
		api.FollowupAdd{Title: "budget overruns are silent", Recurs: f.ID})
	if code != http.StatusOK {
		t.Fatalf("recurs: %d %s", code, raw)
	}
	if err := jsonInto(raw, &judged); err != nil {
		t.Fatal(err)
	}
	if judged.Created || judged.Linked || judged.Followup.ID != f.ID {
		t.Fatalf("recurs names the row; wi2 is already its source: %+v", judged)
	}
	if code, raw := signedReport(t, e, wi, "m_fu", priv, api.FollowupAdd{Title: "x", Recurs: "fu_missing"}); code != http.StatusNotFound {
		t.Fatalf("recurs of an unknown item: %d %s", code, raw)
	}
	for _, bad := range []api.FollowupAdd{{Title: ""}, {Title: "!!!"}, {Title: "two\nlines"}, {Title: strings.Repeat("x", 201)}} {
		if code, raw := signedReport(t, e, wi, "m_fu", priv, bad); code != http.StatusBadRequest {
			t.Fatalf("report %+v: %d %s", bad, code, raw)
		}
	}
}

func TestFollowupMemberReportListClaimDismiss(t *testing.T) {
	e := newSrvEnv(t)
	wi := createExecWIOverHTTP(t, e, "fu member")
	writerID, writerKey := memberUser(t, e, "fu-writer", "writer")
	_, maintKey := memberUser(t, e, "fu-maint", "maintainer")
	_ = writerID

	add := func(key string, req api.FollowupAdd) (int, api.FollowupAddResult, string) {
		var out api.FollowupAddResult
		code, raw := e.do(t, "POST", "/api/v1/followups", key, req, &out)
		return code, out, string(raw)
	}
	if code, _, raw := add(writerKey, api.FollowupAdd{WorkItem: wi, Title: "a"}); code != http.StatusForbidden {
		t.Fatalf("a writer who did not file the work item: %d %s", code, raw)
	}
	if code, _, raw := add(e.key, api.FollowupAdd{WorkItem: wi, Title: "a", Step: "wrap"}); code != http.StatusBadRequest {
		t.Fatalf("a member stamping a step: %d %s", code, raw)
	}
	var ids []string
	for _, title := range []string{"first item", "second item", "third item"} {
		code, out, raw := add(e.key, api.FollowupAdd{WorkItem: wi, Title: title, Area: "web"})
		if code != http.StatusOK || !out.Created {
			t.Fatalf("report %q: %d %s", title, code, raw)
		}
		ids = append(ids, out.Followup.ID)
	}

	var page api.FollowupsList
	if code, raw := e.do(t, "GET", "/api/v1/followups?project=alpha&limit=2", writerKey, nil, &page); code != http.StatusOK {
		t.Fatalf("list: %d %s", code, raw)
	}
	if page.Total != 3 || len(page.Followups) != 2 || page.Next != ids[1] || page.Followups[0].ID != ids[0] {
		t.Fatalf("page 1: %+v", page)
	}
	var rest api.FollowupsList
	e.do(t, "GET", "/api/v1/followups?project=alpha&limit=2&after="+page.Next, writerKey, nil, &rest)
	if len(rest.Followups) != 1 || rest.Followups[0].ID != ids[2] || rest.Next != "" {
		t.Fatalf("page 2: %+v", rest)
	}
	if code, raw := e.do(t, "GET", "/api/v1/followups?project=alpha&state=open", e.key, nil, nil); code != http.StatusBadRequest {
		t.Fatalf("an unknown state: %d %s", code, raw)
	}
	_, outsiderKey := memberUser(t, e, "fu-outsider", "")
	if code, raw := e.do(t, "GET", "/api/v1/followups?project=alpha", outsiderKey, nil, nil); code != http.StatusNotFound {
		t.Fatalf("a non-member's list: %d %s", code, raw)
	}

	claimer := createExecWIOverHTTP(t, e, "fu claimer")
	var claimed api.Followup
	if code, raw := e.do(t, "POST", "/api/v1/followups/"+ids[0]+"/claim", writerKey, api.FollowupClaim{WorkItem: claimer}, &claimed); code != http.StatusOK {
		t.Fatalf("a writer's claim: %d %s", code, raw)
	}
	if claimed.State != api.FollowupClaimed || claimed.ClaimWI != claimer || !strings.HasPrefix(claimed.ClaimSlug, "alpha#") {
		t.Fatalf("claimed: %+v", claimed)
	}
	if code, raw := e.do(t, "POST", "/api/v1/followups/"+ids[0]+"/claim", writerKey, api.FollowupClaim{WorkItem: claimer}, nil); code != http.StatusOK {
		t.Fatalf("the same claim again: %d %s", code, raw)
	}
	other := createExecWIOverHTTP(t, e, "fu other")
	if code, raw := e.do(t, "POST", "/api/v1/followups/"+ids[0]+"/claim", writerKey, api.FollowupClaim{WorkItem: other}, nil); code != http.StatusConflict || !strings.Contains(string(raw), "FOLLOWUP_CLAIMED") {
		t.Fatalf("a second claimer: %d %s", code, raw)
	}
	if code, raw := e.do(t, "POST", "/api/v1/followups/"+ids[0]+"/dismiss", maintKey, api.FollowupDismiss{Reason: "no"}, nil); code != http.StatusConflict {
		t.Fatalf("dismissing a claimed item: %d %s", code, raw)
	}
	e.do(t, "GET", "/api/v1/followups?project=alpha&state=unclaimed", e.key, nil, &page)
	if page.Total != 2 {
		t.Fatalf("unclaimed after one claim: %+v", page)
	}
	setStatus(t, e, claimer, api.StatusCanceled)
	e.do(t, "GET", "/api/v1/followups?project=alpha&state=unclaimed", e.key, nil, &page)
	if page.Total != 3 || page.Followups[0].ClaimWI != "" {
		t.Fatalf("a claim whose work item was canceled reads as unclaimed: %+v", page)
	}

	if code, raw := e.do(t, "POST", "/api/v1/followups/"+ids[1]+"/dismiss", writerKey, api.FollowupDismiss{Reason: "no"}, nil); code != http.StatusForbidden {
		t.Fatalf("a writer's dismissal: %d %s", code, raw)
	}
	if code, raw := e.do(t, "POST", "/api/v1/followups/"+ids[1]+"/dismiss", maintKey, api.FollowupDismiss{}, nil); code != http.StatusBadRequest {
		t.Fatalf("a dismissal without a reason: %d %s", code, raw)
	}
	var dismissed api.Followup
	if code, raw := e.do(t, "POST", "/api/v1/followups/"+ids[1]+"/dismiss", maintKey, api.FollowupDismiss{Reason: "the table is generated"}, &dismissed); code != http.StatusOK {
		t.Fatalf("a maintainer's dismissal: %d %s", code, raw)
	}
	if dismissed.State != api.FollowupDismissed || dismissed.Reason != "the table is generated" || dismissed.ResolvedBy == "" {
		t.Fatalf("dismissed: %+v", dismissed)
	}
	if code, raw := e.do(t, "POST", "/api/v1/followups/"+ids[1]+"/claim", writerKey, api.FollowupClaim{WorkItem: other}, nil); code != http.StatusConflict || !strings.Contains(string(raw), "FOLLOWUP_DISMISSED") {
		t.Fatalf("claiming a dismissed item: %d %s", code, raw)
	}
	var bySource api.FollowupsList
	e.do(t, "GET", "/api/v1/followups?project=alpha&state=all&source="+wi, e.key, nil, &bySource)
	if bySource.Total != 3 {
		t.Fatalf("by source: %+v", bySource)
	}
}

func TestFollowupRecurrenceAfterTheClaimFinishedReopens(t *testing.T) {
	e := newSrvEnv(t)
	src := createExecWIOverHTTP(t, e, "fu src")
	var out api.FollowupAddResult
	if code, raw := e.do(t, "POST", "/api/v1/followups", e.key, api.FollowupAdd{WorkItem: src, Title: "flaky e2e on slow hosts"}, &out); code != http.StatusOK {
		t.Fatalf("report: %d %s", code, raw)
	}
	fix := createExecWIOverHTTP(t, e, "fu fix")
	e.do(t, "POST", "/api/v1/followups/"+out.Followup.ID+"/claim", e.key, api.FollowupClaim{WorkItem: fix}, nil)
	setStatus(t, e, fix, api.StatusDone)
	again := createExecWIOverHTTP(t, e, "fu again")
	if code, raw := e.do(t, "POST", "/api/v1/followups", e.key, api.FollowupAdd{WorkItem: again, Title: "Flaky e2e on slow hosts."}, &out); code != http.StatusOK {
		t.Fatalf("recurrence: %d %s", code, raw)
	}
	if out.Followup.State != api.FollowupUnclaimed || out.Followup.Occurrences != 2 || out.Followup.ClaimWI != "" {
		t.Fatalf("a recurrence after the fix finished reopens the item: %+v", out.Followup)
	}
}

func TestFollowupCreateClaimsAllOrNothing(t *testing.T) {
	e := newSrvEnv(t)
	src := createExecWIOverHTTP(t, e, "fu sweep src")
	var ids []string
	for _, title := range []string{"one item", "two item"} {
		var out api.FollowupAddResult
		e.do(t, "POST", "/api/v1/followups", e.key, api.FollowupAdd{WorkItem: src, Title: title}, &out)
		ids = append(ids, out.Followup.ID)
	}
	holder := createExecWIOverHTTP(t, e, "fu holder")
	e.do(t, "POST", "/api/v1/followups/"+ids[1]+"/claim", e.key, api.FollowupClaim{WorkItem: holder}, nil)
	count := func() int {
		var n int
		if err := e.db.QueryRow(`SELECT COUNT(*) FROM work_items`).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	before := count()
	code, raw := e.do(t, "POST", "/api/v1/work-items", e.key, map[string]any{"project": "alpha", "goal": "sweep", "claims_followups": ids}, nil)
	if code != http.StatusConflict || !strings.Contains(string(raw), "FOLLOWUP_CLAIMED") || count() != before {
		t.Fatalf("a create claiming a claimed item writes nothing: %d %s (work items %d → %d)", code, raw, before, count())
	}
	var wi struct {
		ID string `json:"id"`
	}
	if code, raw := e.do(t, "POST", "/api/v1/work-items", e.key, map[string]any{"project": "alpha", "goal": "sweep", "claims_followups": ids[:1]}, &wi); code != http.StatusCreated {
		t.Fatalf("a create claiming an unclaimed item: %d %s", code, raw)
	}
	var page api.FollowupsList
	e.do(t, "GET", "/api/v1/followups?project=alpha&state=claimed", e.key, nil, &page)
	if page.Total != 2 || page.Followups[0].ClaimWI != wi.ID {
		t.Fatalf("claimed by the new work item: %+v", page)
	}
}

func jsonInto(raw []byte, v any) error { return json.Unmarshal(raw, v) }
