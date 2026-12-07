// carries: packages/pf-station/src/schedules/stallwatch.ts, packages/pf-station/src/schedules/scheduler.ts, internal/aihub/core/session.go, internal/aihub/server/server.go

package test

// pf352_stall_watch_two_stations_test.go: the built-in stall-watch on
// processes only — one real AIHub (its machines staleness threshold, the
// force-end's offline floor, cut to 3 s) and two stations (machines m-a and
// m-b). A claims two work items and is killed -9 mid-step; one of them was
// taken over by a session (its current_step is "session"). B runs on a
// project writer's key, no maintainer, with stall-watch looking every 2 s
// and offline_after 8 s: B's stall-watch returns A's lane work item to ready
// on the holder_offline evidence, B's pull-ready claims it and B finishes
// it from the chain; the session's work item stays with A.

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestPF352StallWatchReturnsAKilledHostsWorkItem(t *testing.T) {
	inst := newV1Install(t)
	inst.stopAihub()
	pf352StaleAihub(t, inst, "3s")
	// the shipped stall-watch, looking every 2 s with an 8 s threshold
	sched := filepath.Join(inst.workflowsPath(), "_schedules", "stall-watch", "schedule.yaml")
	raw, err := os.ReadFile(sched)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), "every: 60s") {
		t.Fatalf("the shipped stall-watch no longer looks every 60s:\n%s", raw)
	}
	text := strings.Replace(strings.Replace(string(raw), "every: 60s", "every: 2s", 1), "offline_after: 10m", "offline_after: 8s", 1)
	if err := os.WriteFile(sched, []byte(text), 0o644); err != nil {
		t.Fatal(err)
	}
	parked := []map[string]any{
		{"do": "envelope", "id": "fix", "outcome": "completed"},
		{"do": "envelope", "id": "review", "park": true},
	}
	wi := inst.newWI(t, "stall-watch: the lane run of a killed host", parked, nil)
	held := inst.newWI(t, "stall-watch: a session's work item on a killed host", parked, nil)
	t.Cleanup(func() { killOrphans(wi); killOrphans(held) })

	dA := newV1Daemon(t, inst, optMachineID("m-a"))
	dA.start()
	for _, id := range []string{wi, held} {
		dA.pf(t, "submit", id)
		waitStepStatus(t, dA, id, "review", "in_progress", 90*time.Second)
	}
	waitUntil(t, 60*time.Second, "A's first step never reached the chain", func() bool {
		return inst.bareHasPath(t, wi, "runtime-state/execution.json")
	})
	dA.crash()
	killOrphans(wi)
	killOrphans(held)

	// the second work item is a session's
	db := w11DB(t, inst)
	if _, err := db.Exec(`UPDATE work_items SET attrs=json_set(COALESCE(attrs,'{}'), '$.current_step',
		json_object('step','session','since',?1,'machine','m-a')) WHERE id=?2`,
		time.Now().UTC().Format(time.RFC3339), held); err != nil {
		t.Fatal(err)
	}
	db.Close()
	// spawn ordinals are chain-wide: B's first dispatch is #3, the review A never finished
	inst.setPlan(t, wi, []map[string]any{
		{"do": "envelope", "id": "fix", "outcome": "completed"},
		{"do": "envelope", "id": "review", "park": true},
		{"do": "envelope", "id": "review", "outcome": "completed"},
	})

	dB := newV1Daemon(t, inst, optMachineID("m-b"), optAuto(), optAPIKey(memberKey(t, inst, "stall-watch-writer")))
	dB.start()
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	if s := inst.sessionOf(t, wi); s.Machine != "" {
		t.Fatalf("a done work item still holds a session: %+v", s)
	}

	db = w11DB(t, inst)
	defer db.Close()
	var basis, machine, reason string
	if err := db.QueryRow(`SELECT COALESCE(json_extract(payload,'$.basis'),''), COALESCE(json_extract(payload,'$.evidence.machine_id'),''),
		COALESCE(json_extract(payload,'$.reason'),'') FROM wi_events WHERE work_item_id=?1 AND event_type='session_superseded'`, wi).
		Scan(&basis, &machine, &reason); err != nil {
		t.Fatalf("no session_superseded event: %v\n%s", err, dB.logTail())
	}
	if basis != "holder_offline" || machine != "m-a" || !strings.Contains(reason, "m-a") {
		t.Fatalf("session_superseded basis %q machine %q reason %q", basis, machine, reason)
	}
	var claimer string
	if err := db.QueryRow(`SELECT COALESCE(json_extract(payload,'$.machine_id'),'') FROM wi_events WHERE work_item_id=?1
		AND event_type='session_claimed' ORDER BY id DESC LIMIT 1`, wi).Scan(&claimer); err != nil || claimer != "m-b" {
		t.Fatalf("the last claim was machine %q (%v), want m-b", claimer, err)
	}

	// several more looks: the session's work item is still A's
	time.Sleep(6 * time.Second)
	var status string
	var superseded int
	if err := db.QueryRow(`SELECT status FROM work_items WHERE id=?1`, held).Scan(&status); err != nil {
		t.Fatal(err)
	}
	if err := db.QueryRow(`SELECT COUNT(*) FROM wi_events WHERE work_item_id=?1 AND event_type='session_superseded'`, held).Scan(&superseded); err != nil {
		t.Fatal(err)
	}
	if status != "running" || superseded != 0 {
		t.Fatalf("a session's work item was taken from its host: status %s, %d supersessions", status, superseded)
	}
}

// pf352StaleAihub starts inst's AIHub again (stopped) on its data dir and
// port with the machines staleness threshold given.
func pf352StaleAihub(t *testing.T, inst *v1Install, staleAfter string) {
	t.Helper()
	logf, err := os.OpenFile(inst.aihubLog, os.O_APPEND|os.O_WRONLY|os.O_CREATE, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	cmd := aihubCommand(inst.binDir, inst.dataDir, "127.0.0.1:"+strconv.Itoa(inst.port))
	cmd.Args = append(cmd.Args, "--machines-stale-after", staleAfter)
	cmd.Stdout, cmd.Stderr = logf, logf
	inst.startAihubProc(t, cmd, logf)
	if !inst.waitHTTP(t) {
		t.Fatalf("the AIHub could not bind its port %d again:\n%s", inst.port, v1ReadString(inst.aihubLog))
	}
}
