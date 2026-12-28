package test

// A fresh station per ticket would hide both descriptor growth and duplicate event writes.
import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/protocol"
)

// The settle windows are generous on purpose: 2 s before the baseline lets start-up reach a steady state, 3 s after the run lets
// the last job's teardown finish. The fd count is the minimum of several reads: a transient fd is not in all of them, a leak is.
const (
	s19Jobs          = 20
	s19StartupSettle = 2 * time.Second
	s19FinalSettle   = 3 * time.Second
	s19FDSamples     = 5
	s19FDGap         = 200 * time.Millisecond
)

// s19FDCountsOf counts connections to the aihub apart: the client keeps up to http.DefaultMaxIdleConnsPerHost idle ones, and how
// many it holds depends on whether two calls ever overlapped, so they are bounded and not pinned to the baseline.
func s19FDCountsOf(pid, hubPort int) (hub, other int, err error) {
	ents, err := os.ReadDir(fmt.Sprintf("/proc/%d/fd", pid))
	if err != nil {
		return 0, 0, err
	}
	peer := fmt.Sprintf("0100007F:%04X", hubPort)
	for _, e := range ents {
		tgt, _ := os.Readlink(fmt.Sprintf("/proc/%d/fd/%s", pid, e.Name()))
		if strings.HasPrefix(tgt, "socket:[") {
			// "tcp <local> <remote> ..." (s19SocketPeer)
			if f := strings.Fields(s19SocketPeer(tgt)); len(f) > 2 && f[0] == "tcp" && f[2] == peer {
				hub++
				continue
			}
		}
		other++
	}
	return hub, other, nil
}

// s19FDList names the descriptors, so that a failure shows which one grew.
func s19FDList(pid int) []string {
	ents, err := os.ReadDir(fmt.Sprintf("/proc/%d/fd", pid))
	if err != nil {
		return []string{fmt.Sprintf("(fd list unreadable: %v)", err)}
	}
	out := make([]string, 0, len(ents))
	for _, e := range ents {
		tgt, err := os.Readlink(fmt.Sprintf("/proc/%d/fd/%s", pid, e.Name()))
		if err != nil {
			tgt = "(unreadable)"
		}
		if strings.HasPrefix(tgt, "socket:[") {
			tgt += " (" + s19SocketPeer(tgt) + ")"
		}
		out = append(out, e.Name()+" -> "+tgt)
	}
	sort.Strings(out)
	return out
}

// s19SocketPeer looks an inode up in the socket tables; "unknown" when no row matches.
func s19SocketPeer(inode string) string {
	inode = strings.TrimSuffix(strings.TrimPrefix(inode, "socket:["), "]")
	for _, spec := range []struct {
		path string
		kind string
	}{
		{"/proc/self/net/tcp", "tcp"},
		{"/proc/self/net/tcp6", "tcp6"},
		{"/proc/self/net/unix", "unix"},
		{"/proc/self/net/udp", "udp"},
	} {
		raw, err := os.ReadFile(spec.path)
		if err != nil {
			continue
		}
		for _, line := range strings.Split(string(raw), "\n") {
			if s19LineHasField(line, inode) {
				return spec.kind + " " + strings.Join(strings.Fields(line)[1:], " ")
			}
		}
	}
	return "unknown"
}

func s19LineHasField(line, field string) bool {
	for _, f := range strings.Fields(line) {
		if f == field {
			return true
		}
	}
	return false
}

func s19MinFDCount(t *testing.T, pid, hubPort int, n int, gap time.Duration) (hub, other int) {
	t.Helper()
	hub, other = -1, -1
	for i := 0; i < n; i++ {
		h, o, err := s19FDCountsOf(pid, hubPort)
		if err != nil {
			t.Fatalf("fd count of daemon pid %d: %v", pid, err)
		}
		if hub < 0 || h < hub {
			hub = h
		}
		if other < 0 || o < other {
			other = o
		}
		if i < n-1 {
			time.Sleep(gap)
		}
	}
	return hub, other
}

