package server

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
)

func TestDashboardWorkItems(t *testing.T) {
	e := newSrvEnv(t)
	aliceID, aliceKey := memberUser(t, e, "alice", "writer")
	bobID, bobKey := memberUser(t, e, "bob", "writer")
	carolID, carolKey := memberUser(t, e, "carol", "")

	alphaID := e.adminProjectID(t, "alpha")
	secretProj, err := e.admin.CreateProject(core.CreateProjectRequest{Name: "secret"}, bobID)
	if err != nil {
		t.Fatal(err)
	}
	if err := e.admin.AddMember(secretProj.ID, carolID, "writer"); err != nil {
		t.Fatal(err)
	}
	if err := e.admin.AddMember(alphaID, bobID, "writer"); err != nil {
		t.Fatal(err)
	}
	bobAlphaKey, err := e.admin.CreateAPIKey(bobID, "bob-alpha-only", alphaID)
	if err != nil {
		t.Fatal(err)
	}

	now := time.Date(2026, 12, 31, 12, 0, 0, 0, time.UTC)
	beforeStart := now.Add(-14 * 24 * time.Hour)
	from := now.Add(-7 * 24 * time.Hour)
	to := now

	createWI := func(key, project, goal, bundle string) string {
		t.Helper()
		var wi api.WorkItem
		body := map[string]any{"project": project, "goal": goal}
		if bundle != "" {
			body["bundle_name"] = bundle
		}
		code, raw := e.do(t, "POST", "/api/v1/work-items", key, body, &wi)
		if code != http.StatusCreated {
			t.Fatalf("create %s: %d %s", goal, code, raw)
		}
		return wi.ID
	}

	wiRunning := createWI(aliceKey, "alpha", "in flight", "develop")
	wiDoneInWindow := createWI(aliceKey, "alpha", "done in window", "develop")
	wiDoneBefore := createWI(aliceKey, "alpha", "done in before window", "develop")
	wiDoneAncient := createWI(aliceKey, "alpha", "done ancient", "develop")
	wiCanceledBefore := createWI(aliceKey, "alpha", "canceled in before window", "")
	wiCreatedInWindow := createWI(bobKey, "alpha", "bob created in window", "develop")
	wiCreatedCanceledAfterTo := createWI(bobKey, "alpha", "created in window canceled after to", "")
	wiSecret := createWI(bobKey, "secret", "secret project ticket", "develop")

	aliceHost := newMailHost(t, e, aliceID, aliceKey, "m-alice")
	bobHost := newMailHost(t, e, bobID, bobKey, "m-bob")

	claim := func(key, wi, sess, machine string) {
		t.Helper()
		code, raw := e.do(t, "POST", "/api/v1/work-items/"+wi+"/claim", key,
			api.SessionClaimRequest{SessionID: sess, MachineID: machine}, nil)
		if code != http.StatusOK {
			t.Fatalf("claim %s: %d %s", wi, code, raw)
		}
	}

	claim(aliceKey, wiRunning, "sess-run-1", aliceHost.machine)
	firstClaimAt := from.Add(-2 * time.Hour).Format(time.RFC3339Nano)
	e.sql(t, `UPDATE wi_events SET created_at=?2 WHERE work_item_id=?1 AND event_type='session_claimed'`, wiRunning, firstClaimAt)
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+wiRunning+"/force-end-session", aliceKey,
		api.ForceEndSessionRequest{Reason: "retry"}, nil); code != http.StatusOK {
		t.Fatalf("force-end: %d %s", code, raw)
	}
	claim(aliceKey, wiRunning, "sess-run-2", aliceHost.machine)
	secondClaimAt := from.Add(-1 * time.Hour).Format(time.RFC3339Nano)
	e.sql(t, `UPDATE wi_events SET created_at=?2 WHERE work_item_id=?1 AND event_type='session_claimed' AND created_at<>?3`,
		wiRunning, secondClaimAt, firstClaimAt)
	e.sql(t, `UPDATE work_items SET created_at=?2, updated_at=?3 WHERE id=?1`,
		wiRunning, from.Add(-10*24*time.Hour).Format(time.RFC3339Nano), from.Add(30*time.Minute).Format(time.RFC3339Nano))

	aliceHost.runs(t, now.Format(time.RFC3339Nano), api.MachineLiveJob{WI: wiRunning, State: "running", Step: "review"})

	finishWI := func(key, wi, sess, machine string, createdAt, closedAt time.Time) {
		t.Helper()
		claim(key, wi, sess, machine)
		if code, raw := e.do(t, "POST", "/api/v1/work-items/"+wi+"/session-end", key,
			api.SessionEndRequest{SessionID: sess, Status: api.StatusDone}, nil); code != http.StatusOK {
			t.Fatalf("end %s: %d %s", wi, code, raw)
		}
		e.sql(t, `UPDATE work_items SET created_at=?2, updated_at=?3, closed_at=?3 WHERE id=?1`,
			wi, createdAt.Format(time.RFC3339Nano), closedAt.Format(time.RFC3339Nano))
	}
	finishWI(aliceKey, wiDoneInWindow, "sess-done-1", aliceHost.machine, from.Add(-10*24*time.Hour), from.Add(2*time.Hour))
	finishWI(aliceKey, wiDoneBefore, "sess-done-2", aliceHost.machine, beforeStart.Add(-24*time.Hour), beforeStart.Add(24*time.Hour))
	finishWI(aliceKey, wiDoneAncient, "sess-done-3", aliceHost.machine, beforeStart.Add(-10*24*time.Hour), beforeStart.Add(-5*24*time.Hour))

	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+wiCanceledBefore+"/cancel", aliceKey, api.CancelRequest{}, nil); code != http.StatusOK {
		t.Fatalf("cancel: %d %s", code, raw)
	}
	e.sql(t, `UPDATE work_items SET created_at=?2, updated_at=?3, closed_at=?3 WHERE id=?1`,
		wiCanceledBefore, beforeStart.Add(-24*time.Hour).Format(time.RFC3339Nano), beforeStart.Add(48*time.Hour).Format(time.RFC3339Nano))

	finishWI(bobKey, wiCreatedInWindow, "sess-bob-1", bobHost.machine, from.Add(3*time.Hour), from.Add(4*time.Hour))
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+wiCreatedCanceledAfterTo+"/cancel", bobKey, api.CancelRequest{}, nil); code != http.StatusOK {
		t.Fatalf("cancel after to: %d %s", code, raw)
	}
	e.sql(t, `UPDATE work_items SET created_at=?2, updated_at=?3, closed_at=?3 WHERE id=?1`,
		wiCreatedCanceledAfterTo, from.Add(5*time.Hour).Format(time.RFC3339Nano), to.Add(2*time.Hour).Format(time.RFC3339Nano))
	e.sql(t, `UPDATE work_items SET created_at=?2, updated_at=?2 WHERE id=?1`, wiSecret, from.Add(time.Hour).Format(time.RFC3339Nano))

	query := "/api/v1/dashboard/work-items?from=" + from.Format(time.RFC3339) +
		"&to=" + to.Format(time.RFC3339) +
		"&before=" + beforeStart.Format(time.RFC3339)

	var teamView api.DashboardWorkItems
	if code, raw := e.do(t, "GET", query, aliceKey, nil, &teamView); code != http.StatusOK {
		t.Fatalf("alice team view: %d %s", code, raw)
	}
	byID := map[string]api.DashboardWorkItem{}
	for _, it := range teamView.Items {
		byID[it.ID] = it
	}
	for _, want := range []string{wiRunning, wiDoneInWindow, wiCreatedInWindow, wiCreatedCanceledAfterTo} {
		if _, ok := byID[want]; !ok {
			t.Errorf("missing expected work item %s in %+v", want, teamView.Items)
		}
	}
	for _, bad := range []string{wiDoneBefore, wiDoneAncient, wiCanceledBefore, wiSecret} {
		if _, ok := byID[bad]; ok {
			t.Errorf("unexpected work item %s present in response", bad)
		}
	}
	if byID[wiRunning].StartedAt != firstClaimAt {
		t.Errorf("started_at = %q, want first claim %q", byID[wiRunning].StartedAt, firstClaimAt)
	}
	if byID[wiRunning].Step != "review" {
		t.Errorf("step = %q, want review", byID[wiRunning].Step)
	}
	if teamView.People[aliceID] != "alice" || teamView.People[bobID] != "bob" {
		t.Errorf("people = %+v", teamView.People)
	}
	if teamView.Before["alpha"] != 1 {
		t.Errorf("before[alpha] = %d, want 1 (only done in before window)", teamView.Before["alpha"])
	}
	for _, p := range teamView.Projects {
		if p == "secret" {
			t.Errorf("unreadable project secret leaked in projects: %v", teamView.Projects)
		}
	}

	var mineView api.DashboardWorkItems
	if code, raw := e.do(t, "GET", query+"&mine=any", aliceKey, nil, &mineView); code != http.StatusOK {
		t.Fatalf("alice mine view: %d %s", code, raw)
	}
	if mineView.Me != aliceID {
		t.Errorf("me = %q, want %q", mineView.Me, aliceID)
	}
	for _, it := range mineView.Items {
		if it.ID == wiCreatedInWindow || it.ID == wiCreatedCanceledAfterTo {
			t.Errorf("mine=any returned bob's ticket %s", it.ID)
		}
	}
	if len(mineView.Items) != 2 {
		t.Errorf("mine=any got %d items (%+v), want 2", len(mineView.Items), mineView.Items)
	}

	var scopedView api.DashboardWorkItems
	if code, raw := e.do(t, "GET", query, bobAlphaKey.Plain, nil, &scopedView); code != http.StatusOK {
		t.Fatalf("bob scoped view: %d %s", code, raw)
	}
	for _, it := range scopedView.Items {
		if it.ID == wiSecret || it.Project != "alpha" {
			t.Errorf("scoped key saw out-of-scope ticket %+v", it)
		}
	}
	if len(scopedView.Projects) != 1 || scopedView.Projects[0] != "alpha" {
		t.Errorf("scoped key projects = %v, want [alpha]", scopedView.Projects)
	}

	var carolView api.DashboardWorkItems
	if code, raw := e.do(t, "GET", query, carolKey, nil, &carolView); code != http.StatusOK {
		t.Fatalf("carol view: %d %s", code, raw)
	}
	if len(carolView.Items) != 1 || carolView.Items[0].ID != wiSecret {
		t.Errorf("carol items = %+v, want only %s", carolView.Items, wiSecret)
	}
}

