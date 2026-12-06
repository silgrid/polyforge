// carries: internal/polyforge/workspace/compose.go
package test

// w286_host_catalog_dispatch_test.go (polyforge#286, option A; since
// polyforge#316 the host default chain): a real daemon dispatches a lane
// step with no list of its own — the vehicle lane's (micro) fix and
// review — on the host default chain ([step_tiers] default) when the
// workspace configures none, and a hand edit of that row applied by the
// engine's reload governs the next dispatch of the same work item: no
// restart, no re-claim. A row other than default is never read. The real
// pf/aihub/fakepi binaries and the fakepi journal are the only surfaces
// read; the models are this fixture's markers.

import (
	"bytes"
	"os"
	"testing"
	"time"
)

func TestW286HostCatalogGovernsDispatchAndReloadsLive(t *testing.T) {
	inst := newV1Install(t)
	ws := t.TempDir()
	rig := w33RigAt(t, inst, ws)
	// no .polyforge.yaml: only the host default chain and the lane remain;
	// an older release's other row is never read
	if err := os.WriteFile(rig.cfg, append(w22Read(t, rig.cfg), "\n[step_tiers]\ndefault = [\"pi:w286-default-a\"]\nmid = [\"pi:w286-mid-a\"]\n"...), 0o600); err != nil {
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
	if models[0] != "w286-default-a" {
		t.Fatalf("fix's first dispatch ran on %q, want w286-default-a (the host default chain; the mid row is never read)", models[0])
	}
	// the Host hand edit lands while fix's first dispatch is in flight
	raw := w22Read(t, rig.cfg)
	edited := bytes.Replace(raw, []byte(`default = ["pi:w286-default-a"]`), []byte(`default = ["pi:w286-default-b"]`), 1)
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
	// the retry and review recompose from the reloaded chain
	w33WantModels(t, capDir, []string{"w286-default-a", "w286-default-b", "w286-default-b"})
}
