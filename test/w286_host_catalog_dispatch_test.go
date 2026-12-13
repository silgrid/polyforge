// carries: apps/station/src/engine/connect.ts, packages/workspace/src/service/ticket-settings.ts, packages/execution/src/tools/start.ts

package test

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

func TestHostCatalogGovernsDispatchAndReloadsLive(t *testing.T) {
	inst := newV1Install(t)
	const a, b = "pi:fixture/w286-default-a", "pi:fixture/w286-default-b"
	d := newSessionDaemon(t, inst, optHostChain(a))
	// No workspace chain. A non-default catalog row must not enter the rotation.
	cfg := d.configPath()
	if err := os.WriteFile(cfg, append(w22Read(t, cfg), "\nmid = [\"pi:fixture/w286-mid-a\"]\n"...), 0600); err != nil {
		t.Fatal(err)
	}
	d.extraArgs = append(d.extraArgs, "--config", cfg)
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
	holder := inst.sessionOf(t, wi)
	events := d.watch(t, wi).Events
	if holder.Fingerprint == "" || len(events) != 2 || events[1].Kind != "step.started" {
		t.Fatal("expected a claimed ticket with its first fix still in flight")
	}
	raw := w22Read(t, cfg)
	edited := bytes.Replace(raw, []byte(a), []byte(b), 1)
	if bytes.Equal(raw, edited) {
		t.Fatal("missing default row")
	}
	if err := os.WriteFile(cfg, edited, 0600); err != nil {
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
	fresh := w113NewWI(t, inst, "e2e", "host chain after reload", envelopeMicro())
	finish(fresh, submitModelPlan(t, d, fresh), b, "fix="+b, "review="+b)
}