// Station events and guard ledgers have different schemas; neither may contain duplicates.
func s19AssertEventsLogClean(t *testing.T, dataDir string, wis []string) {
	t.Helper()
	raw := eventsRaw(t, dataDir)
	run := map[string]bool{}
	for _, wi := range wis {
		run[wi] = true
	}
	lines := 0
	daemonScope := 0
	perWI := map[string]int{}
	started := map[string]int{}
	stopped := map[string]int{}
	seenLine := map[string]int{}
	for _, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		lines++
		var e protocol.EventEntry
		if err := json.Unmarshal([]byte(line), &e); err != nil {
			t.Fatalf("events line %d is not a valid protocol.EventEntry: %v (%q)", lines, err, line)
		}
		if e.Kind == "" {
			t.Fatalf("events line %d carries no kind: %q", lines, line)
		}
		if _, err := time.Parse(time.RFC3339Nano, e.At); err != nil {
			t.Fatalf("events line %d carries an invalid timestamp %q: %v", lines, e.At, err)
		}
		seenLine[line]++
		if e.WI == "" {
			daemonScope++ // daemon-scope bookkeeping (wi="" rows); whole-file by design
			continue
		}
		if !run[e.WI] {
			t.Fatalf("the events name a work item outside this run: %q", e.WI)
		}
		perWI[e.WI]++
	}
	// Guard sequences are local to a run, so the key includes the capsule.
	root := filepath.Join(dataDir, "cells", "default", "capsules")
	dirs, err := os.ReadDir(root)
	if err != nil {
		t.Fatal(err)
	}
	for _, dir := range dirs {
		wi := dir.Name()
		// A ticket's entry links to its capsule in the workspace.
		if dir.Type()&os.ModeSymlink == 0 {
			continue
		}
		if !run[wi] {
			t.Fatalf("unexpected run %q", wi)
		}
		path := filepath.Join(root, wi)
		raw, err := os.ReadFile(filepath.Join(path, "ledger.jsonl"))
		if err != nil {
			t.Fatal(err)
		}
		seq := 0
		for _, line := range strings.Split(string(raw), "\n") {
			if line == "" {
				continue
			}
			var event lifecycleEntry
			seq++
			if err := json.Unmarshal([]byte(line), &event); err != nil || event.Change.Kind == "" || event.Seq != seq {
				t.Fatalf("%s invalid ledger entry %d: %v (kind %q, seq %d)", wi, seq, err, event.Change.Kind, event.Seq)
			}
			if _, err := time.Parse(time.RFC3339Nano, event.At); err != nil {
				t.Fatal(err)
			}
			lines++
			perWI[wi]++
			seenLine[wi+":"+line]++
			if event.Change.Kind == "run.opened" {
				started[wi]++
			}
			if event.Change.Kind == "decision" && event.Change.Action == "done" {
				stopped[wi]++
			}
		}
		if final := lifecycleState(t, path); final.WI != wi || final.Seq != seq || final.Status != "done" {
			t.Fatalf("%s: terminal run disagrees with %d events: %+v", wi, seq, final)
		}
		lifecycleHandoffs(t, path)
	}
	for line, n := range seenLine {
		if n > 1 {
			t.Fatalf("event occurrence written %d times (re-written/duplicated event line): %q", n, line)
		}
	}
	for _, wi := range wis {
		if perWI[wi] == 0 {
			t.Fatalf("work item %s produced no events", wi)
		}
		if started[wi] != 1 {
			t.Fatalf("work item %s saw %d run.opened events, want exactly 1 (one attempt per job)", wi, started[wi])
		}
		if stopped[wi] != 1 {
			t.Fatalf("work item %s saw %d done decisions, want exactly 1 (one monitor lifecycle per job)", wi, stopped[wi])
		}
	}
	t.Logf("s19: events clean: %d lines, %d per-WI + %d daemon-scope, no duplicates", lines, lines-daemonScope, daemonScope)
}

