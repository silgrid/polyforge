package test

// v3_legacy_deletion_acceptance_test.go: the deletion acceptance
// suite — authored against the SPEC (the capsule's artifacts/e2e-scenarios.md,
// which mirrors spec.md's Acceptance criteria and Scenario blocks), BEFORE
// the deletion lands. It pins the post-deletion contract through the
// project's real e2e surfaces only: the pf/aihub/fakepi binaries, the
// `pf` CLI, the daemon's UDS face, the capsule's runtime-state files and
// real git — never engine internals.
//
// Suite posture (see artifacts/e2e-scenarios.md for the full mapping):
//   - Kept-face guards (driver lifecycle on a production-shaped argv,
//     answer fail-fast with no live bridge, pilot/v0 invariants) are
//     green BOTH before and after the deletion.

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

// ---------------------------------------------------------------------------
// The daemon as a real process, booted the way PRODUCTION boots it.
// ---------------------------------------------------------------------------

// Keep the production-shaped argv independent of the other daemon fixtures.
type v3DaemonProc struct {
	t         *testing.T
	cmd       *exec.Cmd
	sock      string
	dataDir   string
	workspace string
	machineID string
	logPath   string
	logFile   *os.File
	waitExit  chan error
}

// v3StartDaemon launches the daemon process and waits until its UDS face
// answers. dirs may be shared with a previous (crashed) v3DaemonProc on
// the same socket/data/workspace/machine — the crash-restart shape.
func v3StartDaemon(t *testing.T, inst *v1Install, sock, dataDir, workspace, machineID string) *v3DaemonProc {
	t.Helper()
	d := &v3DaemonProc{
		t: t, sock: sock, dataDir: dataDir, workspace: workspace,
		machineID: machineID,
		logPath:   filepath.Join(t.TempDir(), "v3daemon.log"),
	}
	logf, err := os.Create(d.logPath)
	if err != nil {
		t.Fatal(err)
	}
	d.logFile = logf
	args := []string{
		"--socket", d.sock,
		"--server", inst.url,
		"--api-key", inst.adminKey,
		"--machine-id", d.machineID,
		"--data-dir", d.dataDir,
		"--workflows-dir", inst.workflowsPath(),
		"--pi-bin", inst.fakepiPath,
		"--claude-bin", "/nonexistent/claude-test-guard",
		// the mapping config is the only workspace source
		// (and the config isolation file — never an operator's).
		"--config", mappingConfigPath(t, d.workspace, []string{v1Project}),
	}
	cmd := underTest.command(inst.pfPath, args)
	// The release entry's env argv overrides cmd.Env; sessions need the mapped workspace.
	for i, arg := range cmd.Args {
		if strings.HasPrefix(arg, "PF_STATION_WORKSPACE=") {
			cmd.Args[i] = "PF_STATION_WORKSPACE=" + workspace
		}
	}
	cmd.Dir = dataDir
	cmd.Env = append(os.Environ(),
		"PF_STATION_PI="+inst.fakepiPath,
		"PF_STATION_STATE="+filepath.Join(dataDir, "station"),
		"PF_STATION_WORKSPACE="+workspace,
		"FAKEPI_PLANS="+inst.planDir,
		"GIT_AUTHOR_NAME=pf-e2e",
		"GIT_AUTHOR_EMAIL=pf-e2e@invalid",
		"GIT_COMMITTER_NAME=pf-e2e",
		"GIT_COMMITTER_EMAIL=pf-e2e@invalid",
	)
	cmd.Stdout, cmd.Stderr = logf, logf
	ownGroup(cmd)
	underTest.prepare(cmd)
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	d.cmd = cmd
	d.waitExit = make(chan error, 1)
	go func() { d.waitExit <- cmd.Wait() }()
	t.Cleanup(func() { d.stop() })

	// Readiness is an answered request, not a bare dial (awaitAnsweredFace).
	answered, exited, werr := awaitAnsweredFace(d.sock, time.Now().Add(30*time.Second), d.waitExit)
	switch {
	case exited:
		d.cmd = nil
		t.Fatalf("v3 daemon exited during startup: %v (log tail: %s)", werr, d.logTail())
	case !answered:
		t.Fatalf("v3 daemon UDS never came up on %s (log tail: %s)", d.sock, d.logTail())
	}
	return d
}

