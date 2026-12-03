package cli

// verbs_workflow_simulate.go: `pf workflows simulate <lane-dir>
// [--scenario <file|dir>] [--auto]` (polyforge#286, dev.28 workflow
// management) — runs a lane's test scenarios through the real execution
// driver over in-process stub steps in a temporary capsule
// (internal/polyforge/simulate) and prints each run's timeline. The lane
// directory is judged like `pf workflows validate` judges it (loadLaneDir:
// a draft mirror is the user lane it will become) and must load; a
// scenario whose expect does not hold — or that is invalid, or that hits a
// bound — fails the run (exit 1, the document still printed).
//
// Reachability: CLI only — it starts no daemon, reaches no aihub, touches
// no repository and runs no lane script or proof command (a step's result
// is the scenario's word); a step agent is refused like every management
// verb (stepctx.go), and it adds no daemon or aihub route.

import (
	"context"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/silgrid/polyforge/internal/common/workflow"
	"github.com/silgrid/polyforge/internal/polyforge/simulate"
)

// simulateDoc is `pf workflows simulate`'s document.
type simulateDoc struct {
	OK        bool              `json:"ok"`
	Contract  int               `json:"contract"`
	Lane      string            `json:"lane"`
	Dir       string            `json:"dir"`
	Source    string            `json:"source"`
	Scenarios []simulate.Result `json:"scenarios"`
}

// runWorkflowsSimulate is `pf workflows simulate` (args: what follows
// `simulate`).
func runWorkflowsSimulate(ctx *Context, fs *flag.FlagSet, args []string) error {
	rest, err := parseCommandArgs(fs, args)
	if err != nil {
		return err
	}
	if err := onlyFlags(fs, "workflows simulate", "scenario", "auto"); err != nil {
		return err
	}
	if len(rest) != 1 {
		return fmt.Errorf("workflows simulate: name one lane directory, got %d argument(s)", len(rest))
	}
	scenarioArg, auto := stringFlag(fs, "scenario"), boolFlag(fs, "auto")
	if scenarioArg == "" && !auto {
		return fmt.Errorf("workflows simulate: name the scenarios to run: --scenario <file|dir>, --auto, or both")
	}
	if st, err := os.Stat(rest[0]); err != nil || !st.IsDir() {
		return fmt.Errorf("workflows simulate: %s is not a lane directory", rest[0])
	}
	dir, err := filepath.Abs(rest[0])
	if err != nil {
		return fmt.Errorf("workflows simulate: %w", err)
	}
	sl, err := loadLaneDir(ctx, dir)
	if err != nil {
		return fmt.Errorf("workflows simulate: %w", err)
	}
	if err := workflow.AsLoadError(sl.Dir, sl.Errors); err != nil || sl.Lane == nil {
		return fmt.Errorf("workflows simulate: the lane does not load, so it cannot run (`pf workflows validate` prints every defect): %v", err)
	}
	var runs []simulate.Result
	if scenarioArg != "" {
		if scenarioArg, err = filepath.Abs(scenarioArg); err != nil {
			return fmt.Errorf("workflows simulate: %w", err)
		}
		files := []string{scenarioArg}
		st, err := os.Stat(scenarioArg)
		switch {
		case err != nil:
			return fmt.Errorf("workflows simulate: --scenario %s: %w", scenarioArg, err)
		case st.IsDir():
			if files, err = simulate.LoadDir(scenarioArg); err != nil {
				return fmt.Errorf("workflows simulate: --scenario %s: %w", scenarioArg, err)
			}
		}
		for _, f := range files {
			sc, err := simulate.Load(f)
			if err != nil {
				runs = append(runs, simulate.Result{Name: scenarioName(f), File: f, Error: "the scenario does not load: " + err.Error(),
					Steps: []string{}, Timeline: []simulate.Event{}, Mismatches: []string{}})
				continue
			}
			runs = append(runs, simulate.Run(context.Background(), sl.Lane, sc, simulate.Options{}))
		}
	}
	if auto {
		for _, sc := range simulate.Auto(sl.Lane) {
			runs = append(runs, simulate.Run(context.Background(), sl.Lane, sc, simulate.Options{}))
		}
	}
	doc := simulateDoc{OK: true, Contract: workflow.ContractVersion, Lane: sl.Lane.Name, Dir: sl.Dir, Source: sl.Source, Scenarios: runs}
	if doc.Scenarios == nil {
		doc.Scenarios = []simulate.Result{}
	}
	failed := 0
	for _, r := range doc.Scenarios {
		if !r.OK {
			doc.OK = false
			failed++
		}
	}
	if err := emitJSON(ctx, doc); err != nil {
		return err
	}
	if !doc.OK {
		return fmt.Errorf("workflows simulate: %d of %d scenario(s) failed — see the report above", failed, len(doc.Scenarios))
	}
	return nil
}

// scenarioName is a scenario file's default name: its stem.
func scenarioName(path string) string {
	return strings.TrimSuffix(filepath.Base(path), filepath.Ext(path))
}
