package server

// The list filters by the caller's readable projects before the limit, so readable
// items are never hidden behind newer unreadable ones.

import (
	"fmt"
	"net/http"
	"testing"
)

func wiList(t *testing.T, e *srvEnv, key, params string) (int, []string, int) {
	t.Helper()
	var r struct {
		Items []struct {
			ID string `json:"id"`
		} `json:"items"`
		Total int `json:"total"`
	}
	code, _ := e.do(t, "GET", "/api/v1/work-items"+params, key, nil, &r)
	ids := make([]string, 0, len(r.Items))
	for _, it := range r.Items {
		ids = append(ids, it.ID)
	}
	return code, ids, r.Total
}

func newWI(t *testing.T, e *srvEnv, project, goal string) string {
	t.Helper()
	var wi struct {
		ID string `json:"id"`
	}
	if code, raw := e.do(t, "POST", "/api/v1/work-items", e.key,
		map[string]string{"project": project, "goal": goal}, &wi); code != http.StatusCreated || wi.ID == "" {
		t.Fatalf("create WI in %s: %d %s", project, code, raw)
	}
	return wi.ID
}

// total is the returned count, for an admin and a member alike.
func TestListReadablePageNeverEmptyAndTotalsAgree(t *testing.T) {
	e := newCountingSrvEnv(t)
	seedBeta(t, e)
	readable := newWI(t, e, "alpha", "w81 the member's readable work item")
	for i := 0; i < 3; i++ {
		newWI(t, e, "beta", fmt.Sprintf("w81 newer unreadable item %d", i))
	}
	_, member := memberUser(t, e, "member", "viewer")

	counts.reset()
	code, ids, total := wiList(t, e, member, "?limit=2")
	if code != http.StatusOK {
		t.Fatalf("member list: %d", code)
	}
	if len(ids) == 0 || ids[0] != readable {
		t.Fatalf("member page = %v, want it to carry the readable item %s", ids, readable)
	}
	if total != len(ids) || len(ids) != 1 { // min(2, 1 readable) = 1
		t.Fatalf("member page = %v total %d, want 1 item with total == len(items)", ids, total)
	}
	totalStmts, membership := counts.snapshot()
	if membership != 1 {
		t.Fatalf("member list made %d membership statements, want exactly 1", membership)
	}

	code, adminIDs, adminTotal := wiList(t, e, e.key, "?limit=2")
	if code != http.StatusOK || len(adminIDs) != 2 || adminTotal != 2 {
		t.Fatalf("admin page = %v total %d, want 2 items with total == len(items)", adminIDs, adminTotal)
	}
	_, membership = counts.snapshot()
	if membership != 1 {
		t.Fatalf("admin list made %d membership statements, want the one from the member request above only", membership)
	}
	_ = totalStmts
}

func TestListStatementCountConstantAcrossUnreadableRows(t *testing.T) {
	var perUnreadable [2]struct{ total, membership int }
	for i, unreadable := range []int{3, 30} {
		e := newCountingSrvEnv(t)
		seedBeta(t, e)
		newWI(t, e, "alpha", "w81 readable item")
		for j := 0; j < unreadable; j++ {
			newWI(t, e, "beta", fmt.Sprintf("w81 unreadable item %d", j))
		}
		_, member := memberUser(t, e, "member", "viewer")
		counts.reset()
		code, ids, total := wiList(t, e, member, "?limit=2")
		if code != http.StatusOK || len(ids) != 1 || total != 1 {
			t.Fatalf("member list: %d, %v total %d, want the one readable item", code, ids, total)
		}
		totalStmts, membership := counts.snapshot()
		perUnreadable[i].total, perUnreadable[i].membership = totalStmts, membership
		if membership != 1 {
			t.Fatalf("%d unreadable rows: %d membership statements, want exactly 1", unreadable, membership)
		}
	}
	if perUnreadable[0] != perUnreadable[1] {
		t.Fatalf("statement count grew with unreadable rows: 3 → %+v, 30 → %+v (total/membership)", perUnreadable[0], perUnreadable[1])
	}
}

func TestListProjectFilterStillNarrows(t *testing.T) {
	e := newSrvEnv(t)
	seedBeta(t, e)
	newWI(t, e, "alpha", "w81 alpha item")
	newWI(t, e, "beta", "w81 beta item")
	_, member := memberUser(t, e, "member", "viewer")
	code, ids, total := wiList(t, e, member, "?project=beta&limit=10")
	if code != http.StatusOK || len(ids) != 0 || total != 0 {
		t.Fatalf("member ?project=beta = %v total %d (code %d), want the empty page", ids, total, code)
	}
	if code, ids, total = wiList(t, e, member, "?project=alpha&limit=10"); code != http.StatusOK || len(ids) != 1 || total != 1 {
		t.Fatalf("member ?project=alpha = %v total %d (code %d), want the readable item", ids, total, code)
	}
}
