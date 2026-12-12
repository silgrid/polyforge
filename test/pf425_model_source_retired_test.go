// carries: packages/pf-station/src/engine/cellconfig.ts, packages/pf-core/src/config/*, packages/settings/src/config/*, packages/workspace/src/config/*, packages/pf-cli/src/verbs/doctor/ladder.ts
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
	"strings"
	"testing"
	"time"
)

func TestPF425CellAddedWithoutModelTableRunsWork(t *testing.T) {
	def := newV1Install(t)
	alpha := newV1Install(t)
	plans := t.TempDir()
	def.planDir, alpha.planDir = plans, plans
	wi := alpha.newWI(t, "pf425 added cell runs", w348LongPlan(200), nil)
	wsAlpha := t.TempDir()
	w348WorkspaceYAML(t, wsAlpha, "e2e")
	h := w348NewHost(t)
	h.writeHost(def.url, def.adminKey, 4, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	w348LaunchWithPlans(t, h, plans, alpha.workflowsPath(), 30*time.Second)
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
	w348WaitTerminal(t, h, alpha, wi, 60*time.Second)
	if st := alpha.wiStatus(t, wi); st != "done" {
		t.Fatalf("the work item closed %q, want done (log tail: %s)", st, h.logTail())
	}
	if pids := w348DaemonPIDs(t, h.dataDir); len(pids) != 1 {
		t.Fatalf("adding the Cell restarted the Host; found %d daemons", len(pids))
	}
}

func TestPF425RetiredModelSourceStartsRunsAndDoctorNamesIt(t *testing.T) {
	def := newV1Install(t)
	alpha := newV1Install(t)
	plans := t.TempDir()
	def.planDir, alpha.planDir = plans, plans
	wi := alpha.newWI(t, "pf425 retired source runs", w348LongPlan(200), nil)
	wsAlpha := t.TempDir()
	w348WorkspaceYAML(t, wsAlpha, "e2e")
	h := w348NewHost(t)
	h.writeHost(def.url, def.adminKey, 4, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	// an upgraded file: an older release's own-directory source, which no reader takes any more
	w348WriteFile(t, h.cellConfigPath("alpha"), w348ConfigText(alpha.url, alpha.adminKey, "", "usr_root", 0, 0,
		[]w348WS{{path: wsAlpha, projects: []string{"e2e"}}}, "[model]\nsource = \"/nonexistent/pf425-own-agent\""))
	w348LaunchWithPlans(t, h, plans, alpha.workflowsPath(), 30*time.Second)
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
	w348WaitTerminal(t, h, alpha, wi, 60*time.Second)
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
