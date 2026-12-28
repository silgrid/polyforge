// carries: apps/pf/src/verbs/queue/*, packages/workitem/src/verbs/queue/marks.ts, packages/execution/src/station/watch.ts
// carries: test/session_dispatch_test.go, test/fakepi/project.go, test/lane_run_test.go
package test

// The display paths read the hub record and the capsule's own snapshot of the bundle, never the installed
// workflows; only a claim needs the bundle installed.

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
)

// No plan: it never runs on a daemon that lacks the bundle.
func w426NewWI(t *testing.T, inst *v1Install, goal, bundle string) string {
	t.Helper()
	raw, err := inst.client.CreateWorkItem(aihubclient.CreateWorkItemRequest{Project: v1Project, Goal: goal, Content: strPtr(v1AcceptanceContent), BundleName: strPtr(bundle)})
	if err != nil {
		t.Fatalf("create work item on %s: %v", bundle, err)
	}
	raw = handOver(t, inst.client, raw)
	var wi struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &wi); err != nil || wi.ID == "" {
		t.Fatalf("create work item answer: %v (%s)", err, raw)
	}
	inst.trackWI(wi.ID)
	return wi.ID
}

func w426QueueRow(t *testing.T, out, wi string) map[string]any {
	t.Helper()
	var doc struct {
		Items []map[string]any `json:"items"`
	}
	if err := json.Unmarshal([]byte(out), &doc); err != nil {
		t.Fatalf("pf --json queue answer undecodable: %v (%s)", err, out)
	}
	for _, it := range doc.Items {
		if it["id"] == wi {
			return it
		}
	}
	return nil
}

