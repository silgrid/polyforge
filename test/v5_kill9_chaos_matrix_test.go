package test

// v5: the kill -9 chaos matrix. The real daemon is SIGKILLed at an exact
// point of its work (crashpoint.At, armed through PF_CRASH_AT — no
// timing), restarted on the same data dir and workspace against the
// same aihub, and the work item must converge: no verdict lost, no
// completed step run again, no work item wrongly blocked, no accepted
// submit lost.

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/crashpoint"
)

// armed is d with the crash point armed for its next start.
func armed(d *v1Daemon, point string) *v1Daemon {
	d.extraEnv = append(d.extraEnv, crashpoint.EnvVar+"="+point)
	return d
}

// waitCrashed waits until the daemon died at its armed crash point: by
// SIGKILL, so a panic or a startup error never counts as reaching it.
func (d *v1Daemon) waitCrashed(bound time.Duration) {
	d.t.Helper()
	var err error
	select {
	case err = <-d.waitedExit:
	case <-time.After(bound):
		d.t.Fatalf("the daemon never reached its crash point (log tail: %s)", d.logTail())
	}
	d.cmd = nil
	var ee *exec.ExitError
	if !errors.As(err, &ee) {
		d.t.Fatalf("the daemon exited without a signal (%v), not at its crash point (log tail: %s)", err, d.logTail())
	}
	if ws, ok := ee.Sys().(syscall.WaitStatus); !ok || !ws.Signaled() || ws.Signal() != syscall.SIGKILL {
		d.t.Fatalf("the daemon died of %v, not the crash point's SIGKILL (log tail: %s)", err, d.logTail())
	}
}

// restarted prepares the same daemon (socket, data dir, workspace,
// machine) for a fresh start, with extraArgs and no crash point unless
// one is armed on the result.
func (d *v1Daemon) restarted(extraArgs ...string) *v1Daemon {
	d2 := &v1Daemon{
		t: d.t, inst: d.inst, sock: d.sock, dataDir: d.dataDir, workspace: d.workspace,
		machineID: d.machineID, extraArgs: extraArgs,
		logPath: filepath.Join(d.t.TempDir(), "daemon-restarted.log"),
	}
	d.t.Cleanup(func() { d2.stop() })
	return d2
}

// pfAnyExit runs the pf CLI against d whatever its exit (the daemon may
// die while answering).
func (d *v1Daemon) pfAnyExit(args ...string) {
	cmd := exec.Command(d.inst.pfPath, append([]string{"--config", hermeticConfigPath(d.t)}, args...)...)
	cmd.Env = append(os.Environ(), "PF_SERVER="+d.inst.url, "PF_API_KEY="+d.inst.adminKey,
		"PF_USER_ID=usr_root", "PF_DAEMON_SOCKET="+d.sock)
	v1BusinessCmd(d.t, cmd)
	_ = cmd.Run()
}

func gateFailPlan() []map[string]any {
	verdict := map[string]any{"verdict": "fail", "fail_reason": "chaos: injected review failure"}
	return []map[string]any{
		{"do": "envelope", "id": "fix", "outcome": "completed"},
		{"do": "envelope", "id": "review", "outcome": "gate_failed", "output": verdict},
		{"do": "envelope", "id": "fix", "outcome": "completed"},
		{"do": "envelope", "id": "review", "outcome": "completed"},
	}
}

// assertConverged: the work item wrapped (not blocked) with exactly
// spawns dispatches — no step ran twice.
func assertConverged(t *testing.T, inst *v1Install, d *v1Daemon, wi string, spawns int) *executionView {
	t.Helper()
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	capDir := d.capsuleDir(wi)
	if got := spawnJournal(t, capDir); len(got) != spawns {
		t.Fatalf("spawn journal has %d dispatches, want %d (a completed step ran again): %+v", len(got), spawns, got)
	}
	x := readExecution(t, capDir)
	for _, step := range []string{"fix", "review"} {
		if st := x.Steps[step]; st == nil || st.Status != "done" {
			t.Fatalf("step %s: %+v, want done", step, st)
		}
		if spawns == 2 {
			// one dispatch per step: G5, each handed off exactly once
			// across the crash (handedOffOnce)
			handedOffOnce(t, capDir, step, 0)
		}
	}
	return x
}

func acceptedAttempts(st *execStepView) int {
	n := 0
	for _, a := range st.Attempts {
		if a["cause"] == "accepted" {
			n++
		}
	}
	return n
}

