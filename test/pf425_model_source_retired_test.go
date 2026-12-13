// carries: apps/station/src/engine/projects.ts, packages/hub/src/config/*, packages/settings/src/config/*, packages/workspace/src/config/*, packages/host/src/verbs/doctor/ladder.ts
package test

// pf425_model_source_retired_test.go: every Cell runs on the default Cell's
// (Settings › Harness) model credentials. A Cell added at runtime with no
// [model] table claims and finishes work with no Host restart; a Cell file
// that still carries an older release's [model] source starts and runs alike,
// and pf doctor names the table as retired. Real pf, real aihub processes,
// the fake pi harness.

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func modelSourceHost(t *testing.T) (*w348Host, *v1Install, string, string) {
	t.Helper()
	def := newV1Install(t)
	alpha := newV1Install(t)
	def.planDir = alpha.planDir
	wi := alpha.newWI(t, "added hub runs with host models", w348LongPlan(200), nil)
	prepareSessionPlan(t, alpha, wi)
	h := w348NewHost(t)
	h.stationEnv = []string{"PF_STATION_PI=" + alpha.fakepiPath, "PF_STATION_STATE=" + filepath.Join(h.dataDir, "station"), "PF_STATION_WORKSPACE=" + h.dataDir}
	// Both project sessions need authorized working directories under the headless station root.
	wsDefault, wsAlpha := filepath.Join(h.dataDir, "ws-default"), filepath.Join(h.dataDir, "ws-alpha")
	if err := os.Mkdir(wsDefault, 0700); err != nil {
		t.Fatal(err)
	}
	w348WorkspaceYAML(t, wsAlpha, "e2e")
	h.writeHost(def.url, def.adminKey, 4, []w348WS{{path: wsDefault, projects: []string{"e2e"}}})
	t.Cleanup(func() {
		if t.Failed() {
			for _, dir := range []string{wsAlpha, filepath.Join(h.dataDir, "cells", "alpha", "capsules", wi)} {
				for _, row := range fakeJournal(t, dir) {
					t.Logf("alpha: %v %v %v", row["type"], row["detail"], row["output"])
				}
			}
		}
	})
	return h, alpha, wi, wsAlpha
}

func finishModelProbe(t *testing.T, h *w348Host, alpha *v1Install, wi string) {
	t.Helper()
	// Run the first session through the operator surface; the project
	// session must observe the handoff and complete the remaining work.
	deadline := time.Now().Add(60 * time.Second)
	for _, args := range [][]string{{"run", "start", wi}, {"run", "step", wi, "fix"}} {
		if out, code := h.pf("", append([]string{"--profile", "alpha"}, args...)...); code != 0 {
			t.Fatalf("%v: exit %d (%q)", args, code, out)
		}
	}
	w348WaitTerminal(t, h, alpha, wi, time.Until(deadline))
}

func TestCellAddedWithoutModelTableRunsWork(t *testing.T) {
	h, alpha, wi, wsAlpha := modelSourceHost(t)
	w348LaunchWithPlans(t, h, alpha.planDir, alpha.workflowsPath(), 30*time.Second)
	// the Cell file pf cell add writes: server, key and workspace, no [model]
	path := h.writeCell("alpha", alpha.url, alpha.adminKey, 0, []w348WS{{path: wsAlpha, projects: []string{"e2e"}}})
	if raw, err := os.ReadFile(path); err != nil || strings.Contains(string(raw), "[model]") {
		t.Fatalf("the added Cell's file: %v %q", err, raw)
	}
	engineReloadOK(t, h.sock, "alpha")
	status, body := w348UDS(t, h.sock, "GET", "/profiles", nil, "")
	if status != 200 {
		t.Fatalf("GET /profiles: %d (%s)", status, body)
	}
	if reason, _ := w348ProfileRow(t, body, "alpha")["execution_disabled"].(string); reason != "" {
		t.Fatalf("the added Cell's execution plane is closed: %q", reason)
	}
	if out, code := h.pf("", "--profile", "alpha", "submit", wi); code != 0 {
		t.Fatalf("submit: exit %d (%q)", code, out)
	}
	finishModelProbe(t, h, alpha, wi)
	if st := alpha.wiStatus(t, wi); st != "done" {
		t.Fatalf("the work item closed %q, want done (log tail: %s)", st, h.logTail())
	}
	if pids := w348DaemonPIDs(t, h.dataDir); len(pids) != 1 {
		t.Fatalf("adding the Cell restarted the Host; found %d daemons", len(pids))
	}
}

func TestRetiredModelSourceStartsRunsAndDoctorNamesIt(t *testing.T) {
	h, alpha, wi, wsAlpha := modelSourceHost(t)
	// an upgraded file: an older release's own-directory source, which no reader takes any more
	w348WriteFile(t, h.cellConfigPath("alpha"), w348ConfigText(alpha.url, alpha.adminKey, "", "usr_root", 0, 0,
		[]w348WS{{path: wsAlpha, projects: []string{"e2e"}}}, "[model]\nsource = \"/nonexistent/pf425-own-agent\""))
	w348LaunchWithPlans(t, h, alpha.planDir, alpha.workflowsPath(), 30*time.Second)
	status, body := w348UDS(t, h.sock, "GET", "/profiles", nil, "")
	if status != 200 {
		t.Fatalf("GET /profiles: %d (%s)", status, body)
	}
	if reason, _ := w348ProfileRow(t, body, "alpha")["execution_disabled"].(string); reason != "" {
		t.Fatalf("the Cell with a retired [model] source has its execution plane closed: %q", reason)
	}
	if out, code := h.pf("", "--profile", "alpha", "submit", wi); code != 0 {
		t.Fatalf("submit: exit %d (%q)", code, out)
	}
	finishModelProbe(t, h, alpha, wi)
	if st := alpha.wiStatus(t, wi); st != "done" {
		t.Fatalf("the work item closed %q, want done (log tail: %s)", st, h.logTail())
	}
	out, _ := h.pf("", "--json", "doctor")
	var doc struct {
		Checks []struct{ Name, Cell, Status, Detail string } `json:"checks"`
	}
	if err := json.Unmarshal([]byte(out), &doc); err != nil {
		t.Fatalf("pf --json doctor: %v (%q)", err, out)
	}
	found := false
	for _, c := range doc.Checks {
		if c.Name != "config" || c.Cell != "alpha" {
			continue
		}
		found = true
		if c.Status != "warn" || !strings.Contains(c.Detail, "[model] source is retired and never read") {
			t.Fatalf("alpha's config row does not name the retired table: %+v", c)
		}
	}
	if !found {
		t.Fatalf("pf doctor has no config row for alpha: %q", out)
	}
}
