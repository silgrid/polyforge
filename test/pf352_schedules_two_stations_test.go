// carries: packages/pf-station/src/schedules/*, packages/pf-cli/src/verbs/exec/schedules.ts, internal/aihub/core/lease.go, internal/aihub/core/workitem.go, internal/aihub/server/landinglock.go

package test

// pf352_schedules_two_stations_test.go: schedules on processes only — one
// real AIHub and two stations (machines m-a and m-b, each its own data dir
// and workspace carrying the same workspace schedules), driven by `pf ops
// schedules` against each station's socket.
//
//   - a schedule nobody confirmed does not run; once each host confirmed it,
//     it does;
//   - a locked schedule run on both hosts at once runs its check on one of
//     them: the other answers lock_busy, and one work item is filed;
//   - an unlocked schedule run on both hosts runs on both, and its
//     idempotency key files one work item: one run says filed, the other
//     already filed;
//   - a station killed right after the AIHub filed a schedule's work item
//     (crash point schedule.filed) files nothing more on the next run.

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// pf352Schedule writes one workspace schedule into d's workspace: a check
// that appends a line to marker (after sleeping sleepS seconds) and
// answers {"batch": batch}, and one file action keyed by the batch. Its
// trigger is a cron minute that never comes during the test, so only `pf
// ops schedules run` fires it.
func pf352Schedule(t *testing.T, d *v1Daemon, name string, lock bool, sleepS int, marker, batch string) {
	t.Helper()
	dir := filepath.Join(d.workspace, ".polyforge", "schedules", name)
	if err := os.MkdirAll(filepath.Join(dir, "scripts"), 0o755); err != nil {
		t.Fatal(err)
	}
	lockText := "false"
	if lock {
		lockText = "true"
	}
	yaml := "contract: 1\nname: " + name + "\ndescription: pf352 " + name + "\ntrigger:\n  cron: \"0 0 29 2 *\"\nlock: " + lockText +
		"\ncheck:\n  run: scripts/check.sh\n  timeout: 60s\naction:\n  - file:\n      goal: \"pf352 " + name + " {{check.batch}}\"\nidempotency_key: \"{{check.batch}}\"\n" +
		"params:\n  marker: \"" + marker + "\"\n  batch: \"" + batch + "\"\n  sleep: \"" + strconv.Itoa(sleepS) + "\"\n"
	script := "#!/bin/sh\nsleep \"$PF_PARAM_SLEEP\"\necho \"$PF_SCHEDULE\" >> \"$PF_PARAM_MARKER\"\nprintf '{\"batch\":\"%s\"}\\n' \"$PF_PARAM_BATCH\"\n"
	if err := os.WriteFile(filepath.Join(dir, "schedule.yaml"), []byte(yaml), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "scripts", "check.sh"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
}

// pf352Ops runs `pf --json ops schedules ...` through one station.
func pf352Ops(t *testing.T, inst *v1Install, d *v1Daemon, args ...string) (string, string, int) {
	t.Helper()
	return w286FilePf(t, inst, d.sock, append([]string{"--json", "ops", "schedules"}, args...)...)
}

type pf352Run struct {
	Run *struct {
		Result   string   `json:"result"`
		Detail   string   `json:"detail"`
		Filed    []string `json:"filed"`
		Replayed []string `json:"replayed"`
	} `json:"run"`
}

func pf352RunOn(t *testing.T, inst *v1Install, d *v1Daemon, name string) pf352Run {
	t.Helper()
	out, errOut, code := pf352Ops(t, inst, d, "run", name)
	if code != 0 {
		t.Fatalf("pf ops schedules run %s on %s: exit %d\n%s%s\n%s", name, d.machineID, code, out, errOut, d.logTail())
	}
	var r pf352Run
	if err := json.Unmarshal([]byte(w113JSONDocOf(out)), &r); err != nil || r.Run == nil {
		t.Fatalf("pf --json ops schedules run %s: %v\n%s", name, err, out)
	}
	return r
}

// pf352Filed counts the AIHub's work items whose goal is goal.
func pf352Filed(t *testing.T, inst *v1Install, goal string) int {
	t.Helper()
	db := w11DB(t, inst)
	defer db.Close()
	var n int
	if err := db.QueryRow(`SELECT COUNT(*) FROM work_items WHERE goal=?1`, goal).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func pf352Lines(t *testing.T, path string) int {
	t.Helper()
	raw, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return 0
	}
	if err != nil {
		t.Fatal(err)
	}
	return strings.Count(string(raw), "\n")
}

func TestPF352TwoStationsOneLockedRunAndOneFiledItem(t *testing.T) {
	inst := newV1Install(t)
	dA := newV1Daemon(t, inst, optMachineID("m-a"))
	dB := newV1Daemon(t, inst, optMachineID("m-b"))
	marks := t.TempDir()
	raceMarker := filepath.Join(marks, "race")
	dupMarker := filepath.Join(marks, "dup")
	for _, d := range []*v1Daemon{dA, dB} {
		pf352Schedule(t, d, "race", true, 3, raceMarker, "b1")
		pf352Schedule(t, d, "dup", false, 0, dupMarker, "b1")
	}
	dA.start()
	dB.start()

	// ① unconfirmed: it does not run; each host confirms it for itself
	out, errOut, code := pf352Ops(t, inst, dA, "run", "race")
	if code == 0 || !strings.Contains(errOut, "unconfirmed") {
		t.Fatalf("an unconfirmed schedule must not run: exit %d\n%s%s", code, out, errOut)
	}
	for _, d := range []*v1Daemon{dA, dB} {
		for _, name := range []string{"race", "dup"} {
			out, errOut, code := pf352Ops(t, inst, d, "enable", name)
			var list struct {
				Schedules []struct {
					State string `json:"state"`
				} `json:"schedules"`
			}
			if code != 0 || json.Unmarshal([]byte(w113JSONDocOf(out)), &list) != nil || len(list.Schedules) != 1 || list.Schedules[0].State != "active" {
				t.Fatalf("enable %s on %s: exit %d\n%s%s", name, d.machineID, code, out, errOut)
			}
		}
	}

	// ② the locked schedule on both hosts at once: one check runs, one work item
	results := make([]pf352Run, 2)
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i, d := range []*v1Daemon{dA, dB} {
		wg.Add(1)
		go func(i int, d *v1Daemon) {
			defer wg.Done()
			<-start
			results[i] = pf352RunOn(t, inst, d, "race")
		}(i, d)
	}
	close(start)
	wg.Wait()
	got := []string{results[0].Run.Result, results[1].Run.Result}
	if !((got[0] == "fired" && got[1] == "lock_busy") || (got[0] == "lock_busy" && got[1] == "fired")) {
		t.Fatalf("the locked runs answered %v (%s / %s), want one fired and one lock_busy", got, results[0].Run.Detail, results[1].Run.Detail)
	}
	if n := pf352Lines(t, raceMarker); n != 1 {
		t.Fatalf("the locked schedule's check ran %d times, want once", n)
	}
	if n := pf352Filed(t, inst, "pf352 race b1"); n != 1 {
		t.Fatalf("the locked schedule filed %d work items, want one", n)
	}

	// ③ the unlocked schedule on both hosts: two checks, one work item by its key
	a := pf352RunOn(t, inst, dA, "dup")
	b := pf352RunOn(t, inst, dB, "dup")
	if a.Run.Result != "fired" || b.Run.Result != "fired" || len(a.Run.Filed) != 1 || len(b.Run.Replayed) != 1 || b.Run.Replayed[0] != a.Run.Filed[0] {
		t.Fatalf("the unlocked runs: A %+v, B %+v; want both fired, A filing and B finding A's work item", *a.Run, *b.Run)
	}
	if n := pf352Lines(t, dupMarker); n != 2 {
		t.Fatalf("the unlocked schedule's check ran %d times, want twice", n)
	}
	if n := pf352Filed(t, inst, "pf352 dup b1"); n != 1 {
		t.Fatalf("the unlocked schedule filed %d work items, want one", n)
	}
}

func TestPF352ScheduleFiledCrashFilesOnce(t *testing.T) {
	inst := newV1Install(t)
	d := newV1Daemon(t, inst, optMachineID("m-a"))
	marker := filepath.Join(t.TempDir(), "crash")
	pf352Schedule(t, d, "crash", false, 0, marker, "b9")
	d = armed(d, "schedule.filed")
	d.start()
	if out, errOut, code := pf352Ops(t, inst, d, "enable", "crash"); code != 0 {
		t.Fatalf("enable: exit %d\n%s%s", code, out, errOut)
	}
	d.pfAnyExit("ops", "schedules", "run", "crash")
	d.waitCrashed(60 * time.Second)
	if n := pf352Filed(t, inst, "pf352 crash b9"); n != 1 {
		t.Fatalf("the AIHub filed %d work items before the crash, want one", n)
	}
	d2 := d.restarted()
	d2.start()
	r := pf352RunOn(t, inst, d2, "crash")
	if r.Run.Result != "fired" || len(r.Run.Filed) != 0 || len(r.Run.Replayed) != 1 {
		t.Fatalf("the run after the crash: %+v, want fired finding the work item filed before the crash", *r.Run)
	}
	if n := pf352Filed(t, inst, "pf352 crash b9"); n != 1 {
		t.Fatalf("after the restart the AIHub holds %d work items, want still one", n)
	}
}