// TestV5Kill9ChaosMatrix kills the daemon at each key point of a work
// item's life and asserts the restart converges.
func TestV5Kill9ChaosMatrix(t *testing.T) {
	cases := []struct {
		name, point string
		plan        []map[string]any
		check       func(t *testing.T, inst *v1Install, d *v1Daemon, wi string)
		// the hub status the crash leaves, read before the restart ("" = not read)
		crashed string
	}{
		{"claim before the answer", "claim.before-answer", envelopeMicro(),
			func(t *testing.T, inst *v1Install, d *v1Daemon, wi string) { assertConverged(t, inst, d, wi, 2) }, ""},
		{"claim after the answer", "claim.after-answer", envelopeMicro(),
			func(t *testing.T, inst *v1Install, d *v1Daemon, wi string) { assertConverged(t, inst, d, wi, 2) }, ""},
		{"step result collected", "driver.collected:fix", envelopeMicro(),
			func(t *testing.T, inst *v1Install, d *v1Daemon, wi string) {
				x := assertConverged(t, inst, d, wi, 2)
				if n := acceptedAttempts(x.Steps["fix"]); n != 1 {
					t.Fatalf("fix accepted %d times, want once", n)
				}
			}, ""},
		{"gate verdict", "driver.settled:review", gateFailPlan(),
			func(t *testing.T, inst *v1Install, d *v1Daemon, wi string) {
				x := assertConverged(t, inst, d, wi, 4)
				if n, _ := x.RewindStats["count"].(float64); n != 1 {
					t.Fatalf("the FAIL verdict must rewind exactly once: %+v", x.RewindStats)
				}
			}, ""},
		// killed before the close's first session end: still running at the
		// hub, the restart replays wrapping then done
		{"seal pushed", "seal.pushed", envelopeMicro(),
			func(t *testing.T, inst *v1Install, d *v1Daemon, wi string) { assertConverged(t, inst, d, wi, 2) }, "running"},
		// killed between wrapping and done: the session is kept, the
		// restart's repeated wrapping is the same verdict, then done
		{"between wrapping and done", "seal.wrapping", envelopeMicro(),
			func(t *testing.T, inst *v1Install, d *v1Daemon, wi string) { assertConverged(t, inst, d, wi, 2) }, "wrapping"},
		{"session ended", "seal.ended", envelopeMicro(),
			func(t *testing.T, inst *v1Install, d *v1Daemon, wi string) { assertConverged(t, inst, d, wi, 2) }, ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			inst := newV1Install(t)
			wi := inst.newWI(t, "v5 chaos: "+c.name, c.plan, nil)
			t.Cleanup(func() { killOrphans(wi) })
			d := armed(newV1Daemon(t, inst), c.point)
			d.start()
			d.pfAnyExit("submit", wi)
			d.waitCrashed(90 * time.Second)
			if c.crashed != "" {
				if st := inst.wiStatus(t, wi); st != c.crashed {
					t.Fatalf("right after the crash the hub shows %s, want %s", st, c.crashed)
				}
			}

			d2 := d.restarted()
			d2.start()
			c.check(t, inst, d2, wi)
		})
	}

	t.Run("pause", func(t *testing.T) {
		inst := newV1Install(t)
		hold := t.TempDir()
		wi := inst.newWI(t, "v5 chaos: pause", []map[string]any{holdAction("fix", hold)}, nil)
		t.Cleanup(func() { killOrphans(wi) })
		d := armed(newV1Daemon(t, inst), "pause.persisted")
		d.start()
		d.pf(t, "submit", wi)
		waitHeld(t, hold, 30*time.Second)
		d.pfAnyExit("pause", wi)
		d.waitCrashed(60 * time.Second)

		d2 := d.restarted()
		d2.start()
		inst.waitWIStatus(t, wi, "paused", 60*time.Second)
		if s := inst.sessionOf(t, wi); !s.CleanPause {
			t.Fatalf("the operator pause must land clean: %+v", s)
		}
		time.Sleep(2 * time.Second) // a wrongly resumed WI would dispatch again here
		if got := spawnJournal(t, d2.capsuleDir(wi)); len(got) != 1 {
			t.Fatalf("the paused work item was resumed by the restart: %d dispatches", len(got))
		}
		if st := inst.wiStatus(t, wi); st != "paused" {
			t.Fatalf("work item %s after the restart, want paused", st)
		}
	})

	t.Run("submit queue replay", func(t *testing.T) {
		inst := newV1Install(t)
		// the slot holder runs (a live wedge: no envelope, no exit) — an
		// ask would release its slot
		holder := inst.newWI(t, "v5 chaos: slot holder", []map[string]any{
			{"do": "envelope", "id": "fix", "park": true},
		}, nil)
		queued := []string{
			inst.newWI(t, "v5 chaos: queued one", envelopeMicro(), nil),
			inst.newWI(t, "v5 chaos: queued two", envelopeMicro(), nil),
		}
		t.Cleanup(func() {
			for _, wi := range append([]string{holder}, queued...) {
				killOrphans(wi)
			}
		})
		one := []string{"--max-concurrent-jobs", "1"}
		d := newV1Daemon(t, inst)
		d.extraArgs = one
		d.start()
		d.pf(t, "submit", holder)
		waitSpawnCount(t, d, holder, 1, 30*time.Second)
		for _, wi := range queued {
			if out := d.pf(t, "submit", wi); !strings.Contains(out, "accepted") {
				t.Fatalf("submit %s: %q", wi, out)
			}
		}
		d.crash()

		// killed while replaying the second queued entry
		d2 := armed(d.restarted(one...), "queue.replay:1")
		d2.launch()
		d2.waitCrashed(60 * time.Second)

		d3 := d.restarted("--max-concurrent-jobs", "3")
		d3.start()
		for _, wi := range queued {
			inst.waitWIStatus(t, wi, "done", 120*time.Second)
		}
	})

	// pf286 MIG-G1: kill -9 at each step of `pf submit --adopt-capsule`'s
	// graft — the chain published, the carriers pushed, the store retired
	// (renamed, not yet removed). The restart replays the claim: it
	// finishes the graft (or finds it done and sweeps the residue) and the
	// work item continues at the exported chain's interrupted step.
	for _, point := range []string{"adopt.published", "adopt.carriers", "adopt.retired"} {
		t.Run("adopt graft "+point, func(t *testing.T) {
			inst, remote := newV1InstallTaskRepo(t)
			old := inst.newWI(t, "v5 chaos: the exported work item", []map[string]any{
				{"do": "envelope", "id": "fix", "outcome": "completed", "name": "demo-src", "origin": remote.url,
					"files": map[string]string{"repos/demo-src/wip_note.txt": "uncommitted\n"}},
				{"do": "envelope", "id": "review", "park": true},
			}, nil)
			t.Cleanup(func() { killOrphans(old) })
			d := newV1Daemon(t, inst)
			d.start()
			d.pf(t, "submit", old)
			waitStepStatus(t, d, old, "review", "in_progress", 90*time.Second)
			waitUntil(t, 30*time.Second, "the exported work item's review never parked", func() bool {
				for _, rec := range fakeJournal(t, d.capsuleDir(old)) {
					if rec["type"] == "park" && rec["step"] == "review" {
						return true
					}
				}
				return false
			})
			codeHead := strings.TrimSpace(gitRun(t, filepath.Join(d.capsuleDir(old), "repos", "demo-src"), "rev-parse", "HEAD"))
			d.pf(t, "pause", old)
			inst.waitWIStatus(t, old, "paused", 60*time.Second)
			bundle := filepath.Join(t.TempDir(), "chain.bundle")
			gitRun(t, inst.bareRepo(old), "bundle", "create", bundle, "--all")
			wi := newRegistrationWI(t, inst, "v5 chaos: the adopting ticket", []map[string]any{
				{"do": "envelope", "id": "fix", "outcome": "completed"},
				{"do": "envelope", "id": "review", "park": true},
				{"do": "envelope", "id": "review", "outcome": "completed"},
			})
			d.stop()

			d2 := armed(d.restarted(), point)
			d2.start()
			d2.pfAnyExit("submit", wi, "--adopt-capsule", bundle)
			d2.waitCrashed(90 * time.Second)

			d3 := d.restarted()
			d3.start()
			inst.waitWIStatus(t, wi, "done", 120*time.Second)
			capDir := d3.capsuleDir(wi)
			spawns := spawnJournal(t, capDir)
			if len(spawns) != 3 || spawns[2]["step_id"] != "review" {
				t.Fatalf("spawn journal %v: want the exported fix and review plus one review re-dispatch (fix never again)", spawns)
			}
			if head := strings.TrimSpace(gitRun(t, filepath.Join(capDir, "repos", "demo-src"), "rev-parse", "HEAD")); head != codeHead {
				t.Fatalf("the task repo stands on %s, want the exported fix commit %s", head, codeHead)
			}
			if got := strings.TrimSpace(gitRun(t, inst.bareRepo(wi), "rev-parse", "refs/pf-task/demo-src")); got != codeHead {
				t.Fatalf("the adopting work item's carrier = %s, want %s", got, codeHead)
			}
			if ents, _ := os.ReadDir(filepath.Join(d3.dataDir, "cells", "default", "adopt")); len(ents) != 0 {
				t.Fatalf("the adopt dir keeps %d entries after the converged restart", len(ents))
			}
		})
	}

	// kill -9 inside the seal's git commit: the dead commit's index.lock
	// stays behind next to unflushed capsule state
	t.Run("git commit killed", func(t *testing.T) {
		inst := newV1Install(t)
		wi := inst.newWI(t, "v5 chaos: commit killed", envelopeMicro(), nil)
		t.Cleanup(func() { killOrphans(wi) })
		d := armed(newV1Daemon(t, inst), "seal.committing")
		d.start()
		d.pf(t, "submit", wi)
		d.waitCrashed(90 * time.Second)
		if err := os.WriteFile(filepath.Join(d.capsuleDir(wi), "chaos-marker.txt"), []byte("unflushed\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		lock := filepath.Join(d.dataDir, "cells", "default", "git", wi+".git", "index.lock")
		if err := os.WriteFile(lock, []byte("torn"), 0o644); err != nil {
			t.Fatal(err)
		}

		d2 := d.restarted()
		d2.start()
		assertConverged(t, inst, d2, wi, 2)
		if !inst.bareHasPath(t, wi, "chaos-marker.txt") {
			t.Fatal("the seal must commit the capsule's last state despite the dead commit's lock")
		}
	})

	// kill -9 between the two renames of a re-claim's quarantine
	t.Run("quarantine split", func(t *testing.T) {
		inst := newV1Install(t)
		// The scripted incomplete must carry the contract's top-level blocker
		// (reason, evidence, required_action; all non-empty). An invalid one
		// is rejected as an authoring error and the step is re-dispatched;
		// the retry then consumes the next scripted envelope, so the work
		// item silently wraps instead of blocking and the crash below never runs.
		wi := inst.newWI(t, "v5 chaos: quarantine split", []map[string]any{
			{"do": "envelope", "id": "fix", "outcome": "incomplete", "blocker": map[string]any{
				"reason":          "synthetic test fixture: the blocked state is scripted input, not a real obstacle",
				"evidence":        "scripted by the quarantine split chaos subcase",
				"required_action": "the harness resumes the work item with pf answer",
			}},
			{"do": "envelope", "id": "fix", "outcome": "completed"},
			{"do": "envelope", "id": "review", "outcome": "completed"},
		}, nil)
		t.Cleanup(func() { killOrphans(wi) })
		d := armed(newV1Daemon(t, inst), "quarantine.between")
		d.start()
		d.pf(t, "submit", wi)
		inst.waitWIStatus(t, wi, "parked", 90*time.Second)
		d.pfAnyExit("answer", wi, "--text", "continue")
		d.waitCrashed(60 * time.Second)

		d2 := d.restarted()
		d2.start()
		inst.waitWIStatus(t, wi, "done", 120*time.Second)
		capDir := d2.capsuleDir(wi)
		trees, _ := filepath.Glob(capDir + ".quarantined.*")
		live, _ := filepath.EvalSymlinks(filepath.Join(d2.dataDir, "cells", "default", "git", wi+".git"))
		if len(trees) == 0 {
			t.Fatal("the re-claim quarantined no capsule")
		}
		for _, tree := range trees {
			cmd := exec.Command("git", "rev-parse", "--absolute-git-dir")
			cmd.Dir = tree
			cmd.Env = append(os.Environ(), "GIT_CEILING_DIRECTORIES="+filepath.Dir(tree))
			out, _ := cmd.Output()
			got, _ := filepath.EvalSymlinks(strings.TrimSpace(string(out)))
			if got == live {
				t.Fatalf("the quarantined tree %s works on the LIVE git-dir %s", tree, live)
			}
		}
	})

	// kill -9 inside a bounded-fail's blocked close
	t.Run("bounded-fail close", func(t *testing.T) {
		inst := newV1Install(t)
		crash := map[string]any{"do": "envelope", "id": "review", "outcome": "completed", "crash": "before"}
		wi := inst.newWI(t, "v5 chaos: bounded-fail close", []map[string]any{
			{"do": "envelope", "id": "fix", "outcome": "completed"},
			crash, crash, crash, crash, crash, crash,
		}, nil)
		t.Cleanup(func() { killOrphans(wi) })
		d := armed(newV1Daemon(t, inst), "bounded.closing")
		d.start()
		d.pf(t, "submit", wi)
		d.waitCrashed(180 * time.Second)
		if st := inst.wiStatus(t, wi); st != "running" {
			t.Fatalf("the close must not have reached the hub yet: %s", st)
		}

		d2 := d.restarted()
		d2.start()
		inst.waitWIStatus(t, wi, "parked", 180*time.Second)
		if s := inst.sessionOf(t, wi); s.Fingerprint != "" {
			t.Fatalf("a blocked work item must carry no session: %+v", s)
		}
	})
}
