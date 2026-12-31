// carries: packages/execution/src/tools/start.ts, packages/execution/src/guard/*, packages/workflow/src/engine/*, packages/workflow/src/model/run.ts, packages/session/src/service/turns.ts, packages/session/src/adapters/*, test/fakepi/*

package test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

type boundaryChange struct {
	Kind, Session, Step, Model, Cause, Action, Why string
}

func boundaryLedger(t *testing.T, dir string) []boundaryChange {
	t.Helper()
	type entry struct{ Change boundaryChange }
	var changes []boundaryChange
	for _, e := range committedRows[entry](t, filepath.Join(dir, "ledger.jsonl")) {
		if e.Change.Kind != "run.settings" {
			changes = append(changes, e.Change)
		}
	}
	return changes
}

func boundaryStarts(t *testing.T, dir, step string) []boundaryChange {
	t.Helper()
	var starts []boundaryChange
	for _, c := range boundaryLedger(t, dir) {
		if c.Kind == "step.started" && c.Step == step {
			starts = append(starts, c)
		}
	}
	return starts
}

func boundaryFailures(t *testing.T, dir string) []string {
	t.Helper()
	var causes []string
	var fix string
	for _, c := range boundaryLedger(t, dir) {
		switch c.Kind {
		case "step.started":
			if c.Step == "fix" {
				fix = c.Session
			}
		case "step.ended", "step.overtime":
			if c.Kind != "step.ended" || fix == "" || c.Session != fix {
				t.Fatalf("unexpected step termination: %+v", c)
			}
			causes = append(causes, c.Cause)
		}
	}
	return causes
}

func boundaryStatus(t *testing.T, dir string) string {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(dir, "run.json"))
	if os.IsNotExist(err) {
		return ""
	}
	if err != nil {
		t.Fatal(err)
	}
	var run struct{ Status string }
	if err := json.Unmarshal(data, &run); err != nil {
		t.Fatal(err)
	}
	return run.Status
}

func boundaryStation(t *testing.T, inst *v1Install, project map[string]any, args ...string) (*v1Daemon, string) {
	t.Helper()
	d := newSessionDaemon(t, inst)
	if project != nil {
		setFixtureProject(t, d, project)
	}
	home := t.TempDir()
	ccDir := claudeFixture(t, home)
	d.extraEnv = append(d.extraEnv, "HOME="+home, "XDG_CONFIG_HOME="+filepath.Join(home, ".config"))
	d.extraArgs = append([]string{"--claude-bin", inst.fakepiPath, "--harness-root", t.TempDir(), "--model-error-grace", "2s"}, args...)
	return d, ccDir
}

func boundarySubmit(t *testing.T, d *v1Daemon, wi string) string {
	t.Helper()
	dir := submitSessionPlan(t, d, wi)
	t.Cleanup(func() {
		if t.Failed() {
			t.Logf("guard: %+v", boundaryLedger(t, dir))
		}
	})
	w113WaitCapsule(t, dir, 90*time.Second)
	return dir
}

func boundaryDone(t *testing.T, d *v1Daemon, wi, dir string, causes ...string) {
	t.Helper()
	waitUntil(t, 240*time.Second, "workflow never completed", func() bool {
		for i, got := range boundaryFailures(t, dir) {
			if i >= len(causes) || got != causes[i] {
				t.Fatalf("fix failure %d: %s, want sequence %v", i+1, got, causes)
			}
		}
		return boundaryStatus(t, dir) == "done"
	})
	d.inst.waitWIStatus(t, wi, "done", 90*time.Second)
}

type boundarySession struct {
	ID, Cwd, Harness, Dispatch string
	Requested                  struct {
		Model  struct{ Provider, ID string }
		Effort string
	}
}

func readBoundarySession(t *testing.T, d *v1Daemon, dir string, c boundaryChange) (boundarySession, string) {
	t.Helper()
	root := filepath.Join(d.dataDir, "station", "sessions", c.Session)
	var meta boundarySession
	data, err := os.ReadFile(filepath.Join(root, "meta.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &meta); err != nil {
		t.Fatal(err)
	}
	home, err := filepath.EvalSymlinks(dir)
	if err != nil {
		t.Fatal(err)
	}
	if meta.ID == "" || meta.ID != c.Session || meta.Dispatch != "step" || meta.Cwd != home {
		t.Fatalf("step session %+v for %+v", meta, c)
	}
	history := filepath.Join(root, "history.jsonl")
	if info, err := os.Stat(history); err != nil || info.Size() == 0 {
		t.Fatalf("missing station transcript %s: %v", history, err)
	}
	return meta, history
}
