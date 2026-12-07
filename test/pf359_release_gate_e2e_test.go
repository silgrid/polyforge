// carries: packages/pf-station/src/release/patrol.ts, packages/pf-core/src/release/index.ts, packages/pf-core/src/workflow/releasegate.ts, packages/pf-cli/src/verbs/file/release.ts, internal/aihub/server/release.go, internal/aihub/core/knownred.go
package test

// pf359_release_gate_e2e_test.go: a milestone's version ticket through the
// REAL station and aihub. `pf file release new` files it unbound; the gate
// (`pf file release check`, and the station's release-gate schedule run by
// `pf ops schedules run`) holds it while a milestone ticket runs, the latest
// batch is missing or red, or a known red is neither fixed nor validly
// waived; once all of it holds the schedule writes the report, freezes the
// milestone and hands the ticket over (needs_owner); `pf file release
// confirm` binds the release lane and makes it ready in one write. Past the
// plan's cutoff a create into the milestone goes to the next one.

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

type pf359WI struct {
	ID         string         `json:"id"`
	Slug       string         `json:"slug"`
	Status     string         `json:"status"`
	Milestone  *string        `json:"milestone"`
	Priority   string         `json:"priority"`
	Content    *string        `json:"content"`
	BundleName *string        `json:"bundle_name"`
	Attrs      map[string]any `json:"attrs"`
}

func pf359Get(t *testing.T, inst *v1Install, id string) pf359WI {
	t.Helper()
	var w pf359WI
	alertCall(t, inst, "GET", "/api/v1/work-items/"+id, nil, &w)
	return w
}

func pf359File(t *testing.T, inst *v1Install, body map[string]any) pf359WI {
	t.Helper()
	body["project"] = v1Project
	var w pf359WI
	alertCall(t, inst, "POST", "/api/v1/work-items", body, &w)
	return w
}

func pf359SetStatus(t *testing.T, inst *v1Install, id, status string) {
	t.Helper()
	db := w11DB(t, inst)
	defer db.Close()
	if _, err := db.Exec(`UPDATE work_items SET status=?1 WHERE id=?2`, status, id); err != nil {
		t.Fatalf("set %s %s: %v", id, status, err)
	}
}

