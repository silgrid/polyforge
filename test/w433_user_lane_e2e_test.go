// carries: packages/workflow/src/*, docs/reference/workflow-contract.md
package test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

func referenceUserLane(t *testing.T) (string, map[string]string) {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(v1Root(t), "docs", "reference", "workflow-contract.md"))
	if err != nil {
		t.Fatal(err)
	}
	doc := string(raw)
	i := strings.Index(doc, "### A user lane, end to end")
	if i < 0 {
		t.Fatal("docs/reference/workflow-contract.md has no \"A user lane, end to end\" section")
	}
	section := doc[i:]
	if j := strings.Index(section[1:], "\n## "); j >= 0 {
		section = section[:j+1]
	}
	var fences []string
	var cur []string
	in := false
	for _, l := range strings.Split(section, "\n") {
		if strings.HasPrefix(strings.TrimSpace(l), "```") {
			if in {
				fences = append(fences, strings.Join(cur, "\n")+"\n")
				cur = nil
			}
			in = !in
			continue
		}
		if in {
			cur = append(cur, l)
		}
	}
	if len(fences) != 3 {
		t.Fatalf("want a LANE.md and two briefs; got %d blocks", len(fences))
	}
	m := regexp.MustCompile(`(?m)^lane:\s*([a-z][a-z0-9-]*)\s*$`).FindStringSubmatch(fences[0])
	if m == nil {
		t.Fatal("missing lane in the reference header")
	}
	return m[1], map[string]string{"LANE.md": fences[0], "steps/draft.md": fences[1], "steps/check.md": fences[2]}

}

func TestUserLaneFromTheReferenceRunsToTheEnd(t *testing.T) {
	lane, files := referenceUserLane(t)
	inst, _ := newV1InstallTaskRepo(t)
	d := newV1Daemon(t, inst)
	laneDir := filepath.Join(d.workspace, ".polyforge", "workflows", lane)
	for rel, body := range files {
		p := filepath.Join(laneDir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	validateLane(t, laneDir, "")
	wi := newWIWithBundle(t, inst, "w433: a note on a user lane", lane, []map[string]any{
		{"do": "envelope", "id": "draft", "outcome": "completed", "output": map[string]any{"summary": "a short note"}},
		{"do": "envelope", "id": "check", "outcome": "completed", "output": map[string]any{"notes": "the note matches"}},
	})
	d.start()
	if out := d.pf(t, "submit", wi); !strings.Contains(out, "accepted") {
		t.Fatalf("submit answer: %q", out)
	}
	inst.waitWIStatus(t, wi, "done", 120*time.Second)

	capDir := d.capsuleDir(wi)
	if x := readExecution(t, capDir); x.WorkflowStatus != "completed" {
		t.Fatalf("the user lane's workflow did not complete: %q (%s)", x.WorkflowStatus, x.BlockedReason)
	}
	for _, step := range []string{"draft", "check"} {
		if len(w222Steps(t, capDir, step)) == 0 {
			t.Fatalf("step %s of the user lane was never dispatched", step)
		}
	}
	raw, err := os.ReadFile(filepath.Join(capDir, "sync", "materialized.json"))
	if err != nil {
		t.Fatal(err)
	}
	var m struct {
		BundleName  string   `json:"bundle_name"`
		Source      string   `json:"source"`
		ContentHash string   `json:"content_hash"`
		Targets     []string `json:"targets"`
	}
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	if m.BundleName != lane || m.Source != "workspace" || !strings.HasPrefix(m.ContentHash, "sha256:") {
		t.Fatalf("the snapshot marker = %+v, want lane %s, source workspace and a content hash", m, lane)
	}
	want := map[string]bool{"workflows/" + lane + "/" + "LANE.md": false, "workflows/_shared/principles.md": false}
	for _, rel := range m.Targets {
		if _, ok := want[rel]; ok {
			want[rel] = true
		}
	}
	for rel, seen := range want {
		if !seen {
			t.Fatalf("the snapshot lacks %s (targets %v)", rel, m.Targets)
		}
	}
}
