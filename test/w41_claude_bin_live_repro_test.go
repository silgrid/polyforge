// carries: apps/station/src/engine/status.ts, packages/hub/src/cells/reload.ts, packages/session/src/harnesses.ts
package test

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

// w41FakeClaude writes an executable that answers `--version` the way
// the daemon's harness probe expects.
func w41FakeClaude(t *testing.T, dir, name string) string {
	t.Helper()
	p := filepath.Join(dir, name)
	body := "#!/bin/sh\necho '2.1.296 (Claude Code)'\n"
	if err := os.WriteFile(p, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	return p
}

// w41StatusClaudeBin answers the daemon's reported claude binary —
// exactly the fact `pf doctor`'s harness claude row reads (read through
// `pf --json doctor`, GET /status?harnesses=1 underneath).
func w41StatusClaudeBin(t *testing.T, sock string) string {
	t.Helper()
	hs, err := engineHarnesses(sock)
	if err != nil {
		t.Fatalf("harness facts on %s: %v", sock, err)
	}
	return hs["claude"].Bin
}

func w41StartDaemon(t *testing.T, cfg, ws string) *w113Daemon {
	t.Helper()
	d := w113NewDaemon(t, nil, w113DOptConfig(cfg))
	// Without the guard flag: it would make the reload report "overridden by
	// flag" instead of exercising the live path.
	d.noClaude = true
	// Only the production entry includes harness probes in GET /status.
	d.entry = tsStationHost{argv: []string{"node", "--conditions=source", filepath.Join(v1Root(t), "apps/station/src/src.ts")}}
	port := freeLoopbackPort(t)
	d.extraEnv = []string{
		"PF_STATION_PASSWORD=fixture-only",
		fmt.Sprintf("PF_STATION_PORT=%d", port),
		fmt.Sprintf("PF_STATION_ORIGIN=http://127.0.0.1:%d", port),
		"PF_STATION_STATE=" + filepath.Join(d.dataDir, "station"),
		"PF_STATION_WORKSPACE=" + ws,
		"PF_STATION_PI=" + filepath.Join(v1Bins(t), "fakepi"),
		"PF_DAEMON_SOCKET=" + d.sock,
	}
	d.start()
	return d
}

// TestReloadedClaudeBinIsWhatTheDaemonReports is F2: after a reload
// reports claude_bin applied, the daemon's harness status must name the
// reloaded binary, not the startup one.
func TestReloadedClaudeBinIsWhatTheDaemonReports(t *testing.T) {
	dir := t.TempDir()
	binA := w41FakeClaude(t, dir, "claude-a")
	binB := w41FakeClaude(t, dir, "claude-b")
	ws := t.TempDir()
	cfg := fixtureConfig(t, "", map[string]any{"claude_bin": binA}, map[string]map[string]any{"default": fixtureHub("http://127.0.0.1:1", "w41key")}, map[string]map[string]any{ws: fixtureWorkspace("default", "e2e")})
	d := w41StartDaemon(t, cfg, ws)

	// Premise: the harness report follows the daemon's claude binary at
	// startup, so a change in it is observable through the same route.
	if got := w41StatusClaudeBin(t, d.sock); got != binA {
		t.Fatalf("premise broken: startup harness report names %q, want the configured %q", got, binA)
	}

	w3Update(t, cfg, "host", map[string]any{"claude_bin": binB})
	w3Outcome(t, d.sock, "claude_bin", "live", "applied")
	if got := w41StatusClaudeBin(t, d.sock); got != binB {
		t.Fatalf("reload reported applied but harness report names %q, not %q", got, binB)
	}
}
