// carries: apps/pf/src/verbs/exec/verbs_daemon.ts, apps/station/src/engine/connect.ts, apps/station/src/engine/status.ts, packages/execution/src/tools/start.ts

package test

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/protocol"
)

// w503SubmitAnswer is the `pf --json submit` answer shape this suite reads.
type w503SubmitAnswer struct {
	Accepted     bool     `json:"accepted"`
	WorkItemID   string   `json:"work_item_id"`
	State        string   `json:"state"`
	QueuedReason string   `json:"queued_reason"`
	MachineID    string   `json:"machine_id"`
	CapsulePath  string   `json:"capsule_path"`
	MissingRepos []string `json:"missing_repos"`
}

func assertSubmitClaim(t *testing.T, d *v1Daemon, wi string, deadline time.Time) {
	t.Helper()
	waitUntil(t, time.Until(deadline), "no run on target machine for "+wi, func() bool {
		_, err := os.Stat(filepath.Join(submitCapsule(d, wi), "run.json"))
		return err == nil && pf468Claimer(t, d.inst, wi) == d.machineID
	})
	view := w140View(t, d.inst, wi)
	switch view["status"] {
	case "running":
		if fp, _ := view["session_fingerprint"].(string); fp == "" || view["session_machine"] != d.machineID {
			t.Fatalf("%s has no held session on %s", wi, d.machineID)
		}
	case "wrapping", "done":
	default:
		t.Fatalf("%s after claim: status %v", wi, view["status"])
	}
}

func assertQueuedTarget(t *testing.T, d *v1Daemon, wi, out string) {
	t.Helper()
	for _, want := range []string{"accepted", "queued for machine " + d.machineID, submitCapsule(d, wi), "queued:", "pf watch"} {
		if !strings.Contains(out, want) {
			t.Errorf("queued submit lacks %q: %s", want, out)
		}
	}
	if strings.Contains(out, "claimed by machine") || strings.Contains(out, "placement:") {
		t.Errorf("queued submit announced a claim: %s", out)
	}
}
func TestSubmitClaimLineOnlyAfterTheClaim(t *testing.T) {
	inst := newV1Install(t)
	gate := holdFirstClaim(t, inst)
	gate.arm()
	d := newSessionDaemon(t, inst, optServerURL(gate.url))
	d.start()
	defer gate.release()
	wiJ := inst.newWI(t, "json claim", envelopeVehicle(), nil)
	prepareSessionPlan(t, inst, wiJ)
	out := d.pf(t, "--json", "submit", wiJ)
	var a w503SubmitAnswer
	if err := json.Unmarshal([]byte(w113JSONDocOf(out)), &a); err != nil {
		t.Fatalf("submit --json answer undecodable: %v (%q)", err, out)
	}
	if !a.Accepted || a.WorkItemID != wiJ {
		t.Fatalf("submit --json must stay accepted: %+v", a)
	}
	if a.State != "queued" || a.QueuedReason != "starting on this host" {
		t.Fatalf("expected an accepted submit starting on this host, got %q", out)
	}
	if a.MachineID != "m-e2e" {
		t.Fatalf("submit --json machine_id %q, want m-e2e (answer %q)", a.MachineID, out)
	}
	if capJ := submitCapsule(d, wiJ); a.CapsulePath != capJ {
		t.Fatalf("submit --json capsule_path %q, want %q", a.CapsulePath, capJ)
	}
	deadline := time.Now().Add(90 * time.Second)
	gate.wait(t, wiJ, deadline)
	if inst.wiStatus(t, wiJ) != "ready" || inst.sessionOf(t, wiJ).Fingerprint != "" {
		t.Fatal("AIHub already holds a claim before the station's request")
	}
	gate.release()
	assertSubmitClaim(t, d, wiJ, deadline)

	wiH := inst.newWI(t, "human claim", envelopeVehicle(), nil)
	prepareSessionPlan(t, inst, wiH)
	assertQueuedTarget(t, d, wiH, d.pf(t, "submit", wiH))
	assertSubmitClaim(t, d, wiH, time.Now().Add(90*time.Second))
}

