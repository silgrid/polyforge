// carries: packages/settings/src/*, packages/host/src/verbs-doctor/*, packages/workspace/src/*
// carries: test/session_dispatch_test.go, test/fakepi/project.go, test/pf465_installed_lanes_test.go
package test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Retired metadata outside config.toml must not influence a claim or create a doctor row.
func TestSummarizeKeyValidates(t *testing.T) {
	inst := newV1Install(t)
	d := newSessionDaemon(t, inst)
	cfgPath := d.configPath()
	configure := func(enabled bool) {
		t.Helper()
		var body string
		if enabled {
			body = "[summarize]\nmodels = [\"pi:e2e-good\"]\n"
		}
		fixtureRawConfig(t, filepath.Join(filepath.Dir(cfgPath), "cli.toml"), body)
		if d.cmd != nil {
			engineReloadOK(t, d.sock, "")
		}
	}
	configure(true)
	d.start()

	claim := func(goal string) {
		t.Helper()
		actions := envelopeMicro()
		actions[0]["ms"] = 45000
		wi := inst.newWI(t, goal, actions, nil)
		t.Cleanup(func() { killOrphans(wi) })
		prepareSessionPlan(t, inst, wi)
		d.pf(t, "submit", wi)
		dir := laneCapsule(d, wi)
		waitUntil(t, 30*time.Second, "active fix session on "+wi, func() bool {
			var run struct{ Status, Step, Session, Awaiting string }
			raw, err := os.ReadFile(filepath.Join(dir, "run.json"))
			return err == nil && json.Unmarshal(raw, &run) == nil && run.Status == "active" &&
				run.Step == "fix" && run.Awaiting == "session" && run.Session != "" && len(spawnJournal(t, dir)) > 0
		})
	}
	claim("the summarize key validates")
	configure(false)
	claim("unconfigured is silently off")
	configure(true)

	docOut, _ := w113Pf(t, inst, w113Env{config: cfgPath}, "doctor")
	if strings.Contains(docOut, "summarize") {
		t.Fatalf("pf doctor reports the summarize key (a refusal or a new row): %s", docOut)
	}
	setFixtureProject(t, d, stepModels("w224nope", "pi:e2e-good"))
	docOut, _ = w113Pf(t, inst, w113Env{config: cfgPath}, "doctor")
	if !strings.Contains(docOut, "project.e2e.step.w224nope") || !strings.Contains(docOut, "stale key") {
		t.Fatalf("the doctor does not warn about the stale per-step id: %s", docOut)
	}
}
