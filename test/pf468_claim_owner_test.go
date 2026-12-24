// carries: internal/aihub/core/claimhold.go, internal/aihub/core/admin.go, packages/hub/src/engine/cell.ts, packages/hub/src/verbs/admin/ops.ts, apps/pf/src/verbs/file/cli.ts

package test

import (
	"encoding/json"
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
	pf468WaitClaimedOn(t, inst, wi, machine)
}

func pf468WaitClaimedOn(t *testing.T, inst *v1Install, wi, machine string) {
	t.Helper()
	waitUntil(t, 90*time.Second, wi+" was never claimed", func() bool { return pf468Claimer(t, inst, wi) != "" })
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
	members := []aihubclient.ProjectMember{{UserID: writerID, Role: "writer"}}
	if _, err := inst.client.PatchProject(v1Project, aihubclient.ProjectPatchRequest{Members: &members}); err != nil {
		t.Fatal(err)
	}

	dA := newSessionDaemon(t, inst, optMachineID("m-a"), optAuto())
	dA.start()
	pf468Registered(t, inst, "m-a")
	dB := newSessionDaemon(t, inst, optMachineID("m-b"), optAuto(), optAPIKey(writerKey))
	dB.start()
	dC := newSessionDaemon(t, inst, optMachineID("m-c"), optAuto())
	dC.start()
	pf468Registered(t, inst, "m-b")
	pf468Registered(t, inst, "m-c")

	// Once ready, a ticket may be claimed immediately. Finish the plan and
	// any reassignment while it is still a draft.
	file := func(client *aihubclient.Client, goal, assignee string) string {
		t.Helper()
		raw, err := client.CreateWorkItem(aihubclient.CreateWorkItemRequest{Project: v1Project, Goal: goal,
			Content: strPtr(v1AcceptanceContent), BundleName: strPtr(vehicleLane)})
		if err != nil {
			t.Fatal(err)
		}
		var draft struct{ ID, Status string }
		if err := json.Unmarshal(raw, &draft); err != nil || draft.ID == "" || draft.Status != "draft" {
			t.Fatalf("expected draft, got %+v: %v", draft, err)
		}
		wi := draft.ID
		inst.trackWI(wi)
		t.Cleanup(func() { killOrphans(wi) })
		inst.setPlanFull(t, wi, pf468Plan, nil)
		prepareSessionPlan(t, inst, wi)
		if assignee != "" {
			dA.pf(t, "file", "edit", wi, "--assignee", assignee)
			item, err := client.GetWorkItem(wi)
			if err != nil || item.Assignee == nil || *item.Assignee != assignee || item.Status != "draft" {
				t.Fatalf("expected draft %s assigned to %s: %v", wi, assignee, err)
			}
		}
		handOver(t, client, raw)
		return wi
	}
	mine := file(inst.client, "the admin's", "")
	theirs := file(aihubclient.New(inst.url, writerKey), "the writer's", "")
	pf468WaitClaimedOn(t, inst, mine, "m-a")
	pf468WaitClaimedOn(t, inst, theirs, "m-b")

	moved := file(inst.client, "assigned to the writer", writerID)
	pf468WaitClaimedOn(t, inst, moved, "m-b")

	checkPrimary(t, inst, inst.adminKey, "m-a")
	machineOperation(t, inst, inst.adminKey, "machinesPrimary", "m-b", true)
	checkPrimary(t, inst, inst.adminKey, "m-a")
	pf468Primary(t, inst, "m-c")
	checkPrimary(t, inst, writerKey, "m-b")
	next := file(inst.client, "after the primary moved", "")
	pf468WaitClaimedOn(t, inst, next, "m-c")
}

func checkPrimary(t *testing.T, inst *v1Install, key, want string) {
	t.Helper()
	raw := machineOperation(t, inst, key, "whoami", "", false)
	var me struct {
		Primary string `json:"primary_machine_id"`
	}
	if err := json.Unmarshal(raw, &me); err != nil || me.Primary != want {
		t.Fatalf("primary host %q, want %q: %v", me.Primary, want, err)
	}
}

func pf468Primary(t *testing.T, inst *v1Install, machine string) {
	t.Helper()
	pf468Registered(t, inst, machine)
	machineOperation(t, inst, inst.adminKey, "machinesPrimary", machine, false)
	checkPrimary(t, inst, inst.adminKey, machine)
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