func TestTerminalWorkItemOnRemovedBundleStillDisplays(t *testing.T) {
	inst, _ := newV1InstallTaskRepo(t)
	ran := inst.newWI(t, "w426: ran on a lane the next release removes", envelopeVehicle(), nil)
	prepareSessionPlan(t, inst, ran)
	d := newSessionDaemon(t, inst)
	d.start()
	if out := d.pf(t, "submit", ran); !strings.Contains(out, "accepted") {
		t.Fatalf("submit answer: %q", out)
	}
	inst.waitWIStatus(t, ran, "done", 120*time.Second)
	d.stop()

	inst.withoutLane, inst.strippedWF = vehicleLane, ""
	d2 := restartSameDaemon(t, d, "removed.log")
	for _, gone := range []string{vehicleLane, "autopilot", "bug-fix", "chore", "feature-full"} {
		if _, err := os.Stat(filepath.Join(inst.workflowsPath(), gone, "LANE.md")); !os.IsNotExist(err) {
			t.Fatalf("the restarted daemon must not install %s (stat: %v)", gone, err)
		}
	}
	for _, name := range listedLanes(t, d2) {
		if name == vehicleLane {
			t.Fatalf("pf workflows list still shows %s after the package removed it", vehicleLane)
		}
	}

	type shown struct{ wi, bundle, status string }
	cases := []shown{{ran, vehicleLane, "done"}}
	for _, bundle := range []string{"feature-full", "chore", "bug-fix", "autopilot", "never-installed-lane", "develop"} {
		wi := w426NewWI(t, inst, "w426: canceled on "+bundle, bundle)
		d2.pf(t, "cancel", wi)
		inst.waitWIStatus(t, wi, "canceled", 30*time.Second)
		cases = append(cases, shown{wi, bundle, "canceled"})
	}

	queue := d2.pf(t, "--json", "queue", "--project", v1Project)
	var controlWatch int = -1
	for _, c := range cases {
		out := d2.pf(t, "file", "show", c.wi)
		if !strings.Contains(out, "bundle:   "+c.bundle) || !strings.Contains(out, c.status) {
			t.Errorf("pf file show %s (bundle %s) does not show its bundle and %s status:\n%s", c.wi, c.bundle, c.status, out)
		}
		row := w426QueueRow(t, queue, c.wi)
		if row == nil || row["bundle_name"] != c.bundle || row["status"] != c.status {
			t.Errorf("the JSON queue does not list %s with bundle %q and status %q: %v", c.wi, c.bundle, c.status, row)
		}
		stdout, stderr, code := runPf(t, pfCommand(t, inst, inst.adminKey, d2.sock, "watch", c.wi, "--once"))
		if c.bundle == "develop" {
			controlWatch = code
		}
		if strings.Contains(stdout+stderr, "workflow bundle") || strings.Contains(stdout+stderr, "LANE.md") {
			t.Errorf("pf watch %s --once (bundle %s) answers through the installed bundle:\nstdout %s\nstderr %s", c.wi, c.bundle, stdout, stderr)
		}
		if c.wi == ran && (code != 0 || !strings.Contains(stdout, c.wi)) {
			t.Errorf("pf watch %s --once (it ran on %s): exit %d, want 0 naming it:\nstdout %s\nstderr %s", c.wi, c.bundle, code, stdout, stderr)
		}
	}
	for _, c := range cases[1:] {
		if _, _, code := runPf(t, pfCommand(t, inst, inst.adminKey, d2.sock, "watch", c.wi, "--once")); code != controlWatch {
			t.Errorf("pf watch %s --once (canceled on %s) exits %d, the installed-bundle control %d: a removed bundle must display like any other", c.wi, c.bundle, code, controlWatch)
		}
	}

	// The vehicle lane's ready ticket proves that the restarted station really dropped the lane.
	queued := w426NewWI(t, inst, "w426: queued on a removed lane", "feature-full")
	vehicleReady := w426NewWI(t, inst, "w426: queued on the removed vehicle lane", vehicleLane)
	for _, tc := range []struct{ wi, lane string }{{queued, "feature-full"}, {vehicleReady, vehicleLane}} {
		stdout, stderr, code := runPf(t, pfCommand(t, inst, inst.adminKey, d2.sock, "submit", tc.wi))
		combined := stdout + stderr
		if code == 0 || !strings.Contains(combined, "WFC-123 the work item's lane "+tc.lane+" is not in this daemon's lane set") || !strings.Contains(combined, "pf file edit") || !strings.Contains(combined, "re-bind") {
			t.Errorf("submit of a work item on a removed bundle %s: exit %d, want a refusal naming the bundle and the re-bind command:\nstdout %s\nstderr %s", tc.lane, code, stdout, stderr)
		}
		if st := inst.wiStatus(t, tc.wi); st != "ready" {
			t.Fatalf("a refused submit must leave the work item ready, got %q for %s", st, tc.wi)
		}
	}
	var missing struct {
		Rows []struct{ ID, Bundle, Code string } `json:"lanes_missing"`
	}
	out := w113PfWant(t, inst, 0, w113Env{config: d2.configPath(), socket: d2.sock, json: true}, "queue")
	found := map[string]bool{}
	if err := json.Unmarshal([]byte(out), &missing); err != nil || len(missing.Rows) != 2 {
		t.Errorf("missing-lane rows: %+v (%v)", missing.Rows, err)
	} else {
		for _, row := range missing.Rows {
			if row.Code == "WFC-123" && ((row.ID == queued && row.Bundle == "feature-full") || (row.ID == vehicleReady && row.Bundle == vehicleLane)) {
				found[row.ID] = true
			}
		}
		if !found[queued] || !found[vehicleReady] {
			t.Errorf("missing-lane rows for %s and %s: %+v", queued, vehicleReady, missing.Rows)
		}
	}
	if out, _, code := runPf(t, pfCommand(t, inst, inst.adminKey, d2.sock, "queue", "--project", v1Project)); code != 0 || !strings.Contains(out, "WFC-123: ") || !strings.Contains(out, wiSlug(t, inst, queued)+" (lane feature-full)") {
		t.Fatalf("pf queue does not list the item on the missing lane under its table: exit %d\n%s", code, out)
	}
}
