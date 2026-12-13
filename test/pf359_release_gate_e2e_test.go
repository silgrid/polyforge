// carries: packages/host/src/release/index.ts, packages/execution/src/workflow/releasegate.ts, packages/contract/src/contract/version-ticket.ts, apps/pf/src/verbs/file/release.ts, packages/workitem/src/verbs/file/release.ts, internal/aihub/server/release.go, internal/aihub/core/knownred.go
package test

// pf359_release_gate_e2e_test.go: a milestone's version ticket through the
// REAL station and aihub. `pf file release new` files it unbound; the gate
// (`pf file release check`) holds it while a milestone ticket runs, the
// latest batch is missing or red, or a known red is neither fixed nor
// validly waived; once the ticket was handed over (needs_owner, set here
// directly: no station process hands it over) `pf file release confirm`
// binds the release lane and makes it ready in one write. Past the plan's
// cutoff a create into the milestone goes to the next one.

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"
)

// pf359Call sends one JSON request with the install's admin key and decodes
// a 200 answer into out (nil: ignored); any other answer fails the test.
func pf359Call(t *testing.T, inst *v1Install, method, path string, body, out any) {
	t.Helper()
	var rdr io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		rdr = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, inst.url+path, rdr)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+inst.adminKey)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, path, err)
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(res.Body)
	if res.StatusCode != http.StatusOK && res.StatusCode != http.StatusCreated {
		t.Fatalf("%s %s: %d %s", method, path, res.StatusCode, raw)
	}
	if out != nil {
		if err := json.Unmarshal(raw, out); err != nil {
			t.Fatalf("%s %s: decode %s: %v", method, path, raw, err)
		}
	}
}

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
	pf359Call(t, inst, "GET", "/api/v1/work-items/"+id, nil, &w)
	return w
}

func pf359File(t *testing.T, inst *v1Install, body map[string]any) pf359WI {
	t.Helper()
	body["project"] = v1Project
	var w pf359WI
	pf359Call(t, inst, "POST", "/api/v1/work-items", body, &w)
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

	// a draft is not confirmed; handed over, the confirmation binds and readies it
	if _, _, code := pf("file", "release", "confirm", ticket.ID); code == 0 {
		t.Fatal("pf file release confirm took a draft")
	}
	pf359SetStatus(t, inst, ticket.ID, "needs_owner")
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
