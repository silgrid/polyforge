package test

// pf433_claim_hold_two_hosts_test.go: two hosts on one AIHub submit, at the
// same moment, two work items whose analysis found a shared component:
// only one starts, the other is refused CLAIM_HELD; a work item on another
// component starts beside it; once the first is done the held one goes.

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
)

// pf433Submit runs `pf submit` against a daemon and answers its exit code
// and output, failing only when pf could not run.
func pf433Submit(t *testing.T, d *v1Daemon, wi string) (int, string) {
	cmd := exec.Command(d.inst.pfPath, "--config", hermeticConfigPath(t), "submit", wi)
	cmd.Env = append(os.Environ(), "PF_SERVER="+d.inst.url, "PF_API_KEY="+d.inst.adminKey, "PF_USER_ID=usr_root")
	cmd.Env = append(cmd.Env, underTest.cliEnv(d.sock)...)
	v1BusinessCmd(t, cmd)
	out, err := cmd.CombinedOutput()
	if err != nil {
		if ee, ok := err.(*exec.ExitError); ok {
			return ee.ExitCode(), string(out)
		}
		t.Errorf("pf submit %s: %v", wi, err)
		return -1, string(out)
	}
	return 0, string(out)
}

// pf433Facts writes a work item's analysis facts as an analysis round
// would: a registered machine takes its analysis lease and writes them.
func pf433Facts(t *testing.T, c *aihubclient.Client, wi string, components ...string) {
	t.Helper()
	var grant struct {
		Token string `json:"token"`
	}
	if err := c.SignedDo("POST", "/api/v1/leases/analysis/acquire",
		map[string]any{"key": wi, "request_id": "pf433_" + wi, "work_item": wi}, &grant); err != nil {
		t.Fatalf("analysis lease of %s: %v", wi, err)
	}
	if err := c.SignedDo("PUT", "/api/v1/work-items/"+wi+"/analysis-facts",
		map[string]any{"components": components, "foundational": false}, nil); err != nil {
		t.Fatalf("analysis facts of %s: %v", wi, err)
	}
	if err := c.SignedDo("POST", "/api/v1/leases/analysis/release",
		map[string]any{"key": wi, "request_id": "pf433_" + wi, "work_item": wi, "token": grant.Token}, nil); err != nil {
		t.Fatalf("release the analysis lease of %s: %v", wi, err)
	}
}

func pf433WI(t *testing.T, inst *v1Install, goal string) string {
	t.Helper()
	raw, err := inst.client.CreateWorkItem(aihubclient.CreateWorkItemRequest{
		Project: v1Project, Goal: goal, Content: strPtr(v1AcceptanceContent), BundleName: strPtr(vehicleLane),
	})
	if err != nil {
		t.Fatalf("create work item: %v", err)
	}
	var item struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &item); err != nil {
		t.Fatalf("create work item answer: %v (%s)", err, raw)
	}
	// the fix step outlasts both submits, so the winner is still running when the loser claims
	inst.setPlanFull(t, item.ID, []map[string]any{
		{"do": "envelope", "id": "fix", "outcome": "completed", "run": []string{"sleep 15"}},
		{"do": "envelope", "id": "review", "outcome": "completed"},
	}, nil)
	prepareSessionPlan(t, inst, item.ID)
	inst.trackWI(item.ID)
	t.Cleanup(func() { killOrphans(item.ID) })
	return item.ID
}