func TestDashboardLinks(t *testing.T) {
	e, alice, bob := mailPeople(t)
	carolID, carolKey := memberUser(t, e, "carol", "")
	alphaID := e.adminProjectID(t, "alpha")
	beta, err := e.admin.CreateProject(core.CreateProjectRequest{Name: "beta"}, bob.user)
	if err != nil {
		t.Fatal(err)
	}
	if err := e.admin.AddMember(beta.ID, carolID, "writer"); err != nil {
		t.Fatal(err)
	}
	carol := newMailHost(t, e, carolID, carolKey, "m-c")
	bobAlphaKey, err := e.admin.CreateAPIKey(bob.user, "bob-alpha-only", alphaID)
	if err != nil {
		t.Fatal(err)
	}

	base := time.Now().UTC()
	from := base.Add(-2 * time.Hour)
	to := base.Add(2 * time.Hour)

	alice.must(t, "PUT", reportPath, api.AgentsReport{Agents: []api.AgentRow{
		{ID: "a-main", Projects: []string{"alpha"}, Name: "Alice Main", AutoName: "SECRET_AUTO_MAIN", Public: true, Harness: "claude", LastActiveAt: base.Format(time.RFC3339)},
	}}, nil)
	bob.must(t, "PUT", reportPath, api.AgentsReport{Agents: []api.AgentRow{
		{ID: "b-main", Projects: []string{"alpha", "beta"}, Name: "SECRET_PRIVATE_MAIN", AutoName: "SECRET_BOB_AUTO", Public: false, Harness: "claude", LastActiveAt: base.Format(time.RFC3339)},
		{ID: "b-pub", Projects: []string{"alpha", "beta"}, Name: "Bob Public", Public: true, Harness: "codex", LastActiveAt: base.Format(time.RFC3339)},
		{ID: "b-beta-only", Projects: []string{"beta"}, Name: "SECRET_BETA_STARTER", Public: true, Harness: "pi", LastActiveAt: base.Format(time.RFC3339)},
	}}, nil)
	carol.must(t, "PUT", reportPath, api.AgentsReport{Agents: []api.AgentRow{
		{ID: "c-pub", Projects: []string{"beta"}, Name: "Carol Public", Public: true, Harness: "claude", LastActiveAt: base.Format(time.RFC3339)},
	}}, nil)

	var emptyLinks api.DashboardLinks
	alice.person().must(t, "GET", "/api/v1/dashboard/links?from="+from.Format(time.RFC3339)+"&to="+to.Format(time.RFC3339), nil, &emptyLinks)
	if len(emptyLinks.Starts) != 0 {
		t.Fatalf("main sessions counted as starts: %+v", emptyLinks.Starts)
	}
	for _, p := range emptyLinks.People {
		if p.Since != "" {
			t.Fatalf("user %s has since %q before any agent start report", p.ID, p.Since)
		}
	}

	beforeFirst := time.Now().UTC()
	firstBatch := api.AgentsReport{Agents: []api.AgentRow{
		{ID: "b-main", Projects: []string{"alpha", "beta"}, Name: "SECRET_PRIVATE_MAIN", AutoName: "SECRET_BOB_AUTO", Public: false, Harness: "claude", LastActiveAt: base.Format(time.RFC3339)},
		{ID: "b-pub", Projects: []string{"alpha", "beta"}, Name: "Bob Public", Public: true, Harness: "codex", LastActiveAt: base.Format(time.RFC3339)},
		{ID: "b-beta-only", Projects: []string{"beta"}, Name: "SECRET_BETA_STARTER", Public: true, Harness: "pi", LastActiveAt: base.Format(time.RFC3339)},
		{ID: "b-pre", Projects: []string{"alpha"}, Public: true, Harness: "claude", LastActiveAt: base.Format(time.RFC3339),
			StartedAt: beforeFirst.Add(-30 * time.Minute).Format(time.RFC3339), Starter: "user", Agent: "pre-upgrade", Project: "alpha"},
	}}
	bob.must(t, "PUT", reportPath, firstBatch, nil)
	afterFirst := time.Now().UTC()

	var firstRecorded string
	if err := e.db.QueryRow(`SELECT recorded_at FROM agent_starts WHERE agent_id='b-pre'`).Scan(&firstRecorded); err != nil {
		t.Fatal(err)
	}
	recTime, err := time.Parse(time.RFC3339Nano, firstRecorded)
	if err != nil || recTime.Before(beforeFirst) || recTime.After(afterFirst) {
		t.Fatalf("first recorded_at = %q, want within [%s, %s]", firstRecorded, beforeFirst.Format(time.RFC3339Nano), afterFirst.Format(time.RFC3339Nano))
	}

	afterSince := afterFirst.Add(time.Second)
	bobReport := api.AgentsReport{Agents: []api.AgentRow{
		{ID: "b-main", Projects: []string{"alpha", "beta"}, Name: "SECRET_PRIVATE_MAIN", AutoName: "SECRET_BOB_AUTO", Public: false, Harness: "claude", LastActiveAt: base.Format(time.RFC3339)},
		{ID: "b-pub", Projects: []string{"alpha", "beta"}, Name: "Bob Public", Public: true, Harness: "codex", LastActiveAt: base.Format(time.RFC3339)},
		{ID: "b-beta-only", Projects: []string{"beta"}, Name: "SECRET_BETA_STARTER", Public: true, Harness: "pi", LastActiveAt: base.Format(time.RFC3339)},
		{ID: "b-pre", Projects: []string{"alpha"}, Public: true, Harness: "claude", LastActiveAt: base.Format(time.RFC3339),
			StartedAt: beforeFirst.Add(-30 * time.Minute).Format(time.RFC3339), Starter: "user", Agent: "pre-upgrade", Project: "alpha"},
		{ID: "b-priv", Projects: []string{"alpha"}, Name: "SECRET_CHILD_NAME", AutoName: "SECRET_CHILD_AUTO", Public: false, Harness: "claude", LastActiveAt: base.Format(time.RFC3339),
			StartedAt: afterSince.Format(time.RFC3339Nano), Starter: "agent:b-main", Agent: "SECRET_AGENT_NAME", Project: "alpha"},
		{ID: "b-multi", Projects: []string{"alpha", "beta"}, Public: true, Harness: "codex", LastActiveAt: base.Format(time.RFC3339),
			StartedAt: afterSince.Add(time.Second).Format(time.RFC3339Nano), Starter: "agent:b-pub", Agent: "reviewer"},
		{ID: "b-cross", Projects: []string{"alpha"}, Public: true, Harness: "claude", LastActiveAt: base.Format(time.RFC3339),
			StartedAt: afterSince.Add(2 * time.Second).Format(time.RFC3339Nano), Starter: "agent:b-beta-only", Agent: "cross-agent", Project: "alpha"},
		{ID: "b-beta-start", Projects: []string{"beta"}, Public: true, Harness: "claude", LastActiveAt: base.Format(time.RFC3339),
			StartedAt: afterSince.Add(3 * time.Second).Format(time.RFC3339Nano), Starter: "user", Agent: "beta-agent", Project: "beta"},
	}}
	for range 9 {
		bob.must(t, "PUT", reportPath, bobReport, nil)
	}
	var afterNine string
	if err := e.db.QueryRow(`SELECT recorded_at FROM agent_starts WHERE agent_id='b-pre'`).Scan(&afterNine); err != nil {
		t.Fatal(err)
	}
	if afterNine != firstRecorded {
		t.Fatalf("recorded_at changed after repeat reports: got %q, want %q", afterNine, firstRecorded)
	}

	carol.must(t, "PUT", reportPath, api.AgentsReport{Agents: []api.AgentRow{
		{ID: "c-pub", Projects: []string{"beta"}, Name: "Carol Public", Public: true, Harness: "claude", LastActiveAt: base.Format(time.RFC3339)},
		{ID: "c-beta-start", Projects: []string{"beta"}, Public: true, Harness: "claude", LastActiveAt: base.Format(time.RFC3339),
			StartedAt: afterSince.Add(4 * time.Second).Format(time.RFC3339Nano), Starter: "user", Agent: "carol-agent", Project: "beta"},
	}}, nil)

	m1 := alice.writes(t, "agent:a-main", "agent:b-pub", "SECRET_LETTER_BODY_1")
	m2 := bob.writes(t, "agent:b-pub", m1.ID, "SECRET_LETTER_BODY_2")
	alice.writes(t, "agent:a-main", m2.ID, "SECRET_LETTER_BODY_3")

	mc1 := bob.writes(t, "agent:b-pub", "agent:c-pub", "SECRET_CAROL_BODY_1")
	carol.writes(t, "agent:c-pub", mc1.ID, "SECRET_CAROL_BODY_2")

	bob.writes(t, "agent:b-main", "agent:b-pub", "self letter")
	if code, raw := e.do(t, "POST", "/api/v1/messages", alice.key, api.SendMessage{To: bob.user, Text: "direct chat"}, nil); code != http.StatusOK {
		t.Fatalf("direct chat: %d %s", code, raw)
	}

	bob.beats(t, []api.AgentState{
		{ID: "b-pub", State: api.StateBusy, Since: base.Format(time.RFC3339)},
		{ID: "b-priv", State: api.StateBusy, Since: base.Format(time.RFC3339)},
		{ID: "b-main", State: "idle", Since: base.Format(time.RFC3339)},
	})

	query := "/api/v1/dashboard/links?from=" + from.Format(time.RFC3339) + "&to=" + to.Format(time.RFC3339)
	rec, _ := alice.person().call(t, "GET", query, nil, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("alice links: %d %s", rec.Code, rec.Body)
	}
	rawJSON := rec.Body.String()
	for _, secret := range []string{
		"SECRET_AUTO_MAIN", "SECRET_PRIVATE_MAIN", "SECRET_BOB_AUTO",
		"SECRET_CHILD_NAME", "SECRET_CHILD_AUTO", "SECRET_AGENT_NAME",
		"SECRET_BETA_STARTER", "b-beta-only", "beta-agent", "carol-agent",
		"SECRET_LETTER_BODY_1", "SECRET_LETTER_BODY_2", "SECRET_LETTER_BODY_3",
		"SECRET_CAROL_BODY_1", "SECRET_CAROL_BODY_2", "pre-upgrade",
	} {
		if strings.Contains(rawJSON, secret) {
			t.Errorf("response leaked %q:\n%s", secret, rawJSON)
		}
	}

	var aliceLinks api.DashboardLinks
	alice.person().must(t, "GET", query, nil, &aliceLinks)

	aliceLetterTotal := 0
	for _, l := range aliceLinks.Letters {
		aliceLetterTotal += l.Count
	}
	if aliceLetterTotal != 3 {
		t.Fatalf("alice letters = %+v (sum %d), want sum 3", aliceLinks.Letters, aliceLetterTotal)
	}
	for _, n := range aliceLinks.Nodes {
		if n.Harness == "pi" {
			t.Errorf("starter harness from unreadable project leaked: %+v", n)
		}
	}

	var bobLinks api.DashboardLinks
	bob.person().must(t, "GET", query, nil, &bobLinks)
	totalBobLetters := 0
	for _, l := range bobLinks.Letters {
		totalBobLetters += l.Count
	}
	if totalBobLetters != 5 {
		t.Fatalf("bob letters = %+v (sum %d), want sum 5", bobLinks.Letters, totalBobLetters)
	}

	var bobScoped api.DashboardLinks
	if code, raw := e.do(t, "GET", query, bobAlphaKey.Plain, nil, &bobScoped); code != http.StatusOK {
		t.Fatalf("bob scoped links: %d %s", code, raw)
	}
	for _, p := range bobScoped.People {
		if p.ID == carol.user {
			t.Errorf("scoped key saw out-of-scope person carol: %+v", bobScoped.People)
		}
	}
	for _, st := range bobScoped.Starts {
		if st.Project == "beta" || st.Person == carol.user {
			t.Errorf("scoped key saw out-of-scope start %+v", st)
		}
	}
	scopedLetters := 0
	for _, l := range bobScoped.Letters {
		if l.A == carol.user || l.B == carol.user {
			t.Errorf("scoped key saw out-of-scope letter %+v", l)
		}
		scopedLetters += l.Count
	}
	if scopedLetters != 3 {
		t.Errorf("scoped key letters sum = %d, want 3", scopedLetters)
	}

	totalStarts := 0
	seenMulti := false
	seenCrossPriv := false
	for _, st := range aliceLinks.Starts {
		totalStarts += st.Count
		if st.Project == "" && st.Count == 1 {
			seenMulti = true
		}
		if st.To == "a:cross-agent" && st.From == "s:priv:"+bob.user {
			seenCrossPriv = true
		}
	}
	if totalStarts != 3 || !seenMulti || !seenCrossPriv {
		t.Fatalf("alice starts = %+v, want total 3 with projectless and folded cross-project starter", aliceLinks.Starts)
	}

	var bobPerson *api.DashboardPerson
	for i := range aliceLinks.People {
		if aliceLinks.People[i].ID == bob.user {
			bobPerson = &aliceLinks.People[i]
		}
		if aliceLinks.People[i].ID == carol.user {
			t.Fatalf("alice sees carol in people: %+v", aliceLinks.People)
		}
	}
	if bobPerson == nil || bobPerson.Since != firstRecorded {
		t.Fatalf("bob person = %+v, want since %q", bobPerson, firstRecorded)
	}
	if bobPerson.Busy == nil || *bobPerson.Busy != 2 {
		t.Fatalf("bob busy = %v, want 2", bobPerson.Busy)
	}

	e.heard(t, bob.machine, time.Hour)
	var afterLost api.DashboardLinks
	alice.person().must(t, "GET", query, nil, &afterLost)
	for _, p := range afterLost.People {
		if p.ID == bob.user && p.Busy != nil {
			t.Fatalf("bob busy after host lost = %d, want nil", *p.Busy)
		}
	}
}
