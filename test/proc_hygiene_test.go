package test

// proc_hygiene_test.go: process-leak discipline for the acceptance
// harness (polyforge#168). Every aihub / `pf daemon` the harness starts
// leads its own process group (Setpgid) and carries Pdeathsig=SIGKILL,
// its teardown ends the whole group and waits, and fakepi agents (which
// the daemon detaches into their own groups by design: they must outlive
// a daemon crash) watch the test binary's pid and exit once it is gone.
// On top of that, two sweeps over the binaries this run built:
//
//   - per top-level test, after every other cleanup of the test ran: any
//     process still executing from the bin dir is a leak of THAT test —
//     reported (t.Errorf) and killed. The acceptance tests never run in
//     parallel (no t.Parallel in this package), so a live process from
//     the bin dir at that point belongs to the finishing test.
//   - at package exit (TestMain): any survivor fails the run, is killed,
//     and the bin dir is removed.
//
// The bin dir is a fresh os.MkdirTemp per test binary, so both sweeps
// only ever touch processes this run started — never a concurrent run's,
// never the operator's installed pf.
//
// A process "executes from the bin dir" when its exe is there (a native
// binary) or — for an interpreted binary under test (PF_UNDER_TEST naming a
// script or a node entry, symlinked into the bin dir; engine_host_test.go)
// whose exe is the interpreter — when its argv[0] or argv[1] is there and
// its environment carries this run's marker (sweepMarkerEnv, set by
// TestMain and inherited by every process the run starts; ownGroup stamps
// it into an explicit environment). Every engine and AIHub process leads
// its own process group, which its teardown kills whole.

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

// binSweepOnce marks the top-level tests whose bin-dir sweep is
// registered.
var binSweepOnce sync.Map // test name -> struct{}

// registerBinSweep registers the per-test bin-dir sweep for t's top-level
// test. Subtests are skipped: their cleanups run while the parent's
// processes are legitimately still alive. Called from v1Bins, the first
// harness call of every scenario, so the sweep is registered before (and
// therefore runs after) every daemon/aihub/orphan teardown.
func registerBinSweep(t *testing.T, dir string) {
	if strings.Contains(t.Name(), "/") {
		return
	}
	if _, dup := binSweepOnce.LoadOrStore(t.Name(), struct{}{}); dup {
		return
	}
	t.Cleanup(func() {
		binSweepOnce.Delete(t.Name()) // -count=N reruns register again
		if leaks := sweepBinProcs(dir); len(leaks) > 0 {
			t.Errorf("process leak: %d process(es) started from %s were still alive after the test's teardown (now killed):\n  %s",
				len(leaks), dir, strings.Join(leaks, "\n  "))
		}
	})
}

// binProcs lists the live processes (pid -> cmdline) executing a binary
// from dir.
func binProcs(dir string) map[int]string {
	out := map[int]string{}
	ents, err := os.ReadDir("/proc")
	if err != nil {
		return out
	}
	prefix := filepath.Clean(dir) + string(filepath.Separator)
	for _, e := range ents {
		pid, perr := strconv.Atoi(e.Name())
		if perr != nil || pid <= 1 {
			continue
		}
		exe, lerr := os.Readlink(filepath.Join("/proc", e.Name(), "exe"))
		if lerr != nil { // gone, a zombie, or not ours to read
			continue
		}
		raw, _ := os.ReadFile(filepath.Join("/proc", e.Name(), "cmdline"))
		if !strings.HasPrefix(strings.TrimSuffix(exe, " (deleted)"), prefix) && !interpretedFromDir(e.Name(), raw, prefix) {
			continue
		}
		out[pid] = strings.Join(strings.Fields(strings.ReplaceAll(string(raw), "\x00", " ")), " ")
	}
	return out
}

