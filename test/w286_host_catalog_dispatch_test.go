// carries: internal/polyforge/workspace/compose.go
package test

// w286_host_catalog_dispatch_test.go (polyforge#286, option A): a real
// daemon dispatches a lane step that names a tier on the Host
// [step_tiers] catalog's row of that tier when the workspace configures
// no list of its own — the vehicle lane's (micro) fix and review name
// the `mid` tier, whose lane list is a placeholder — and a hand edit of
// the Host catalog applied by `pf config reload` governs the next
// dispatch of the same work item: no restart, no re-claim. The task lane
// takes the same default-chain tail: with no task list and no project
// default a `pf task spawn` runs on the catalog's `default` row, and a
// reload governs the next spawn. The real pf/aihub/fakepi binaries, the
// fakepi journal and `pf task show` are the only surfaces read; the
// models are this fixture's markers.

import (
	"bytes"
	"os"
	"strings"
	"testing"
	"time"
)

func TestW286HostCatalogGovernsDispatchAndReloadsLive(t *testing.T) {
	inst := newV1Install(t)
	ws := t.TempDir()
	rig := w33RigAt(t, inst, ws)
	// no .polyforge.yaml: only the Host catalog and the lane remain
	if err := os.WriteFile(rig.cfg, append(w22Read(t, rig.cfg), "\n[step_tiers]\nmid = [\"pi:w286-mid-a\"]\n"...), 0o600); err != nil {
		t.Fatal(err)
	}
	d := rig.daemon(t)
	wi := w113NewWI(t, inst, "e2e", "w286: the Host catalog governs the next dispatch", []map[string]any{
		// fix's first dispatch: 12 s in flight, then a bare crash (a
		// counted same-model retry, recomposed at its dispatch)
		{"do": "envelope", "id": "fix", "ms": 12000, "crash": "before"},
		{"do": "envelope", "id": "fix", "outcome": "completed"},
		{"do": "envelope", "id": "review", "outcome": "completed"},
	})
	t.Cleanup(func() { killOrphans(wi) })
	d.pfWant(inst, -1, "submit", wi)
	capDir := w079Capsule(t, inst, ws, wi)
	w113WaitCapsule(t, capDir, 90*time.Second)

	models := w33WaitModels(t, capDir, 1, 60*time.Second)
	if models[0] != "w286-mid-a" {
		t.Fatalf("fix's first dispatch ran on %q, want w286-mid-a (the Host catalog's mid row; the lane's mid list is a placeholder)", models[0])
	}
	// the Host hand edit lands while fix's first dispatch is in flight
	raw := w22Read(t, rig.cfg)
	edited := bytes.Replace(raw, []byte(`mid = ["pi:w286-mid-a"]`), []byte(`mid = ["pi:w286-mid-b"]`), 1)
	if bytes.Equal(raw, edited) {
		t.Fatal("the catalog row to edit is missing from the fixture's cli.toml")
	}
	if err := os.WriteFile(rig.cfg, edited, 0o600); err != nil {
		t.Fatal(err)
	}
	// the engine's reload route (dev.29 drops `pf config reload`, cut-list M5)
	engineReloadOK(t, d.sock, "")

	w113WaitCompleted(t, capDir, 180*time.Second)
	inst.waitWIStatus(t, wi, "wrapped", 90*time.Second)
	// the retry and review recompose from the reloaded catalog
	w33WantModels(t, capDir, []string{"w286-mid-a", "w286-mid-b", "w286-mid-b"})
}

func TestW286TaskLaneFallsToTheHostCatalogDefault(t *testing.T) {
	skipCutUnderTS(t)
	inst := newV1Install(t)
	ws := t.TempDir()
	rig := w33RigAt(t, inst, ws)
	// no .polyforge.yaml: no task list, no project default
	if err := os.WriteFile(rig.cfg, append(w22Read(t, rig.cfg), "\n[step_tiers]\ndefault = [\"pi:w286-task-a\"]\n"...), 0o600); err != nil {
		t.Fatal(err)
	}
	d := rig.daemon(t)
	env := w113Env{socket: d.sock, config: rig.cfg}
	spawn := func(want string) {
		t.Helper()
		out := w113PfWant(t, inst, 0, env, "task", "spawn", "--project", "e2e", "hi")
		id := w40TaskIDRe.FindString(out)
		if id == "" {
			t.Fatalf("`pf task spawn` must print a task id; output=%q", out)
		}
		waitUntil(t, 30*time.Second, "the task record never named "+want, func() bool {
			show, code := w113Pf(t, inst, env, "task", "show", id, "--json")
			return code == 0 && strings.Contains(show, want)
		})
	}
	spawn("pi:w286-task-a")

	raw := w22Read(t, rig.cfg)
	edited := bytes.Replace(raw, []byte(`default = ["pi:w286-task-a"]`), []byte(`default = ["pi:w286-task-b"]`), 1)
	if bytes.Equal(raw, edited) {
		t.Fatal("the catalog row to edit is missing from the fixture's cli.toml")
	}
	if err := os.WriteFile(rig.cfg, edited, 0o600); err != nil {
		t.Fatal(err)
	}
	engineReloadOK(t, env.socket, "")
	spawn("pi:w286-task-b")
}
