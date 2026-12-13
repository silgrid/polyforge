package main

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"
)

// A project session sees only the station wake and the public tool results.
func projectTurn(prompt string) error {
	var batch struct {
		Project string
		Events  []struct{ Kind, WI string }
	}
	for _, block := range strings.Split(prompt, "\n") {
		if strings.HasPrefix(block, "{") && json.Unmarshal([]byte(block), &batch) == nil && batch.Events != nil {
			break
		}
	}
	if batch.Project != os.Getenv("PF_PROJECT") || batch.Events == nil {
		return fmt.Errorf("missing project wake (events=%d, project matches=%t, bytes=%d)", len(batch.Events), batch.Project == os.Getenv("PF_PROJECT"), len(prompt))
	}
	for _, event := range batch.Events {
		wi := event.WI
		call := func(verb string, args ...string) ([]byte, error) {
			cmd := exec.Command(harnessPf(), append([]string{"run", verb, wi}, args...)...)
			out, err := cmd.Output()
			if err != nil {
				if ee, ok := err.(*exec.ExitError); ok {
					return nil, fmt.Errorf("run %s: %w: %s", verb, err, ee.Stderr)
				}
				return nil, err
			}
			return out, nil
		}
		switch event.Kind {
		case "wi.submitted", "wi.ready":
			if _, err := call("start"); err != nil {
				return err
			}
			if _, err := call("step", "fix"); err != nil {
				return err
			}
		case "step.handed_off":
			raw, err := call("show")
			if err != nil {
				return err
			}
			var run struct {
				Step    string
				Round   int
				Handoff struct {
					Step, Status string
					Round        int
				}
			}
			if err := json.Unmarshal(raw, &run); err != nil {
				return err
			}
			if run.Handoff.Step != run.Step || run.Handoff.Round != run.Round || run.Handoff.Status != "done" {
				return fmt.Errorf("unexpected handoff for %s", wi)
			}
			expect := run.Step + "@" + strconv.Itoa(run.Round)
			switch run.Step {
			case "fix":
				if _, err := call("decide", "--next", "review", "--expect", expect, "--why", "fix handed off"); err != nil {
					return err
				}
				if _, err := call("step", "review"); err != nil {
					return err
				}
			case "review":
				if _, err := call("decide", "--done", "--expect", expect, "--why", "review handed off"); err != nil {
					return err
				}
			default:
				return fmt.Errorf("unexpected step %s", run.Step)
			}
		}
	}
	return nil
}

func (d *driveEnv) projectPrompt(message string) {
	emitUserMessage(message)
	if err := projectTurn(message); err != nil {
		d.journal("project_error", map[string]any{"detail": err.Error()})
		emitAssistantTurn(d, "", err.Error())
		return
	}
	emitAssistantTurn(d, "Project turn finished.", "")
}

// A step must stay in the initial turn until its real handoff. In particular,
// stdout and stdin have to remain live during a blocking tool call.
func (d *driveEnv) stepPrompt(act planAction) {
	d.runCommands(act.Run)
	if act.ToolMS > 0 {
		d.emitToolRun(act.ToolName, act.ToolMS, false)
	}
	if act.MS > 0 {
		sleepMS(act.MS)
	}
	if d.pfStepIn("handoff", act.ID+" completed.", "handoff", "--status", "done", "--body", "-") != 0 {
		emitAssistantTurn(d, "", "handoff failed")
	}
}
