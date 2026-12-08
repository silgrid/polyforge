package test

// pf433_claim_hold_two_hosts_test.go: two hosts on one AIHub submit, at the
// same moment, two work items whose analysis found a shared component:
// only one starts, the other is refused CLAIM_HELD; a work item on another
// component starts beside it; once the first is done the held one goes.

import (
	"encoding/json"
	"os"
	"os/exec"
	"strconv"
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
	inst.trackWI(item.ID)
	t.Cleanup(func() { killOrphans(item.ID) })
	return item.ID
}

func TestPF433TwoHostsClaimingConflictingWorkItemsStartOne(t *testing.T) {
	inst := newV1Install(t)
	facts := aihubclient.New(inst.url, inst.adminKey)
	pk, priv := w11Key(t, 0x43)
	w11Heartbeat(t, facts, map[string]any{
		"machine_id": "pf433-analyst", "public_key": pk, "launcher": "pi-web", "role": "runner", "live_wi_ids": []string{},
	}, priv)

	x := pf433WI(t, inst, "pf433: x on the shared component")
	y := pf433WI(t, inst, "pf433: y on the shared component")
	z := pf433WI(t, inst, "pf433: z elsewhere")
	pf433Facts(t, facts, x, "demo:core", "demo:ui")
	pf433Facts(t, facts, y, "demo:core")
	pf433Facts(t, facts, z, "demo:docs")

	a := runNotesDaemon(t, inst)
	a.start()
	commandPath := inst.binDir + string(os.PathListSeparator) + os.Getenv("PATH")
	b := newV1Daemon(t, inst, optDaemonKeys("command_path = "+strconv.Quote(commandPath)), optHostChain(), optMachineID("m-e2e-b"))
	b.start()
	for _, wi := range []string{x, y, z} {
		runNotesDump(t, a, wi)
		runNotesDump(t, b, wi)
	}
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
	won, lost := -1, -1
	for i := range codes {
		if codes[i] == 0 {
			won = i
		} else {
			lost = i
		}
	}
	if won < 0 || lost < 0 {
		t.Fatalf("two hosts submitting x and y: exits %v, want exactly one refused\nA: %s\nB: %s", codes, outs[0], outs[1])
	}
	if !strings.Contains(outs[lost], "CLAIM_HELD") && !strings.Contains(outs[lost], "component demo:core is taken by") {
		t.Fatalf("the refused submit does not say what holds it:\n%s", outs[lost])
	}
	winner, loser := []string{x, y}[won], []string{x, y}[lost]
	if got := inst.wiStatus(t, loser); got != "ready" {
		t.Fatalf("the held work item is %s, want ready", got)
	}

	// another component is free: host B starts z beside the winner
	if code, out := pf433Submit(t, b, z); code != 0 {
		t.Fatalf("submit z on another component: exit %d\n%s", code, out)
	}

	inst.waitWIStatus(t, winner, "done", 180*time.Second)
	if code, out := pf433Submit(t, []*v1Daemon{a, b}[lost], loser); code != 0 {
		t.Fatalf("submit the held work item after the winner is done: exit %d\n%s", code, out)
	}
	inst.waitWIStatus(t, loser, "done", 180*time.Second)
	inst.waitWIStatus(t, z, "done", 180*time.Second)
}
