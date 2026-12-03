package simulate_test

// shipped_lanes_test.go (polyforge#286, dev.28 workflow management): the
// generated scenarios run green on every lane this repository ships — the
// simulator meets the real lanes' landing-lock intervals, rewind_only
// steps, protected stops and human-mergeable steps without an engine
// error or a bound, and every run ends at a stop the driver reached.

import (
	"context"
	"path/filepath"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/workflow"
	"github.com/silgrid/polyforge/internal/polyforge/simulate"
)

func TestSimulateShippedLanesAuto(t *testing.T) {
	dirs, err := workflow.LaneDirs(filepath.Join("..", "..", "..", "workflows"))
	if err != nil || len(dirs) == 0 {
		t.Fatalf("the shipped lanes: %v %v", dirs, err)
	}
	for _, dir := range dirs {
		dir := dir
		t.Run(filepath.Base(dir), func(t *testing.T) {
			t.Parallel()
			lane, errs := workflow.Load(dir)
			if len(errs) > 0 {
				t.Fatalf("load: %v", errs)
			}
			for _, sc := range simulate.Auto(lane) {
				res := simulate.Run(context.Background(), lane, sc, simulate.Options{})
				if !res.OK || res.Final == "" || len(res.Steps) == 0 {
					var tl []string
					for _, e := range res.Timeline {
						tl = append(tl, e.Kind+":"+e.Step+":"+e.Status)
					}
					t.Fatalf("%s: ok %v final %q error %q\n%s", sc.Name, res.OK, res.Final, res.Error, strings.Join(tl, "\n"))
				}
			}
		})
	}
}
