package test

// proc_hygiene_test.go: process-leak discipline for the acceptance
// harness (polyforge#168). Every aihub / engine the harness starts leads
// its own process group (Setpgid) and carries Pdeathsig=SIGKILL, its
// teardown ends the whole group and waits, and fakepi agents (which the
// engine detaches into their own groups by design: they must outlive an
// engine crash) watch the test binary's pid and exit once it is gone. On
// top of that, two sweeps over the processes this run started:
//
//   - per top-level test, after every other cleanup of the test ran: any
//     process of this run still alive is a leak of THAT test — reported
//     (t.Errorf) and killed. The acceptance tests never run in parallel
//     (no t.Parallel in this package), so a live process of the run at
//     that point belongs to the finishing test.
//   - at package exit (TestMain): any survivor fails the run, is killed,
//     and the bin dir is removed.
//
// "A process of this run" is judged by its environment, never by its
// executable (polyforge#286 dev.29 T0: the TS pf and the TS station run
// under node, whose /proc/<pid>/exe is the interpreter, and AIHUB_UNDER_TEST
// may name a binary outside the bin dir): it carries this run's marker
// (sweepMarkerEnv: set by TestMain, inherited by every process the run
// starts, stamped by ownGroup into an explicit environment), or — the one
// entry an engine hands on to what it spawns, since it strips every PF_*
// name from a step's environment — this test binary's pid as
// fakepiTestPIDEnv. Both values are unique to this test binary, so a sweep
// only ever touches processes this run started — never a concurrent
// run's, never the operator's installed pf. The teardown itself stays by
// process group (killGroup/stopGroup).

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// fakepiTestPIDEnv names the env entry carrying the test binary's pid to
// every fakepi agent (through the daemon's environment): fakepi exits
// once that pid is gone, so an agent orphaned by a killed or timed-out
// test binary (no cleanup runs then) does not linger for hours.
const fakepiTestPIDEnv = "FAKEPI_TEST_PID"

// sweepMarkerEnv names the env entry carrying this test binary's run
// marker (TestMain): the sweeps match an interpreted binary under test by
// it, never a concurrent run's process with the same argv.
const sweepMarkerEnv = "PF_E2E_RUN"

// sweepMarker answers this run's marker value ("" before TestMain set it).
func sweepMarker() string { return os.Getenv(sweepMarkerEnv) }

// ownGroup prepares cmd (before Start) to lead its own process group and
// to be SIGKILLed by the kernel if the test binary dies first (a timeout
// panic or a kill skips every t.Cleanup). An explicit environment gets the
// run marker (an inherited one already carries it).
func ownGroup(cmd *exec.Cmd) {
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.Setpgid = true
	cmd.SysProcAttr.Pdeathsig = syscall.SIGKILL
	if m := sweepMarker(); cmd.Env != nil && m != "" {
		cmd.Env = append(cmd.Env, sweepMarkerEnv+"="+m)
	}
}

// killGroup SIGKILLs the whole process group cmd leads (see ownGroup).
// Called right after the leader exited it reaps stragglers left in the
// group (e.g. a git child of the daemon): the group id cannot be reused
// while a member lives, and Linux allocates pids sequentially, so the id
// is not handed to an unrelated new group in that window.
func killGroup(cmd *exec.Cmd) {
	if cmd == nil || cmd.Process == nil || cmd.Process.Pid <= 1 {
		return
	}
	_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
}

// stopGroup ends a process started with ownGroup: SIGTERM to the leader
// (its graceful path), SIGKILL to the whole group after grace, and a
// final group kill once the leader is gone. exited must deliver the
// leader's exit (a goroutine running cmd.Wait / Process.Wait).
//
// An already-stopped process is left alone: its group id may since have
// been reused, so no signal is sent.
func stopGroup(cmd *exec.Cmd, exited <-chan struct{}, grace time.Duration) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	select {
	case <-exited:
		return
	default:
	}
	_ = cmd.Process.Signal(syscall.SIGTERM)
	select {
	case <-exited:
	case <-time.After(grace):
		killGroup(cmd)
		<-exited
	}
	killGroup(cmd)
}

// binSweepOnce marks the top-level tests whose run sweep is registered.
var binSweepOnce sync.Map // test name -> struct{}

// registerBinSweep registers the per-test sweep of this run's processes
// for t's top-level test (dir, the run's bin dir, names the run in the
// report). Subtests are skipped: their cleanups run while the parent's
// processes are legitimately still alive. Called from v1Bins, the first
// harness call of every scenario, so the sweep is registered before (and
// therefore runs after) every engine/aihub/orphan teardown.
func registerBinSweep(t *testing.T, dir string) {
	if strings.Contains(t.Name(), "/") {
		return
	}
	if _, dup := binSweepOnce.LoadOrStore(t.Name(), struct{}{}); dup {
		return
	}
	t.Cleanup(func() {
		binSweepOnce.Delete(t.Name()) // -count=N reruns register again
		if leaks := sweepRunProcs(); len(leaks) > 0 {
			t.Errorf("process leak: %d process(es) of this run (bin dir %s) were still alive after the test's teardown (now killed):\n  %s",
				len(leaks), dir, strings.Join(leaks, "\n  "))
		}
	})
}

