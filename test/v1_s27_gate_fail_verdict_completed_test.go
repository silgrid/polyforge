// carries: internal/common/capsule/capsule.go, packages/execution/src/guard/model.ts, test/gate_turns.mjs, test/fixtures/butler/fake-pi.mjs
package test

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
)

// Only the project role uses the gate script. Step agents remain the Go
// fakepi binary with no access to the project's decision channel.
func gateProject(t *testing.T, inst *v1Install) *v1Daemon {
	t.Helper()
	root := filepath.Join(v1Root(t), "test")
	dir := t.TempDir()
	w25e2eWrite(t, dir, "fake-pi.mjs", gateRead(t, root, "fixtures/butler/fake-pi.mjs"))
	w25e2eWrite(t, dir, "brain.mjs", gateRead(t, root, "gate_turns.mjs"))
	pi := filepath.Join(dir, "pi")
	script := fmt.Sprintf(`#!/bin/sh
if [ "$PF_ACTOR" = butler ]; then exec node %q "$@"; fi
exec %q "$@"
`, filepath.Join(dir, "fake-pi.mjs"), inst.fakepiPath)
	if err := os.WriteFile(pi, []byte(script), 0755); err != nil {
		t.Fatal(err)
	}
	inst.fakepiPath = pi
	d := newSessionDaemon(t, inst)
	t.Cleanup(func() {
		if b, err := os.ReadFile(filepath.Join(d.workspace, "gate-errors.log")); err == nil {
			t.Errorf("gate turn: %s", b)
		}
	})
	return d
}

func gatePass() map[string]any {
	a := w222Env("review")
	a["output"] = map[string]string{"summary": "---\nverdict: merge\n---\nNo blocking findings."}
	return a
}

func TestGateFailVerdictInsideCompletedEnvelopeMustRewind(t *testing.T) {
	inst, _ := newV1InstallTaskRepo(t)
	const why = "The symptom is suppressed at one call site; the cause is still reachable."
	review := w222Env("review")
	review["output"] = map[string]string{"summary": "---\nverdict: redo\n---\n" + why + "\nBlocking: root cause not removed."}
	wi := inst.newWI(t, "Review requests rework in a successful handoff", []map[string]any{w222Env("fix"), review, w222Env("fix"), gatePass()}, nil)
	d := gateProject(t, inst)
	dir := submitGatePlan(t, d, wi)
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	hs := checkGateRun(t, dir, "done", 1, "fix:done", "review:done", "fix:done", "review:done")
	if hs[1].Header["verdict"] != "redo" || !strings.Contains(hs[1].Body, why) {
		t.Fatalf("accepted review: %+v", hs[1])
	}
	checkReviewRework(t, gateLedger(t, dir), hs[1], hs[2], why)
}

func checkReviewRework(t *testing.T, entries []gateEntry, review, fix gateHandoff, why string) {
	t.Helper()
	for i, e := range entries {
		c := e.Change
		if c.Kind == "decision" && c.Action == "rework" && c.Target == "fix" && strings.Contains(c.Why, why) && i > 0 && i+1 < len(entries) {
			before, after := entries[i-1].Change, entries[i+1].Change
			if before.Kind == "step.handed_off" && before.Session == review.Session && after.Kind == "step.started" && after.Session == fix.Session {
				return
			}
		}
	}
	t.Fatalf("missing review → rework → fix in %+v", entries)
}

// newWIWithBundle files one execution ticket on an arbitrary bundle
// (newWI files on vehicleLane) and scripts its agent with the plan.
func newWIWithBundle(t *testing.T, inst *v1Install, goal, bundle string, actions []map[string]any) string {
	t.Helper()
	if bundle == "release" {
		return newConfirmedRelease(t, inst, goal, actions)
	}
	raw, err := inst.client.CreateWorkItem(aihubclient.CreateWorkItemRequest{
		Project:    v1Project,
		Goal:       goal,
		BundleName: strPtr(bundle),
		Attrs:      nil,
	})
	if err != nil {
		t.Fatalf("create work item: %v", err)
	}
	raw = handOver(t, inst.client, raw)
	var wi struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &wi); err != nil {
		t.Fatalf("create work item answer: %v (%s)", err, raw)
	}
	inst.setPlanFull(t, wi.ID, actions, nil)
	inst.trackWI(wi.ID)
	return wi.ID
}

// newConfirmedRelease files a release work item the way a release reaches
// its lane (confirmRelease).
func newConfirmedRelease(t *testing.T, inst *v1Install, goal string, actions []map[string]any) string {
	t.Helper()
	raw := confirmRelease(t, inst.client, aihubclient.CreateWorkItemRequest{Project: v1Project, Goal: goal, Content: strPtr("## 分析\n\n- fixture\n")})
	var wi struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &wi); err != nil || wi.ID == "" {
		t.Fatalf("confirm answer: %v (%s)", err, raw)
	}
	inst.setPlanFull(t, wi.ID, actions, nil)
	inst.trackWI(wi.ID)
	return wi.ID
}
