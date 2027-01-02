// carries: packages/execution/src/station/connect.ts, packages/execution/src/station/progress.ts, packages/execution/src/station/recover.ts, packages/execution/src/station/watch.ts, packages/execution/src/guard/*, packages/workflow/src/engine/*, packages/workflow/src/model/run.ts
// carries: packages/hub/src/engine/cell.ts

package test

import (
	"errors"
	"os/exec"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/common/crashpoint"
)

func TestKill9BetweenReleaseWritesKeepsWorkItemGone(t *testing.T) { // suite: kill9
	r := newGoneRig(t)
	r.restore(t)
	r.h.stop()
	r.earlierLogs = r.stationLog()
	r.launchUntilCrash(t, "supersede.between", 60*time.Second)
	r.relaunch(t)
	r.waitReleased(t, 30*time.Second)
	r.noPark(t)
	r.watchShowsGone(t)
	r.slotFrees(t)
}

func (r *goneRig) launchUntilCrash(t *testing.T, point string, bound time.Duration) {
	t.Helper()
	h := r.h
	env := h.stationEnv
	h.stationEnv = append(append([]string(nil), env...), crashpoint.EnvVar+"="+point)
	defer func() { h.stationEnv = env }()
	var err error
	retryStationListen(func(last bool) bool {
		w348StartWithPlans(t, h, r.plans, r.alpha.workflowsPath())
		select {
		case err = <-h.exit:
		case <-time.After(bound):
			h.stop()
			t.Fatalf("the station never reached crash point %s within %v (log tail: %s)", point, bound, h.logTail())
		}
		killGroup(h.cmd)
		h.cmd = nil
		h.stop()
		var ee *exec.ExitError
		if errors.As(err, &ee) {
			if ws, ok := ee.Sys().(syscall.WaitStatus); ok && !ws.Signaled() && !last && strings.Contains(h.logTail(), stationListenError) {
				return true
			}
		}
		return false
	})
	var ee *exec.ExitError
	if !errors.As(err, &ee) {
		t.Fatalf("the station exited without a signal (%v), not at %s (log tail: %s)", err, point, h.logTail())
	}
	if ws, ok := ee.Sys().(syscall.WaitStatus); !ok || !ws.Signaled() || ws.Signal() != syscall.SIGKILL {
		t.Fatalf("the station died of %v, not at %s (log tail: %s)", err, point, h.logTail())
	}
}
