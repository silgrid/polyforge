// carries: packages/pf-engine/src/driver/loop/supervision.ts, packages/pf-engine/src/driver/interact/landing.ts, packages/pf-engine/src/driver/interact/ask.ts
// carries: packages/pf-station/src/resources/landing.ts, workflows/develop/workflow.yaml

package test

// pf286_landing_lock_ask_test.go (polyforge#286 dev.31 TESTGAP; found by the simulate parity,
// pf286_simulate_parity_test.go): a gate inside the develop lane's landing-lock interval [sync, merge]
// that asks the owner gives the repository's landing lock back once the question stands — the asking
// process keeps no ask warm window (the daemon's default 15 minutes here) — so another work item of the
// repository lands while the owner decides, and the answered gate takes the lock again before it runs
// (simulate's timeline: the ask, landing_lock exit for the ask, the stop). Before the fix the lock stayed
// with the resident process for the whole window and the other work item waited at sync.
//
//   - TestPF286GateAskGivesTheLandingLockBack: the merge step asks; the lock is released for the ask
//     within seconds; a second work item of the same repository runs sync → merge and is wrapped while
//     the first still waits; the reply resumes the merge under the lock granted again, and it completes.
//   - TestPF286GateAskKill9ConvergesTheLandingLock: the daemon is killed (SIGKILL) the moment the merge
//     step's question is in the capsule — before or just after the driver gave the lock back — and
//     restarted on the same data: the step is parked on its open question again holding nothing (the
//     restart releases the crashed daemon's leases from its request journal, long before the server's
//     300 s lease would run out), the second work item lands, and the reply completes the first.
//
// Run (targeted): GOWORK=off go test ./test/ -run '^TestPF286GateAsk' -count=1 -v -timeout 20m

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
)

// pf286LockPlan is a develop work item's by-step plan: merge asks first when ask is set; every merge
// done registers the landing record the lane's wrap_attrs require.
func pf286LockPlan(ask bool) map[string]any {
	done := map[string]any{"outcome": "completed", "output": map[string]any{"landing": map[string]any{"state": "recorded"}}}
	plan := map[string]any{"by_step": map[string]any{}, "step_defaults": map[string]any{"merge": done}}
	if ask {
		plan["by_step"] = map[string]any{"merge": []map[string]any{{"end_turn": true,
			"run": []string{"pf step ask " + shellQuote("a person decides the merge")}, "on_message": done}}}
	}
	return plan
}

// pf286LockWorld is the install (one task repository), a daemon on the default warm window and the
// two work items: the asker and the other.
func pf286LockWorld(t *testing.T) (*v1Install, *v1Daemon, string, string) {
	t.Helper()
	remote := newTaskRemote(t)
	inst := newV1InstallRepos(t, []api.ProjectRepo{{Name: "demo", URL: remote.url}})
	inst.keepDeliver = true
	// the scenario is the ask's own lock release: the lane copy takes it
	inst.ownerAsks = []string{"develop"}
	d := newV1Daemon(t, inst)
	d.start()
	asker := pf286File(t, inst, "develop", &pf286Scenario{sim: pf286SimResult{Name: "lock:asker"}, plan: pf286LockPlan(true)})
	other := pf286File(t, inst, "develop", &pf286Scenario{sim: pf286SimResult{Name: "lock:other"}, plan: pf286LockPlan(false)})
	return inst, d, asker, other
}

// pf286Ev is one event of a work item: its kind, time and body.
type pf286Ev struct {
	kind string
	at   time.Time
	body map[string]any
}

func pf286Events(t *testing.T, d *v1Daemon, wi string) []pf286Ev {
	t.Helper()
	var out []pf286Ev
	for _, e := range d.eventsOf(t, wi) {
		var body map[string]any
		_ = json.Unmarshal(e.Body, &body)
		at, _ := time.Parse(time.RFC3339Nano, e.At)
		out = append(out, pf286Ev{kind: e.Kind, at: at, body: body})
	}
	return out
}

// pf286First answers the first event of kind (from index from on) whose body matches, and its index.
func pf286First(evs []pf286Ev, from int, kind string, match func(map[string]any) bool) (pf286Ev, int) {
	for i := from; i < len(evs); i++ {
		if evs[i].kind == kind && (match == nil || match(evs[i].body)) {
			return evs[i], i
		}
	}
	return pf286Ev{}, -1
}

func pf286Step(step string) func(map[string]any) bool {
	return func(b map[string]any) bool { return b["step"] == step }
}

// pf286ReplyUnderLock answers the asker's open question and checks the reply's dispatch: the lock
// granted again before merge runs a second time, and the work item completed and wrapped.
func pf286ReplyUnderLock(t *testing.T, inst *v1Install, d *v1Daemon, wi string) {
	t.Helper()
	answeredAt := time.Now()
	if out := d.pf(t, "answer", wi, "--text", "merged by hand", "--by", "usr_root"); !strings.Contains(out, "reply to ask") {
		t.Fatalf("pf answer must reply to the merge step's question: %s", out)
	}
	waitWorkflowStatus(t, d, wi, "completed", 300*time.Second)
	inst.waitWIStatus(t, wi, "wrapped", 120*time.Second)
	evs := pf286Events(t, d, wi)
	var after int
	for after = 0; after < len(evs) && evs[after].at.Before(answeredAt); after++ {
	}
	grant, gi := pf286First(evs, after, "merge_lock_granted", nil)
	_, mi := pf286First(evs, after, "step_started", pf286Step("merge"))
	if gi < 0 || mi < 0 || gi > mi {
		t.Fatalf("SYMPTOM: after the reply the merge step must run under the landing lock granted again (granted at #%d %v, merge started at #%d)", gi, grant.at, mi)
	}
}

