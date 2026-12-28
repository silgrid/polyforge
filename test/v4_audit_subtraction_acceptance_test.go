package test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// A step's PI_CODING_AGENT_DIR is a directory under the daemon's data dir, never in the capsule, and declares no packages even when
// the user's own settings do.
func TestStepAgentDedicatedAgentDirectory(t *testing.T) { // suite: entry
	inst := newV1Install(t)
	home, err := os.UserHomeDir()
	if err != nil {
		t.Fatal(err)
	}
	agentUserDir := filepath.Join(home, ".pi", "agent")
	if err := os.MkdirAll(agentUserDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(agentUserDir, "settings.json"),
		[]byte(`{"packages":["npm:pi-background-tasks"]}`), 0o600); err != nil {
		t.Fatal(err)
	}

	hold := t.TempDir()
	wi := inst.newWI(t, "v4 iso: dedicated step agent directory",
		[]map[string]any{holdAction("fix", hold), {"do": "envelope", "id": "review", "outcome": "completed"}}, nil)
	t.Cleanup(func() { killOrphans(wi) })

	d := newSessionDaemon(t, inst)
	capDir := submitSessionPlan(t, d, wi)
	waitHeld(t, hold, 90*time.Second)

	var agentDir string
	for _, e := range fakeJournal(t, capDir) {
		if k, _ := e["type"].(string); k == "spawn" {
			agentDir, _ = e["agent_dir"].(string)
		}
	}
	if agentDir == "" {
		t.Fatalf("the step process was not given an agent directory override (PI_CODING_AGENT_DIR absent from its environment)")
	}
	if rel, rerr := filepath.Rel(d.dataDir, agentDir); rerr != nil || strings.HasPrefix(rel, "..") {
		t.Fatalf("the dedicated agent directory %s is not under the daemon data dir %s", agentDir, d.dataDir)
	}
	if rel, rerr := filepath.Rel(d.workspace, agentDir); rerr == nil && !strings.HasPrefix(rel, "..") {
		t.Fatalf("the dedicated agent directory %s lives under the capsule workspace %s", agentDir, d.workspace)
	}
	if st, serr := os.Stat(agentDir); serr != nil || !st.IsDir() {
		t.Fatalf("the dedicated agent directory does not exist at %s: %v", agentDir, serr)
	}
	if _, serr := os.Stat(filepath.Join(agentDir, "settings.json")); !os.IsNotExist(serr) {
		t.Fatalf("the dedicated agent directory carries a settings.json (packages would load): %v", serr)
	}
}
