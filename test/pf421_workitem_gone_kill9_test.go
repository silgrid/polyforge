// carries: packages/pf-engine/src/runtime/core/runtime.ts, packages/pf-station/src/engine/cell.ts

package test

// pf421_workitem_gone_kill9_test.go: a station killed in the middle of releasing a work item the AIHub no longer
// has — after one of the release's two durable writes (the work_item_gone event, the dropped job record) and before
// the other — still shows the work_item_gone event after its restart. The event is written first: a kill after it
// leaves the record, so the restart verifies the job again and releases it a second time (the event may appear
// twice); a kill before it leaves both undone. The real station, the real aihub binary and fakepi run in temp dirs.
//
// Run (targeted): GOWORK=off go test ./test/ -run '^TestPF421' -count=1 -v -timeout 20m

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/common/crashpoint"
)

func TestPF421Kill9BetweenReleaseWritesKeepsWorkItemGone(t *testing.T) {
	r := newGoneRig(t)
	r.restore(t)
	r.h.stop()
	pf421LaunchUntilCrash(t, r.h, r.plans, r.alpha.workflowsPath(), "supersede.between", 60*time.Second)
	r.relaunch(t)
	r.waitReleased(t, 30*time.Second)
	r.noPark(t)
	r.watchShowsGone(t)
	r.slotFrees(t)
}

// pf421LaunchUntilCrash starts the Host the way w348LaunchWithPlans does, with the crash point armed, and waits until
// the process died of that point's SIGKILL (a startup error or a clean exit never counts as reaching it).
func pf421LaunchUntilCrash(t *testing.T, h *w348Host, plans, workflowsDir, point string, bound time.Duration) {
	t.Helper()
	logf, err := os.Create(h.logPath)
	if err != nil {
		t.Fatal(err)
	}
	h.logf = logf
	binDir := v1Bins(t)
	t.Cleanup(h.stop)
	args := []string{
		"--socket", h.sock,
		"--data-dir", h.dataDir,
		"--workflows-dir", workflowsDir,
		"--pi-bin", filepath.Join(binDir, "fakepi"),
		"--claude-bin", "/nonexistent/claude-test-guard",
	}
	cmd := underTest.command(filepath.Join(binDir, "pf"), args)
	cmd.Env = []string{
		"PATH=" + os.Getenv("PATH"),
		"HOME=" + h.home,
		"XDG_CONFIG_HOME=" + h.xdg,
		fakepiTestPIDEnv + "=" + os.Getenv(fakepiTestPIDEnv),
		"FAKEPI_PLANS=" + plans,
		"GIT_AUTHOR_NAME=pf-e2e",
		"GIT_AUTHOR_EMAIL=pf-e2e@invalid",
		"GIT_COMMITTER_NAME=pf-e2e",
		"GIT_COMMITTER_EMAIL=pf-e2e@invalid",
		crashpoint.EnvVar + "=" + point,
	}
	cmd.Dir = h.dataDir
	cmd.Stdout, cmd.Stderr = logf, logf
	ownGroup(cmd)
	underTest.prepare(cmd)
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	h.cmd = cmd
	h.wait = make(chan error, 1)
	go func() { h.wait <- cmd.Wait() }()
	select {
	case err = <-h.wait:
	case <-time.After(bound):
		t.Fatalf("the station never reached crash point %s within %v (log tail: %s)", point, bound, h.logTail())
	}
	h.cmd = nil
	killGroup(cmd)
	var ee *exec.ExitError
	if !errors.As(err, &ee) {
		t.Fatalf("the station exited without a signal (%v), not at %s (log tail: %s)", err, point, h.logTail())
	}
	if ws, ok := ee.Sys().(syscall.WaitStatus); !ok || !ws.Signaled() || ws.Signal() != syscall.SIGKILL {
		t.Fatalf("the station died of %v, not at %s (log tail: %s)", err, point, h.logTail())
	}
}