// runProcs lists the live processes (pid -> cmdline) of this run: every
// process but this test binary whose environment carries this run's
// marker or names this test binary as fakepiTestPIDEnv (the file comment).
// Nothing is listed before TestMain set the marker.
func runProcs() map[int]string {
	out := map[int]string{}
	marks := runMarks()
	if len(marks) == 0 {
		return out
	}
	ents, err := os.ReadDir("/proc")
	if err != nil {
		return out
	}
	self := os.Getpid()
	for _, e := range ents {
		pid, perr := strconv.Atoi(e.Name())
		if perr != nil || pid <= 1 || pid == self {
			continue
		}
		if !carriesMark(e.Name(), marks) {
			continue
		}
		raw, err := os.ReadFile(filepath.Join("/proc", e.Name(), "cmdline"))
		if err != nil || len(raw) == 0 { // gone, or a zombie (an exited child its parent has not reaped)
			continue
		}
		out[pid] = strings.Join(strings.Fields(strings.ReplaceAll(string(raw), "\x00", " ")), " ")
	}
	return out
}

// runMarks answers the environment entries that make a process this run's
// (none before TestMain set the marker).
func runMarks() []string {
	m := sweepMarker()
	if m == "" {
		return nil
	}
	return []string{sweepMarkerEnv + "=" + m, fakepiTestPIDEnv + "=" + strconv.Itoa(os.Getpid())}
}

// carriesMark reports whether process pid's environment holds one of marks.
func carriesMark(pid string, marks []string) bool {
	env, err := os.ReadFile(filepath.Join("/proc", pid, "environ"))
	if err != nil { // gone, or not ours to read
		return false
	}
	for _, kv := range strings.Split(string(env), "\x00") {
		for _, m := range marks {
			if kv == m {
				return true
			}
		}
	}
	return false
}

// sweepRunProcs SIGKILLs every live process of this run, waits (bounded)
// until none is left, and describes what it found.
func sweepRunProcs() []string {
	found := runProcs()
	if len(found) == 0 {
		return nil
	}
	var desc []string
	for pid, cmdline := range found {
		desc = append(desc, fmt.Sprintf("pid %d: %s", pid, cmdline))
	}
	deadline := time.Now().Add(10 * time.Second)
	for {
		live := runProcs()
		if len(live) == 0 {
			break
		}
		for pid, cmdline := range live {
			if _, seen := found[pid]; !seen {
				found[pid] = cmdline
				desc = append(desc, fmt.Sprintf("pid %d: %s", pid, cmdline))
			}
			_ = syscall.Kill(pid, syscall.SIGKILL)
		}
		if time.Now().After(deadline) {
			desc = append(desc, fmt.Sprintf("(still alive after SIGKILL: %v)", live))
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	return desc
}

// binDirAtExit is the package-exit check (TestMain): no process this run
// started may outlive the run. It kills any survivor, removes the bin dir
// (kept when the instrumented-coverage round wrote its data there) and
// reports the survivors as an error.
func binDirAtExit() error {
	leaks := sweepRunProcs()
	if dir := v1BinDir; dir != "" && os.Getenv("PFV1_COVER_BINS") == "" {
		_ = os.RemoveAll(dir)
	}
	if len(leaks) > 0 {
		return fmt.Errorf("process leak: %d process(es) of this run (bin dir %s) outlived the test run (now killed):\n  %s",
			len(leaks), v1BinDir, strings.Join(leaks, "\n  "))
	}
	return nil
}

// TestSweepMatchesRunProcessesByMarkerNotExecutable pins the sweep's rule
// (polyforge#286 dev.29 T0): a process is this run's by its environment —
// this run's marker, or this test binary's pid as fakepiTestPIDEnv (what
// an engine hands its agents) — wherever its executable lies; the same
// executable carrying another run's marks, or none, is left alone.
func TestSweepMatchesRunProcessesByMarkerNotExecutable(t *testing.T) {
	sleepBin, err := exec.LookPath("sleep")
	if err != nil {
		t.Skip("no sleep binary")
	}
	if sweepMarker() == "" {
		t.Fatal("TestMain set no run marker")
	}
	var bare []string // the environment without either mark
	for _, kv := range os.Environ() {
		if !strings.HasPrefix(kv, sweepMarkerEnv+"=") && !strings.HasPrefix(kv, fakepiTestPIDEnv+"=") {
			bare = append(bare, kv)
		}
	}
	start := func(env []string) *exec.Cmd {
		c := exec.Command(sleepBin, "30") // an executable outside any bin dir
		c.Env = env
		if err := c.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = c.Process.Kill(); _ = c.Wait() })
		return c
	}
	marked := start(os.Environ())
	agent := start(append(append([]string(nil), bare...), fakepiTestPIDEnv+"="+strconv.Itoa(os.Getpid())))
	other := start(append(append([]string(nil), bare...), sweepMarkerEnv+"=another-run", fakepiTestPIDEnv+"=1"))
	unmarked := start(bare)
	deadline := time.Now().Add(5 * time.Second)
	for {
		got := runProcs()
		_, m := got[marked.Process.Pid]
		_, a := got[agent.Process.Pid]
		_, o := got[other.Process.Pid]
		_, u := got[unmarked.Process.Pid]
		if m && a && !o && !u {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("the sweep's match: marked %v, agent %v (want both), another run's %v, unmarked %v (want neither)", m, a, o, u)
		}
		time.Sleep(20 * time.Millisecond)
	}
	if leaks := sweepRunProcs(); len(leaks) != 2 {
		t.Fatalf("the sweep killed %v, want exactly this run's two processes", leaks)
	}
	for _, c := range []*exec.Cmd{other, unmarked} {
		if err := c.Process.Signal(syscall.Signal(0)); err != nil {
			t.Fatalf("a process not of this run (pid %d) must survive the sweep: %v", c.Process.Pid, err)
		}
	}
}