// w503PfRun runs the real pf against d's socket and answers its stdout,
// stderr and exit code — pfExit keeps stdout only, and a refusal is
// printed on stderr.
func w503PfRun(t *testing.T, d *v1Daemon, args ...string) (string, string, int) {
	t.Helper()
	u := d.inst
	cmd := exec.Command(u.pfPath, append([]string{"--config", hermeticConfigPath(t)}, args...)...)
	cmd.Env = append(os.Environ(),
		"PF_SERVER="+u.url,
		"PF_API_KEY="+u.adminKey,
		"PF_USER_ID=usr_root",
		"PF_DAEMON_SOCKET="+d.sock,
	)
	v1BusinessCmd(t, cmd)
	var stdout, stderr strings.Builder
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	code := 0
	if err := cmd.Run(); err != nil {
		ee, ok := err.(*exec.ExitError)
		if !ok {
			t.Fatalf("pf %v: %v", args, err)
		}
		code = ee.ExitCode()
	}
	return stdout.String(), stderr.String(), code
}

// TestSubmitRefusedByUnfinishedBlockerFailsOnTheSpot (AC1): a submit
// whose claim aihub refuses — the work item has an unmerged `blocks`
// blocker — fails on the spot: exit 1, the refusal code, the blocker's
// slug and status and what to do, no acceptance or placement line, and
// nothing left on the daemon's queue the moment pf returns.
func TestSubmitRefusedByUnfinishedBlockerFailsOnTheSpot(t *testing.T) {
	inst := newV1Install(t)
	d := newSessionDaemon(t, inst)
	d.start()

	blocker := inst.newWI(t, "w503 blocker, never submitted", envelopeVehicle(), nil)
	wi := inst.newWI(t, "w503 blocked submit", envelopeVehicle(), nil)
	if _, err := inst.client.AddDependency(blocker, wi, "blocks"); err != nil {
		t.Fatalf("add blocks edge %s -> %s: %v", blocker, wi, err)
	}
	blockerSlug := w161Slug(t, inst, blocker)

	stdout, stderr, code := w503PfRun(t, d, "submit", wi)
	out := stdout + stderr
	t.Logf("pf submit (refused) exit %d\nstdout:\n%s\nstderr:\n%s", code, stdout, stderr)

	// Right after pf returned, with no wait: settle-before-answer means
	// the entry has already left the queue.
	st := d.status(t)
	if st.Queue.Pending != 0 || st.Queue.Running != 0 {
		t.Fatalf("a refused submit leaves the daemon queue empty, got pending %d running %d", st.Queue.Pending, st.Queue.Running)
	}
	for _, j := range st.Jobs {
		if j.WorkItemID == wi {
			t.Fatalf("a refused submit leaves no job row, got %+v", j)
		}
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(submitCapsule(d, wi)), ".claims", wi)); !os.IsNotExist(err) {
		t.Fatalf("expected no persisted claim intent after refusal: %v", err)
	}
	if status, _ := w140View(t, inst, wi)["status"].(string); status != "ready" {
		t.Fatalf("a refused submit leaves the work item ready on aihub, got %q", status)
	}

	if code != 1 {
		t.Fatalf("a refused submit exits 1, got %d (output %q)", code, out)
	}
	if !strings.Contains(out, "CORE-409") {
		t.Fatalf("a refused submit prints aihub's refusal code CORE-409 (output %q)", out)
	}
	if strings.Contains(out, "accepted") {
		t.Fatalf("a refused submit prints no acceptance (output %q)", out)
	}
	if strings.Contains(out, "placement:") {
		t.Fatalf("a refused submit prints no placement line (output %q)", out)
	}
	if !strings.Contains(out, blockerSlug) {
		t.Fatalf("a refused submit names the unmerged blocker %s (output %q)", blockerSlug, out)
	}
	if want := blockerSlug + " (ready)"; !strings.Contains(out, want) {
		t.Fatalf("a refused submit names the blocker with its status, %q (output %q)", want, out)
	}
	if !strings.Contains(out, "pf file dep rm") {
		t.Fatalf("a refused submit says how to drop the edge: pf file dep rm (output %q)", out)
	}
}

