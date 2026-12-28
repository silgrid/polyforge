// carries: packages/execution/src/tools/start.ts, packages/execution/src/station/watch.ts, packages/session/src/adapters/pi.ts
package test

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func submitModelPlan(t *testing.T, d *v1Daemon, wi string, args ...string) string {
	t.Helper()
	prepareSessionPlan(t, d.inst, wi)
	t.Cleanup(func() { killOrphans(wi) })
	d.pf(t, append([]string{"submit", wi}, args...)...)
	dir := filepath.Join(d.dataDir, "cells", "default", "capsules", wi)
	w113WaitCapsule(t, dir, 90*time.Second)
	return dir
}

type modelRun struct {
	Status, Step, Session string
	Rework                int
	Settings              struct {
		Models    []string
		Step      map[string]struct{ Models []string }
		Overrides map[string]struct {
			Models []string
			Skip   bool
		}
	}
}

func waitModelRun(t *testing.T, dir, status, step string, bound time.Duration) modelRun {
	t.Helper()
	var r modelRun
	waitUntil(t, bound, "expected run "+status+" "+step, func() bool {
		b, err := os.ReadFile(filepath.Join(dir, "run.json"))
		if os.IsNotExist(err) {
			return false
		}
		if err != nil {
			t.Fatal(err)
		}
		r = modelRun{}
		if err := json.Unmarshal(b, &r); err != nil {
			t.Fatal(err)
		}
		if r.Status != status && (r.Status == "done" || r.Status == "fail" || r.Status == "needs_owner") {
			t.Fatalf("run reached %s at %s, want %s %s", r.Status, r.Step, status, step)
		}
		return r.Status == status && (step == "" || r.Step == step && r.Session != "")
	})
	return r
}

func modelRPCs(t *testing.T, dir string) []string {
	t.Helper()
	var got []string
	for _, r := range fakeJournal(t, dir) {
		if r["type"] == "set_model" {
			got = append(got, fmt.Sprintf("%s/%s", r["provider"], r["modelId"]))
		}
	}
	return got
}

// Match both the guard's selected candidate and the RPC actually received by Pi.
func wantDispatchModels(t *testing.T, d *v1Daemon, wi, dir string, want ...string) {
	t.Helper()
	var got, rpc []string
	for _, e := range d.watch(t, wi).Events {
		if e.Kind != "step.started" {
			continue
		}
		var s struct{ Step, Model, Session string }
		eventBody(t, e, &s)
		if s.Session == "" {
			t.Fatal("dispatch without session")
		}
		got = append(got, s.Step+"="+s.Model)
	}
	for _, pair := range want {
		if _, model, ok := strings.Cut(pair, "=pi:"); ok {
			rpc = append(rpc, model)
		}
	}
	if !slices.Equal(got, want) {
		t.Errorf("dispatches %v, want %v", got, want)
	}
	if received := modelRPCs(t, dir); !slices.Equal(received, rpc) {
		t.Errorf("Pi set_model %v, want %v", received, rpc)
	}
}
