// carries: packages/workflow/src/*, docs/reference/workflow-contract.md
// carries: test/session_dispatch_test.go, test/fakepi/project.go, test/pf465_installed_lanes_test.go
package test

import (
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
)

func referenceUserLane(t *testing.T) (string, map[string]string) {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(v1Root(t), "docs", "reference", "workflow-contract.md"))
	if err != nil {
		t.Fatal(err)
	}
	_, section, ok := strings.Cut(string(raw), "### A user lane, end to end\n")
	if !ok {
		t.Fatal("docs/reference/workflow-contract.md has no \"A user lane, end to end\" section")
	}
	files := map[string]string{}
	var path string
	var body strings.Builder
	for _, line := range strings.Split(section, "\n") {
		if path != "" {
			if line == "```" {
				files[path] = body.String()
				body.Reset()
				path = ""
			} else {
				body.WriteString(line + "\n")
			}
		} else if strings.HasPrefix(line, "## ") || strings.HasPrefix(line, "### ") {
			break
		} else if strings.HasPrefix(line, "```") {
			path, ok = strings.CutPrefix(line, "```markdown ")
			if _, duplicate := files[path]; !ok || path == "" || duplicate {
				t.Fatalf("unexpected or duplicate example fence %q", line)
			}
		}
	}
	if path != "" || len(files) != 3 || files["LANE.md"] == "" || files["steps/draft.md"] == "" || files["steps/check.md"] == "" {
		t.Fatalf("want a complete LANE.md and two briefs, got %v, open fence %q", files, path)
	}
	var headings []string
	for _, line := range strings.Split(files["LANE.md"], "\n") {
		if title, ok := strings.CutPrefix(line, "## "); ok {
			headings = append(headings, title)
		}
	}
	if !slices.Equal(headings, []string{"目标", "正常路径", "步骤", "何时问人", "硬底线", "返工与停票"}) {
		t.Fatalf("reference lane sections: %v", headings)
	}
	m := regexp.MustCompile(`(?m)^lane:\s*([a-z][a-z0-9-]*)\s*$`).FindStringSubmatch(files["LANE.md"])
	if m == nil {
		t.Fatal("missing lane in the reference header")
	}
	return m[1], files
}

func TestUserLaneFromTheReferenceRunsToTheEnd(t *testing.T) {
	lane, files := referenceUserLane(t)
	inst, _ := newV1InstallTaskRepo(t)
	d := newSessionDaemon(t, inst)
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
	pin := api.LanePin{Name: lane, Source: "workspace", Hash: dirLaneHash(t, laneDir)}
	d.start()
	wi := fileLaneWork(t, d, "a note on a user lane", lane, []map[string]any{
		{"do": "envelope", "id": "draft", "outcome": "completed", "output": map[string]any{"summary": "a short note"}},
		{"do": "envelope", "id": "check", "outcome": "completed", "output": map[string]any{"notes": "the note matches"}},
	})
	if out := d.pf(t, "submit", wi, "--approve"); !strings.Contains(out, "accepted") {
		t.Fatalf("submit answer: %q", out)
	}
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	checkLaneRun(t, d, wi, pin, "draft", "check")
}
