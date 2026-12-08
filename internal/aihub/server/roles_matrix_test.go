package server

// roles_matrix_test.go — every caller against every work-item door, one
// expected answer per cell, read from conformance/tables/wi-roles.json so
// the documented matrix and the hub cannot drift apart.

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
)

type rolesTable struct {
	Callers []string `json:"callers"`
	Doors   []struct {
		Door   string            `json:"door"`
		Expect map[string]string `json:"expect"`
	} `json:"doors"`
}

func loadRolesTable(t *testing.T) rolesTable {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "conformance", "tables", "wi-roles.json"))
	if err != nil {
		t.Fatalf("read the roles table: %v", err)
	}
	var tab rolesTable
	if err := json.Unmarshal(raw, &tab); err != nil {
		t.Fatalf("parse the roles table: %v", err)
	}
	for _, d := range tab.Doors {
		for _, c := range tab.Callers {
			switch d.Expect[c] {
			case "allow", "deny", "hidden":
			default:
				t.Fatalf("door %s: caller %s has no allow|deny|hidden answer (%q)", d.Door, c, d.Expect[c])
			}
		}
		if len(d.Expect) != len(tab.Callers) {
			t.Fatalf("door %s answers %d callers, the table names %d", d.Door, len(d.Expect), len(tab.Callers))
		}
	}
	return tab
}

// rolesVerdict reads an HTTP answer as the table's word.
func rolesVerdict(code int) string {
	switch {
	case code >= 200 && code < 300:
		return "allow"
	case code == 403:
		return "deny"
	case code == 404:
		return "hidden"
	}
	return fmt.Sprintf("HTTP %d", code)
}

// rolesErrVerdict reads a gate's error as the table's word.
func rolesErrVerdict(err error) string {
	if err == nil {
		return "allow"
	}
	var ae *api.Error
	if errors.As(err, &ae) {
		switch ae.Code {
		case api.ErrAuthForbidden:
			return "deny"
		case api.ErrCoreNotFound:
			return "hidden"
		}
		return ae.Code
	}
	return err.Error()
}

// The transition doors are judged on the grant itself, and every row also
// over POST /work-items/{id}/transition: an answer and an approval leave
// needs_owner, a prep move leaves draft.
var rolesGateDoors = map[string]struct {
	from    string
	approve bool
}{
	"transition_answer":  {api.StatusNeedsOwner, false},
	"transition_approve": {api.StatusNeedsOwner, true},
	"transition_prep":    {"draft", false},
}

func rolesGrant(caller string) *wiGrant {
	g := &wiGrant{id: "wi_roles", ref: "wi_roles", projectID: "prj_roles", status: api.StatusNeedsOwner, caller: "usr_" + caller}
	switch caller {
	case "admin":
		g.admin = true
	case "maintainer":
		g.role = "maintainer"
	case "reporter":
		g.role, g.reporter = "writer", true
	case "writer":
		g.role = "writer"
	case "viewer":
		g.role = "viewer"
	case "ex_reporter":
		g.reporter = true
	}
	return g
}

