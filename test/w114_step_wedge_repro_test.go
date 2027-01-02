// carries: packages/session/src/supervise/*, packages/session/src/service/watch.ts, apps/station/src/services.ts

package test

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func w114ButlerWokeOnStall(t *testing.T, d *v1Daemon, wi, cause string) bool {
	t.Helper()
	paths, _ := filepath.Glob(filepath.Join(d.dataDir, "station", "sessions", "*", "meta.json"))
	for _, path := range paths {
		raw, err := os.ReadFile(path)
		var meta struct {
			Kind   string `json:"kind"`
			Butler *struct {
				Wi string `json:"wi"`
			} `json:"butler"`
		}
		if err != nil || json.Unmarshal(raw, &meta) != nil || meta.Kind != "butler" || meta.Butler == nil || meta.Butler.Wi != wi {
			continue
		}
		history, err := os.ReadFile(filepath.Join(filepath.Dir(path), "history.jsonl"))
		if err != nil {
			continue
		}
		for _, line := range strings.Split(strings.TrimSpace(string(history)), "\n") {
			var row struct {
				Message struct {
					Content []struct {
						Text string `json:"text"`
					} `json:"content"`
				} `json:"message"`
			}
			if json.Unmarshal([]byte(line), &row) != nil {
				continue
			}
			for _, block := range row.Message.Content {
				for _, part := range strings.Split(block.Text, "\n") {
					var batch struct {
						Events []struct {
							Wi   string `json:"wi"`
							Kind string `json:"kind"`
							Data struct {
								Cause string `json:"cause"`
							} `json:"data"`
						} `json:"events"`
					}
					if json.Unmarshal([]byte(part), &batch) != nil {
						continue
					}
					for _, ev := range batch.Events {
						if ev.Wi == wi && ev.Kind == "step.stalled" && ev.Data.Cause == cause {
							return true
						}
					}
				}
			}
		}
	}
	return false
}

func w114Plan() []map[string]any {
	return plan([]map[string]any{{"do": "envelope", "id": "fix", "park": true}, w222Env("fix")})
}

func w114WaitParked(t *testing.T, dir string) int {
	t.Helper()
	var pid int
	waitUntil(t, 30*time.Second, "the wedge never engaged", func() bool {
		for _, rec := range supervisedEvents(t, dir, "park") {
			if rec["step"] == "fix" {
				pid = int(rec["pid"].(float64))
				return true
			}
		}
		return false
	})
	waitUntil(t, 15*time.Second, "parked process is not alive", func() bool { return lifecycleProcLive(pid) })
	if len(supervisedRows[supervisedChange](t, dir, "handoffs.jsonl")) != 0 {
		t.Fatal("wedged dispatch handed off")
	}
	return pid
}

func supervisedExit(t *testing.T, dir, cause string, bound time.Duration) supervisedEntry {
	t.Helper()
	var exit supervisedEntry
	waitUntil(t, bound, "missing "+cause, func() bool {
		for _, e := range supervisedLedger(t, dir) {
			if e.Change.Kind == "step.ended" || e.Change.Kind == "step.overtime" {
				if e.Change.Cause != cause {
					t.Fatalf("unexpected verdict: %+v", e)
				}
				exit = e
				return true
			}
		}
		return false
	})
	return exit
}

func TestStepWedgeDetectedWithoutOperator(t *testing.T) {
	inst := newV1Install(t)
	wi := inst.newWI(t, "silent provider mid-turn", w114Plan(), nil)
	d := newSessionDaemon(t, inst, optSupervision(supBounds{silence: 2 * time.Second}), optHostChain())
	supervisedButler(t, d)
	if nodeBin, err := exec.LookPath("node"); err == nil {
		nodeDir := t.TempDir()
		if err := os.Symlink(nodeBin, filepath.Join(nodeDir, "node")); err != nil {
			t.Fatal(err)
		}
		d.extraEnv = append(d.extraEnv, "PATH="+nodeDir+string(os.PathListSeparator)+filepath.Dir(d.inst.pfPath)+string(os.PathListSeparator)+os.Getenv("PATH"))
	}
	dir := supervisedStart(t, d, wi)
	pid := w114WaitParked(t, dir)
	waitUntil(t, 30*time.Second, "missing step.stalled wake for butler", func() bool {
		return w114ButlerWokeOnStall(t, d, wi, "model_hung")
	})
	exit := supervisedExit(t, dir, "stopped", 30*time.Second)
	history, err := os.ReadFile(supervisedHistory(d, exit.Change.Session))
	if err != nil || len(history) == 0 {
		t.Fatalf("missing session evidence: %v", err)
	}
	waitUntil(t, 30*time.Second, "no candidate switch", func() bool { return len(supervisedEvents(t, dir, "set_model")) >= 2 })
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	if lifecycleProcLive(pid) {
		t.Fatalf("wedged process %d survived its verdict", pid)
	}
	s := supervisedDispatches(t, dir, "stopped", "step.handed_off", "step.handed_off")
	a, b := s[0].Change, s[1].Change
	if a.Step != "fix" || b.Step != "fix" || a.Model != fixtureHostChain[0] || b.Model != fixtureHostChain[1] || a.Session == b.Session || exit.At.Sub(s[0].At) < 2*time.Second {
		t.Fatalf("expected one silence window then fresh candidate: %+v", s)
	}
}
