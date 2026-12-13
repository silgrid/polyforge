// carries: internal/aihub/core/claimhold.go, internal/aihub/core/admin.go, packages/hub/src/engine/cell.ts, apps/pf/src/verbs/admin/admin.ts, apps/pf/src/verbs/file/cli.ts

package test

// pf468_claim_owner_test.go: three hosts on one AIHub, all pulling by
// themselves — m-a and m-c operated by the admin (m-a registered first),
// m-b by a writer. Each user's work item runs on that user's primary host
// only: the admin's on m-a (never m-c), the writer's on m-b; `pf file edit
// --assignee` moves an admin's work item to the writer's host; `pf
// machines primary m-c` moves the admin's next one to m-c.

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
)

var pf468Plan = []map[string]any{
	{"do": "envelope", "id": "fix", "outcome": "completed"},
	{"do": "envelope", "id": "review", "outcome": "completed"},
}

// pf468Claimer answers the machine of wi's first claim ("" before one).
func pf468Claimer(t *testing.T, inst *v1Install, wi string) string {
	t.Helper()
	db := w11DB(t, inst)
	defer db.Close()
	var m string
	_ = db.QueryRow(`SELECT COALESCE(json_extract(payload,'$.machine_id'),'') FROM wi_events WHERE work_item_id=?1
		AND event_type='session_claimed' ORDER BY id LIMIT 1`, wi).Scan(&m)
	return m
}

func pf468WaitDoneOn(t *testing.T, inst *v1Install, wi, machine string) {
	t.Helper()
	inst.waitWIStatus(t, wi, "done", 180*time.Second)
	if got := pf468Claimer(t, inst, wi); got != machine {
		t.Fatalf("%s was claimed by %q, want %s", wi, got, machine)
	}
}

func pf468Registered(t *testing.T, inst *v1Install, machine string) {
	t.Helper()
	waitUntil(t, 60*time.Second, machine+" never registered", func() bool {
		db := w11DB(t, inst)
		defer db.Close()
		var n int
		_ = db.QueryRow(`SELECT COUNT(*) FROM machines WHERE id=?1`, machine).Scan(&n)
		return n == 1
	})
}

func TestWorkItemsRunOnTheirExecutorsPrimaryHost(t *testing.T) {
	inst := newV1Install(t)
	writerID, writerKey := w11MintKey(t, inst, "pf468-writer")
	db := w11DB(t, inst)
	if _, err := db.Exec(`INSERT INTO project_members(project_id, user_id, role, created_at)
		SELECT id, ?1, 'writer', ?2 FROM projects WHERE name=?3`, writerID, time.Now().UTC().Format(time.RFC3339Nano), v1Project); err != nil {
		t.Fatal(err)
	}
	db.Close()

	dA := newSessionDaemon(t, inst, optMachineID("m-a"), optAuto())
	dA.start()
	pf468Registered(t, inst, "m-a")
	dB := newSessionDaemon(t, inst, optMachineID("m-b"), optAuto(), optAPIKey(writerKey))
	dB.start()
	dC := newSessionDaemon(t, inst, optMachineID("m-c"), optAuto())
	dC.start()
	pf468Registered(t, inst, "m-b")
	pf468Registered(t, inst, "m-c")

	// each user's own: the admin's on m-a, never m-c; the writer's on m-b
	mine := inst.newWI(t, "pf468: the admin's", pf468Plan, nil)
	prepareSessionPlan(t, inst, mine)
	writer := aihubclient.New(inst.url, writerKey)
	raw, err := writer.CreateWorkItem(aihubclient.CreateWorkItemRequest{Project: v1Project, Goal: "pf468: the writer's",
		Content: strPtr(v1AcceptanceContent), BundleName: strPtr(vehicleLane)})
	if err != nil {
		t.Fatal(err)
	}
	var created struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(handOver(t, writer, raw), &created); err != nil {
		t.Fatal(err)
	}
	theirs := created.ID
	inst.setPlanFull(t, theirs, pf468Plan, nil)
	inst.trackWI(theirs)
	prepareSessionPlan(t, inst, theirs)
	t.Cleanup(func() { killOrphans(mine); killOrphans(theirs) })
	pf468WaitDoneOn(t, inst, mine, "m-a")
	pf468WaitDoneOn(t, inst, theirs, "m-b")

	// a new executor: the admin's work item moves to the writer's host
	moved := inst.newWI(t, "pf468: assigned to the writer", pf468Plan, nil)
	prepareSessionPlan(t, inst, moved)
	t.Cleanup(func() { killOrphans(moved) })
	dA.pf(t, "file", "edit", moved, "--assignee", writerID)
	pf468WaitDoneOn(t, inst, moved, "m-b")

	// another primary host: the admin's next work item runs on m-c
	out := dA.pf(t, "machines", "primary")
	if !strings.Contains(out, "primary host m-a") {
		t.Fatalf("pf machines primary: %s", out)
	}
	if out := dA.pf(t, "machines", "primary", "m-c"); !strings.Contains(out, "primary host m-c") {
		t.Fatalf("pf machines primary m-c: %s", out)
	}
	next := inst.newWI(t, "pf468: after the primary moved", pf468Plan, nil)
	prepareSessionPlan(t, inst, next)
	t.Cleanup(func() { killOrphans(next) })
	pf468WaitDoneOn(t, inst, next, "m-c")
}

// pf468Primary names machine (once registered) its operator's primary host:
// a scenario whose hosts all run on one key moves its work to another host
// the way that user would, with `pf machines primary`.
func pf468Primary(t *testing.T, inst *v1Install, machine string) {
	t.Helper()
	pf468Registered(t, inst, machine)
	db := w11DB(t, inst)
	defer db.Close()
	if _, err := db.Exec(`UPDATE users SET primary_machine_id=?1 WHERE id=(SELECT operator_id FROM machines WHERE id=?1)`, machine); err != nil {
		t.Fatal(err)
	}
}

// pf468AnyHost lifts every primary host until the returned restore runs: a
// scenario that claims through the API for a machine that is no host.
func pf468AnyHost(t *testing.T, inst *v1Install) (restore func()) {
	t.Helper()
	db := w11DB(t, inst)
	defer db.Close()
	saved := map[string]string{}
	rows, err := db.Query(`SELECT id, primary_machine_id FROM users WHERE primary_machine_id IS NOT NULL`)
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var id, m string
		if err := rows.Scan(&id, &m); err != nil {
			t.Fatal(err)
		}
		saved[id] = m
	}
	rows.Close()
	if _, err := db.Exec(`UPDATE users SET primary_machine_id=NULL`); err != nil {
		t.Fatal(err)
	}
	return func() {
		db := w11DB(t, inst)
		defer db.Close()
		for id, m := range saved {
			if _, err := db.Exec(`UPDATE users SET primary_machine_id=?1 WHERE id=?2`, m, id); err != nil {
				t.Fatal(err)
			}
		}
	}
}
