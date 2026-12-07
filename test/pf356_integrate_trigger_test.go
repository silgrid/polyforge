// carries: packages/pf-station/src/schedules/integratetrigger.ts, workflows/_schedules/integrate-trigger/*

package test

// pf356_integrate_trigger_test.go: the built-in integrate-trigger on a real
// station and AIHub. A fresh host leaves it off: it does not run and files
// nothing. Switched on, a project whose default branch no batch covered yet
// gets one batch, filed ready on the integrate lane under the schedule's
// stamp; a station killed right after the AIHub filed it (crash point
// schedule.filed) files nothing more on the next run.

import (
	"os/exec"
	"strings"
	"testing"
	"time"
)

func pf356Batches(t *testing.T, inst *v1Install) []string {
	t.Helper()
	db := w11DB(t, inst)
	defer db.Close()
	rows, err := db.Query(`SELECT status || ' ' || source FROM work_items WHERE bundle_name='integrate' ORDER BY seq`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var s string
		if err := rows.Scan(&s); err != nil {
			t.Fatal(err)
		}
		out = append(out, s)
	}
	return out
}

func TestPF356IntegrateTriggerCrashFilesOnce(t *testing.T) {
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("python3 not installed (the trigger's count is the lane's integrate.py)")
	}
	inst, _ := newV1InstallTaskRepo(t)
	d := newV1Daemon(t, inst, optMachineID("m-a"))
	d = armed(d, "schedule.filed")
	d.start()
	if out, errOut, code := pf352Ops(t, inst, d, "run", "integrate-trigger", "--project", v1Project); code == 0 || !strings.Contains(out+errOut, "is disabled") {
		t.Fatalf("a fresh host runs integrate-trigger before its operator switched it on: exit %d\n%s%s", code, out, errOut)
	}
	if got := pf356Batches(t, inst); len(got) != 0 {
		t.Fatalf("a fresh host filed %q with integrate-trigger off", got)
	}
	if out, errOut, code := pf352Ops(t, inst, d, "enable", "integrate-trigger"); code != 0 {
		t.Fatalf("enable: exit %d\n%s%s", code, out, errOut)
	}
	d.pfAnyExit("ops", "schedules", "run", "integrate-trigger", "--project", v1Project)
	d.waitCrashed(120 * time.Second)
	if got := pf356Batches(t, inst); len(got) != 1 || got[0] != "ready schedule:integrate-trigger" {
		t.Fatalf("before the crash the AIHub filed %q, want one ready batch stamped by the schedule", got)
	}
	d2 := d.restarted()
	d2.start()
	if out, errOut, code := pf352Ops(t, inst, d2, "run", "integrate-trigger", "--project", v1Project); code != 0 {
		t.Fatalf("the run after the crash: exit %d\n%s%s\n%s", code, out, errOut, d2.logTail())
	}
	if got := pf356Batches(t, inst); len(got) != 1 {
		t.Fatalf("after the restart the AIHub holds %q, want still the one batch", got)
	}
}