// The operator tools drive the two sessions: waiting for the batched butler wakes of every job would exceed the test's time
// budget.
func s19RunJob(t *testing.T, d *v1Daemon, wi string) {
	t.Helper()
	prepareSessionPlan(t, d.inst, wi)
	d.pf(t, "submit", wi)
	until := time.Now().Add(120 * time.Second)
	d.pf(t, "run", "start", wi)
	for _, step := range []string{"fix", "review"} {
		d.pf(t, "agent", "start", "--role", "step", wi, step)
		waitUntil(t, time.Until(until), step+" did not hand off", func() bool {
			rows := lifecycleLedger(t, lifecycleDir(d, wi))
			return len(rows) > 0 && rows[len(rows)-1].Change.Kind == "step.handed_off" && lifecycleState(t, lifecycleDir(d, wi)).Awaiting == "butler"
		})
		var show struct {
			Round   int
			Handoff struct {
				Step, Status string
				Round        int
			}
		}
		if err := json.Unmarshal([]byte(d.pf(t, "run", "show", wi)), &show); err != nil {
			t.Fatal(err)
		}
		if h := show.Handoff; h.Step != step || h.Round != show.Round || h.Status != "done" {
			t.Fatalf("invalid handoff: %+v", show)
		}
		action := []string{"--done"}
		if step == "fix" {
			action = []string{"--next", "review"}
		} else {
			d.pf(t, "run", "wrap", wi)
		}
		d.pf(t, append([]string{"run", "decide", wi, "--expect", fmt.Sprintf("%s@%d", step, show.Round), "--why", step + " handed off"}, action...)...)
	}
	d.inst.waitWIStatus(t, wi, "done", time.Until(until))
}

func TestLongRunLeakProbe(t *testing.T) {
	inst := newV1Install(t)
	d := newV1Daemon(t, inst)
	d.start()
	pid := d.cmd.Process.Pid

	// One uncounted job and one status call come before the baseline: they open the hub client's keep-alive connection and the
	// accepted status connection, which would otherwise read as growth.
	warm := inst.newWI(t, "s19: hub-client warm-up job", envelopeVehicle(), nil)
	s19RunJob(t, d, warm)
	d.status(t)

	time.Sleep(s19StartupSettle)
	baseHub, baseline := s19MinFDCount(t, pid, inst.port, s19FDSamples, s19FDGap)
	baselineList := s19FDList(pid) // captured at baseline time for failure diagnosis
	t.Logf("s19: daemon fd baseline after start-up settle: %d (+%d hub connections)", baseline, baseHub)

	// Consecutive jobs keep concurrent resource usage out of the measurement.
	wis := make([]string, 0, s19Jobs)
	for i := 0; i < s19Jobs; i++ {
		wi := inst.newWI(t, fmt.Sprintf("s19: long-run leak probe job %02d", i+1),
			envelopeVehicle(), nil)
		wis = append(wis, wi)
		s19RunJob(t, d, wi)
	}

	// The work item is done before the last job's bookkeeping has drained.
	waitUntil(t, 30*time.Second, "daemon still holds jobs after the run", func() bool {
		return len(d.status(t).Jobs) == 0
	})

	waitUntil(t, 30*time.Second, "not every job reached its terminal decision", func() bool {
		for _, wi := range wis {
			rows := lifecycleLedger(t, lifecycleDir(d, wi))
			if len(rows) == 0 || rows[len(rows)-1].Change.Action != "done" {
				return false
			}
		}
		return true
	})

	// A connection leaked per job is never returned to the pool, so 20 of them pass the idle bound; a single leaked one may hide
	// inside it.
	time.Sleep(s19FinalSettle)
	finalHub, final := s19MinFDCount(t, pid, inst.port, s19FDSamples, s19FDGap)
	if final > baseline || finalHub > http.DefaultMaxIdleConnsPerHost {
		t.Logf("s19: baseline fd table:\n  %s", strings.Join(baselineList, "\n  "))
		t.Logf("s19: final fd table:\n  %s", strings.Join(s19FDList(pid), "\n  "))
		t.Fatalf("daemon fd count grew across %d consecutive jobs: baseline %d, final %d; hub connections %d (keep-alive bound %d)",
			s19Jobs, baseline, final, finalHub, http.DefaultMaxIdleConnsPerHost)
	}
	t.Logf("s19: daemon fd final after settle: %d (baseline %d), hub connections %d (baseline %d)", final, baseline, finalHub, baseHub)

	s19AssertEventsLogClean(t, d.dataDir, append([]string{warm}, wis...))
}