func TestWorkItemRolesMatrix(t *testing.T) {
	tab := loadRolesTable(t)
	e := newRegEnv(t)
	alphaID := e.adminProjectID(t, "alpha")
	// every claim cell leaves its work item running: the project's cap must not refuse one
	maxRunning := core.MaxProjectRunning
	if _, err := e.admin.PatchProject(alphaID, core.ProjectPatchRequest{MaxRunning: &maxRunning}); err != nil {
		t.Fatal(err)
	}
	keys := map[string]string{"admin": e.key}
	ids := map[string]string{}
	for _, c := range tab.Callers {
		if c == "admin" {
			continue
		}
		u, err := e.admin.CreateUser("roles-"+c, "roles-"+c+"@example.com", "writer", "human")
		if err != nil {
			t.Fatal(err)
		}
		k, err := e.admin.CreateAPIKey(u.ID, "roles-"+c, "")
		if err != nil {
			t.Fatal(err)
		}
		role := map[string]string{"maintainer": "maintainer", "reporter": "writer", "writer": "writer", "viewer": "viewer", "ex_reporter": "writer"}[c]
		if role != "" {
			if err := e.admin.AddMember(alphaID, u.ID, role); err != nil {
				t.Fatal(err)
			}
		}
		keys[c], ids[c] = k.Plain, u.ID
	}

	// creatorOf is whose ticket a caller acts on: the ex-reporter acts on
	// its own, everyone else on the reporter's.
	creatorOf := func(caller string) string {
		if caller == "ex_reporter" {
			return keys["ex_reporter"]
		}
		return keys["reporter"]
	}
	create := func(key, goal string, bundle bool) string {
		body := map[string]any{"project": "alpha", "goal": goal}
		if bundle {
			body["bundle_name"] = "demo-bundle"
		}
		var wi struct {
			ID string `json:"id"`
		}
		if code, raw := e.do(t, "POST", "/api/v1/work-items", key, body, &wi); code != 201 || wi.ID == "" {
			t.Fatalf("create %s: %d %s", goal, code, raw)
		}
		return wi.ID
	}

	// Every fixture first, so the ex-reporter still files its own tickets.
	type cellFix struct{ wi, workflow, note string }
	fix := map[string]cellFix{}
	for i, d := range tab.Doors {
		if _, gate := rolesGateDoors[d.Door]; gate {
			// the answer and prep rows also run over the route: an answer
			// leaves needs_owner, a prep move leaves draft
			for _, c := range tab.Callers {
				name := fmt.Sprintf("roles %s %s", d.Door, c)
				switch d.Door {
				case "transition_answer", "transition_approve":
					wi := create(creatorOf(c), name, true)
					if code, raw := e.do(t, "POST", "/api/v1/work-items/"+wi+"/transition", e.key,
						api.TransitionRequest{From: api.StatusReady, To: api.StatusNeedsOwner}, nil); code != 200 {
						t.Fatalf("to needs_owner %s: %d %s", name, code, raw)
					}
					fix[d.Door+"/"+c] = cellFix{wi: wi}
				case "transition_prep":
					fix[d.Door+"/"+c] = cellFix{wi: create(creatorOf(c), name, false)}
				}
			}
			continue
		}
		for _, c := range tab.Callers {
			name := fmt.Sprintf("roles %s %s", d.Door, c)
			var f cellFix
			switch d.Door {
			case "create":
			case "patch", "claim", "cancel":
				f.wi = create(creatorOf(c), name, true)
			case "wrap":
				f.wi = create(creatorOf(c), name, false)
			case "resume_parked":
				f.wi = create(creatorOf(c), name, true)
				if _, err := e.db.Exec(`UPDATE work_items SET status=?1 WHERE id=?2`, api.StatusParked, f.wi); err != nil {
					t.Fatal(err)
				}
			case "force_end":
				f.wi = create(creatorOf(c), name, true)
				if code, raw := e.do(t, "POST", "/api/v1/work-items/"+f.wi+"/claim", e.key,
					map[string]any{"session_id": strings.Repeat("d4", 16), "machine_id": ""}, nil); code != 200 {
					t.Fatalf("claim %s: %d %s", name, code, raw)
				}
			case "note_resolve":
				f.wi = create(creatorOf(c), name, true)
				f.note = rolesPendingNote(t, e.srvEnv, f.wi)
			case "lane_install", "lane_uninstall":
				f.workflow = fmt.Sprintf("roles-%d-%s", i, strings.ReplaceAll(c, "_", "-"))
				if code, raw, _ := e.publish(t, e.alice, f.workflow, regPublishBody(regLane(f.workflow), 0)); code != 201 {
					t.Fatalf("publish %s: %d %s", f.workflow, code, raw)
				}
				if d.Door == "lane_uninstall" {
					if code, raw, _ := e.install(t, e.key, f.workflow, api.WorkflowInstallRequest{}); code != 200 {
						t.Fatalf("install %s: %d %s", f.workflow, code, raw)
					}
				}
			case "schedule_install", "schedule_uninstall":
				f.workflow = fmt.Sprintf("roles-%d-%s", i, strings.ReplaceAll(c, "_", "-"))
				if code, raw, _ := e.publish(t, e.alice, f.workflow, schedBody(regSchedule(f.workflow), 0)); code != 201 {
					t.Fatalf("publish %s: %d %s", f.workflow, code, raw)
				}
				if d.Door == "schedule_uninstall" {
					if code, raw, _ := e.installSchedule(t, e.key, f.workflow, api.WorkflowInstallRequest{}); code != 200 {
						t.Fatalf("install %s: %d %s", f.workflow, code, raw)
					}
				}
			default:
				t.Fatalf("door %s has no fixture in this test", d.Door)
			}
			fix[d.Door+"/"+c] = f
		}
	}
	if _, err := e.admin.PatchProject("alpha", core.ProjectPatchRequest{RemoveMembers: &[]string{ids["ex_reporter"]}}); err != nil {
		t.Fatalf("remove the ex-reporter: %v", err)
	}

	for _, d := range tab.Doors {
		for _, c := range tab.Callers {
			want := d.Expect[c]
			if gd, gate := rolesGateDoors[d.Door]; gate {
				_, err := rolesGrant(c).transitionGate(gd.from, gd.approve)
				if got := rolesErrVerdict(err); got != want {
					t.Errorf("%s / %s: %s (%v), want %s", d.Door, c, got, err, want)
				}
				if f, routed := fix[d.Door+"/"+c]; routed {
					var move any = map[string]any{"from": api.StatusNeedsOwner, "to": api.StatusReady}
					switch d.Door {
					case "transition_prep":
						move = map[string]any{"from": api.StatusDraft, "to": api.StatusNeedsOwner}
					case "transition_approve":
						move = map[string]any{"from": api.StatusNeedsOwner, "to": api.StatusReady, "approve": true}
					}
					code, raw := e.do(t, "POST", "/api/v1/work-items/"+f.wi+"/transition", keys[c], move, nil)
					if got := rolesVerdict(code); got != want {
						t.Errorf("%s / %s over the route: %s %s, want %s", d.Door, c, got, raw, want)
					}
				}
				continue
			}
			f := fix[d.Door+"/"+c]
			var method, path string
			var body any = map[string]any{}
			switch d.Door {
			case "create":
				method, path, body = "POST", "/api/v1/work-items", map[string]any{"project": "alpha", "goal": "roles create " + c}
			case "patch":
				method, path, body = "PATCH", "/api/v1/work-items/"+f.wi, map[string]any{"goal": "roles edited"}
			case "claim":
				method, path, body = "POST", "/api/v1/work-items/"+f.wi+"/claim", map[string]any{"session_id": strings.Repeat("e5", 16), "machine_id": ""}
			case "cancel":
				method, path = "POST", "/api/v1/work-items/"+f.wi+"/cancel"
			case "wrap":
				method, path = "POST", "/api/v1/work-items/"+f.wi+"/wrap"
			case "resume_parked":
				method, path, body = "POST", "/api/v1/work-items/"+f.wi+"/resume-parked", map[string]any{"to": api.StatusReady}
			case "force_end":
				method, path, body = "POST", "/api/v1/work-items/"+f.wi+"/force-end-session", map[string]any{"reason": "roles matrix"}
			case "note_resolve":
				method, path, body = "POST", "/api/v1/notes/"+f.note+"/resolve", map[string]any{"decision": "agree"}
			case "lane_install":
				method, path, body = "PUT", "/api/v1/lane-installs/"+f.workflow, api.WorkflowInstallRequest{}
			case "lane_uninstall":
				method, path, body = "DELETE", "/api/v1/lane-installs/"+f.workflow, nil
			case "schedule_install":
				method, path, body = "PUT", "/api/v1/projects/alpha/workflows/"+f.workflow, api.WorkflowInstallRequest{}
			case "schedule_uninstall":
				method, path, body = "DELETE", "/api/v1/projects/alpha/workflows/"+f.workflow, nil
			}
			code, raw := e.do(t, method, path, keys[c], body, nil)
			if got := rolesVerdict(code); got != want {
				t.Errorf("%s / %s: %s %s, want %s", d.Door, c, got, raw, want)
			}
		}
	}
}

