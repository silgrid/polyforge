// carries: packages/execution/src/tools/plan.ts, packages/execution/src/tools/scope.ts, .polyforge/verify-scope.conf

package test

import (
	"encoding/json"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

type planCommand struct {
	Name, Phase, Cwd, Group        string
	Argv, RequiresEnv, RequiresCmd []string
	Timeout                        *string
	Heavy                          bool
}

func (c planCommand) script() string { return c.Argv[len(c.Argv)-1] }

type stepPlan struct {
	Commands    []planCommand
	Diagnostics []string
	Uncovered   map[string][]string
}

func (r stepPlan) phase(phase string) []string {
	var commands []string
	for _, c := range r.Commands {
		if c.Phase == phase || phase == "" {
			commands = append(commands, c.script())
		}
	}
	return commands
}
func (r stepPlan) diag(frags ...string) bool {
	for _, d := range r.Diagnostics {
		hit := true
		for _, f := range frags {
			hit = hit && strings.Contains(d, f)
		}
		if hit {
			return true
		}
	}
	return false
}
func (r stepPlan) full() bool { return len(r.phase("full")) != 0 }

// A plan spans all roots of one repository. Inspect the commands for the requested cwd.
func projectPlan(t *testing.T, dir, base, tier string) stepPlan {
	t.Helper()
	root := w25e2eGit(t, dir, "rev-parse", "--show-toplevel")
	const program = `import {plan} from '@polyforge/execution';
const [dir,base,tier]=process.argv.slice(1);
console.log(JSON.stringify(await plan([{name:'fixture',dir,base}],dir,tier ? {tier} : {})));`
	cmd := exec.Command("node", "--conditions=source", "--input-type=module", "-e", program, root, base, tier)
	cmd.Dir = w25e2eRoot(t)
	raw, err := cmd.Output()
	if err != nil {
		if ee, ok := err.(*exec.ExitError); ok {
			t.Fatalf("plan: %v: %s", err, ee.Stderr)
		}
		t.Fatal(err)
	}
	var r stepPlan
	if err := json.Unmarshal(raw, &r); err != nil {
		t.Fatalf("step plan: %v: %s", err, raw)
	}
	wanted, err := filepath.EvalSymlinks(dir)
	if err != nil {
		t.Fatal(err)
	}
	var selected []planCommand
	for _, c := range r.Commands {
		if len(c.Argv) < 3 || c.Name == "" || c.Phase == "" || c.Cwd == "" {
			t.Fatalf("invalid planned command: %+v", c)
		}
		if filepath.Clean(c.Cwd) == wanted {
			selected = append(selected, c)
		}
	}
	r.Commands = selected
	return r
}

func TestStepPlanReportsButDoesNotExecuteDeclaredChecks(t *testing.T) {
	dir, base := w25e2eFixture(t, map[string]string{".polyforge/verify-scope.conf": "stack=none\ncheck=build|fast|touch unexpected\ncheck=gate|full|exit 3\nheavy=gate\ncheck_timeout=gate|5m\ncheck_requires_env=gate|TEST_INPUT\ncheck_requires_cmd=gate|sh\ngroup=ci|gate\n"})
	r := projectPlan(t, dir, base, "full")
	if len(r.Commands) != 2 || r.Commands[0].Name != "build" || r.Commands[0].Phase != "fast" || r.Commands[0].script() != "touch unexpected" {
		t.Fatalf("fast then full: %+v", r)
	}
	c := r.Commands[1]
	if c.Name != "gate" || c.Phase != "full" || c.script() != "exit 3" || !c.Heavy || c.Group != "ci" || c.Timeout == nil || *c.Timeout != "5m" || strings.Join(c.RequiresCmd, ",") != "sh" || strings.Join(c.RequiresEnv, ",") != "TEST_INPUT" {
		t.Fatalf("check declarations: %+v", c)
	}
	if out := w25e2eGit(t, dir, "status", "--porcelain"); out != "" {
		t.Fatalf("planning ran a command: %s", out)
	}
}

func planTier(args []string) string {
	for _, arg := range args {
		if arg == "--light" {
			return "light"
		}
	}
	return ""
}
