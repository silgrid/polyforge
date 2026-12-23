// carries: apps/station/src/engine/projects.ts, packages/hub/src/config/*, packages/settings/src/config/*, packages/workspace/src/config/*, packages/host/src/verbs/doctor/ladder.ts
package test

// Named hubs use the host harness both at startup and when added live.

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
	// The butler sessions of both hubs need authorized working directories under the headless station root.
	wsDefault, wsAlpha := filepath.Join(h.dataDir, "ws-default"), filepath.Join(h.dataDir, "ws-alpha")
	if err := os.Mkdir(wsDefault, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(wsAlpha, 0700); err != nil {
		t.Fatal(err)
	}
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
	// Run the first session through the operator surface; the ticket
	// butler must observe the hand-off and complete the remaining work.
	deadline := time.Now().Add(60 * time.Second)
	for _, args := range [][]string{{"run", "start", wi}, {"agent", "start", "--role", "step", wi, "fix"}} {
		if out, code := h.pf("", append([]string{"--profile", "alpha"}, args...)...); code != 0 {
			t.Fatalf("%v: exit %d (%q)", args, code, out)
		}
	}
	w348WaitTerminal(t, h, alpha, wi, time.Until(deadline))
}

func addModelProbe(t *testing.T, h *w348Host, alpha *v1Install, ws string) string {
	t.Helper()
	path := h.writeCell("alpha", alpha.url, alpha.adminKey, 0, []w348WS{{path: ws, projects: []string{"e2e"}}})
	h.patch("host", map[string]any{"default_models": []string{"pi:fixture/e2e"}})
	return path
}

func TestCellAddedWithoutModelTableRunsWork(t *testing.T) {
	h, alpha, wi, wsAlpha := modelSourceHost(t)
	w348LaunchWithPlans(t, h, alpha.planDir, alpha.workflowsPath(), 30*time.Second)
	path := addModelProbe(t, h, alpha, wsAlpha)
	if raw, err := os.ReadFile(path); err != nil || strings.Contains(string(raw), "[model]") {
		t.Fatalf("missing config or unexpected model table: %v", err)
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
	path := addModelProbe(t, h, alpha, wsAlpha)
	const retired = "[model]\nsource = \"/nonexistent/pf425-own-agent\"\n"
	fixtureRawConfig(t, filepath.Join(filepath.Dir(path), "cli-alpha.toml"), retired)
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
	// The same table inside the active file must be diagnosed, not silently honored.
	fixtureRawConfig(t, path, string(w22Read(t, path))+"\n"+retired)
	out, verdict, code := w350RunSplit(t, h.env(), "", "--json", "doctor")
	if !strings.Contains(verdict, "doctor:") || !strings.Contains(verdict, "check(s) failed") {
		t.Fatalf("missing doctor failure verdict on stderr: %q", verdict)
	}
	var doc struct {
		Checks []struct{ Name, Status, Detail string } `json:"checks"`
	}
	if err := json.Unmarshal([]byte(out), &doc); err != nil || code != 1 {
		t.Fatalf("pf --json doctor: exit %d: %v", code, err)
	}
	for _, c := range doc.Checks {
		if c.Name == "config" && c.Status == "fail" && strings.Contains(c.Detail, "[model]") && strings.Contains(c.Detail, path) {
			return
		}
	}
	t.Fatal("doctor did not reject the retired model table")
}
