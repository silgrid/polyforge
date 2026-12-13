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

// Retired metadata must neither block a real claim nor become a doctor check.
func TestSummarizeKeyValidates(t *testing.T) {
	inst := newV1Install(t)
	d := newSessionDaemon(t, inst)
	cfgPath := filepath.Join(t.TempDir(), "config.toml")
	configure := func(enabled bool) {
		t.Helper()
		w113ConfigFile(t, cfgPath, inst.url, inst.adminKey, d.sock, []w113WS{{key: d.workspace, projects: []string{v1Project}}})
		if enabled {
			appendTo(t, cfgPath, "\n[summarize]\nmodels = [\"pi:e2e-good\"]\n")
		}
		if d.cmd != nil {
			engineReloadOK(t, d.sock, "")
		}
	}
	configure(true)
	d.extraArgs = append(d.extraArgs, "--config", cfgPath)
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
	body := "steps:\n  e2e:\n    w224nope:\n      models: [pi:e2e-good]\n"
	if err := os.WriteFile(filepath.Join(d.workspace, ".polyforge.yaml"), []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	docOut, _ = w113Pf(t, inst, w113Env{config: cfgPath}, "doctor")
	if !strings.Contains(docOut, "steps.e2e.w224nope") || !strings.Contains(docOut, "stale key") {
		t.Fatalf("the doctor does not warn about the stale per-step id: %s", docOut)
	}
}
