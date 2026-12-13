// carries: workflows/*, apps/pf/src/verbs/workflows/*, packages/workflow/src/*, packages/contract/src/lane.ts

package test

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

func workflowsJSON(t *testing.T, verb, dir string, want int, target any) {
	t.Helper()
	cmd := exec.Command(filepath.Join(v1Bins(t), "pf"), "--config", hermeticConfigPath(t), "--json", "workflows", verb, dir)
	cmd.Dir = v1Root(t)
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	err := cmd.Run()
	if cmd.ProcessState == nil || cmd.ProcessState.ExitCode() != want {
		t.Fatalf("%s %s: %v, expected exit %d: %s %s", verb, dir, err, want, stdout.String(), stderr.String())
	}
	diagnostic := ""
	if want != 0 {
		diagnostic = "pf: workflows validate: lanes with contract errors — see the report above\n"
	}
	if stderr.String() != diagnostic {
		t.Fatalf("%s: stderr %q, want %q", verb, stderr.String(), diagnostic)
	}
	if err := json.Unmarshal(stdout.Bytes(), target); err != nil {
		t.Fatalf("%s: %v: %s", verb, err, stdout.String())
	}
}

func TestConformanceWorkflowShow(t *testing.T) {
	for _, lane := range []string{"develop", "epic", "integrate", "micro", "rehearse", "release"} {
		t.Run(lane, func(t *testing.T) {
			dir := filepath.Join(v1Root(t), "workflows", lane)
			var got struct {
				Header struct {
					Format        int
					Lane, Summary string
					Steps         []struct{ ID, Brief, Run string }
				}
				Files map[string]string
				Pin   struct {
					Name, Source, Hash string
					Version            int
				}
			}
			workflowsJSON(t, "show", dir, 0, &got)
			h, p := got.Header, got.Pin
			if h.Format != 1 || h.Lane != lane || h.Summary == "" || len(h.Steps) == 0 || p.Name != lane || p.Source != "factory" || p.Version != 1 || !regexp.MustCompile(`^sha256:[0-9a-f]{64}$`).MatchString(p.Hash) {
				t.Fatalf("header=%+v pin=%+v", h, p)
			}
			paths := map[string]bool{"LANE.md": true}
			for _, step := range h.Steps {
				if step.ID == "" || step.Run == "" || step.Run == "session" && step.Brief == "" {
					t.Fatalf("invalid step: %+v", step)
				}
				if step.Brief != "" {
					paths[step.Brief] = true
				}
			}
			if len(got.Files) != len(paths) {
				t.Fatalf("got %d files, want %v", len(got.Files), paths)
			}
			for name := range paths {
				base := dir
				if strings.HasPrefix(name, "_shared/") {
					base = filepath.Dir(dir)
				}
				b, err := os.ReadFile(filepath.Join(base, name))
				if err != nil || len(b) == 0 || string(b) != got.Files[name] {
					t.Fatalf("show changed or lost %s: %v", name, err)
				}
			}
		})
	}
}

func validateLane(t *testing.T, dir, defect string) {
	t.Helper()
	var got struct {
		Format int
		OK     bool
		Lanes  []struct {
			Name, Dir string
			Errors    []string
			OK        bool
		}
	}
	code := 0
	if defect != "" {
		code = 1
	}
	workflowsJSON(t, "validate", dir, code, &got)
	if got.Format != 1 || got.OK != (code == 0) || len(got.Lanes) != 1 {
		t.Fatalf("validate: %+v", got)
	}
	lane := got.Lanes[0]
	if lane.Dir != dir || lane.Name != filepath.Base(dir) || lane.OK != got.OK || len(lane.Errors) != code || !strings.Contains(strings.Join(lane.Errors, "\n"), defect) {
		t.Fatalf("expected %q for %s: %+v", defect, dir, lane)
	}
}
func TestConformanceWorkflowValidateDefects(t *testing.T) {
	const step = "  - {id: work, run: session, brief: work.md}"
	const valid = "---\nformat: 1\nlane: sample\nsummary: demo\nsteps:\n" + step + "\n---\nDo the work.\n"
	for _, tc := range []struct{ field, from, to string }{
		{"", "", ""}, {"LANE.md", "---", ""}, {"format", "format: 1", "format: 0"}, {"lane", "sample", "other"}, {"summary", "summary: demo", "summary: ''"}, {"steps", "steps:\n" + step, "steps: []"}, {"steps.id", step, step + "\n" + step}, {"steps.id", "id: work", "id: Bad"}, {"work.run", "run: session", "run: script"}, {"work.brief", ", brief: work.md", ""}, {"work.md", "brief: work.md", "brief: ../work.md"}, {"work.back", "work.md}", "work.md, back: [missing]}"}, {"work.budget", "work.md}", "work.md, budget: 0s}"}, {"work.owes", "work.md}", "work.md, owes: [unknown]}"}, {"work.hub", "work.md}", "work.md, hub: 3}"}, {"work.access", "work.md}", "work.md, access: 3}"}, {"max_rework", "steps:", "max_rework: -1\nsteps:"}, {"exclusive", "steps:", "exclusive: 1\nsteps:"}, {"branch", "steps:", "branch: 0\nsteps:"}, {"acceptance", "steps:", "acceptance: maybe\nsteps:"}, {"params", "steps:", "params: [x]\nsteps:"}, {"fits.conf_paths", "steps:", "fits: {}\nsteps:"}, {"absent.md", "brief: work.md", "brief: absent.md"},
	} {
		t.Run(tc.field, func(t *testing.T) {
			dir := filepath.Join(t.TempDir(), "sample")
			w25e2eWrite(t, dir, "work.md", "Work.\n")
			w25e2eWrite(t, dir, "LANE.md", strings.Replace(valid, tc.from, tc.to, 1))
			validateLane(t, dir, tc.field)
		})
	}
}