// logTail returns the last ~4KB of the daemon log.
func (d *v3DaemonProc) logTail() string {
	raw, err := os.ReadFile(d.logPath)
	if err != nil {
		return fmt.Sprintf("(unreadable log: %v)", err)
	}
	if len(raw) > 4096 {
		raw = raw[len(raw)-4096:]
	}
	return string(raw)
}

// stop terminates the daemon gracefully (SIGTERM, SIGKILL fallback).
// Idempotent.
func (d *v3DaemonProc) stop() {
	if d.logFile != nil {
		_ = d.logFile.Close()
	}
	if d.cmd == nil || d.cmd.Process == nil {
		return
	}
	_ = d.cmd.Process.Signal(syscall.SIGTERM)
	select {
	case <-d.waitExit:
	case <-time.After(10 * time.Second):
		killGroup(d.cmd)
		<-d.waitExit
	}
	killGroup(d.cmd)
	d.cmd = nil
}

// crash kills the daemon hard (the crash-recovery lever).
func (d *v3DaemonProc) crash() {
	d.t.Helper()
	if d.cmd == nil || d.cmd.Process == nil {
		d.t.Fatal("v3 crash: daemon not running")
	}
	_ = d.cmd.Process.Kill()
	<-d.waitExit
	d.cmd = nil
}

func (d *v3DaemonProc) capsuleDir(wi string) string {
	return filepath.Join(d.dataDir, "cells", "default", "capsules", wi)
}

// v3Pf runs the real pf CLI against an explicit daemon socket and
// returns (combined output, exit code) with NO assertion on the code.
func v3PfCode(t *testing.T, inst *v1Install, sock string, args ...string) (string, int) {
	t.Helper()
	cmd := exec.Command(inst.pfPath, append([]string{"--config", hermeticConfigPath(t)}, args...)...)
	cmd.Env = append(os.Environ(),
		"PF_SERVER="+inst.url,
		"PF_API_KEY="+inst.adminKey,
		"PF_USER_ID=usr_root",
		"PF_DAEMON_SOCKET="+sock,
	)
	var out strings.Builder
	v1BusinessCmd(t, cmd)
	cmd.Stdout, cmd.Stderr = &out, &out
	code := 0
	if err := cmd.Run(); err != nil {
		ee, ok := err.(*exec.ExitError)
		if !ok {
			t.Fatalf("pf %v: %v", args, err)
		}
		code = ee.ExitCode()
	}
	return out.String(), code
}

// No engine-selection or executor prompt flag may be needed for recovery.
func TestDriverLifecycleProductionArgv(t *testing.T) { // suite: kill9
	inst, _ := newV1InstallTaskRepo(t)
	// Ordinals: 1 fix holds until released, taking an owner message
	// meanwhile; 2 review (delayed envelope — the kill window); 3 review
	// again (the post-restart re-dispatch).
	hold := t.TempDir()
	wi := inst.newWI(t, "v3: driver-only lifecycle on a production argv",
		[]map[string]any{
			holdAction("fix", hold),
			{"do": "envelope", "id": "review", "outcome": "completed", "ms": 4000},
			{"do": "envelope", "id": "review", "outcome": "completed"},
		}, nil)

	sockBase := filepath.Join(t.TempDir(), "sock")
	sock := filepath.Join(sockBase, "d.sock")
	dataDir := t.TempDir()
	workspace := dataDir
	prepareSessionPlan(t, inst, wi)
	t.Cleanup(func() { killOrphans(wi) })
	d := v3StartDaemon(t, inst, sock, dataDir, workspace, "m-v3life")
	defer d.stop()

	// Submit through the real CLI.
	out, code := v3PfCode(t, inst, d.sock, "submit", wi)
	if code != 0 || !strings.Contains(out, "accepted") {
		t.Fatalf("submit: exit %d, output %q", code, out)
	}

	capDir := d.capsuleDir(wi)

	// Claim→clone: the task repo lands in the capsule before the agent
	// spawns (the claim lane is a kept face).
	waitUntil(t, 30*time.Second, "task repo never cloned into the capsule", func() bool {
		_, err := os.Stat(filepath.Join(capDir, "repos", "demo-src", "hello.txt"))
		return err == nil
	})

	// The driver drives: fix holds, the owner's message reaches it through
	// the real CLI, and the released step goes on.
	waitHeld(t, hold, 60*time.Second)
	aout, acode := v3PfCode(t, inst, d.sock, "answer", wi,
		"--text", "Take the driver-only variant.", "--by", "usr_root")
	if acode != 0 || !strings.Contains(aout, "recorded for step") {
		t.Fatalf("pf answer through the live bridge: exit %d, output %q", acode, aout)
	}
	releaseHold(t, hold)

	// The kill window: crash the daemon hard while review is mid-step —
	// its derivation born and journaled. in_progress alone is not that:
	// the step_start lands before the spawn and its journal line, and a
	// crash between the two (no process, no line) is the recovery window
	// the driver's rewind re-entry covers, not this scenario's.
	waitUntil(t, 60*time.Second, "review never started", func() bool {
		run := lifecycleState(t, capDir)
		if run.Step != "review" || run.Awaiting != "session" || run.Session == "" {
			return false
		}
		for _, e := range lifecycleSpawns(t, capDir) {
			if e["handle"] == run.Session {
				return true
			}
		}
		return false
	})
	d.crash()

	// Restart on the same socket/data/workspace/machine: recovery must
	// re-drive the workflow with the driver only and close it.
	d2 := v3StartDaemon(t, inst, sock, dataDir, workspace, "m-v3life")
	defer d2.stop()
	waitUntil(t, 120*time.Second, "restarted daemon never completed the workflow", func() bool {
		return lifecycleState(t, capDir).Status == "done" && inst.wiStatus(t, wi) == "done"
	})
	lifecycleHandoffs(t, capDir)
	journal := lifecycleSpawns(t, capDir)
	if len(journal) < 3 || journal[2]["handle"] != journal[1]["handle"] || journal[2]["pid"] == journal[1]["pid"] {
		t.Fatal("expected another process for the interrupted review session")
	}
}