// TestSubmitQueuedWhenSlotsFullAndLaterRefusalRecorded (AC3): with
// every execution slot held, a submit says it is queued waiting for a
// slot — never that a machine claimed it — and points at `pf watch`;
// once a slot frees and aihub refuses the claim, the refusal is still the
// work item's submit_rejected event.
func TestSubmitQueuedWhenSlotsFullAndLaterRefusalRecorded(t *testing.T) {
	inst := newV1Install(t)
	gate := holdFirstClaim(t, inst)
	d := newSessionDaemon(t, inst, optServerURL(gate.url), optHostConfig(map[string]any{"max_jobs": 1}))
	d.start()

	// the one slot is held by a work item parked in its first step
	holder := inst.newWI(t, "w503 slot holder", []map[string]any{{"do": "envelope", "id": "fix", "park": true}}, nil)
	t.Cleanup(func() { killOrphans(holder) })
	prepareSessionPlan(t, inst, holder)
	d.pf(t, "submit", holder)
	waitUntil(t, 30*time.Second, "holder never occupied the only slot", func() bool {
		for _, e := range fakeJournal(t, submitCapsule(d, holder)) {
			if e["type"] == "park" && e["step"] == "fix" {
				return d.status(t).Queue.Running == 1
			}
		}
		return false
	})

	gate.arm()
	defer gate.release()
	wi := inst.newWI(t, "queued submit", envelopeVehicle(), nil)
	prepareSessionPlan(t, inst, wi)
	out := d.pf(t, "submit", wi)
	assertQueuedTarget(t, d, wi, out)
	if !strings.Contains(out, "waiting for a free execution slot") {
		t.Errorf("missing reason for queuing with no free slot: %s", out)
	}
	if st := d.status(t); st.Queue.Pending != 1 || st.Queue.Running != 1 {
		t.Errorf("want one pending and one running, got %+v", st.Queue)
	}
	if inst.wiStatus(t, wi) != "ready" || inst.sessionOf(t, wi).Fingerprint != "" {
		t.Fatalf("queued %s was claimed without a slot", wi)
	}

	select {
	case path := <-gate.arrived:
		t.Fatalf("claim attempted without a slot: %s", path)
	default:
	}
	w3Update(t, d.configPath(), "host", map[string]any{"max_jobs": 2})
	w3Outcome(t, d.sock, "host.max_jobs", "live", "applied")
	deadline := time.Now().Add(60 * time.Second)
	gate.wait(t, wi, deadline)
	// Introduce the blocker after discovery, before AIHub decides the claim.
	if _, err := inst.client.AddDependency(holder, wi, "blocks"); err != nil {
		t.Fatalf("add blocks edge %s -> %s: %v", holder, wi, err)
	}
	gate.release()
	var rejected *protocol.EventEntry
	waitDeadline(t, time.Until(deadline), func() string {
		return fmt.Sprintf("no submit_rejected event for %s after the slot freed (kinds %v)", wi, d.eventKinds(t, wi))
	}, func() bool {
		for _, e := range d.eventsOf(t, wi) {
			if e.Kind == "submit_rejected" {
				e := e
				rejected = &e
				return true
			}
		}
		return false
	})
	if !strings.Contains(string(rejected.Body), "CORE-409") {
		t.Fatalf("the later refusal's submit_rejected carries aihub's CORE-409, got %s", rejected.Body)
	}
	if d.status(t).Queue.Pending != 0 || inst.wiStatus(t, wi) != "ready" || pf468Claimer(t, inst, wi) != "" {
		t.Fatal("later refusal left a pending or claimed ticket")
	}
}

// TestRefusalHeardOnTheSpotStillRecordsSubmitRejected (review r1#1): a
// refusal the submitting caller heard on the spot is still the work item's
// durable submit_rejected event — what `pf watch` shows and the owner's
// decision feed surfaces — carrying aihub's CORE-409.
func TestRefusalHeardOnTheSpotStillRecordsSubmitRejected(t *testing.T) {
	inst := newV1Install(t)
	d := newSessionDaemon(t, inst)
	d.start()

	blocker := inst.newWI(t, "w503 blocker, never submitted", envelopeVehicle(), nil)
	wi := inst.newWI(t, "w503 blocked submit, refusal recorded", envelopeVehicle(), nil)
	if _, err := inst.client.AddDependency(blocker, wi, "blocks"); err != nil {
		t.Fatalf("add blocks edge %s -> %s: %v", blocker, wi, err)
	}

	stdout, stderr, code := w503PfRun(t, d, "submit", wi)
	if code != 1 {
		t.Fatalf("a refused submit exits 1, got %d (stdout %q, stderr %q)", code, stdout, stderr)
	}

	var rejected *protocol.EventEntry
	waitDeadline(t, 25*time.Second, func() string {
		return fmt.Sprintf("no submit_rejected event for %s after a refusal heard on the spot (kinds %v)", wi, d.eventKinds(t, wi))
	}, func() bool {
		for _, e := range d.eventsOf(t, wi) {
			if e.Kind == "submit_rejected" {
				e := e
				rejected = &e
				return true
			}
		}
		return false
	})
	if !strings.Contains(string(rejected.Body), "CORE-409") {
		t.Fatalf("the on-the-spot refusal's submit_rejected carries aihub's CORE-409, got %s", rejected.Body)
	}
}
