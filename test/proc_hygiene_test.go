package test

// Every aihub and engine leads its own process group and dies with the test binary; fakepi agents, which must outlive an engine
// crash, watch the binary's pid instead. What is still alive after a top-level test's cleanups is reported as that test's leak
// and killed (no test here runs in parallel); a survivor at package exit fails the run.
//
// A process belongs to this run by its environment, never by its executable, which may be node. The marks are sweepMarkerEnv and,
// as an engine strips PF_* names from a step's environment, fakepiTestPIDEnv. Both are unique to this test binary, so a sweep
// never touches a concurrent run or the operator's pf.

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

// fakepiTestPIDEnv carries the test binary's pid to every fakepi agent, which exits once that pid is gone: no cleanup runs when
// a test binary is killed or times out.
const fakepiTestPIDEnv = "FAKEPI_TEST_PID"

// sweepMarkerEnv carries this run's marker (TestMain).
const sweepMarkerEnv = "PF_E2E_RUN"

func sweepMarker() string { return os.Getenv(sweepMarkerEnv) }

// ownGroup makes cmd lead its own process group and die with the test binary: a timeout panic or a kill skips every t.Cleanup.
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

// killGroup reaps what the leader left in its group. Right after the leader's exit the group id is safe to signal: it cannot be
// reused while a member lives, and Linux hands out pids sequentially.
func killGroup(cmd *exec.Cmd) {
	if cmd == nil || cmd.Process == nil || cmd.Process.Pid <= 1 {
		return
	}
	_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
}

// stopGroup sends SIGTERM to the leader, then SIGKILL to the group after grace or once the leader is gone. exited must deliver
// the leader's exit. A process already stopped gets no signal: its group id may have been reused.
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

// binSweepOnce holds the top-level tests whose run sweep is registered.
var binSweepOnce sync.Map // test name -> struct{}

// registerBinSweep skips subtests, whose cleanups run while the parent's processes are still alive on purpose. v1Bins calls it,
// the first harness call of every scenario, so the sweep runs after every other teardown.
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

// runProcs lists nothing before TestMain has set the marker.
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

func runMarks() []string {
	m := sweepMarker()
	if m == "" {
		return nil
	}
	return []string{sweepMarkerEnv + "=" + m, fakepiTestPIDEnv + "=" + strconv.Itoa(os.Getpid())}
}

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

// binDirAtExit keeps the bin dir when the instrumented round wrote its coverage data there.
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

// The rule: a process is this run's by its marks, wherever its executable lies; the same executable with another run's marks, or
// none, is left alone.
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
