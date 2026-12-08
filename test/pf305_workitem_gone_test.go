// carries: packages/pf-engine/src/runtime/recover/restart.ts, packages/pf-station/src/watch/watchsnap.ts
// carries: packages/pf-station/src/engine/cell.ts

package test

// pf305_workitem_gone_test.go (polyforge#305 B2/B9): a job parked on the owner, on a Cell whose AIHub no longer has
// its work item while the Cell's key stays good — the AIHub restored to a snapshot taken before the work item was
// filed (no key rotation is involved). Before, the start parked the record end_pending for good: it held the Cell's
// one slot, `pf cancel` answered 409 and every start parked it again. Now the record is released (the job leaves the
// Cell's list, its capsule is quarantined, nothing is sent to the AIHub), the slot frees, and `pf watch <wi> --once`
// shows the release's work_item_gone event. The real station (the entry under test), the real aihub binary and
// fakepi run in temp dirs; nothing touches this machine's station.
//
//   - TestPF305ParkedJobGoneWithoutRotationIsReleasedAtStart: restored under a parked job, the Host restarted.
//   - TestPF305PausedJobGoneIsReleasedByTheRevalidation: restored under a paused job, the Host left running: the
//     periodic session revalidation (30 s) releases it.
//   - TestPF305Kill9WhileReleasingConverges: restored, the Host killed (SIGKILL), started and killed again during its
//     reconciliation, started: the job ends released either way.
//
// Run (targeted): GOWORK=off go test ./test/ -run '^TestPF305' -count=1 -v -timeout 20m

import (
	"encoding/json"
	"net/http"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// goneRig is one Host whose Cell alpha (one slot) holds one job parked on the owner, and a copy of alpha's AIHub
// store from before that job's work item was filed (the key the Cell uses is already in it).
type goneRig struct {
	rotdrainRig
	snapshot string
}

func newGoneRig(t *testing.T) *goneRig {
	t.Helper()
	def := newV1Install(t)
	alpha := newV1Install(t)
	plans := t.TempDir()
	def.planDir, alpha.planDir = plans, plans
	_, k1 := rotdrainKey(t, alpha, "pf305-k1")
	// the snapshot: alpha's whole data dir with the key minted and no work item yet
	alpha.stopAihub()
	snapshot := filepath.Join(t.TempDir(), "aihub-snapshot")
	if out, err := exec.Command("cp", "-a", alpha.dataDir, snapshot).CombinedOutput(); err != nil {
		t.Fatalf("snapshot alpha's AIHub store: %v (%s)", err, out)
	}
	alpha.restartAihub()
	dropIdleHubConns()
	wi := alpha.newWI(t, "pf305 parked job", w348ParkedPlan("hold through the restore"), nil)
	wsAlpha := t.TempDir()
	h := w348NewHost(t)
	h.writeHost(def.url, def.adminKey, 3, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	w348WriteCellWithModel(t, h, "alpha", alpha.url, k1, 1, []w348WS{{path: wsAlpha, projects: []string{"e2e"}}})
	w348LaunchWithPlans(t, h, plans, alpha.workflowsPath(), 30*time.Second)
	if out, code := h.pf("", "--profile", "alpha", "submit", wi); code != 0 {
		t.Fatalf("submit alpha job: exit %d (%q)", code, out)
	}
	w348WaitJobStatus(t, h, "alpha", wi, "parked", 30*time.Second)
	return &goneRig{rotdrainRig: rotdrainRig{h: h, alpha: alpha, plans: plans, wsAlpha: wsAlpha, wi: wi}, snapshot: snapshot}
}

// dropIdleHubConns closes the oracle client's idle keep-alive connections (it shares http.DefaultTransport): one
// still open to the stopped AIHub process would answer the restarted one's first POST with a connection reset.
func dropIdleHubConns() {
	if tr, ok := http.DefaultTransport.(*http.Transport); ok {
		tr.CloseIdleConnections()
	}
}

// restore restarts alpha's AIHub on its port over the snapshot: the work item is gone, the Cell's key still good.
func (r *goneRig) restore(t *testing.T) {
	t.Helper()
	r.alpha.stopAihub()
	r.alpha.dataDir = r.snapshot
	r.alpha.restartAihub()
	dropIdleHubConns()
	if _, err := r.alpha.client.GetWorkItem(r.wi); err == nil {
		t.Fatalf("the restored AIHub still has %s", r.wi)
	}
}

// watchShowsGone checks `pf watch <wi> --once --json` answers the release's work_item_gone event within 10 s. The
// release drops the job before its event is written (and the station appends events asynchronously), so the event may
// trail what waitReleased saw; the product promises the event, not its order against the job list.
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

// slotFrees files a second work item on the restored store and checks the Cell's one slot takes it to its end.
func (r *goneRig) slotFrees(t *testing.T) {
	t.Helper()
	wi2 := r.alpha.newWI(t, "pf305 next job", []map[string]any{
		{"do": "envelope", "id": "fix", "outcome": "completed"},
		{"do": "envelope", "id": "review", "outcome": "completed"},
	}, nil)
	if out, code := r.h.pf("", "--profile", "alpha", "submit", wi2); code != 0 {
		t.Fatalf("submit the next job: exit %d (%q)", code, out)
	}
	w348WaitTerminal(t, r.h, r.alpha, wi2, 90*time.Second)
}

// relaunch starts the Host again, keeping the log of the start before it: a start truncates the log file, and the
// release may land in any of the starts (a kill -9 can come after it finished).
func (r *goneRig) relaunch(t *testing.T) {
	t.Helper()
	r.earlierLogs = r.stationLog()
	w348LaunchWithPlans(t, r.h, r.plans, r.alpha.workflowsPath(), 30*time.Second)
}

// noPark checks no start's station log parked the record on the refusal.
func (r *goneRig) noPark(t *testing.T) {
	t.Helper()
	log := r.stationLog()
	if strings.Contains(log, "record kept end_pending for a human") || strings.Contains(log, "the record stays end_pending for a human") {
		t.Fatalf("the station parked %s instead of releasing it (log tail: %s)", r.wi, r.h.logTail())
	}
}

func TestPF305ParkedJobGoneWithoutRotationIsReleasedAtStart(t *testing.T) {
	r := newGoneRig(t)
	r.restore(t)
	r.h.stop()
	r.relaunch(t)
	r.waitReleased(t, 30*time.Second)
	r.noPark(t)
	r.watchShowsGone(t)
	r.slotFrees(t)
}

func TestPF305PausedJobGoneIsReleasedByTheRevalidation(t *testing.T) {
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

func TestPF305Kill9WhileReleasingConverges(t *testing.T) {
	r := newGoneRig(t)
	r.restore(t)
	w348Kill9(t, r.h)
	r.relaunch(t)
	w348Kill9(t, r.h) // wherever the reconciliation was: verifying, releasing, or done
	r.relaunch(t)
	r.waitReleased(t, 30*time.Second)
	r.noPark(t)
	r.slotFrees(t)
}