// TestTransitionGateRecordsTheBasis: the gate names what the caller's
// right rests on, so a reader of the event never re-derives a role.
func TestTransitionGateRecordsTheBasis(t *testing.T) {
	for _, c := range []struct {
		caller, from string
		approve      bool
		basis        string
	}{
		{"admin", api.StatusNeedsOwner, true, api.BasisAdmin},
		{"maintainer", api.StatusNeedsOwner, true, api.BasisMaintainer},
		{"maintainer", api.StatusNeedsOwner, false, api.BasisMaintainer},
		{"reporter", api.StatusNeedsOwner, false, api.BasisReporter},
		{"ex_reporter", api.StatusNeedsOwner, false, api.BasisReporter},
		{"writer", "draft", false, api.BasisWriter},
		{"reporter", "draft", false, api.BasisWriter},
	} {
		basis, err := rolesGrant(c.caller).transitionGate(c.from, c.approve)
		if err != nil || basis != c.basis {
			t.Errorf("%s from %s approve=%v: basis %q err %v, want %q", c.caller, c.from, c.approve, basis, err, c.basis)
		}
	}
}

// rolesPendingNote gives wi one run note waiting for a person: written by
// the session's machine, marked pending, the work item then stopped.
func rolesPendingNote(t *testing.T, e *srvEnv, wi string) string {
	t.Helper()
	if _, err := e.db.Exec(`UPDATE work_items SET status='running', session_machine='m_roles' WHERE id=?1`, wi); err != nil {
		t.Fatal(err)
	}
	n, _, err := e.srv.WIs.AddNote(wi, "m_roles", api.RunNoteAdd{Kind: api.NoteKindDecision, Title: "roles", NotedAt: "2026-12-07T09:00:00Z", Dedup: "roles"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := e.srv.WIs.MarkNote(wi, n.ID, "m_roles", api.RunNoteMark{State: api.NotePending}); err != nil {
		t.Fatal(err)
	}
	if _, err := e.db.Exec(`UPDATE work_items SET status=?1, session_machine=NULL WHERE id=?2`, api.StatusDone, wi); err != nil {
		t.Fatal(err)
	}
	return n.ID
}

// TestTransitionRecordsTheApprovalAndItsBasis: the status_changed event of a
// prep move names what the caller's right rested on, and an approval says
// so; a writer's approval on a PATCH's transition is refused like the door's.
func TestTransitionRecordsTheApprovalAndItsBasis(t *testing.T) {
	e := newSrvEnv(t)
	_, repKey := memberUser(t, e, "basis-reporter", "writer")
	_, maintKey := memberUser(t, e, "basis-maint", "maintainer")
	file := func(goal string) string {
		var wi struct {
			ID string `json:"id"`
		}
		if code, raw := e.do(t, "POST", "/api/v1/work-items", repKey, map[string]any{"project": "alpha", "goal": goal, "bundle_name": "demo-bundle"}, &wi); code != 201 {
			t.Fatalf("create: %d %s", code, raw)
		}
		if code, raw := e.do(t, "POST", "/api/v1/work-items/"+wi.ID+"/transition", e.key, map[string]any{"from": "ready", "to": "needs_owner"}, nil); code != 200 {
			t.Fatalf("to needs_owner: %d %s", code, raw)
		}
		return wi.ID
	}
	lastMove := func(id string) map[string]any {
		var payload string
		if err := e.db.QueryRow(`SELECT payload FROM wi_events WHERE work_item_id=?1 AND event_type='status_changed' ORDER BY id DESC LIMIT 1`, id).Scan(&payload); err != nil {
			t.Fatal(err)
		}
		var p map[string]any
		if err := json.Unmarshal([]byte(payload), &p); err != nil {
			t.Fatal(err)
		}
		return p
	}

	a := file("basis: an approval")
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+a+"/transition", repKey, map[string]any{"from": "needs_owner", "to": "ready", "approve": true}, nil); code != 403 {
		t.Fatalf("the reporter's approval: %d %s, want 403", code, raw)
	}
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+a+"/transition", maintKey, map[string]any{"from": "needs_owner", "to": "ready", "approve": true}, nil); code != 200 {
		t.Fatalf("the maintainer's approval: %d %s", code, raw)
	}
	if p := lastMove(a); p["approved"] != true || p["basis"] != api.BasisMaintainer {
		t.Fatalf("the approval's event payload = %v, want approved and basis maintainer", p)
	}

	b := file("basis: an answer")
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+b+"/transition", repKey, map[string]any{"from": "needs_owner", "to": "ready"}, nil); code != 200 {
		t.Fatalf("the reporter's answer: %d %s", code, raw)
	}
	if p := lastMove(b); p["basis"] != api.BasisReporter || p["approved"] != nil {
		t.Fatalf("the answer's event payload = %v, want basis reporter and no approval", p)
	}

	c := file("basis: a PATCH's transition")
	if code, raw := e.do(t, "PATCH", "/api/v1/work-items/"+c, repKey, map[string]any{"transition": map[string]any{"from": "needs_owner", "to": "ready", "approve": true}}, nil); code != 403 {
		t.Fatalf("the reporter's approval on a PATCH: %d %s, want 403", code, raw)
	}
	if code, raw := e.do(t, "PATCH", "/api/v1/work-items/"+c, maintKey, map[string]any{"transition": map[string]any{"from": "needs_owner", "to": "ready", "approve": true}}, nil); code != 200 {
		t.Fatalf("the maintainer's approval on a PATCH: %d %s", code, raw)
	}
	if p := lastMove(c); p["approved"] != true || p["basis"] != api.BasisMaintainer {
		t.Fatalf("the PATCH approval's event payload = %v", p)
	}
}
