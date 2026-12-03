package simulate

// auto.go: the generated scenarios of a lane (`pf workflows simulate
// --auto`): all green; each gate failing once; each gate with on_fail
// failing until its rewind budget is spent (the owner is asked and does
// not answer); each skippable step skipped; each human-mergeable step done
// by a person. They carry no expect: a run is ok when it reaches a stop
// with no engine error and within its bounds.

import (
	"github.com/silgrid/polyforge/internal/common/workflow"
)

// The generated scenarios' kinds (Scenario.Auto).
const (
	AutoAllGreen         = "all-green"
	AutoGateFail         = "gate-fail"
	AutoRewindsExhausted = "rewinds-exhausted"
	AutoSkip             = "skip"
	AutoHuman            = "human"
)

// Auto answers the lane's generated scenarios, in the order above and
// each kind in step order.
func Auto(lane *workflow.Lane) []*Scenario {
	out := []*Scenario{{Name: "auto:" + AutoAllGreen, Auto: AutoAllGreen}}
	for _, s := range lane.Steps {
		if s.Gate {
			out = append(out, &Scenario{Name: "auto:" + AutoGateFail + ":" + s.ID, Auto: AutoGateFail,
				Script: map[string][]Outcome{s.ID: {{Kind: OutcomeFail, Text: "the scenario fails " + s.ID + " once"}}}})
		}
	}
	for _, s := range lane.Steps {
		if s.Gate && s.OnFailTarget != "" {
			fails := make([]Outcome, lane.MaxRewinds+1)
			for i := range fails {
				fails[i] = Outcome{Kind: OutcomeFail, Text: "the scenario fails " + s.ID + " until the rewind budget is spent"}
			}
			out = append(out, &Scenario{Name: "auto:" + AutoRewindsExhausted + ":" + s.ID, Auto: AutoRewindsExhausted,
				Script: map[string][]Outcome{s.ID: fails}})
		}
	}
	for _, s := range lane.Steps {
		if s.Skippable {
			out = append(out, &Scenario{Name: "auto:" + AutoSkip + ":" + s.ID, Auto: AutoSkip,
				Project: Project{Steps: map[string]ProjectStep{s.ID: {Skip: true}}}})
		}
	}
	for _, s := range lane.Steps {
		if s.HumanMergeable {
			out = append(out, &Scenario{Name: "auto:" + AutoHuman + ":" + s.ID, Auto: AutoHuman,
				Project: Project{Steps: map[string]ProjectStep{s.ID: {By: "human"}}}})
		}
	}
	return out
}
