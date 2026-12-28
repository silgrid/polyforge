package test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// v3StartDaemon passes the connection on the command line, as production does. The directories may be a crashed daemon's.
func v3StartDaemon(t *testing.T, inst *v1Install, sock, dataDir, workspace, machineID string) *hostProc {
	t.Helper()
	d := &hostProc{t: t, sock: sock, dataDir: dataDir, logPath: filepath.Join(t.TempDir(), "v3daemon.log")}
	cmd := underTest.command(inst.pfPath, d.flags(inst.fakepiPath, inst.workflowsPath(),
		"--server", inst.url,
		"--api-key", inst.adminKey,
		"--machine-id", machineID,
		"--config", mappingConfigPath(t, workspace, []string{v1Project})))
	setStationWorkspace(cmd, workspace)
	cmd.Dir = dataDir
	cmd.Env = append(append(os.Environ(),
		"PF_STATION_PI="+inst.fakepiPath,
		"PF_STATION_STATE="+filepath.Join(dataDir, "station"),
		"PF_STATION_WORKSPACE="+workspace,
		"FAKEPI_PLANS="+inst.planDir,
	), hostGitIdentity...)
	t.Cleanup(d.stop)
	d.spawn(underTest, cmd)
	d.awaitUp(30 * time.Second)
	return d
}

func v3CapsuleDir(d *hostProc, wi string) string {
	return filepath.Join(d.dataDir, "cells", "default", "capsules", wi)
}

// No engine-selection or executor prompt flag may be needed for recovery.
func TestDriverLifecycleProductionArgv(t *testing.T) { // suite: kill9
	inst, _ := newV1InstallTaskRepo(t)
	// fix holds until released and takes an owner message meanwhile; the first review is delayed, which is the kill window; the
	// second is the dispatch after the restart.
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

	out, code := runPfMixed(t, pfCommand(t, inst, inst.adminKey, d.sock, "submit", wi))
	if code != 0 || !strings.Contains(out, "accepted") {
		t.Fatalf("submit: exit %d, output %q", code, out)
	}

	capDir := v3CapsuleDir(d, wi)

	// The task repo lands in the capsule before the agent starts.
	waitUntil(t, 30*time.Second, "task repo never cloned into the capsule", func() bool {
		_, err := os.Stat(filepath.Join(capDir, "repos", "demo-src", "hello.txt"))
		return err == nil
	})

	waitHeld(t, hold, 60*time.Second)
	aout, acode := runPfMixed(t, pfCommand(t, inst, inst.adminKey, d.sock, "answer", wi,
		"--text", "Take the driver-only variant.", "--by", "usr_root"))
	if acode != 0 || !strings.Contains(aout, "recorded for step") {
		t.Fatalf("pf answer through the live bridge: exit %d, output %q", acode, aout)
	}
	releaseHold(t, hold)

	// Crash only once review's process is born and journaled. The step starts earlier than that, and a crash in between is another
	// recovery window.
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

// The answer goes to a second, idle daemon that has no job for the held item, so nothing races a recovery window.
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
	out, code := runPfMixed(t, pfCommand(t, inst, inst.adminKey, d1.sock, "submit", wi))
	if code != 0 || !strings.Contains(out, "accepted") {
		t.Fatalf("submit: exit %d, output %q", code, out)
	}
	capDir := v3CapsuleDir(d1, wi)
	waitHeld(t, hold, 60*time.Second)

	// The first daemon's claim keeps the item out of the ready queue, so this one stays idle.
	sock2 := filepath.Join(t.TempDir(), "s2", "d.sock")
	data2 := t.TempDir()
	d2 := v3StartDaemon(t, inst, sock2, data2, data2, "m-v3a2")
	defer d2.stop()

	aout, acode := runPfMixed(t, pfCommand(t, inst, inst.adminKey, d2.sock, "answer", wi,
		"--text", "This must not be relayed.", "--by", "usr_root"))
	if acode == 0 {
		t.Fatalf("pf answer with no live bridge handle was accepted: exit 0, output %q", aout)
	}
	if strings.TrimSpace(aout) == "" {
		t.Fatalf("pf answer failed silently: exit %d with no output", acode)
	}
	if strings.Contains(aout, "recorded for step") {
		t.Fatalf("pf answer reported a relay with no live bridge handle: %q", aout)
	}
	session := lifecycleState(t, capDir).Session
	if session == "" {
		t.Fatal("holder lost the live step")
	}
	path := filepath.Join(data1, "station", "mailbox", "session%3A"+session+".jsonl")
	if lines := committedRows[any](t, path); len(lines) != 0 {
		t.Fatalf("the failed answer left %d mailbox records", len(lines))
	}
}
