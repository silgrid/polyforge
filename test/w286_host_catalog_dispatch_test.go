// carries: packages/execution/src/station/connect.ts, packages/workspace/src/service/ticket-settings.ts, packages/execution/src/tools/start.ts

package test

import (
	"encoding/json"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestHostCatalogGovernsDispatchAndReloadsLive(t *testing.T) {
	inst := newV1Install(t)
	const a, b = "pi:fixture/w286-default-a", "pi:fixture/w286-default-b"
	d := newSessionDaemon(t, inst, optHostChain(a))
	cfg := d.configPath()
	wi := w113NewWI(t, inst, "e2e", "host chain reload during fix", []map[string]any{
		{"do": "envelope", "id": "fix", "ms": 12000, "crash": "before"},
		{"do": "envelope", "id": "fix", "outcome": "completed"},
		{"do": "envelope", "id": "review", "outcome": "completed"},
	})
	d.start()
	dir := submitModelPlan(t, d, wi)
	waitUntil(t, 60*time.Second, "first dispatch never set its model", func() bool { return len(modelRPCs(t, dir)) > 0 })
	if got := modelRPCs(t, dir); !slices.Equal(got, []string{"fixture/w286-default-a"}) {
		t.Fatalf("first dispatch %v, want host default only", got)
	}
	// The ledger records the start once the session, which sets its model first, is up.
	waitUntil(t, 10*time.Second, "the first dispatch never reached the ledger", func() bool { return len(d.watch(t, wi).Events) > 1 })
	holder := inst.sessionOf(t, wi)
	events := d.watch(t, wi).Events
	if holder.Fingerprint == "" || len(events) != 2 || events[1].Kind != "step.started" {
		t.Fatal("expected a claimed ticket with its first fix still in flight")
	}
	host, cas := fixtureSection(t, cfg, "host")
	if models := host["default_models"].([]any); len(models) != 1 || models[0] != a {
		t.Fatal("missing default row")
	}
	if err := fixtureUpdate(t, cfg, "host", map[string]any{"default_models": []string{b}, "agent_language": "zh"}, cas); err != nil {
		t.Fatal(err)
	}
	engineReloadOK(t, d.sock, "")
	if inst.sessionOf(t, wi).Fingerprint != holder.Fingerprint || len(d.watch(t, wi).Events) != len(events) {
		t.Fatal("reload did not finish during the original dispatch")
	}

	// A reload changes the next claim, not a retry or a later step on this one.
	finish := func(wi, dir, model string, dispatches ...string) {
		t.Helper()
		waitModelRun(t, dir, "done", "", 180*time.Second)
		inst.waitWIStatus(t, wi, "done", 90*time.Second)
		var run struct{ Settings struct{ Models []string } }
		if err := json.Unmarshal(w22Read(t, filepath.Join(dir, "run.json")), &run); err != nil {
			t.Fatal(err)
		}
		if !slices.Equal(run.Settings.Models, []string{model}) {
			t.Fatalf("frozen host chain %v, want only %s", run.Settings.Models, model)
		}
		wantDispatchModels(t, d, wi, dir, dispatches...)
	}
	finish(wi, dir, a, "fix="+a, "fix="+a, "review="+a)
	fresh := w113NewWI(t, inst, "e2e", "host chain after reload", envelopeVehicle())
	after := submitModelPlan(t, d, fresh)
	finish(fresh, after, b, "fix="+b, "review="+b)
	for path, want := range map[string]string{dir: "Language: English.", after: "Language: Simplified Chinese (zh-CN)."} {
		if prompt := string(w22Read(t, filepath.Join(path, "logs", "fakepi-prompt-1.txt"))); !strings.Contains(prompt, want) {
			t.Errorf("the first prompt of %s lacks %q", filepath.Base(path), want)
		}
	}
}