// TestPF286GateAskGivesTheLandingLockBack: the lock is given back for the question, another work item
// lands meanwhile, the reply's dispatch takes it again.
func TestPF286GateAskGivesTheLandingLockBack(t *testing.T) {
	inst, d, asker, other := pf286LockWorld(t)
	d.pf(t, "submit", asker)
	var asked pf286Ev
	waitUntil(t, 240*time.Second, "the merge step's question", func() bool {
		e, i := pf286First(pf286Events(t, d, asker), 0, "awaiting_owner", pf286Step("merge"))
		asked = e
		return i >= 0
	})
	var released pf286Ev
	waitUntil(t, 60*time.Second, "the landing lock given back for the question", func() bool {
		e, i := pf286First(pf286Events(t, d, asker), 0, "merge_lock_released", func(b map[string]any) bool { return b["reason"] == "ask" })
		released = e
		return i >= 0
	})
	if gap := released.at.Sub(asked.at); gap > 15*time.Second {
		t.Fatalf("SYMPTOM: the landing lock was given back %v after the question (the warm window is 15m); it must go back once the question stands", gap)
	}
	fmt.Printf("PASS L1 the lock given back %v after the question\n", released.at.Sub(asked.at))

	// the other work item lands while the asker waits
	d.pf(t, "submit", other)
	waitWorkflowStatus(t, d, other, "completed", 300*time.Second)
	inst.waitWIStatus(t, other, "wrapped", 120*time.Second)
	if st := readExecution(t, d.capsuleDir(asker)); st.WorkflowStatus != "running" || st.CurrentStep != "merge" {
		t.Fatalf("the asker must still wait at merge while the other lands: %s at %s", st.WorkflowStatus, st.CurrentStep)
	}
	starts := 0
	for _, e := range pf286Events(t, d, asker) {
		if e.kind == "step_started" && e.body["step"] == "merge" {
			starts++
		}
	}
	if starts != 1 {
		t.Fatalf("no reply, no second merge dispatch: %d merge dispatch(es)", starts)
	}
	fmt.Println("PASS L2 the other work item landed while the owner decides")

	pf286ReplyUnderLock(t, inst, d, asker)
	fmt.Println("PASS L3 the reply's merge ran under the lock granted again; the asker landed")
}

// TestPF286GateAskKill9ConvergesTheLandingLock: a SIGKILL between the question and the reply leaves no
// orphan lock.
func TestPF286GateAskKill9ConvergesTheLandingLock(t *testing.T) {
	inst, d, asker, other := pf286LockWorld(t)
	d.pf(t, "submit", asker)
	capDir := d.capsuleDir(asker)
	asks := filepath.Join(capDir, "runtime-state", "asks.jsonl")
	// the moment the merge step's question is in the capsule (the driver reads asks.jsonl once a second)
	deadline := time.Now().Add(240 * time.Second)
	for {
		if raw, err := os.ReadFile(asks); err == nil && strings.Contains(string(raw), `"kind":"ask"`) && strings.Contains(string(raw), `"step":"merge"`) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("timeout: the merge step never asked (events %v)", d.eventKinds(t, asker))
		}
		time.Sleep(10 * time.Millisecond)
	}
	d.crash()
	_, rel := pf286First(pf286Events(t, d, asker), 0, "merge_lock_released", func(b map[string]any) bool { return b["reason"] == "ask" })
	fmt.Printf("INFO the kill came %s the driver gave the lock back for the question\n", map[bool]string{true: "after", false: "before"}[rel >= 0])

	d2 := restartSameDaemon(t, d, "daemon2.log")
	waitUntil(t, 120*time.Second, "the restarted driver parks the merge step on its open question", func() bool {
		_, i := pf286First(pf286Events(t, d2, asker), 0, "awaiting_owner", func(b map[string]any) bool { return b["step"] == "merge" && b["resumed"] == true })
		return i >= 0
	})
	// no orphan lock: the other work item lands well inside the server's 300 s lease
	start := time.Now()
	d2.pf(t, "submit", other)
	waitWorkflowStatus(t, d2, other, "completed", 240*time.Second)
	inst.waitWIStatus(t, other, "wrapped", 120*time.Second)
	if took := time.Since(start); took > 150*time.Second {
		t.Fatalf("SYMPTOM: the other work item took %v to land after the restart: the crashed daemon's lock was left to the server's lease time", took)
	}
	fmt.Printf("PASS K1 after the kill -9 and the restart the other work item landed in %v\n", time.Since(start).Round(time.Second))

	pf286ReplyUnderLock(t, inst, d2, asker)
	fmt.Println("PASS K2 the reply's merge ran under the lock granted again; the asker landed")
}