// ---------------------------------------------------------------------------
// Scenario S4 — pf answer without a live bridge handle.
// ---------------------------------------------------------------------------

// TestAnswerWithoutLiveBridgeFailsFast pins the answer criterion's
// posture: `pf answer` against a daemon that holds NO live bridge handle
// for the WI fails fast — non-zero exit, a surfaced error, no success
// marker — and nothing is recorded in the capsule of the daemon that holds
// the job. The construction is deterministic instead of racing the
// recovery window: daemon-1 owns the held WI (live bridge), and the
// answer is pointed at a second, idle daemon that has no job for it.
func TestAnswerWithoutLiveBridgeFailsFast(t *testing.T) {
	inst := newV1Install(t)
	hold := t.TempDir()
	wi := inst.newWI(t, "v3: answer fail-fast with no live bridge handle", []map[string]any{holdAction("fix", hold)}, nil)

	sock1 := filepath.Join(t.TempDir(), "s1", "d.sock")
	prepareSessionPlan(t, inst, wi)
	t.Cleanup(func() { killOrphans(wi) })
	data1 := t.TempDir()
	d1 := v3StartDaemon(t, inst, sock1, data1, data1, "m-v3a1")
	defer d1.stop()
	out, code := v3PfCode(t, inst, d1.sock, "submit", wi)
	if code != 0 || !strings.Contains(out, "accepted") {
		t.Fatalf("submit: exit %d, output %q", code, out)
	}
	capDir := d1.capsuleDir(wi)
	waitHeld(t, hold, 60*time.Second)

	// A second daemon on its own socket/data/workspace: it holds no job
	// and no bridge handle for the WI (daemon-1's live claim keeps the
	// WI out of the ready queue, so this daemon stays idle).
	sock2 := filepath.Join(t.TempDir(), "s2", "d.sock")
	data2 := t.TempDir()
	d2 := v3StartDaemon(t, inst, sock2, data2, data2, "m-v3a2")
	defer d2.stop()

	aout, acode := v3PfCode(t, inst, d2.sock, "answer", wi,
		"--text", "This must not be relayed.", "--by", "usr_root")
	if acode == 0 {
		t.Fatalf("pf answer with no live bridge handle was accepted: exit 0, output %q", aout)
	}
	if strings.TrimSpace(aout) == "" {
		t.Fatalf("pf answer failed silently: exit %d with no output", acode)
	}
	if strings.Contains(aout, "recorded for step") {
		t.Fatalf("pf answer reported a relay with no live bridge handle: %q", aout)
	}
	// Nothing was recorded for the held step.
	session := lifecycleState(t, capDir).Session
	if session == "" {
		t.Fatal("holder lost the live step")
	}
	path := filepath.Join(data1, "station", "mailbox", "session%3A"+session+".jsonl")
	if lines := committedRows[any](t, path); len(lines) != 0 {
		t.Fatalf("the failed answer left %d mailbox records", len(lines))
	}
}
