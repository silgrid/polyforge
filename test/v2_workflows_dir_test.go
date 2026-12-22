// carries: packages/workflow/src/*, workflows/*
package test

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

func (u *v1Install) workflowsPath() string {
	if u.strippedWF == "" {
		dir := copyWorkflowsTrees(u.t, nil, filepath.Join(u.root, "workflows"))
		if u.withoutLane != "" {
			if err := os.RemoveAll(filepath.Join(dir, u.withoutLane)); err != nil {
				u.t.Fatal(err)
			}
		} else {
			writeVehicle(u.t, dir, u.vehicleMaxRework, u.keepWrap, false)
		}
		u.strippedWF = dir
	}
	return u.strippedWF
}

// Scripted sessions must not publish to the fixture remote.
func writeVehicle(t testing.TB, root string, limit int, wrap, merge bool) {
	t.Helper()
	dir := filepath.Join(root, vehicleLane)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if limit == 0 {
		limit = 2
	}
	steps := []string{"fix", "review"}
	if merge {
		steps = append(steps, "merge")
	}
	if wrap {
		steps = append(steps, "wrap")
	}
	body := fmt.Sprintf("---\nformat: 1\nlane: %s\nsummary: Local work\nmax_rework: %d\nsteps:\n", vehicleLane, limit)
	for _, id := range steps {
		body += "  - id: " + id + "\n    run: session\n    brief: " + id + ".md\n"
		if id == "review" {
			body += "    back: [fix]\n"
		}
		if id == "wrap" {
			body += "    owes:\n      - file: artifacts/wrap.md\n"
		}
		if err := os.WriteFile(filepath.Join(dir, id+".md"), []byte("Complete "+id+" and hand off.\n"), 0644); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(dir, "LANE.md"), []byte(body+"---\nRun in order. Return to fix on review failure. Honour step overrides.\n"), 0644); err != nil {
		t.Fatal(err)
	}
}
func strippedWorkflowsDir(t testing.TB, shipped string) string {
	dir := copyWorkflowsTrees(t, nil, shipped)
	writeVehicle(t, dir, 2, false, false)
	return dir
}
func TestFixtureLaneCopiesValidate(t *testing.T) {
	dir := strippedWorkflowsDir(t, filepath.Join(v1Root(t), "workflows"))
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	count := 0
	for _, e := range entries {
		if e.IsDir() && e.Name()[0] != '_' {
			count++
			validateLane(t, filepath.Join(dir, e.Name()), "")
		}
	}
	if count != 5 {
		t.Fatalf("found %d lanes, want five", count)
	}
}
func copyWorkflowsTrees(t testing.TB, rewrite func([]byte) []byte, trees ...string) string {
	t.Helper()
	dst := filepath.Join(t.TempDir(), "workflows")
	for _, tree := range trees {
		err := filepath.Walk(tree, func(p string, info os.FileInfo, err error) error {
			if err != nil {
				return err
			}
			rel, _ := filepath.Rel(tree, p)
			out := filepath.Join(dst, rel)
			if info.IsDir() {
				return os.MkdirAll(out, 0o755)
			}
			raw, rerr := os.ReadFile(p)
			if rerr != nil {
				return rerr
			}
			if rewrite != nil && filepath.Base(p) == "LANE.md" {
				raw = rewrite(raw)
			}
			return os.WriteFile(out, raw, info.Mode().Perm())
		})
		if err != nil {
			t.Fatalf("workflows copy of %s: %v", tree, err)
		}
	}
	return dst
}
