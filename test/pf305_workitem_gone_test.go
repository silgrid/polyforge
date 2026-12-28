// carries: packages/execution/src/station/connect.ts, packages/execution/src/station/progress.ts, packages/execution/src/station/recover.ts, apps/station/src/engine/status.ts, packages/execution/src/guard/*
// carries: packages/hub/src/engine/cell.ts, packages/execution/src/station/watch.ts

package test

// The snapshot keeps the station's key valid so recovery cannot depend on rotation.

import (
	"encoding/json"
	"net/http"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
)

// goneRig is one Host whose Cell alpha, with one slot, holds one parked job, and a copy of alpha's store from before that job's
// work item was filed. The Cell's key is already in the copy.
type goneRig struct {
	*rotdrainRig
	snapshot string
}

func newGoneRig(t *testing.T) *goneRig {
	t.Helper()
	alpha := newV1Install(t)
	_, k1 := rotdrainKey(t, alpha, "pf305-k1")
	alpha.stopAihub()
	snapshot := filepath.Join(t.TempDir(), "aihub-snapshot")
	if out, err := exec.Command("cp", "-a", alpha.dataDir, snapshot).CombinedOutput(); err != nil {
		t.Fatalf("snapshot alpha's AIHub store: %v (%s)", err, out)
	}
	alpha.restartAihub()
	dropIdleHubConns()
	r := startHeldJob(t, alpha, k1, 1, t.TempDir(), "")
	return &goneRig{rotdrainRig: r, snapshot: snapshot}
}

// dropIdleHubConns: a keep-alive connection to the stopped AIHub (the client shares http.DefaultTransport) would answer the
// restarted one's first POST with a connection reset.
func dropIdleHubConns() {
	if tr, ok := http.DefaultTransport.(*http.Transport); ok {
		tr.CloseIdleConnections()
	}
}

func (r *goneRig) restore(t *testing.T) {
	t.Helper()
	r.alpha.stopAihub()
	r.alpha.dataDir = r.snapshot
	r.alpha.restartAihub()
	dropIdleHubConns()
	_, err := r.alpha.client.GetWorkItem(r.wi)
	if refusal, ok := err.(*api.Error); !ok || refusal.Code != api.ErrCoreNotFound {
		t.Fatalf("restored AIHub must report %s missing, got %v", r.wi, err)
	}
}

// watchShowsGone polls only for the watch face's own latency: the release writes its event before it drops the job.
func (r *goneRig) watchShowsGone(t *testing.T) {
	t.Helper()
	var out string
	for deadline := time.Now().Add(10 * time.Second); ; time.Sleep(200 * time.Millisecond) {
		var code int
		out, code = r.h.pf("", "--profile", "alpha", "--json", "watch", r.wi, "--once")
		if code != 0 {
			t.Fatalf("pf watch of the released work item: exit %d (%q)", code, out)
		}
		var snap struct {
			Events []struct {
				Kind string `json:"kind"`
			} `json:"events"`
		}
		if err := json.Unmarshal([]byte(out), &snap); err != nil {
			t.Fatalf("pf watch answer: %v (%q)", err, out)
		}
		for _, e := range snap.Events {
			if e.Kind == "work_item_gone" {
				return
			}
		}
		if time.Now().After(deadline) {
			break
		}
	}
	t.Fatalf("pf watch shows no work_item_gone event within 10 s: %q", out)
}

func (r *goneRig) slotFrees(t *testing.T) {
	t.Helper()
	wi2 := w348SessionWI(t, r.alpha, "next job", envelopeVehicle())
	if out, code := r.h.pf("", "--profile", "alpha", "submit", wi2); code != 0 {
		t.Fatalf("submit the next job: exit %d (%q)", code, out)
	}
	r.waitDone(t, wi2, 90*time.Second)
}

// relaunch keeps the log of the start before it, as a start truncates the file and the release may land in any of them.
func (r *rotdrainRig) relaunch(t *testing.T) {
	t.Helper()
	r.earlierLogs = r.stationLog()
	w348LaunchWithPlans(t, r.h, r.plans, r.alpha.workflowsPath(), 30*time.Second)
}

func (r *goneRig) noPark(t *testing.T) {
	t.Helper()
	log := r.stationLog()
	if strings.Contains(log, "record kept end_pending for a human") || strings.Contains(log, "the record stays end_pending for a human") {
		t.Fatalf("the station parked %s instead of releasing it (log tail: %s)", r.wi, r.h.logTail())
	}
}

func TestPausedJobGoneIsReleasedByTheRevalidation(t *testing.T) {
	r := newGoneRig(t)
	if out, code := r.h.pf("", "--profile", "alpha", "pause", r.wi); code != 0 {
		t.Fatalf("pause the parked job: exit %d (%q)", code, out)
	}
	w348WaitJobStatus(t, r.h, "alpha", r.wi, "paused", 30*time.Second)
	r.restore(t)
	r.waitReleased(t, 75*time.Second) // the revalidation ticks every 30 s
	r.watchShowsGone(t)
	r.slotFrees(t)
}

func TestKill9WhileReleasingConverges(t *testing.T) { // suite: kill9
	r := newGoneRig(t)
	r.restore(t)
	r.h.crash()
	r.relaunch(t)
	r.h.crash() // wherever the reconciliation was: verifying, releasing or done
	r.relaunch(t)
	r.waitReleased(t, 30*time.Second)
	r.noPark(t)
	r.slotFrees(t)
}
