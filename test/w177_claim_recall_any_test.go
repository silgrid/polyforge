package test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// The goal shares only some terms with the relevant memory. Neither the
// markdown body nor the acceptance criteria belong in the recall query.
func TestClaimRecallHitsRelevantMemory(t *testing.T) {
	inst := newV1Install(t)
	mkMem := func(content string) string {
		t.Helper()
		var m struct {
			ID string `json:"id"`
		}
		if err := inst.client.Do("POST", "/api/v1/memories", map[string]any{
			"project": v1Project, "type": "experience.debug", "visibility": "project",
			"content": content,
		}, &m); err != nil || m.ID == "" {
			t.Fatalf("create memory: %v (%+v)", err, m)
		}
		return m.ID
	}
	relevant := mkMem("Lesson: the provider retry ladder must back off exponentially; a flat ladder gives up on HTTP 429.")
	unrelated := mkMem("CSS grid layout quirks in the dashboard sidebar.")

	content := "## Context\nThe step agent hits a 429 from the provider and the retry ladder gives up after two attempts.\n\n- [ ] make the backoff exponential\n- [ ] log every attempt\n"
	const goal = "w177: fix the flaky provider retry ladder in the daemon"
	wi := inst.newWIContent(t, goal, content+"\n"+v1AcceptanceContent, nil, nil)
	d := newSessionDaemon(t, inst)
	dir := submitAcceptedSession(t, d, wi)
	snapPath := filepath.Join(dir, "runtime-state", "recalled-memories.json")
	var snap struct {
		Query string `json:"query"`
		Items []struct {
			ID      string `json:"id"`
			Excerpt string `json:"excerpt"`
		} `json:"items"`
		Notice string `json:"notice"`
	}
	waitUntil(t, 30*time.Second, "the claim never wrote recalled-memories.json", func() bool {
		b, err := os.ReadFile(snapPath)
		return err == nil && json.Unmarshal(b, &snap) == nil
	})
	if snap.Query != goal {
		t.Fatalf("snapshot query is not the goal: %q", snap.Query)
	}
	if len(snap.Items) != 1 || snap.Items[0].ID != relevant || !strings.Contains(snap.Items[0].Excerpt, "retry ladder") {
		t.Fatalf("snapshot items = %+v (notice %q), want exactly the relevant memory %s (never the unrelated %s)",
			snap.Items, snap.Notice, relevant, unrelated)
	}
	if snap.Notice != "" {
		t.Fatalf("populated recall carries a notice: %q", snap.Notice)
	}

	inst.waitWIStatus(t, wi, "done", 90*time.Second)
}
