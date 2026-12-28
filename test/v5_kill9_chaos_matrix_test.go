package test

import (
	"errors"
	"os/exec"
	"path/filepath"
	"syscall"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/crashpoint"
)

// armed is d with the crash point armed for its next start.
func armed(d *v1Daemon, point string) *v1Daemon {
	d.extraEnv = append(d.extraEnv, crashpoint.EnvVar+"="+point)
	return d
}

// waitCrashed wants a SIGKILL: a panic or a startup error never counts as reaching the crash point.
func (d *v1Daemon) waitCrashed(bound time.Duration) {
	d.t.Helper()
	var err error
	select {
	case err = <-d.exit:
	case <-time.After(bound):
		d.t.Fatalf("the daemon never reached its crash point (log tail: %s)", d.logTail())
	}
	d.cmd = nil
	var ee *exec.ExitError
	if !errors.As(err, &ee) {
		d.t.Fatalf("the daemon exited without a signal (%v), not at its crash point (log tail: %s)", err, d.logTail())
	}
	if ws, ok := ee.Sys().(syscall.WaitStatus); !ok || !ws.Signaled() || ws.Signal() != syscall.SIGKILL {
		d.t.Fatalf("the daemon died of %v, not the crash point's SIGKILL (log tail: %s)", err, d.logTail())
	}
}

// restarted prepares the same daemon for a fresh start, without the crash point.
func (d *v1Daemon) restarted(extraArgs ...string) *v1Daemon {
	d2 := &v1Daemon{
		hostProc: hostProc{t: d.t, sock: d.sock, dataDir: d.dataDir, logPath: filepath.Join(d.t.TempDir(), "daemon-restarted.log")},
		inst:     d.inst, workspace: d.workspace, machineID: d.machineID, extraArgs: extraArgs,
	}
	d.t.Cleanup(func() { d2.stop() })
	return d2
}

// pfAnyExit ignores pf's exit: the daemon may die while it answers.
func (d *v1Daemon) pfAnyExit(args ...string) {
	cmd := pfCommand(d.t, d.inst, d.inst.adminKey, d.sock, args...)
	v1BusinessCmd(d.t, cmd)
	_ = cmd.Run()
}
