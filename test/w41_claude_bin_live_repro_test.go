// carries: apps/station/src/engine/status.ts, packages/hub/src/cells/reload.ts, packages/session/src/harnesses.ts
package test

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
	"time"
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

// w41Daemon is one real `pf daemon` process launched WITHOUT
// --claude-bin (the w113 helper pins it, which would make the reload
// report "overridden by flag" instead of exercising the live path).
type w41Daemon struct {
	t       *testing.T
	sock    string
	home    string
	logPath string
	logFile *os.File
	cmd     *exec.Cmd
	// exited is closed once cmd.Wait returned, exitErr then holds its
	// answer: readable any number of times (the startup wait and the
	// cleanup's stop both read it — a one-shot channel read twice
	// deadlocked the cleanup of a daemon that never started).
	exited  chan struct{}
	exitErr error
}

// exitSignal answers a channel that carries the process's exit once it
// exited (awaitAnsweredFace's shape); each call answers a fresh one.
func (d *w41Daemon) exitSignal() <-chan error {
	ch := make(chan error, 1)
	go func() {
		<-d.exited
		ch <- d.exitErr
	}()
	return ch
}

// waitExited reports whether the process exited within bound.
func (d *w41Daemon) waitExited(bound time.Duration) bool {
	select {
	case <-d.exited:
		return true
	case <-time.After(bound):
		return false
	}
}

func w41StartDaemon(t *testing.T, cfg, ws string) *w41Daemon {
	t.Helper()
	dir := t.TempDir()
	d := &w41Daemon{
		t:       t,
		sock:    filepath.Join(shortTmp(t, "w41sock"), "d.sock"),
		home:    t.TempDir(),
		logPath: filepath.Join(dir, "daemon.log"),
	}
	xf, err := os.Create(d.logPath)
	if err != nil {
		t.Fatal(err)
	}
	d.logFile = xf
	pfPath := filepath.Join(v1Bins(t), "pf")
	fakepi := filepath.Join(v1Bins(t), "fakepi")
	dataDir := t.TempDir()
	args := []string{
		"--socket", d.sock,
		"--machine-id", "m-w41",
		"--data-dir", dataDir,
		"--workflows-dir", strippedWorkflowsDir(t, filepath.Join(v1Root(t), "workflows")),
		"--pi-bin", fakepi,
		"--config", cfg,
	}
	// Only the production entry includes harness probes in GET /status.
	entry := tsStationHost{argv: []string{"node", "--conditions=source", filepath.Join(v1Root(t), "apps/station/src/src.ts")}}
	cmd := entry.command(pfPath, args)
	port := freeLoopbackPort(t)
	cmd.Env = []string{
		"PF_STATION_PASSWORD=fixture-only",
		fmt.Sprintf("PF_STATION_PORT=%d", port),
		fmt.Sprintf("PF_STATION_ORIGIN=http://127.0.0.1:%d", port),
		"PF_STATION_STATE=" + filepath.Join(dataDir, "station"),
		"PF_STATION_WORKSPACE=" + ws,
		"PF_STATION_PI=" + fakepi,
		"PF_DAEMON_SOCKET=" + d.sock,
		"PATH=" + os.Getenv("PATH"),
		"HOME=" + d.home,
		"XDG_CONFIG_HOME=" + filepath.Join(d.home, ".config"),
		fakepiTestPIDEnv + "=" + os.Getenv(fakepiTestPIDEnv),
		"GIT_AUTHOR_NAME=pf-e2e",
		"GIT_AUTHOR_EMAIL=pf-e2e@invalid",
		"GIT_COMMITTER_NAME=pf-e2e",
		"GIT_COMMITTER_EMAIL=pf-e2e@invalid",
	}
	cmd.Dir = dataDir
	cmd.Stdout, cmd.Stderr = xf, xf
	ownGroup(cmd)
	entry.prepare(cmd)
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	d.cmd = cmd
	d.exited = make(chan struct{})
	go func() {
		d.exitErr = cmd.Wait()
		close(d.exited)
	}()
	t.Cleanup(d.stop)

	// Readiness is an answered request, not a bare dial (awaitAnsweredFace).
	answered, exited, werr := awaitAnsweredFace(d.sock, time.Now().Add(30*time.Second), d.exitSignal())
	switch {
	case exited:
		t.Fatalf("daemon exited during startup: %v (log: %s)", werr, d.logTail())
	case !answered:
		t.Fatalf("daemon never served %s (log: %s)", d.sock, d.logTail())
	}
	return d
}

func (d *w41Daemon) logTail() string {
	raw, err := os.ReadFile(d.logPath)
	if err != nil {
		return fmt.Sprintf("(unreadable log: %v)", err)
	}
	if len(raw) > 4096 {
		raw = raw[len(raw)-4096:]
	}
	return string(raw)
}

func (d *w41Daemon) stop() {
	if d.logFile != nil {
		_ = d.logFile.Close()
	}
	if d.cmd == nil || d.cmd.Process == nil {
		return
	}
	_ = d.cmd.Process.Signal(syscall.SIGTERM)
	if !d.waitExited(10 * time.Second) {
		killGroup(d.cmd)
		if !d.waitExited(10 * time.Second) {
			d.t.Errorf("w41 daemon pid %d still running 10s after its group was killed (log: %s)", d.cmd.Process.Pid, d.logTail())
		}
	}
	killGroup(d.cmd)
	d.cmd = nil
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
