// carries: workflows/develop/*, workflows/micro/*, workflows/epic/*, workflows/_shared/*

package test

import (
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/workflow"
)

// TestLanesAskNoOneAtRunTime: no text a develop, micro or epic step reads
// tells it to ask the owner (`pf step ask`) — a choice or a doubt is a run
// note, a decision only a person can take parks the work item — and no
// shipped lane declares owner_asks, so the daemon refuses the call too.
func TestLanesAskNoOneAtRunTime(t *testing.T) {
	root := v1Root(t)
	var files []string
	for _, dir := range []string{"workflows/develop", "workflows/micro", "workflows/epic", "workflows/_shared"} {
		err := filepath.WalkDir(filepath.Join(root, dir), func(p string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if d.IsDir() && d.Name() == "scripts" {
				return filepath.SkipDir
			}
			if !d.IsDir() && strings.HasSuffix(p, ".md") {
				files = append(files, p)
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	if len(files) < 30 {
		t.Fatalf("only %d lane texts found", len(files))
	}
	for _, p := range files {
		raw, err := os.ReadFile(p)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(raw), "pf step ask") {
			rel, _ := filepath.Rel(root, p)
			t.Errorf("%s still tells a step to ask the owner with pf step ask", rel)
		}
	}
	dirs, err := workflow.LaneDirs(filepath.Join(root, "workflows"))
	if err != nil {
		t.Fatal(err)
	}
	for _, d := range dirs {
		lane, errs := workflow.Load(d)
		if len(errs) > 0 || lane == nil {
			t.Fatalf("lane %s: %v", d, errs)
		}
		if lane.OwnerAsks {
			t.Errorf("the shipped lane %s declares owner_asks: a step asks no one at run time", lane.Name)
		}
	}
}