// interpretedFromDir reports whether process pid (cmdline raw) runs an
// interpreted binary from the bin dir (prefix): its argv[0] or argv[1] lies
// there and its environment carries this run's marker.
func interpretedFromDir(pid string, raw []byte, prefix string) bool {
	m := sweepMarker()
	if m == "" {
		return false
	}
	argv := strings.Split(strings.TrimRight(string(raw), "\x00"), "\x00")
	hit := false
	for i := 0; i < len(argv) && i < 2; i++ {
		if strings.HasPrefix(filepath.Clean(argv[i]), prefix) {
			hit = true
		}
	}
	if !hit {
		return false
	}
	env, err := os.ReadFile(filepath.Join("/proc", pid, "environ"))
	if err != nil {
		return false
	}
	for _, kv := range strings.Split(string(env), "\x00") {
		if kv == sweepMarkerEnv+"="+m {
			return true
		}
	}
	return false
}

// sweepBinProcs SIGKILLs every live process executing from dir, waits
// (bounded) until none is left, and describes what it found.
func sweepBinProcs(dir string) []string {
	if dir == "" {
		return nil
	}
	found := binProcs(dir)
	if len(found) == 0 {
		return nil
	}
	var desc []string
	for pid, cmdline := range found {
		desc = append(desc, fmt.Sprintf("pid %d: %s", pid, cmdline))
	}
	deadline := time.Now().Add(10 * time.Second)
	for {
		live := binProcs(dir)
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

// binDirAtExit is the package-exit check (TestMain): no process started
// from this run's bin dir may outlive the run. It kills any survivor,
// removes the bin dir (kept when the instrumented-coverage round wrote
// its data there) and reports the survivors as an error.
func binDirAtExit() error {
	dir := v1BinDir
	if dir == "" {
		return nil
	}
	leaks := sweepBinProcs(dir)
	if os.Getenv("PFV1_COVER_BINS") == "" {
		_ = os.RemoveAll(dir)
	}
	if len(leaks) > 0 {
		return fmt.Errorf("process leak: %d process(es) started from %s outlived the test run (now killed):\n  %s",
			len(leaks), dir, strings.Join(leaks, "\n  "))
	}
	return nil
}

// TestSweepMatchesInterpretedBinaryByArgvAndMarker pins the sweep's second
// rule: a process whose exe lies outside the bin dir (an interpreter, or a
// symlinked binary under test) is the bin dir's when its argv[0] is there
// AND it carries this run's marker; the same argv without the marker is
// another run's and is left alone.
func TestSweepMatchesInterpretedBinaryByArgvAndMarker(t *testing.T) {
	sleepBin, err := exec.LookPath("sleep")
	if err != nil {
		t.Skip("no sleep binary")
	}
	if sweepMarker() == "" {
		t.Fatal("TestMain set no run marker")
	}
	dir := shortTmp(t, "pfsweep")
	link := filepath.Join(dir, "under-test")
	if err := os.Symlink(sleepBin, link); err != nil {
		t.Fatal(err)
	}
	start := func(env []string) *exec.Cmd {
		c := exec.Command(link, "30")
		c.Env = env
		if err := c.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = c.Process.Kill(); _ = c.Wait() })
		return c
	}
	var foreign []string
	for _, kv := range os.Environ() {
		if !strings.HasPrefix(kv, sweepMarkerEnv+"=") {
			foreign = append(foreign, kv)
		}
	}
	ours := start(os.Environ())
	other := start(append(foreign, sweepMarkerEnv+"=another-run"))
	deadline := time.Now().Add(5 * time.Second)
	for {
		got := binProcs(dir)
		_, mine := got[ours.Process.Pid]
		_, theirs := got[other.Process.Pid]
		if mine && !theirs {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("the sweep's match over %s: ours (pid %d) matched=%v, another run's (pid %d) matched=%v", dir, ours.Process.Pid, mine, other.Process.Pid, theirs)
		}
		time.Sleep(20 * time.Millisecond)
	}
	if leaks := sweepBinProcs(dir); len(leaks) != 1 {
		t.Fatalf("the sweep killed %v, want exactly this run's process", leaks)
	}
	if err := other.Process.Signal(syscall.Signal(0)); err != nil {
		t.Fatalf("another run's process must survive the sweep: %v", err)
	}
}