func TestPF359VersionTicketThroughTheGateToTheConfirmation(t *testing.T) {
	inst := newV1Install(t)
	d := newV1Daemon(t, inst)
	d.start()
	pf := func(args ...string) (string, string, int) {
		t.Helper()
		return w286FilePf(t, inst, d.sock, args...)
	}
	gateRun := func() {
		t.Helper()
		if out, errOut, code := pf("--json", "ops", "schedules", "run", "release-gate"); code != 0 {
			t.Fatalf("pf ops schedules run release-gate: exit %d\n%s%s\n%s", code, out, errOut, d.logTail())
		}
	}

	// the milestone: one ticket running, one done
	work := pf359File(t, inst, map[string]any{"goal": "pf359 a feature", "milestone": "v2"})
	pf359SetStatus(t, inst, work.ID, "running")
	done := pf359File(t, inst, map[string]any{"goal": "pf359 another feature", "milestone": "v2"})
	pf359SetStatus(t, inst, done.ID, "done")

	out, errOut, code := pf("--json", "file", "release", "new", "--project", v1Project, "--milestone", "v2")
	if code != 0 {
		t.Fatalf("pf file release new: exit %d\n%s%s", code, out, errOut)
	}
	var ticket pf359WI
	if err := json.Unmarshal([]byte(w113JSONDocOf(out)), &ticket); err != nil || ticket.ID == "" {
		t.Fatalf("pf file release new answer: %v\n%s", err, out)
	}
	if ticket.BundleName != nil || ticket.Status != "draft" {
		t.Fatalf("the version ticket: %s bound %v, want an unbound draft", ticket.Status, ticket.BundleName)
	}

	// 1 and 2 fail: a running ticket, no batch
	out, _, code = pf("file", "release", "check", ticket.ID)
	if code != 1 || !strings.Contains(out, "- 不通过 1. 里程碑的票全部到终态") || !strings.Contains(out, "PF-RELEASE-NO_GREEN_BATCH") {
		t.Fatalf("check with the milestone open: exit %d\n%s", code, out)
	}
	gateRun()
	held := pf359Get(t, inst, ticket.ID)
	if held.Status != "draft" || held.Content == nil || !strings.Contains(*held.Content, "## 发版门禁") {
		t.Fatalf("after the gate's run: %s, content %v", held.Status, held.Content)
	}
	if p := pf359Get(t, inst, work.ID).Priority; p != "high" {
		t.Fatalf("the running milestone ticket's priority = %s, want high (it holds the release back)", p)
	}

	// the milestone finished, a green batch on main, a known red waived by the maintainer (the install's admin)
	pf359SetStatus(t, inst, work.ID, "done")
	batch := pf359File(t, inst, map[string]any{"goal": "pf359 batch", "attrs": map[string]any{"integration_batch": map[string]any{
		"branch": "main", "result": "green", "closed_at": time.Now().UTC().Add(-time.Minute).Format(time.RFC3339), "main": map[string]any{"app": strings.Repeat("a", 40)}, "landings": []any{}}}})
	pf359SetStatus(t, inst, batch.ID, "done")
	fix := pf359File(t, inst, map[string]any{"goal": "pf359 fix a red", "attrs": map[string]any{"known_red": map[string]any{"branch": "main", "state": "open", "tests": []any{}}}})
	if _, _, code := pf("file", "release", "check", ticket.ID); code != 1 {
		t.Fatalf("check with an open known red: exit %d, want 1", code)
	}
	until := time.Now().UTC().Add(48 * time.Hour).Format(time.RFC3339)
	if out, errOut, code := pf("file", "release", "waive", fix.ID, "--reason", "only on one CI host", "--until", until); code != 0 {
		t.Fatalf("pf file release waive: exit %d\n%s%s", code, out, errOut)
	}
	if out, errOut, code := pf("file", "release", "check", ticket.ID); code != 0 {
		t.Fatalf("check once everything holds: exit %d\n%s%s", code, out, errOut)
	}

	// the schedule hands it over and freezes the milestone; the confirmation binds and readies it
	gateRun()
	over := pf359Get(t, inst, ticket.ID)
	rel, _ := over.Attrs["release"].(map[string]any)
	if over.Status != "needs_owner" || rel == nil || rel["frozen_at"] == nil {
		t.Fatalf("after the gate's second run: %s, release attrs %v\n%s", over.Status, over.Attrs["release"], d.logTail())
	}
	if out, errOut, code := pf("file", "release", "confirm", ticket.ID); code != 0 || !strings.Contains(out, "已确认发版") {
		t.Fatalf("pf file release confirm: exit %d\n%s%s", code, out, errOut)
	}
	confirmed := pf359Get(t, inst, ticket.ID)
	if confirmed.Status != "ready" || confirmed.BundleName == nil || *confirmed.BundleName != "release" {
		t.Fatalf("after the confirmation: %s bound %v, want ready on release", confirmed.Status, confirmed.BundleName)
	}

	// past the plan's cutoff a create into v2 goes to v3
	past := time.Now().UTC().Add(-time.Hour).Format(time.RFC3339)
	if out, errOut, code := pf("file", "release", "plan", ticket.ID, "--cutoff", past, "--next", "v3"); code != 0 {
		t.Fatalf("pf file release plan: exit %d\n%s%s", code, out, errOut)
	}
	out, errOut, code = pf("--json", "file", "create", "--project", v1Project, "--goal", "pf359 late", "--milestone", "v2")
	if code != 0 || !strings.Contains(errOut, "milestone v2 closed for new work at "+past+": filed into v3") {
		t.Fatalf("a late create: exit %d\n%s%s", code, out, errOut)
	}
	var late pf359WI
	if err := json.Unmarshal([]byte(w113JSONDocOf(out)), &late); err != nil || late.Milestone == nil || *late.Milestone != "v3" {
		t.Fatalf("the late create's milestone: %v %s", err, out)
	}
}
