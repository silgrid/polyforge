// carries: packages/pf-station/src/schedules/stalllocal.ts, packages/pf-station/src/schedules/scheduler.ts, packages/pf-core/src/config/wsyaml.ts

package test

// pf422_stall_local_test.go: the built-in stall-local's stuck jobs on
// processes only — one AIHub and one station with auto-pull on, stall-local
// looking every second, and the workspace yaml setting the project's
// stuck_floor and stuck_ceiling to seconds (the Bundle keeps 30m and 6h).
// The first fix dispatch parks alive and silent: the station kills its
// tree, ends its own session (the work item is ready again, the event
// names stall-local), and its pull-ready claims it again and runs it to
// done.

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestPF422StallLocalEndsAStuckJob(t *testing.T) {
	inst := newV1Install(t)
	sched := filepath.Join(inst.workflowsPath(), "_schedules", "stall-local", "schedule.yaml")
	raw, err := os.ReadFile(sched)
	if err != nil {
		t.Fatal(err)
	}
	text := strings.Replace(string(raw), "every: 60s", "every: 1s", 1)
	if text == string(raw) || !strings.Contains(text, "stuck_floor: 30m") || !strings.Contains(text, "stuck_ceiling: 6h") {
		t.Fatalf("the shipped stall-local changed shape:\n%s", raw)
	}
	if err := os.WriteFile(sched, []byte(text), 0o644); err != nil {
		t.Fatal(err)
	}
	wi := inst.newWI(t, "stall-local: a step that hangs silent", nil, nil)
	writePlanExtra(t, inst, wi, nil, nil, map[string]any{
		"by_step": map[string]any{"fix": []map[string]any{{"do": "envelope", "id": "fix", "park": true}}},
	})
	t.Cleanup(func() { killOrphans(wi) })
	d := newV1Daemon(t, inst, optAuto())
	yaml := "schedules:\n  " + v1Project + ":\n    stall-local: { params: { stuck_floor: 1s, stuck_ceiling: 4s } }\n"
	if err := os.WriteFile(filepath.Join(d.workspace, ".polyforge.yaml"), []byte(yaml), 0o644); err != nil {
		t.Fatal(err)
	}
	d.start()

	inst.waitWIStatus(t, wi, "done", 180*time.Second)
	db := w11DB(t, inst)
	defer db.Close()
	var reason string
	if err := db.QueryRow(`SELECT COALESCE(json_extract(payload,'$.reason'),'') FROM wi_events WHERE work_item_id=?1
		AND event_type='session_superseded' ORDER BY id LIMIT 1`, wi).Scan(&reason); err != nil {
		t.Fatalf("no session_superseded event: %v\n%s", err, d.logTail())
	}
	if !strings.HasPrefix(reason, "stall-local: step fix showed no sign of work for ") || !strings.Contains(reason, "(limit 1 min)") {
		t.Fatalf("session_superseded reason %q", reason)
	}
	var claims int
	if err := db.QueryRow(`SELECT COUNT(*) FROM wi_events WHERE work_item_id=?1 AND event_type='session_claimed'`, wi).Scan(&claims); err != nil || claims < 2 {
		t.Fatalf("%d claims (%v): want the first and the one after the work item was ready again", claims, err)
	}
	if full, _ := os.ReadFile(d.logPath); !strings.Contains(string(full), "back to ready (stall-local: step fix") {
		t.Fatalf("the station did not log the stuck job's end:\n%s", d.logTail())
	}
}