func TestTwoHostsClaimingConflictingWorkItemsStartOne(t *testing.T) {
	inst := newV1Install(t)
	facts := aihubclient.New(inst.url, inst.adminKey)
	pk, priv := w11Key(t, 0x43)
	w11Heartbeat(t, facts, map[string]any{
		"machine_id": "pf433-analyst", "public_key": pk, "launcher": "pi-web", "role": "runner", "live_wi_ids": []string{},
	}, priv)

	gates := []submitClaimBarrier{holdFirstClaim(t, inst), holdFirstClaim(t, inst)}
	plans := []string{t.TempDir(), t.TempDir()}
	station := func(i int, id string) *v1Daemon {
		gates[i].arm()
		d := newSessionDaemon(t, inst, optMachineID(id), optServerURL(gates[i].url), optEnv("FAKEPI_PLANS="+plans[i]))
		d.start()
		return d
	}
	a, b := station(0, "m-e2e"), station(1, "m-e2e-b")
	defer gates[0].release()
	defer gates[1].release()
	x := pf433WI(t, inst, "pf433: x on the shared component")
	y := pf433WI(t, inst, "pf433: y on the shared component")
	z := pf433WI(t, inst, "pf433: z elsewhere")
	pf433Facts(t, facts, x, "demo:core", "demo:ui")
	pf433Facts(t, facts, y, "demo:core")
	pf433Facts(t, facts, z, "demo:docs")

	// Both project sessions discover the same ready set. Script each only
	// for the ticket explicitly submitted to its own station.
	plan := func(i int, wi string) {
		name := wi + ".json"
		if err := os.Link(filepath.Join(inst.planDir, name), filepath.Join(plans[i], name)); err != nil {
			t.Fatal(err)
		}
	}
	plan(0, x)
	plan(1, y)
	// all three machines are one user's: with no primary host either daemon
	// may claim, leaving the component holds as the only refusals
	waitUntil(t, 60*time.Second, "the two daemons never registered", func() bool {
		db := w11DB(t, inst)
		defer db.Close()
		var n int
		_ = db.QueryRow(`SELECT COUNT(*) FROM machines`).Scan(&n)
		return n >= 3
	})
	db := w11DB(t, inst)
	if _, err := db.Exec(`UPDATE users SET primary_machine_id=NULL`); err != nil {
		t.Fatal(err)
	}
	db.Close()

	var codes [2]int
	var outs [2]string
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i, job := range []struct {
		d  *v1Daemon
		wi string
	}{{a, x}, {b, y}} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			codes[i], outs[i] = pf433Submit(t, job.d, job.wi)
		}()
	}
	close(start)
	wg.Wait()
	hosts, ids := []*v1Daemon{a, b}, []string{x, y}
	deadline := time.Now().Add(180 * time.Second)
	for i, wi := range ids {
		if codes[i] != 0 {
			t.Fatalf("submit %s: exit %d: %s", wi, codes[i], outs[i])
		}
		assertQueuedTarget(t, hosts[i], wi, outs[i])
		gates[i].wait(t, wi, deadline)
		if got := inst.wiStatus(t, wi); got != "ready" {
			t.Fatalf("before CAS: %s is %s", wi, got)
		}
	}
	for _, gate := range gates {
		gate.release()
	}
	won, lost := -1, -1
	waitUntil(t, time.Until(deadline), "expected exactly one claim and one component refusal", func() bool {
		for i, wi := range ids {
			if got := pf468Claimer(t, inst, wi); got != "" {
				if got != hosts[i].machineID || (won >= 0 && won != i) {
					t.Fatalf("unexpected claim %s on %s", wi, got)
				}
				won = i
			}
			for _, row := range fakeJournal(t, hosts[i].workspace) {
				if row["type"] != "project_error" || row["wi"] != wi {
					continue
				}
				detail, _ := row["detail"].(string)
				if !strings.Contains(detail, "run start:") || (!strings.Contains(detail, "CLAIM_HELD") && !strings.Contains(detail, "component demo:core is taken by")) {
					t.Fatalf("unexpected refusal for %s: %s", wi, detail)
				}
				lost = i
			}
		}
		return won >= 0 && lost >= 0 && lost != won
	})
	winner, loser := ids[won], ids[lost]
	assertSubmitClaim(t, hosts[won], winner, deadline)
	if got := inst.wiStatus(t, loser); got != "ready" {
		t.Fatalf("the held work item is %s, want ready", got)
	}

	// A known hold must also be refused by a fresh submit, without queuing.
	code, out := pf433Submit(t, hosts[lost], loser)
	if code != 1 || (!strings.Contains(out, "CLAIM_HELD") && !strings.Contains(out, "component demo:core is taken by")) || strings.Contains(out, "accepted") {
		t.Fatalf("submit during component hold: exit %d: %s", code, out)
	}

	// another component is free: host B starts z beside the winner
	plan(1, z)
	assertQueuedTarget(t, b, z, b.pf(t, "submit", z))
	assertSubmitClaim(t, b, z, deadline)
	if inst.wiStatus(t, winner) != "running" || inst.wiStatus(t, z) != "running" {
		t.Fatal("disjoint claims did not overlap")
	}
	inst.waitWIStatus(t, winner, "done", time.Until(deadline))
	assertQueuedTarget(t, hosts[lost], loser, hosts[lost].pf(t, "submit", loser))
	pf468WaitDoneOn(t, inst, loser, hosts[lost].machineID)
	inst.waitWIStatus(t, z, "done", 180*time.Second)
}
